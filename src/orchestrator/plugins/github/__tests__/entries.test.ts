import { describe, it, expect } from 'bun:test'
import { assertEntryRepoMode, resolveRepoEntry } from '../entries.js'

describe('assertEntryRepoMode', () => {
  it('accepts a single-repo entry whose repo is omitted', () => {
    expect(() => assertEntryRepoMode('plug', '#1', undefined, 'org/main')).not.toThrow()
  })

  it('accepts a single-repo entry whose repo matches', () => {
    expect(() => assertEntryRepoMode('plug', '#1', 'org/main', 'org/main')).not.toThrow()
  })

  it('rejects a single-repo entry whose repo diverges', () => {
    expect(() => assertEntryRepoMode('plug', '#1', 'org/other', 'org/main'))
      .toThrow(/single-repo mode.*plug #1 pins repo=org\/other/)
  })

  it('accepts a multi-repo entry that carries its own repo', () => {
    expect(() => assertEntryRepoMode('plug', '#1', 'org/a', undefined)).not.toThrow()
  })

  it('rejects a multi-repo entry that is missing its repo', () => {
    expect(() => assertEntryRepoMode('plug', '#1', undefined, undefined))
      .toThrow(/multi-repo mode.*plug #1 is missing one/)
  })
})

describe('resolveRepoEntry', () => {
  it('returns repo, number, and channels (defaulting channels to [])', () => {
    expect(resolveRepoEntry({ number: 5 }, 'org/repo')).toEqual({ repo: 'org/repo', number: 5, channels: [] })
  })

  it('honors entry-specific repo override', () => {
    expect(resolveRepoEntry({ repo: 'other/repo', number: 5 }, 'org/repo')).toEqual({ repo: 'other/repo', number: 5, channels: [] })
  })

  it('passes channels through', () => {
    expect(resolveRepoEntry({ number: 5, channels: ['#a', '#b'] }, 'org/repo')).toEqual({ repo: 'org/repo', number: 5, channels: ['#a', '#b'] })
  })

  it('throws when no repo available', () => {
    expect(() => resolveRepoEntry({ number: 5 })).toThrow(/missing repo/)
  })
})
