import { describe, it, expect } from 'bun:test'
import { tryClaimPerLinearId, tryClaimPerLinearTeam } from '../grammar.js'

// ---- tryClaimPerLinearId --------------------------------------------------

describe('tryClaimPerLinearId', () => {
  it('claims `watch linear C-758`', () => {
    expect(tryClaimPerLinearId('watch linear C-758')).toEqual({
      kind: 'ok', cmd: { verb: 'watch', identifier: 'C-758', channels: [] },
    })
  })

  it('claims `unwatch linear C-758`', () => {
    expect(tryClaimPerLinearId('unwatch linear C-758')).toEqual({
      kind: 'ok', cmd: { verb: 'unwatch', identifier: 'C-758', channels: [] },
    })
  })

  it('claims with channels', () => {
    expect(tryClaimPerLinearId('watch linear C-758 #foo #bar')).toEqual({
      kind: 'ok', cmd: { verb: 'watch', identifier: 'C-758', channels: ['#foo', '#bar'] },
    })
  })

  it('accepts multi-letter team keys', () => {
    expect(tryClaimPerLinearId('watch linear ENG-1234')).toEqual({
      kind: 'ok', cmd: { verb: 'watch', identifier: 'ENG-1234', channels: [] },
    })
  })

  it('lowercases the `linear` target token', () => {
    expect(tryClaimPerLinearId('watch LINEAR C-758')).toEqual({
      kind: 'ok', cmd: { verb: 'watch', identifier: 'C-758', channels: [] },
    })
  })

  it('defers on non-linear targets and bare verbs', () => {
    expect(tryClaimPerLinearId('watch 5')).toBeNull()
    expect(tryClaimPerLinearId('watch pr 10')).toBeNull()
    expect(tryClaimPerLinearId('watch org/r')).toBeNull()
  })

  it('defers on non-watch/unwatch lines', () => {
    expect(tryClaimPerLinearId('help')).toBeNull()
    expect(tryClaimPerLinearId('list')).toBeNull()
  })

  it('errors with fixit on lowercase identifier (AC: `watch linear c-758`)', () => {
    const r = tryClaimPerLinearId('watch linear c-758')
    expect(r?.kind).toBe('error')
    expect((r as { kind: 'error'; message: string }).message).toMatch(/must be uppercase/)
    expect((r as { kind: 'error'; message: string }).message).toMatch(/C-758/)
  })

  it('errors on malformed identifier', () => {
    const r = tryClaimPerLinearId('watch linear 758')
    expect(r?.kind).toBe('error')
    expect((r as { kind: 'error'; message: string }).message).toMatch(/not a Linear identifier/)
  })

  it('errors on missing identifier', () => {
    const r = tryClaimPerLinearId('watch linear')
    expect(r?.kind).toBe('error')
    expect((r as { kind: 'error'; message: string }).message).toMatch(/requires an identifier/)
  })

  it('rejects unwatch with channel args', () => {
    expect(tryClaimPerLinearId('unwatch linear C-758 #x')).toEqual({
      kind: 'error', message: 'unwatch takes no channel arguments',
    })
  })

  it('rejects malformed channels', () => {
    const r = tryClaimPerLinearId('watch linear C-758 notachannel')
    expect(r?.kind).toBe('error')
    expect((r as { kind: 'error'; message: string }).message).toMatch(/channels must match/)
  })
})

// ---- tryClaimPerLinearTeam ------------------------------------------------

describe('tryClaimPerLinearTeam — target=linear-team', () => {
  it('claims `watch linear-team C`', () => {
    expect(tryClaimPerLinearTeam('linear-team', 'watch linear-team C')).toEqual({
      kind: 'ok', cmd: { verb: 'watch', team: 'C', project: null, channels: [] },
    })
  })

  it('claims multi-letter team key', () => {
    expect(tryClaimPerLinearTeam('linear-team', 'watch linear-team MAR')).toEqual({
      kind: 'ok', cmd: { verb: 'watch', team: 'MAR', project: null, channels: [] },
    })
  })

  it('claims with channels', () => {
    expect(tryClaimPerLinearTeam('linear-team', 'watch linear-team C #triage #leads')).toEqual({
      kind: 'ok', cmd: { verb: 'watch', team: 'C', project: null, channels: ['#triage', '#leads'] },
    })
  })

  it('claims `unwatch linear-team C`', () => {
    expect(tryClaimPerLinearTeam('linear-team', 'unwatch linear-team C')).toEqual({
      kind: 'ok', cmd: { verb: 'unwatch', team: 'C', project: null, channels: [] },
    })
  })

  it('claims a quoted project filter', () => {
    expect(tryClaimPerLinearTeam('linear-team', 'watch linear-team C project:"SDK 4.3.14"')).toEqual({
      kind: 'ok', cmd: { verb: 'watch', team: 'C', project: 'SDK 4.3.14', channels: [] },
    })
  })

  it('claims a quoted project filter alongside channels, in either order', () => {
    expect(tryClaimPerLinearTeam('linear-team', 'watch linear-team C project:"SDK 4.3.14" #triage')).toEqual({
      kind: 'ok', cmd: { verb: 'watch', team: 'C', project: 'SDK 4.3.14', channels: ['#triage'] },
    })
  })

  it('claims `unwatch linear-team C project:"X"` — targets the scoped entry specifically', () => {
    expect(tryClaimPerLinearTeam('linear-team', 'unwatch linear-team C project:"X"')).toEqual({
      kind: 'ok', cmd: { verb: 'unwatch', team: 'C', project: 'X', channels: [] },
    })
  })

  it('errors with a fixit on an unquoted project filter', () => {
    const r = tryClaimPerLinearTeam('linear-team', 'watch linear-team C project:SDK')
    expect(r?.kind).toBe('error')
    expect((r as { kind: 'error'; message: string }).message).toMatch(/must be quoted/)
    expect((r as { kind: 'error'; message: string }).message).toContain('project:"<NAME>"')
  })

  it('errors on an unquoted project filter containing a space, without echoing a truncated guess', () => {
    const r = tryClaimPerLinearTeam('linear-team', 'watch linear-team C project:SDK 4.3.14')
    expect(r?.kind).toBe('error')
    expect((r as { kind: 'error'; message: string }).message).toMatch(/must be quoted/)
    expect((r as { kind: 'error'; message: string }).message).not.toContain('4.3.14')
  })

  it('errors on an empty quoted project filter', () => {
    const r = tryClaimPerLinearTeam('linear-team', 'watch linear-team C project:""')
    expect(r?.kind).toBe('error')
    expect((r as { kind: 'error'; message: string }).message).toMatch(/must not be empty/)
  })

  it('errors on lowercase team key', () => {
    const r = tryClaimPerLinearTeam('linear-team', 'watch linear-team c')
    expect(r?.kind).toBe('error')
    expect((r as { kind: 'error'; message: string }).message).toContain('"c"')
    expect((r as { kind: 'error'; message: string }).message).toContain('uppercase')
  })

  it('errors on mixed-case team key', () => {
    const r = tryClaimPerLinearTeam('linear-team', 'watch linear-team Car')
    expect(r?.kind).toBe('error')
  })

  it('errors on missing team after target', () => {
    const r = tryClaimPerLinearTeam('linear-team', 'watch linear-team')
    expect(r?.kind).toBe('error')
    expect((r as { kind: 'error'; message: string }).message).toContain('team key')
  })

  it('errors on unwatch with trailing channel', () => {
    const r = tryClaimPerLinearTeam('linear-team', 'unwatch linear-team C #foo')
    expect(r?.kind).toBe('error')
    expect((r as { kind: 'error'; message: string }).message).toContain('no channel arguments')
  })

  it('errors on malformed channel', () => {
    const r = tryClaimPerLinearTeam('linear-team', 'watch linear-team C notachannel')
    expect(r?.kind).toBe('error')
    expect((r as { kind: 'error'; message: string }).message).toContain('channels must match')
  })

  it('defers when target keyword is absent', () => {
    expect(tryClaimPerLinearTeam('linear-team', 'watch C')).toBeNull()
    expect(tryClaimPerLinearTeam('linear-team', 'watch new-issues org/repo')).toBeNull()
  })

  it('defers on non-watch/unwatch verbs', () => {
    expect(tryClaimPerLinearTeam('linear-team', 'help linear-team C')).toBeNull()
  })
})
