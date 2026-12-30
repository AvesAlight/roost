// Cross-link resolver: Linear `Issue.attachments` → "owner/repo#N" → Linear
// identifiers. pr-links.ts uses this to route a PR to the channels of the
// watched Linear issues it's attached to.
//
// gitBranchName rejected as a cross-link source:
//   1. Linear's branch template is per-issue/per-workspace overridable, so
//      a `feature/<team>-<N>-…` regex match isn't load-bearing.
//   2. A branch can exist before the PR opens (timing-unreliable); attachments
//      only land after GitHub recognizes the PR↔issue link, which makes
//      attachments the deterministic cross-link source.
//
// Query shape (empirically verified against api.linear.app):
//   IssueFilter has no `identifier` field — filter by `team.key + number.in`.
//   One round trip per active team per tick (typically 1; M-teams = M trips).
//   Each call requests `first: 250` (Linear's per-page max) and reads
//   `pageInfo.hasNextPage`. A truthy hasNextPage means a team has > 250
//   watched issues — a loud warn surfaces this growth case before silent loss.
//
// `sourceType: "github"` empirical note (verified 2026-05-21 via live probe):
//   Attachments created by Linear's native GitHub integration carry
//   `sourceType: "github"` — that's what this filter matches.
//   Attachments created via the GraphQL `attachmentLinkGitHubPR` mutation
//   carry `sourceType: "api"` and are intentionally excluded. `"api"` is
//   Linear's generic "anything scripted via API" bucket, not "github via API"
//   — widening the filter would risk pulling in unrelated future attachment
//   shapes that happen to have a `pull/<N>` URL. The native integration is
//   the authoritative source of truth for cross-link routing.
//
// Constructor takes an injectable query function so tests stub at the query
// seam rather than mocking LinearClient wholesale.

import type { PluginLogger } from '../../plugin-api.js'
import { parseGithubPrUrl } from './diff.js'

// Thinner projection of `RawLinearAttachment` from `linear/diff.ts` — the
// batched attachments query doesn't request `title` so the runtime shape is
// narrower. Sister surface for the github-attachment filter lives in
// `selectGithubAttachments`; keep the two in sync on attachment-shape tweaks.
export interface RawAttachmentNode {
  id: string
  sourceType: string | null
  url: string | null
}

// Partial-issue projection — only `identifier` + `attachments`, distinct from
// `RawLinearIssue` (which carries title/state/labels/comments for the per-issue
// scraper).
export interface RawIssueWithAttachments {
  identifier: string
  attachments: { nodes: RawAttachmentNode[] } | null
}

export interface AttachmentQueryResult {
  nodes: RawIssueWithAttachments[]
  hasNextPage: boolean
}

// Per-team query. `numbers` is the slice of watched issue numbers in this team.
export type AttachmentQuery = (teamKey: string, numbers: number[]) => Promise<AttachmentQueryResult>

// Linear's per-page max. Sizes the issue poll's chunks and the attachments
// query. Above it the attachments query silently loses the tail, so the
// resolver logs a loud warn if a team's response paginates.
export const LINEAR_PAGE_SIZE = 250

export const BATCHED_ATTACHMENTS_QUERY = `query LinearAttachmentsByTeam($teamKey: String!, $numbers: [Float!]!, $first: Int!) {
  issues(filter: { team: { key: { eq: $teamKey } }, number: { in: $numbers } }, first: $first) {
    pageInfo { hasNextPage }
    nodes {
      identifier
      attachments { nodes { id sourceType url } }
    }
  }
}`

// Minimal client surface for makeBatchedAttachmentQuery — matches LinearClient
// and the LinearGraphqlSurface used by linear/scraper.ts.
export interface LinearGraphqlSurface {
  graphql(query: string, variables?: Record<string, unknown>): Promise<unknown>
}

export function makeBatchedAttachmentQuery(client: LinearGraphqlSurface): AttachmentQuery {
  return async (teamKey, numbers) => {
    if (!numbers.length) return { nodes: [], hasNextPage: false }
    const data = (await client.graphql(BATCHED_ATTACHMENTS_QUERY, {
      teamKey,
      numbers,
      first: LINEAR_PAGE_SIZE,
    })) as
      | { issues?: { nodes?: RawIssueWithAttachments[]; pageInfo?: { hasNextPage?: boolean } } | null }
      | null
      | undefined
    return {
      nodes: data?.issues?.nodes ?? [],
      hasNextPage: data?.issues?.pageInfo?.hasNextPage === true,
    }
  }
}

// Lowercase cross-link key — see resolve() doc-comment for the rationale.
// Exported so pr-links.ts looks PRs up with the same normalization.
export function prKey(repo: string, number: number): string {
  return `${repo.toLowerCase()}#${number}`
}

export interface TeamMember {
  identifier: string
  number: number
}

// Group identifiers by team key, the unit Linear's `issues` filter batches on.
// `malformed` collects the ones that are malformed or out of range.
export function groupByTeam(identifiers: string[]): { teams: Map<string, TeamMember[]>; malformed: string[] } {
  const teams = new Map<string, TeamMember[]>()
  const malformed: string[] = []
  for (const identifier of identifiers) {
    const parsed = parseLinearIdentifier(identifier)
    if (!parsed) {
      malformed.push(identifier)
      continue
    }
    const member = { identifier, number: parsed.number }
    const members = teams.get(parsed.team)
    if (members) members.push(member)
    else teams.set(parsed.team, [member])
  }
  return { teams, malformed }
}

// Linear rejects a larger `number` filter value and fails the whole query.
const MAX_ISSUE_NUMBER = 0x7fffffff

// Parse "<TEAM>-<N>" into its parts. Returns null on shapes that can't go in a
// batch query: missing dash, empty team segment, number out of range.
function parseLinearIdentifier(identifier: string): { team: string; number: number } | null {
  const dash = identifier.lastIndexOf('-')
  if (dash <= 0) return null
  const team = identifier.slice(0, dash)
  const num = parseInt(identifier.slice(dash + 1), 10)
  if (!team || !Number.isFinite(num) || num <= 0 || num > MAX_ISSUE_NUMBER) return null
  return { team, number: num }
}

export class LinearAttachmentResolver {
  constructor(
    private readonly query: AttachmentQuery,
    private readonly log: PluginLogger = () => {},
  ) {
    if (typeof query !== 'function') {
      throw new Error('LinearAttachmentResolver: query function required')
    }
  }

  // Returns a map keyed on lowercase "owner/repo#N", values are Linear
  // identifiers whose attachments include that PR. A single PR can be attached
  // to multiple Linear issues — the value is a list (unique,
  // insertion-ordered). Empty input skips the query entirely; empty server
  // response returns an empty map.
  //
  // Key is lowercased because the two sides of the cross-link come from
  // independent GitHub sources (gh CLI for snap.repo, Linear's webhook for
  // attachment URLs). Both are canonical from GitHub today, but GitHub treats
  // repo names case-insensitively — `prKey()` below mirrors this normalization
  // on the lookup side so casing drift can't silently break routing.
  //
  // Malformed or out-of-range identifiers are logged and skipped — a typo in
  // `watch linear` shouldn't poison the whole batch.
  async resolve(identifiers: string[]): Promise<Map<string, string[]>> {
    if (!identifiers.length) return new Map()
    const { teams, malformed } = groupByTeam(identifiers)
    for (const id of malformed) {
      this.log(`[linear-link] skipping Linear identifier "${id}" — malformed or out of range\n`)
    }
    if (!teams.size) return new Map()

    // Parallel per-team queries. The query shape can't batch across teams (the
    // `team.key.eq` filter is per-call); M teams = M round trips. Typical case
    // is M=1 in single-team workspaces.
    const teamResults = await Promise.all(
      [...teams.entries()].map(async ([team, members]) => ({
        team,
        result: await this.query(team, members.map(m => m.number)),
      })),
    )

    const map = new Map<string, string[]>()
    for (const { team, result } of teamResults) {
      if (result.hasNextPage) {
        // Growth case: the team has > LINEAR_PAGE_SIZE issues matching the
        // number-in filter (or Linear paginated for another reason). The tail
        // is silently dropped on this call — warn loudly so an operator
        // notices before workers miss PR events.
        this.log(
          `[linear-link] WARN: team "${team}" attachment query paginated ` +
          `(>${LINEAR_PAGE_SIZE} matches) — Linear cross-link routing will miss the tail. ` +
          `Reduce watched-issue count per team.\n`,
        )
      }
      for (const issue of result.nodes) {
        const ident = issue.identifier
        if (!ident) continue
        const atts = issue.attachments?.nodes ?? []
        // Sister surface: `linear/diff.ts:selectGithubAttachments` runs the
        // same `sourceType === 'github' && parseGithubPrUrl(url)` filter on the
        // per-issue scraper path. Below the 3-surface canonicalize threshold;
        // keep the two filters aligned when attachment shape evolves.
        for (const a of atts) {
          if (a.sourceType !== 'github') continue
          const parsed = parseGithubPrUrl(a.url)
          if (!parsed) continue
          const key = prKey(parsed.repo, parsed.number)
          const list = map.get(key)
          if (list) {
            if (!list.includes(ident)) list.push(ident)
          } else {
            map.set(key, [ident])
          }
        }
      }
    }
    return map
  }
}
