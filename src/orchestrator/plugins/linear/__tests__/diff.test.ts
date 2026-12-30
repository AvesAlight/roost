import { describe, it, expect } from 'bun:test'
import type { LinearIssueSnap } from '../types.js'
import {
  backlogLinearIssueEvents,
  buildLinearSnap,
  diffLinearIssue,
  parseGithubPrUrl,
  selectGithubAttachments,
  seedLinearIssue,
  type RawLinearIssue,
  type RawLinearComment,
  type LinearStateEvent,
  type LinearLabelEvent,
  type LinearCommentEvent,
  type LinearThreadReplyEvent,
  type LinearGithubPrLinkedEvent,
} from '../diff.js'

function baseSnap(overrides: Partial<LinearIssueSnap> = {}): LinearIssueSnap {
  return {
    id: 'uuid-1',
    identifier: 'C-758',
    title: 'Test issue',
    url: 'https://linear.app/teakio/issue/C-758/test',
    status: 'In Progress',
    statusType: 'started',
    labels: [],
    seen_comment_ids: [],
    seen_github_attachment_ids: [],
    ...overrides,
  }
}

function rawIssue(overrides: Partial<RawLinearIssue> = {}): RawLinearIssue {
  return {
    id: 'uuid-1',
    identifier: 'C-758',
    title: 'Test issue',
    url: 'https://linear.app/teakio/issue/C-758/test',
    state: { type: 'started', name: 'In Progress' },
    labels: { nodes: [] },
    comments: { nodes: [] },
    attachments: { nodes: [] },
    ...overrides,
  }
}

// ---- parseGithubPrUrl ----------------------------------------------------

describe('parseGithubPrUrl (fail-closed)', () => {
  it('matches canonical pull/<N>', () => {
    expect(parseGithubPrUrl('https://github.com/GoCarrot/Carrot/pull/2000')).toEqual({
      repo: 'GoCarrot/Carrot',
      number: 2000,
    })
  })

  it('matches pull/<N> with trailing fragment', () => {
    expect(parseGithubPrUrl('https://github.com/Org/Repo/pull/1#discussion_r1')).toEqual({
      repo: 'Org/Repo',
      number: 1,
    })
  })

  it('rejects pulls/<N> (fail-closed per lead direction)', () => {
    expect(parseGithubPrUrl('https://github.com/Org/Repo/pulls/1')).toBeNull()
  })

  it('rejects non-github hosts', () => {
    expect(parseGithubPrUrl('https://example.com/Org/Repo/pull/1')).toBeNull()
  })

  it('rejects nulls and unrelated URLs', () => {
    expect(parseGithubPrUrl(null)).toBeNull()
    expect(parseGithubPrUrl('https://github.com/Org/Repo/issues/1')).toBeNull()
  })
})

describe('selectGithubAttachments', () => {
  it('picks github-sourceType + parses pull URL', () => {
    expect(selectGithubAttachments([
      { id: 'a1', sourceType: 'github', url: 'https://github.com/GoCarrot/Carrot/pull/2000', title: null },
      { id: 'a2', sourceType: 'figma', url: 'https://figma.com/x', title: null },
      { id: 'a3', sourceType: 'github', url: 'https://github.com/Org/Repo/issues/1', title: null },
    ])).toEqual([
      { id: 'a1', pr_repo: 'GoCarrot/Carrot', pr_number: 2000, pr_url: 'https://github.com/GoCarrot/Carrot/pull/2000' },
    ])
  })
})

// ---- buildLinearSnap -----------------------------------------------------

describe('buildLinearSnap', () => {
  it('builds a normalized snapshot from raw GraphQL', () => {
    const snap = buildLinearSnap(rawIssue({
      labels: { nodes: [{ name: 'urgent' }, { name: 'bug' }] },
      comments: { nodes: [
        { id: 'c1', body: 'hi', createdAt: '2026-01-01T00:00:00.000Z', user: { name: 'alice' }, parent: null },
        { id: 'c2', body: 'reply', createdAt: '2026-01-01T00:00:00.000Z', user: { name: 'bob' }, parent: { id: 'c1' } },
      ] },
      attachments: { nodes: [
        { id: 'a1', sourceType: 'github', url: 'https://github.com/Org/Repo/pull/5', title: null },
        { id: 'a2', sourceType: 'figma', url: 'https://figma.com/x', title: null },
      ] },
    }))
    expect(snap.identifier).toBe('C-758')
    expect(snap.labels).toEqual(['bug', 'urgent'])               // sorted
    expect(snap.seen_comment_ids.sort()).toEqual(['c1', 'c2'])  // both top + threaded
    expect(snap.seen_github_attachment_ids).toEqual(['a1'])      // figma excluded
  })
})

// ---- diffLinearIssue: state changes --------------------------------------

describe('diffLinearIssue — state', () => {
  it('emits linear_state_changed on statusType transition', () => {
    const prev = baseSnap({ statusType: 'started', status: 'In Progress' })
    const cur = baseSnap({ statusType: 'completed', status: 'Done' })
    const events = diffLinearIssue(prev, cur, { comments: [], githubAttachments: [] })
    const ev = events.find(e => e.kind === 'linear_state_changed') as LinearStateEvent | undefined
    expect(ev).toBeDefined()
    expect(ev?.fromType).toBe('started')
    expect(ev?.toType).toBe('completed')
    expect(ev?.fromStatus).toBe('In Progress')
    expect(ev?.toStatus).toBe('Done')
  })

  it('no-op when statusType is unchanged', () => {
    const prev = baseSnap({ statusType: 'started' })
    const cur = baseSnap({ statusType: 'started' })
    const events = diffLinearIssue(prev, cur, { comments: [], githubAttachments: [] })
    expect(events.find(e => e.kind === 'linear_state_changed')).toBeUndefined()
  })
})

// ---- diffLinearIssue: labels ---------------------------------------------

describe('diffLinearIssue — labels', () => {
  it('emits +/- correctly', () => {
    const prev = baseSnap({ labels: ['triage', 'urgent'] })
    const cur = baseSnap({ labels: ['urgent', 'shipped'] })
    const events = diffLinearIssue(prev, cur, { comments: [], githubAttachments: [] })
    const ev = events.find(e => e.kind === 'linear_labels_changed') as LinearLabelEvent | undefined
    expect(ev?.added).toEqual(['shipped'])
    expect(ev?.removed).toEqual(['triage'])
  })

  it('no event when labels unchanged', () => {
    const prev = baseSnap({ labels: ['a', 'b'] })
    const cur = baseSnap({ labels: ['a', 'b'] })
    const events = diffLinearIssue(prev, cur, { comments: [], githubAttachments: [] })
    expect(events.find(e => e.kind === 'linear_labels_changed')).toBeUndefined()
  })
})

// ---- diffLinearIssue: comments & thread replies --------------------------

describe('diffLinearIssue — comments', () => {
  it('emits linear_comment for top-level (parent==null)', () => {
    const prev = baseSnap({ seen_comment_ids: [] })
    const cur = baseSnap({ seen_comment_ids: ['c1'] })
    const comments: RawLinearComment[] = [{ id: 'c1', body: 'hello', createdAt: '2026-01-01T00:00:00.000Z', user: { name: 'alice' }, parent: null }]
    const events = diffLinearIssue(prev, cur, { comments, githubAttachments: [] })
    const ev = events.find(e => e.kind === 'linear_comment') as LinearCommentEvent | undefined
    expect(ev).toBeDefined()
    expect(ev?.author).toBe('alice')
    expect(ev?.body).toBe('hello')
    expect(ev?.comment_url).toMatch(/#comment-c1$/)
  })

  it('emits linear_thread_reply for parent != null (option a chosen)', () => {
    const prev = baseSnap({ seen_comment_ids: ['c1'] })
    const cur = baseSnap({ seen_comment_ids: ['c1', 'c2'] })
    const comments: RawLinearComment[] = [
      { id: 'c1', body: 'parent', createdAt: '2026-01-01T00:00:00.000Z', user: { name: 'bob' }, parent: null },
      { id: 'c2', body: 'reply', createdAt: '2026-01-01T00:00:00.000Z', user: { name: 'alice' }, parent: { id: 'c1' } },
    ]
    const events = diffLinearIssue(prev, cur, { comments, githubAttachments: [] })
    const ev = events.find(e => e.kind === 'linear_thread_reply') as LinearThreadReplyEvent | undefined
    expect(ev).toBeDefined()
    expect(ev?.author).toBe('alice')
    expect(ev?.parent_author).toBe('bob')
    expect(ev?.parent_comment_id).toBe('c1')
    expect(ev?.parent_comment_url).toMatch(/#comment-c1$/)
    expect(ev?.comment_url).toMatch(/#comment-c2$/)
  })

  it('emits several new comments from one tick oldest first', () => {
    const cur = baseSnap({ seen_comment_ids: ['a-uuid', 'm-uuid', 'z-uuid'] })
    const comments: RawLinearComment[] = [
      { id: 'a-uuid', body: 'newer', createdAt: '2026-01-02T00:00:00.000Z', user: null, parent: null },
      { id: 'z-uuid', body: 'older', createdAt: '2026-01-01T00:00:00.000Z', user: null, parent: null },
      { id: 'm-uuid', body: 'middle', createdAt: '2026-01-01T12:00:00.000Z', user: null, parent: null },
    ]
    const events = diffLinearIssue(baseSnap(), cur, { comments, githubAttachments: [] })
    expect(events.map(e => (e as LinearCommentEvent).body)).toEqual(['older', 'middle', 'newer'])
  })

  // The query returns the newest 50, so deleting one pulls an older comment
  // into the fetch with an id the previous poll never saw.
  const comment = (i: number): RawLinearComment => ({
    id: `c${i}`,
    body: `comment ${i}`,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
    user: null,
    parent: null,
  })
  const poll = (all: number[]) => {
    const comments = all.slice(-50).reverse().map(comment)
    return { comments, snap: buildLinearSnap(rawIssue({ comments: { nodes: comments } })) }
  }
  const sixty = Array.from({ length: 60 }, (_, i) => i)
  const relayedBetween = (before: number[], after: number[]) => {
    const cur = poll(after)
    return diffLinearIssue(poll(before).snap, cur.snap, { comments: cur.comments, githubAttachments: [] })
      .map(e => (e as LinearCommentEvent).comment_id)
  }

  it('relays nothing when a deletion pulls an older comment into the fetch', () => {
    expect(relayedBetween(sixty, sixty.filter(i => i !== 55))).toEqual([])
  })

  it('relays only the new comment when deletions and a post land in one tick', () => {
    expect(relayedBetween(sixty, [...sixty.filter(i => i !== 55 && i !== 56), 60])).toEqual(['c60'])
  })

  it('thread reply carries parent_author=null when parent comment dropped from snapshot', () => {
    // Edge: parent older than the comment window the API returned. The reply
    // event still fires; parent_author goes null.
    const prev = baseSnap({ seen_comment_ids: [] })
    const cur = baseSnap({ seen_comment_ids: ['c2'] })
    const comments: RawLinearComment[] = [
      { id: 'c2', body: 'reply', createdAt: '2026-01-01T00:00:00.000Z', user: { name: 'alice' }, parent: { id: 'c-missing' } },
    ]
    const events = diffLinearIssue(prev, cur, { comments, githubAttachments: [] })
    const ev = events.find(e => e.kind === 'linear_thread_reply') as LinearThreadReplyEvent | undefined
    expect(ev?.parent_author).toBeNull()
    expect(ev?.parent_comment_url).toBeNull()
  })
})

// ---- diffLinearIssue: github PR linked -----------------------------------

describe('diffLinearIssue — github PR linked', () => {
  it('emits linear_github_pr_linked once per new attachment id', () => {
    const prev = baseSnap({ seen_github_attachment_ids: [] })
    const cur = baseSnap({ seen_github_attachment_ids: ['a1'] })
    const ctx = {
      comments: [],
      githubAttachments: [{ id: 'a1', pr_repo: 'GoCarrot/Carrot', pr_number: 2000, pr_url: 'https://github.com/GoCarrot/Carrot/pull/2000' }],
    }
    const events = diffLinearIssue(prev, cur, ctx)
    const ev = events.find(e => e.kind === 'linear_github_pr_linked') as LinearGithubPrLinkedEvent | undefined
    expect(ev).toBeDefined()
    expect(ev?.pr_repo).toBe('GoCarrot/Carrot')
    expect(ev?.pr_number).toBe(2000)
    expect(ev?.pr_url).toBe('https://github.com/GoCarrot/Carrot/pull/2000')
  })

  it('does NOT re-fire on next tick (attachment id stays in seen set)', () => {
    const prev = baseSnap({ seen_github_attachment_ids: ['a1'] })
    const cur = baseSnap({ seen_github_attachment_ids: ['a1'] })
    const events = diffLinearIssue(prev, cur, {
      comments: [],
      githubAttachments: [{ id: 'a1', pr_repo: 'X/Y', pr_number: 1, pr_url: 'https://github.com/X/Y/pull/1' }],
    })
    expect(events.find(e => e.kind === 'linear_github_pr_linked')).toBeUndefined()
  })
})

// ---- seedLinearIssue -----------------------------------------------------

describe('seedLinearIssue', () => {
  it('emits added_to_watch only — backlog dump is built separately', () => {
    const events = seedLinearIssue(baseSnap({ seen_comment_ids: ['c1', 'c2', 'c3'] }))
    expect(events.map(e => e.kind)).toEqual(['linear_issue_added_to_watch'])
  })
})

// ---- backlogLinearIssueEvents ---------------------------------------------

describe('backlogLinearIssueEvents', () => {
  it('emits comment events in creation order, not array or id order', () => {
    // Newest first, as Linear sends them, with ids that sort opposite to
    // creation order.
    const comments: RawLinearComment[] = [
      { id: 'a-uuid', body: 'newest', createdAt: '2026-01-02T00:00:00.000Z', user: { name: 'bob' }, parent: null },
      { id: 'z-uuid', body: 'oldest', createdAt: '2026-01-01T00:00:00.000Z', user: { name: 'alice' }, parent: null },
    ]
    const { events } = backlogLinearIssueEvents(baseSnap(), comments)
    const bodies = events.map(e => (e as LinearCommentEvent).body)
    expect(bodies).toEqual(['oldest', 'newest'])
  })

  it('emits thread replies as linear_thread_reply with parent context', () => {
    const comments: RawLinearComment[] = [
      { id: 'c1', body: 'parent', createdAt: '2026-01-01T00:00:00.000Z', user: { name: 'bob' }, parent: null },
      { id: 'c2', body: 'reply', createdAt: '2026-01-01T00:00:00.000Z', user: { name: 'alice' }, parent: { id: 'c1' } },
    ]
    const { events } = backlogLinearIssueEvents(baseSnap(), comments)
    const reply = events.find(e => e.kind === 'linear_thread_reply') as LinearThreadReplyEvent | undefined
    expect(reply).toBeDefined()
    expect(reply?.author).toBe('alice')
    expect(reply?.parent_author).toBe('bob')
    expect(reply?.comment_url).toMatch(/#comment-c2$/)
  })

  it('caps at BACKLOG_COMMENT_CAP, keeping the most recent K', () => {
    const comments: RawLinearComment[] = Array.from({ length: 25 }, (_, i) => ({
      id: `c${i}`,
      body: `comment ${i}`,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
      user: null,
      parent: null,
    })).reverse()
    const { events, total, posted } = backlogLinearIssueEvents(baseSnap(), comments, 20)
    expect(total).toBe(25)
    expect(posted).toBe(20)
    const bodies = events.map(e => (e as LinearCommentEvent).body)
    expect(bodies).toEqual(Array.from({ length: 20 }, (_, i) => `comment ${i + 5}`))
  })

  it('returns empty when there are no comments', () => {
    const { events, total, posted } = backlogLinearIssueEvents(baseSnap(), [])
    expect(events).toEqual([])
    expect(total).toBe(0)
    expect(posted).toBe(0)
  })
})
