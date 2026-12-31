import { describe, it, expect } from 'bun:test'
import { LinearScraper, ISSUE_QUERY, TEAM_ISSUES_QUERY, isLinearNotFoundError, type LinearGraphqlSurface } from '../scraper.js'
import { isTombstone, type LinearIssueSnap } from '../types.js'
import type { RawLinearIssue, LinearSeedEvent } from '../diff.js'
import { LinearError } from '../linear-api.js'

// Empirically-captured Linear not-found body shape — HTTP 200 + errors[]
// returned for issue(id:"C-99999"). Confirmed against api.linear.app.
const NOT_FOUND_BODY = JSON.stringify({
  errors: [{
    message: 'Entity not found: Issue',
    path: ['issue'],
    locations: [{ line: 1, column: 20 }],
    extensions: {
      type: 'invalid input',
      code: 'INPUT_ERROR',
      statusCode: 400,
      userError: true,
      userPresentableMessage: 'Could not find referenced Issue.',
    },
  }],
  data: null,
})

function notFoundError(): LinearError {
  return new LinearError('linear graphql returned errors[] (code=INPUT_ERROR)', {
    status: 200,
    code: 'INPUT_ERROR',
    body: NOT_FOUND_BODY,
  })
}

function mockClient(response: RawLinearIssue | null): LinearGraphqlSurface {
  return {
    graphql: async () => ({ issue: response }),
  }
}

function rawIssue(overrides: Partial<RawLinearIssue> = {}): RawLinearIssue {
  return {
    id: 'uuid-1',
    identifier: 'C-758',
    title: 't',
    url: 'https://linear.app/teakio/issue/C-758/t',
    state: { type: 'started', name: 'In Progress' },
    labels: { nodes: [] },
    comments: { nodes: [] },
    attachments: { nodes: [] },
    ...overrides,
  }
}

// ---- isLinearNotFoundError classifier ----------------------------------

describe('isLinearNotFoundError', () => {
  it('matches the empirically-captured not-found shape', () => {
    expect(isLinearNotFoundError(notFoundError())).toBe(true)
  })

  it('rejects unrelated errors', () => {
    expect(isLinearNotFoundError(new Error('boom'))).toBe(false)
    expect(isLinearNotFoundError(null)).toBe(false)
    expect(isLinearNotFoundError(undefined)).toBe(false)
  })

  it('rejects LinearError with a different code', () => {
    expect(isLinearNotFoundError(new LinearError('x', {
      code: 'AUTHENTICATION_ERROR',
      body: JSON.stringify({ errors: [{ message: 'Entity not found: Issue', path: ['issue'] }] }),
    }))).toBe(false)
  })

  it('rejects LinearError with INPUT_ERROR but wrong path (malformed query)', () => {
    expect(isLinearNotFoundError(new LinearError('x', {
      code: 'INPUT_ERROR',
      body: JSON.stringify({ errors: [{ message: 'Variable required', path: ['someOther'] }] }),
    }))).toBe(false)
  })

  it('rejects LinearError with unparseable body', () => {
    expect(isLinearNotFoundError(new LinearError('x', { code: 'INPUT_ERROR', body: 'not json' }))).toBe(false)
  })
})

describe('LinearScraper.scrapeIssue', () => {
  it('seeding (prev=undefined): produces snap, no events', async () => {
    const s = new LinearScraper(mockClient(rawIssue()))
    const r = await s.scrapeIssue('C-758', undefined)
    expect(isTombstone(r.next)).toBe(false)
    expect(r.events).toEqual([])
  })

  it('new-to-watch (prev=null): emits added_to_watch', async () => {
    const s = new LinearScraper(mockClient(rawIssue()))
    const r = await s.scrapeIssue('C-758', null)
    expect(r.events.map(e => e.kind)).toEqual(['linear_issue_added_to_watch'])
  })

  it('new-to-watch with pre-existing comments emits backlog framing + real comment events', async () => {
    const s = new LinearScraper(mockClient(rawIssue({
      comments: { nodes: [
        { id: 'c1', body: 'old', createdAt: '2026-01-01T00:00:00.000Z', user: { name: 'alice' }, parent: null },
        { id: 'c2', body: 'old', createdAt: '2026-01-01T00:00:00.000Z', user: { name: 'bob' }, parent: null },
      ] },
    })))
    const r = await s.scrapeIssue('C-758', null)
    expect(r.events.map(e => e.kind)).toEqual([
      'linear_issue_added_to_watch',
      'linear_issue_has_existing_comments',
      'linear_comment',
      'linear_comment',
    ])
    const backlog = r.events.find(e => e.kind === 'linear_issue_has_existing_comments') as LinearSeedEvent
    expect(backlog.backlog_total).toBe(2)
    expect(backlog.backlog_posted).toBe(2)
    // The "scan manually" count-only line is gone — real comment events follow.
    expect(r.events.some(e => e.kind === 'linear_comment')).toBe(true)
  })

  it('new-to-watch backlog posts in creation order, not array or id order', async () => {
    const s = new LinearScraper(mockClient(rawIssue({
      comments: { nodes: [
        { id: 'a-uuid', body: 'newest', createdAt: '2026-01-02T00:00:00.000Z', user: { name: 'bob' }, parent: null },
        { id: 'z-uuid', body: 'oldest', createdAt: '2026-01-01T00:00:00.000Z', user: { name: 'alice' }, parent: null },
      ] },
    })))
    const r = await s.scrapeIssue('C-758', null)
    const commentEvents = r.events.filter(e => e.kind === 'linear_comment')
    expect(commentEvents.map(e => (e as { body: string }).body)).toEqual(['oldest', 'newest'])
  })

  const threadWithReply = () => rawIssue({
    comments: { nodes: [
      { id: 'c2', body: 'first line\nsecond line', createdAt: '2026-01-02T00:00:00.000Z', user: { name: 'alice' }, parent: { id: 'c1' } },
      { id: 'c1', body: 'question', createdAt: '2026-01-01T00:00:00.000Z', user: { name: 'bob' }, parent: null },
    ] },
  })

  it('new thread reply event carries the reply text', async () => {
    const prev: LinearIssueSnap = {
      id: 'uuid-1', identifier: 'C-758', title: 't', url: 'https://x', status: 'In Progress',
      statusType: 'started', labels: [], seen_comment_ids: ['c1'], seen_github_attachment_ids: [],
    }
    const r = await new LinearScraper(mockClient(threadWithReply())).scrapeIssue('C-758', prev)
    expect(r.events).toMatchObject([{ kind: 'linear_thread_reply', body: 'first line\nsecond line' }])
  })

  it('backlog thread reply event carries the reply text', async () => {
    const r = await new LinearScraper(mockClient(threadWithReply())).scrapeIssue('C-758', null)
    const reply = r.events.find(e => e.kind === 'linear_thread_reply')
    expect(reply).toMatchObject({ body: 'first line\nsecond line' })
  })

  it('normal diff: emits change events vs. prev snap', async () => {
    const prev: LinearIssueSnap = {
      id: 'uuid-1', identifier: 'C-758', title: 't', url: 'https://x', status: 'In Progress',
      statusType: 'started', labels: [], seen_comment_ids: [], seen_github_attachment_ids: [],
    }
    const s = new LinearScraper(mockClient(rawIssue({
      state: { type: 'completed', name: 'Done' },
    })))
    const r = await s.scrapeIssue('C-758', prev)
    expect(r.events.map(e => e.kind)).toContain('linear_state_changed')
  })

  it('disappeared on prev=normal: emits disappeared event + tombstone next', async () => {
    const prev: LinearIssueSnap = {
      id: 'uuid-1', identifier: 'C-758', title: 't', url: 'https://x', status: 'In Progress',
      statusType: 'started', labels: [], seen_comment_ids: [], seen_github_attachment_ids: [],
    }
    const s = new LinearScraper(mockClient(null))
    const r = await s.scrapeIssue('C-758', prev)
    expect(isTombstone(r.next)).toBe(true)
    expect(r.events.map(e => e.kind)).toEqual(['linear_issue_disappeared'])
  })

  it('disappeared on prev=null (new watch, immediately 404): emits once + tombstone next', async () => {
    const s = new LinearScraper(mockClient(null))
    const r = await s.scrapeIssue('C-9999', null)
    expect(isTombstone(r.next)).toBe(true)
    expect(r.events.map(e => e.kind)).toEqual(['linear_issue_disappeared'])
  })

  it('disappeared on prev=undefined (seeding): tombstone next, NO event (silent during seed)', async () => {
    const s = new LinearScraper(mockClient(null))
    const r = await s.scrapeIssue('C-9999', undefined)
    expect(isTombstone(r.next)).toBe(true)
    expect(r.events).toEqual([])
  })

  it('prev=tombstone: no fetch, no event, passes through', async () => {
    let calls = 0
    const c: LinearGraphqlSurface = {
      graphql: async () => { calls++; return { issue: null } },
    }
    const s = new LinearScraper(c)
    const r = await s.scrapeIssue('C-758', { identifier: 'C-758', disappeared: true })
    expect(calls).toBe(0)
    expect(isTombstone(r.next)).toBe(true)
    expect(r.events).toEqual([])
  })

  it('disappeared via thrown LinearError (real Linear shape — HTTP 200 + errors[]): emits + tombstone', async () => {
    const prev: LinearIssueSnap = {
      id: 'uuid-1', identifier: 'C-99999', title: 't', url: 'https://x', status: null,
      statusType: 'started', labels: [], seen_comment_ids: [], seen_github_attachment_ids: [],
    }
    const client: LinearGraphqlSurface = {
      graphql: async () => { throw notFoundError() },
    }
    const s = new LinearScraper(client)
    const r = await s.scrapeIssue('C-99999', prev)
    expect(isTombstone(r.next)).toBe(true)
    expect(r.events.map(e => e.kind)).toEqual(['linear_issue_disappeared'])
  })

  it('disappeared-via-error during seeding: tombstone, no event', async () => {
    const client: LinearGraphqlSurface = {
      graphql: async () => { throw notFoundError() },
    }
    const s = new LinearScraper(client)
    const r = await s.scrapeIssue('C-99999', undefined)
    expect(isTombstone(r.next)).toBe(true)
    expect(r.events).toEqual([])
  })

  it('rethrows non-not-found LinearErrors (auth/network/real graphql errors)', async () => {
    // INPUT_ERROR with a non-issue path is a malformed-query failure, not 404.
    const wrongShape = new LinearError('linear graphql returned errors[]', {
      status: 200,
      code: 'INPUT_ERROR',
      body: JSON.stringify({ errors: [{ message: 'Variable $id is required', path: ['someOther'] }] }),
    })
    const client: LinearGraphqlSurface = { graphql: async () => { throw wrongShape } }
    const s = new LinearScraper(client)
    await expect(s.scrapeIssue('C-1', null)).rejects.toThrow(LinearError)
  })

  it('sends issue identifier as the `id` variable', async () => {
    let captured: Record<string, unknown> | undefined
    const c: LinearGraphqlSurface = {
      graphql: async (_q, vars) => { captured = vars; return { issue: rawIssue() } },
    }
    const s = new LinearScraper(c)
    await s.scrapeIssue('ENG-42', null)
    expect(captured).toEqual({ id: 'ENG-42' })
  })
})

describe('LinearScraper.scrapeIssues', () => {
  type Vars = { id?: string; teamKey?: string; numbers?: number[]; first?: number }

  // Stub over two sets of issues: what a team batch returns, and what only a
  // single lookup can find. Records each call's variables.
  function teamClient(batched: string[], singleOnly: string[] = []) {
    const calls: Vars[] = []
    const client: LinearGraphqlSurface = {
      graphql: async (_q, vars) => {
        const v = vars as Vars
        calls.push(v)
        if (v.id) {
          if (singleOnly.includes(v.id)) return { issue: rawIssue({ identifier: v.id }) }
          throw notFoundError()
        }
        const nodes = v.numbers!
          .map(n => `${v.teamKey}-${n}`)
          .filter(id => batched.includes(id))
          .map(identifier => rawIssue({ identifier }))
        return { issues: { nodes } }
      },
    }
    return { client, calls }
  }

  const watch = (...ids: string[]) => ids.map(identifier => ({ identifier, prev: null }))

  it('sends one query per team, skipping duplicates and tombstones', async () => {
    const { client, calls } = teamClient(['C-1', 'C-2', 'D-7'])
    await new LinearScraper(client).scrapeIssues([
      ...watch('C-1', 'C-2', 'C-1', 'D-7'),
      { identifier: 'C-3', prev: { identifier: 'C-3', disappeared: true } },
    ])
    expect(calls).toEqual([
      { teamKey: 'C', numbers: [1, 2], first: 2 },
      { teamKey: 'D', numbers: [7], first: 1 },
    ])
  })

  it('chunks a team past the page limit', async () => {
    const ids = Array.from({ length: 251 }, (_, i) => `C-${i + 1}`)
    const { client, calls } = teamClient(ids)
    const outcomes = await new LinearScraper(client).scrapeIssues(watch(...ids))
    expect(calls.map(c => c.numbers!.length)).toEqual([250, 1])
    expect(outcomes.size).toBe(251)
  })

  it('returns the same result as a single lookup of the same issue', async () => {
    const raw = rawIssue({
      comments: { nodes: [{ id: 'c1', body: 'hi', createdAt: '2026-01-01T00:00:00.000Z', user: { name: 'alice' }, parent: null }] },
    })
    const batch = await new LinearScraper({ graphql: async () => ({ issues: { nodes: [raw] } }) })
      .scrapeIssues(watch('C-758'))
    const single = await new LinearScraper(mockClient(raw)).scrapeIssue('C-758', null)
    expect(batch.get('C-758')).toEqual({ ok: true, result: single })
  })

  it('tombstones an identifier missing from the batch once', async () => {
    const { client, calls } = teamClient(['C-1'])
    const scraper = new LinearScraper(client)
    const first = (await scraper.scrapeIssues(watch('C-1', 'C-2'))).get('C-2')
    if (!first?.ok) throw new Error('expected a result')
    expect(first.result.events.map(e => e.kind)).toEqual(['linear_issue_disappeared'])
    expect(isTombstone(first.result.next)).toBe(true)

    calls.length = 0
    const second = (await scraper.scrapeIssues([{ identifier: 'C-2', prev: first.result.next }])).get('C-2')
    expect(calls).toEqual([])
    expect(second).toEqual({ ok: true, result: { next: first.result.next, events: [] } })
  })

  it('keeps an issue the batch omits but a single lookup finds (it moved teams)', async () => {
    const { client } = teamClient(['C-1'], ['C-2'])
    const outcome = (await new LinearScraper(client).scrapeIssues(watch('C-1', 'C-2'))).get('C-2')
    if (!outcome?.ok) throw new Error('expected a result')
    expect(isTombstone(outcome.result.next)).toBe(false)
    expect(outcome.result.events.map(e => e.kind)).toEqual(['linear_issue_added_to_watch'])
  })

  it('keeps a number Linear would reject out of the batch', async () => {
    // Linear fails the whole query on a number past 32-bit int, which would
    // stall every other watch on the team.
    const { client, calls } = teamClient(['C-2147483647'])
    await new LinearScraper(client).scrapeIssues(watch('C-2147483647', 'C-2147483648'))
    expect(calls).toEqual([
      { teamKey: 'C', numbers: [2147483647], first: 1 },
      { id: 'C-2147483648' },
    ])
  })

  it('fails only the team whose query failed, without single lookups', async () => {
    let calls = 0
    const outcomes = await new LinearScraper({
      graphql: async (_q, vars) => {
        calls++
        if ((vars as Vars).teamKey === 'C') throw new LinearError('boom')
        return { issues: { nodes: [rawIssue({ identifier: 'D-7' })] } }
      },
    }).scrapeIssues(watch('C-1', 'C-2', 'D-7'))
    expect([...outcomes].map(([id, o]) => [id, o.ok])).toEqual([['C-1', false], ['C-2', false], ['D-7', true]])
    expect(calls).toBe(2)
  })

  it('treats a response with no issues connection as a failure, not as missing issues', async () => {
    const outcomes = await new LinearScraper({ graphql: async () => undefined }).scrapeIssues(watch('C-1'))
    expect(outcomes.get('C-1')?.ok).toBe(false)
  })

  it('asks for archived issues and bounds every connection', () => {
    // `issue(id:)` returns archived issues; the `issues` connection hides them
    // unless asked, which would read as the issue disappearing.
    expect(TEAM_ISSUES_QUERY).toContain('includeArchived: true')
    for (const connection of ['labels', 'comments', 'attachments']) {
      expect(TEAM_ISSUES_QUERY).toContain(`${connection}(first: 50)`)
    }
  })

  it('asks for comment creation times in both queries', () => {
    for (const query of [ISSUE_QUERY, TEAM_ISSUES_QUERY]) {
      expect(query).toMatch(/comments\(first: 50\) \{ nodes \{[^}]*createdAt/)
    }
  })
})
