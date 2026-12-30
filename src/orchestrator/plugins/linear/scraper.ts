// Linear scraper — fetch issue snapshots and diff each against its previous
// one. Mirrors the github scraper's shape: pure event computation + a
// per-tick handle (`LinearScraper`) that bundles the client.
//
// prevSnap meanings (parallel to github):
//   undefined → seeding (global seed or first daemon run); emit nothing
//   null      → new to watch list; emit seed/backlog events
//   LinearIssueSnap → normal tick; diff and emit change events
//   LinearIssueTombstone → already-disappeared; skip fetch + re-emit
import type { LinearIssueSnap, LinearIssueState } from './types.js'
import { isTombstone } from './types.js'
import { LinearError } from './linear-api.js'
import { ATTACHMENT_PAGE_SIZE, groupByTeam } from './linear-link.js'
import {
  backlogLinearIssueEvents,
  buildLinearSnap,
  diffLinearIssue,
  disappearedLinearIssue,
  seedLinearIssue,
  selectGithubAttachments,
  type RawLinearIssue,
  type LinearEvent,
  type LinearSeedEvent,
  type ScrapeContext,
} from './diff.js'

// Caller surface: a scrape returns the next state entry + events to emit
// for that entry this tick. `next === null` is unused — we always return a
// LinearIssueSnap or a tombstone.
export interface ScrapeResult {
  next: LinearIssueState
  events: LinearEvent[]
}

// Shared by the single and batched queries so both build identical snapshots.
// `first: 50` is Linear's default page, spelled out because Linear scores every
// connection against a per-query complexity cap. `parent { id }` is equivalent
// to a flat `parentId` for thread-reply linkage.
const ISSUE_FIELDS = `
  id
  identifier
  title
  url
  state { type name }
  labels(first: 50) { nodes { name } }
  comments(first: 50) { nodes { id body user { name } parent { id } } }
  attachments(first: 50) { nodes { id sourceType url title } }
`

export const ISSUE_QUERY = `query LinearIssue($id: String!) {
  issue(id: $id) {${ISSUE_FIELDS}}
}`

// `issue(id:)` returns archived issues but the `issues` connection hides them by
// default, hence `includeArchived`.
export const TEAM_ISSUES_QUERY = `query LinearIssuesByTeam($teamKey: String!, $numbers: [Float!]!, $first: Int!) {
  issues(filter: { team: { key: { eq: $teamKey } }, number: { in: $numbers } }, first: $first, includeArchived: true) {
    nodes {${ISSUE_FIELDS}}
  }
}`

export interface LinearGraphqlSurface {
  graphql(query: string, variables?: Record<string, unknown>): Promise<unknown>
}

// Linear's not-found shape — HTTP 200 with errors[]:
//   { message: "Entity not found: Issue", path: ["issue"],
//     extensions: { code: "INPUT_ERROR", type: "invalid input" } }
// Empirically confirmed against api.linear.app. The LinearClient turns the
// errors[] envelope into a LinearError with .code='INPUT_ERROR' and the raw
// body in .body — re-parse the body to disambiguate not-found from other
// INPUT_ERROR causes (malformed query, bad variables, etc.).
export function isLinearNotFoundError(e: unknown): boolean {
  if (!(e instanceof LinearError)) return false
  if (e.code !== 'INPUT_ERROR') return false
  let parsed: { errors?: Array<{ message?: string; path?: unknown[] }> }
  try {
    parsed = JSON.parse(e.body || '{}')
  } catch { return false }
  const errs = parsed.errors ?? []
  return errs.some(err =>
    typeof err.message === 'string'
    && err.message.startsWith('Entity not found')
    && Array.isArray(err.path)
    && err.path[0] === 'issue'
  )
}

export interface IssueWatch {
  identifier: string
  prev: LinearIssueState | null | undefined
}

export type ScrapeOutcome =
  | { ok: true; result: ScrapeResult }
  | { ok: false; error: LinearError }

// Turn a fetched issue (nullish when not found) into the next state + events.
function resultFor(
  identifier: string,
  raw: RawLinearIssue | null | undefined,
  prev: LinearIssueSnap | null | undefined,
): ScrapeResult {
  if (!raw) {
    // 404 / inaccessible. Mute on subsequent ticks by storing a tombstone.
    // Seeding (prev === undefined) suppresses the event but still seats the
    // tombstone so a later tick doesn't re-emit.
    const tombstone: LinearIssueState = { identifier, disappeared: true }
    if (prev === undefined) return { next: tombstone, events: [] }
    return { next: tombstone, events: [disappearedLinearIssue(identifier)] }
  }

  const snap = buildLinearSnap(raw)
  const ctx: ScrapeContext = {
    comments: raw.comments?.nodes ?? [],
    githubAttachments: selectGithubAttachments(raw.attachments?.nodes ?? []),
  }

  if (prev === undefined) return { next: snap, events: [] }
  if (prev === null) {
    // New to watch list — emit the added-to-watch notice, then dump any
    // pre-watch comments as real comment events framed by a BACKLOG line.
    const events = seedLinearIssue(snap)
    const backlog = backlogLinearIssueEvents(snap, ctx.comments)
    if (backlog.total > 0) {
      events.push({
        kind: 'linear_issue_has_existing_comments',
        identifier: snap.identifier,
        url: snap.url ?? '',
        title: snap.title ?? '',
        backlog_total: backlog.total,
        backlog_posted: backlog.posted,
      } as LinearSeedEvent)
      events.push(...backlog.events)
    }
    return { next: snap, events }
  }
  return { next: snap, events: diffLinearIssue(prev, snap, ctx) }
}

// Per-tick handle. Constructor takes the client so tests can inject a mock.
// The client argument is typed against the minimal `LinearGraphqlSurface` so
// unit tests don't have to stand up a full `LinearClient` instance.
export class LinearScraper {
  constructor(private readonly client: LinearGraphqlSurface) {}

  async scrapeIssue(identifier: string, prev: LinearIssueState | null | undefined): Promise<ScrapeResult> {
    // Already-disappeared: pass the tombstone through, emit nothing. Never
    // re-fetch — the issue is gone; the operator drops it via `unwatch`.
    if (isTombstone(prev)) {
      return { next: prev, events: [] }
    }

    let raw: RawLinearIssue | null | undefined
    try {
      const data = (await this.client.graphql(ISSUE_QUERY, { id: identifier })) as
        | { issue: RawLinearIssue | null }
        | null
        | undefined
      raw = data?.issue
    } catch (e) {
      // Linear's not-found shape is HTTP 200 + errors[], which LinearClient
      // rethrows as LinearError. Translate to the disappeared path; rethrow
      // anything else (auth, rate-limit, network, real graphql errors).
      if (!isLinearNotFoundError(e)) throw e
      raw = null
    }

    return resultFor(identifier, raw, prev)
  }

  // Poll many issues with one query per team. An identifier the batch doesn't
  // return goes through `scrapeIssue` before it can be tombstoned: an issue that
  // moved teams is absent from the filter but still resolves by its old id.
  // A failed query yields its error for every identifier it carried.
  async scrapeIssues(watches: IssueWatch[]): Promise<Map<string, ScrapeOutcome>> {
    const prevById = new Map(watches.map(w => [w.identifier, w.prev]))
    const fetched = await this.fetchByTeam([...prevById.keys()].filter(id => !isTombstone(prevById.get(id))))
    const outcomes = await Promise.all([...prevById].map(async ([identifier, prev]): Promise<[string, ScrapeOutcome]> => {
      const got = fetched.get(identifier)
      if (got instanceof LinearError) return [identifier, { ok: false, error: got }]
      try {
        const result = got && !isTombstone(prev)
          ? resultFor(identifier, got, prev)
          : await this.scrapeIssue(identifier, prev)
        return [identifier, { ok: true, result }]
      } catch (e) {
        // Only a LinearError is a per-issue condition; a defect still crashes
        // the tick with a stack.
        if (!(e instanceof LinearError)) throw e
        return [identifier, { ok: false, error: e }]
      }
    }))
    return new Map(outcomes)
  }

  private async fetchByTeam(identifiers: string[]): Promise<Map<string, RawLinearIssue | LinearError>> {
    const fetched = new Map<string, RawLinearIssue | LinearError>()
    const chunks = [...groupByTeam(identifiers).teams].flatMap(([teamKey, members]) =>
      Array.from({ length: Math.ceil(members.length / ATTACHMENT_PAGE_SIZE) }, (_, i) => ({
        teamKey,
        members: members.slice(i * ATTACHMENT_PAGE_SIZE, (i + 1) * ATTACHMENT_PAGE_SIZE),
      })),
    )
    await Promise.all(chunks.map(async ({ teamKey, members }) => {
      try {
        const data = (await this.client.graphql(TEAM_ISSUES_QUERY, {
          teamKey,
          numbers: members.map(m => m.number),
          first: members.length,
        })) as { issues?: { nodes?: RawLinearIssue[] } | null } | null | undefined
        const nodes = data?.issues?.nodes
        // Without this a malformed response reads as every issue missing.
        if (!nodes) throw new LinearError('linear issues batch returned no issues connection')
        for (const raw of nodes) fetched.set(raw.identifier, raw)
      } catch (e) {
        if (!(e instanceof LinearError)) throw e
        for (const m of members) fetched.set(m.identifier, e)
      }
    }))
    return fetched
  }
}

// Re-export for the plugin's runTick.
export type { LinearEvent } from './diff.js'
