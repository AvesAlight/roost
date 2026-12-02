import { describe, it, expect } from 'bun:test'
import { LinearPrChannelLinks } from '../pr-links.js'
import type { AttachmentQuery } from '../linear-link.js'

const pr = (repo: string, n: number) => ({ id: `att-${repo}-${n}`, sourceType: 'github', url: `https://github.com/${repo}/pull/${n}` })

function query(nodes: Record<string, Array<{ identifier: string; prs: Array<[string, number]> }>>): { fn: AttachmentQuery; calls: number } {
  const out = { calls: 0, fn: (async () => ({ nodes: [], hasNextPage: false })) as AttachmentQuery }
  out.fn = async team => {
    out.calls++
    return {
      nodes: (nodes[team] ?? []).map(i => ({ identifier: i.identifier, attachments: { nodes: i.prs.map(([r, n]) => pr(r, n)) } })),
      hasNextPage: false,
    }
  }
  return out
}

const config = (watched: unknown[]) => ({ project: 'p', plugins: { 'linear-issues': { watched } } })

describe('LinearPrChannelLinks', () => {
  it('skips the query entirely when nothing is watched', async () => {
    const q = query({})
    const forPr = await new LinearPrChannelLinks(q.fn).resolve(config([]), () => {})
    expect(forPr('o/r', 1)).toEqual([])
    expect(q.calls).toBe(0)
  })

  it('routes a linked PR to the watch entry declared channels, else the per-issue channel', async () => {
    const q = query({ C: [{ identifier: 'C-1', prs: [['O/R', 5]] }, { identifier: 'C-2', prs: [['o/r', 5]] }] })
    const links = new LinearPrChannelLinks(q.fn)
    const forPr = await links.resolve(config([{ identifier: 'C-1', channels: ['#mine'] }, { identifier: 'C-2' }]), () => {})
    expect(forPr('o/r', 5)).toEqual(['#mine', '#p-issue-c-2'])
    expect(forPr('o/r', 6)).toEqual([])
  })

  it('lets a query failure throw to the caller', async () => {
    const links = new LinearPrChannelLinks(async () => { throw new Error('boom') })
    await expect(links.resolve(config([{ identifier: 'C-1' }]), () => {})).rejects.toThrow('boom')
  })

  it('watchChannels is config-only and yields [] on a bad project', () => {
    const links = new LinearPrChannelLinks(query({}).fn)
    expect(links.watchChannels(config([{ identifier: 'C-1' }, { identifier: 'C-2', channels: ['#x'] }]))).toEqual(['#p-issue-c-1', '#x'])
    expect(links.watchChannels({ plugins: { 'linear-issues': { watched: [{ identifier: 'C-1' }] } } })).toEqual([])
  })
})
