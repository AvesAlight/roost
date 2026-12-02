// Plugin-to-plugin seam. A plugin that knows which channels a GitHub PR
// belongs on (Linear issues attached to it, say) provides a PrChannelLinks; a
// plugin that routes PR events looks it up by name. Neither imports the other,
// so each stays a self-contained directory on the public API.
import type { PluginConfig, PluginLogger } from './plugin.js'

export const PR_CHANNEL_LINKS = 'pr-channel-links' as const

export interface PrChannelLinks {
  // Config-only: every channel a linked PR could route to. Read at boot, so it
  // must not throw on a misconfigured project; return [] instead.
  watchChannels(config: PluginConfig): string[]
  // Once per tick. Resolves which PRs are linked right now and returns a
  // lookup from a PR to its channels ([] when unlinked). Throws when the
  // lookup can't be built; the caller decides how to degrade.
  resolve(config: PluginConfig, log: PluginLogger): Promise<(repo: string, number: number) => string[]>
}

interface Provided {
  [PR_CHANNEL_LINKS]: PrChannelLinks
}

const PROVIDED = new Map<string, unknown>()

// Last provider wins, so a project's copy of a plugin can stand in for the
// bundled one.
export function provide<K extends keyof Provided>(name: K, value: Provided[K]): void {
  PROVIDED.set(name, value)
}

export function lookup<K extends keyof Provided>(name: K): Provided[K] | undefined {
  return PROVIDED.get(name) as Provided[K] | undefined
}

// Test-only escape hatch — not exported from `plugin-api.ts`.
export function unprovide(name: keyof Provided): void {
  PROVIDED.delete(name)
}
