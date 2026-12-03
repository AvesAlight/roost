// Every bundled plugin directory must run when a project copies it and loads
// it through plugin_paths, with only its import paths changed. A file that
// reaches into roost internals breaks the copy.
import { afterAll, describe, expect, it } from 'bun:test'
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import '../registry.js'
import { loadExternalPlugins } from '../load-external-plugins.js'
import {
  getPluginFactory,
  markRegisteredAsBundled,
  registerPlugin,
  registeredPlugins,
  unregisterPlugin,
  type PluginFactory,
} from '../plugin.js'
import { lookup, PR_CHANNEL_LINKS, provide } from '../plugin-links.js'

const PLUGINS_DIR = join(import.meta.dir, '..', 'plugins')
const work = mkdtempSync(join(tmpdir(), 'roost-bundled-copy-'))
// linear-new-issues builds its Linear client at construction, which needs a key.
const savedKey = process.env.LINEAR_API_KEY
process.env.LINEAR_API_KEY ??= 'test-key'
afterAll(() => {
  rmSync(work, { recursive: true, force: true })
  if (savedKey === undefined) delete process.env.LINEAR_API_KEY
})

const bundledDirs = readdirSync(PLUGINS_DIR).filter(d => !d.startsWith('_') && statSync(join(PLUGINS_DIR, d)).isDirectory())

// The copy a project would make: the directory minus its tests, with the
// public-surface import pointed at the `roost/plugin` specifier.
function copyAsProject(dir: string, as: string = dir): string {
  const dest = join(work, as)
  cpSync(join(PLUGINS_DIR, dir), dest, { recursive: true, filter: src => !src.includes('__tests__') })
  for (const f of readdirSync(dest).filter(f => f.endsWith('.ts'))) {
    const path = join(dest, f)
    writeFileSync(path, readFileSync(path, 'utf8').replaceAll("'../../plugin-api.js'", "'roost/plugin'"))
  }
  return dest
}

function namesRegisteredBy(indexSrc: string): string[] {
  return [...indexSrc.matchAll(/registerPlugin\('([^']+)'/g)].map(m => m[1])
}

describe('bundled plugins copied into a project', () => {
  it('finds the bundled plugin directories', () => {
    expect(bundledDirs).toEqual(expect.arrayContaining(['circleci', 'github', 'linear']))
  })

  for (const dir of bundledDirs) {
    it(`${dir}/ runs via plugin_paths with only its import paths changed`, async () => {
      const dest = copyAsProject(dir)
      for (const f of readdirSync(dest).filter(f => f.endsWith('.ts'))) {
        expect({ file: f, outside: readFileSync(join(dest, f), 'utf8').match(/from '\.\.\/[^']*'/g) }).toEqual({ file: f, outside: null })
      }
      const names = namesRegisteredBy(readFileSync(join(dest, 'index.ts'), 'utf8'))
      expect(names.length).toBeGreaterThan(0)

      const bundled = new Map(names.map(n => [n, getPluginFactory(n)!]))
      const descriptions = new Map(registeredPlugins().map(p => [p.name, p.description]))
      const bundledLinks = lookup(PR_CHANNEL_LINKS)
      try {
        await loadExternalPlugins(work, [join(dest, 'index.ts')])
        for (const n of names) {
          const factory = getPluginFactory(n)!
          expect(factory).not.toBe(bundled.get(n))
          const plugin = factory('#p-leads', () => {})
          expect(plugin.name).toBe(n)
          expect(Array.isArray(plugin.desiredChannels({ project: 'p', repo: 'o/r', plugins: {} }))).toBe(true)
        }
      } finally {
        restore(bundled as Map<string, PluginFactory>, descriptions)
        if (bundledLinks) provide(PR_CHANNEL_LINKS, bundledLinks)
      }
    })
  }

  it('a second plugin_paths registration of the same name still throws', async () => {
    // Fresh copies: the per-dir test above already imported circleci/, and
    // the module cache wouldn't run it again.
    const dest = copyAsProject('circleci', 'circleci-first')
    const second = copyAsProject('circleci', 'circleci-second')
    const bundled = new Map([['circleci', getPluginFactory('circleci')!]])
    const descriptions = new Map(registeredPlugins().map(p => [p.name, p.description]))
    try {
      await loadExternalPlugins(work, [join(dest, 'index.ts')])
      await expect(loadExternalPlugins(work, [join(second, 'index.ts')])).rejects.toThrow('plugin already registered: circleci')
    } finally {
      restore(bundled, descriptions)
    }
  })
})

function restore(bundled: Map<string, PluginFactory>, descriptions: Map<string, string | undefined>): void {
  for (const [n, f] of bundled) {
    unregisterPlugin(n)
    registerPlugin(n, f, descriptions.get(n))
  }
  markRegisteredAsBundled()
}
