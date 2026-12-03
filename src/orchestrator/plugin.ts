// Plugin seam. A plugin owns symmetric slices of `state.plugins[name]` and
// `config.plugins[name]`, declares the IRC channels it wants joined, and per
// tick returns pre-routed, pre-formatted events.
import type { Command } from './dispatcher-dm-handler.js'
import type { OrchestratorConfig } from './config.js'

// The config view plugins see. OrchestratorConfig extends it, so the
// dispatcher passes its full config wherever a plugin takes this.
export interface PluginConfig {
  // See src/orchestrator/naming.ts for shape + fallback rules.
  project?: string
  repo?: string
  irc?: {
    project_channel?: string
  }
  // GitHub logins of the agents, so plugins can tell agent activity from human.
  agent_logins?: string[]
  plugins?: Record<string, unknown>
}

// A uniform IRC message: fully rendered text plus the channel set it's
// destined for. Plugins emit these per tick; the dispatcher batches same-
// channel texts into one message per channel per tick so a receiving agent
// sees everything destined for that channel before replying to any of it.
// Rendering lives upstream in the plugin; the dispatcher only groups by
// channel and posts. An empty `channels` array has nowhere to go and is
// silently dropped; an empty `text` is skipped so no blank-line post goes
// out.
export interface PluginMessage {
  channels: string[]
  text: string
}

export interface PluginTickResult {
  state: unknown
  messages: PluginMessage[]
  // Channels the plugin wants joined post-tick, including dynamic ones only
  // learnable after scraping (PR linked-issues). Excludes the project channel
  // — orchestrator unions that in. Boot path uses desiredChannels(config).
  channels: string[]
}

// Result of a plugin's `parseCommand`. The cmd payload is plugin-owned and
// opaque to the dispatcher — it's threaded back to the same plugin's
// `handleCommand` unchanged. Parameterized so helpers (`tryClaimPerN`,
// `tryClaimPerRepo`) can advertise their concrete shape; the dispatcher
// surface stays `ParseResult<unknown>` because cmd payloads vary per plugin.
export type ParseResult<T = unknown> =
  | { kind: 'ok'; cmd: T }
  | { kind: 'error'; message: string }

export interface Plugin {
  readonly name: string
  // Config-only channel view at boot, before first tick. Excludes the project
  // channel — orchestrator unions that in.
  desiredChannels(config: PluginConfig): string[]
  // Per tick: next state slice, messages, and the live channel set
  // (post-scrape, including dynamic discoveries). `prevState === null` signals seed.
  runTick(config: PluginConfig, prevState: unknown): Promise<PluginTickResult>
  // Try to claim a single watch/unwatch DM line. The dispatcher iterates
  // plugins in `grammarPriority` order (higher first; ties → `config.plugins`
  // Object.keys order) and takes the first non-null result:
  //   - `null`        — not my shape; try the next plugin.
  //   - `{kind:'ok'}` — claimed cleanly; cmd is threaded back to this plugin's
  //                     handleCommand on a `{kind:'plugin'}` Command.
  //   - `{kind:'error'}` — claimed-but-malformed; the dispatcher surfaces the
  //                     message and aborts iteration. NO other plugin gets a
  //                     second crack at the same line. The plugin's own parser
  //                     is the authority on its shape: silently re-routing a
  //                     malformed claim would let a typo land in a different
  //                     plugin's slice.
  // `help` and `watch list` are parsed centrally and broadcast to every
  // plugin's handleCommand — parseCommand is only consulted for the rest.
  parseCommand?(line: string): ParseResult | null
  // Static grammar-priority hint. Operator override via
  // `config.plugin_priorities[name]` replaces this value outright (no max/sum).
  // Default 0.
  readonly grammarPriority?: number
  // Optional DM handler. `merged` is the live view; `local` is the gitignored
  // overlay the plugin mutates (config.json is read-only from the dispatcher).
  // Returns the reply when handled, null when not ours. MUST NOT throw —
  // deterministic failures come back as `"error: ..."`. `list`/`help` broadcast
  // to every plugin; replies join with `\n\n`. Plugin-claimed commands arrive
  // as `{kind:'plugin', plugin:this.name, cmd:<your parsed shape>}`.
  handleCommand?(merged: PluginConfig, local: PluginConfig, cmd: Command): string | null | Promise<string | null>
  // Optional repo-mode check for plugins that own a `watched`/`repo` shape.
  // Throws on violation. Called after every config load.
  //
  // Tracked-only: local-overlay entries (DM-driven) bypass this check because
  // the DM parser validates OWNER/REPO shape at write time, leaving the
  // overlay parser-clean by construction. Single source of truth for the
  // tracked-vs-overlay distinction lives here — call sites cite this JSDoc.
  assertRepoMode?(base: PluginConfig): void
}

export abstract class BasePlugin implements Plugin {
  abstract readonly name: string
  constructor(protected readonly defaultChannel: string) {}
  abstract desiredChannels(config: PluginConfig): string[]
  abstract runTick(config: PluginConfig, prevState: unknown): Promise<PluginTickResult>
  handleCommand?(merged: PluginConfig, local: PluginConfig, cmd: Command): string | null | Promise<string | null>

  // Declared channels replace the auto-detected ones. Without declared
  // channels use the auto-detected set; fall back to the default channel if
  // both are empty (defensive for any entity-less event).
  protected resolveChannels(autoDetected: string[], entryChannels: string[]): string[] {
    const chosen = Array.from(new Set(entryChannels.length ? entryChannels : autoDetected))
    return chosen.length ? chosen : [this.defaultChannel]
  }

  // This plugin's config slice from `config.plugins[name]` — shape is plugin-private.
  protected pluginConfig<T>(config: PluginConfig): T | undefined {
    return config.plugins?.[this.name] as T | undefined
  }

  // Read-or-create the typed slice under `local.plugins[name]`. The one
  // mutation seam shared by every watch-list plugin.
  protected localSlice<T extends object>(local: PluginConfig): T {
    local.plugins ??= {}
    const existing = local.plugins[this.name]
    if (existing && typeof existing === 'object') return existing as T
    const fresh = {} as T
    local.plugins[this.name] = fresh
    return fresh
  }
}

// ---- Registry --------------------------------------------------------------
// Plugin modules register a factory keyed on the slice name. orchestrator.ts
// iterates `config.plugins` and instantiates via `getPluginFactory`. Built-ins
// register via side-effect import of `registry.ts`; external ones via
// plugin_paths.

export type PluginLogger = (msg: string) => void

// Stderr fallback for direct-construction test paths. Real dispatcher modes
// supply their own sink via the plugin factory.
export const defaultPluginLogger: PluginLogger = (msg) => { process.stderr.write(msg) }

export type PluginFactory = (defaultChannel: string, log: PluginLogger) => Plugin

interface RegistryEntry { factory: PluginFactory; description?: string; bundled?: boolean }
const REGISTRY = new Map<string, RegistryEntry>()
let registrations = 0

// A duplicate name throws, since a silent overwrite would shadow another
// plugin's state slice (registry key === state.plugins[name] key). One
// exception: a plugin registered after the bundled set replaces a bundled
// plugin of the same name, so a project's copy of a bundled plugin runs under
// the same name, config key and state slice. That replacement is logged.
export function registerPlugin(name: string, factory: PluginFactory, description?: string): void {
  const existing = REGISTRY.get(name)
  if (existing && !existing.bundled) {
    throw new Error(`plugin already registered: ${name}`)
  }
  if (existing) defaultPluginLogger(`[plugins] ${name}: replacing the bundled plugin with the one from plugin_paths\n`)
  REGISTRY.set(name, { factory, description })
  registrations++
}

// Counts every registerPlugin call, replacements included, so a loader can
// tell a module registered something even when it only replaced.
export function registrationCount(): number {
  return registrations
}

// Called once by registry.ts after the bundled plugins register.
export function markRegisteredAsBundled(): void {
  for (const entry of REGISTRY.values()) entry.bundled = true
}

// Test-only escape hatch — not exported from `plugin-api.ts`.
export function unregisterPlugin(name: string): boolean {
  return REGISTRY.delete(name)
}

export function getPluginFactory(name: string): PluginFactory | undefined {
  return REGISTRY.get(name)?.factory
}

export function registeredPluginNames(): string[] {
  return [...REGISTRY.keys()]
}

export function registeredPlugins(): Array<{ name: string; description?: string }> {
  return [...REGISTRY.entries()].map(([name, entry]) => ({ name, description: entry.description }))
}

// Dispatch each plugin's `assertRepoMode` if implemented. Called by every
// config-load site so an operator hand-edit is caught on the next tick / DM.
export function assertRepoModeAll(plugins: Plugin[], base: OrchestratorConfig): void {
  for (const p of plugins) p.assertRepoMode?.(base)
}

// Effective grammar priority for a plugin: operator override > static hint > 0.
// Operator override (`config.plugin_priorities[name]`) replaces the static value
// outright — no max/sum. Used by both the tie-warning check and the DM parser
// so they agree on ordering.
export function priorityOf(plugin: Plugin, config: OrchestratorConfig): number {
  if (!plugin) throw new Error('priorityOf: plugin is required')
  return config.plugin_priorities?.[plugin.name] ?? plugin.grammarPriority ?? 0
}
