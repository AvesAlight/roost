// Linear's side of PR cross-linking: a PR attached to a watched Linear issue
// routes to that issue's channels. Provided under PR_CHANNEL_LINKS so the
// github-prs plugin can route without importing anything Linear.
import {
  defaultProject,
  linearIssueChannel,
  type PluginConfig,
  type PluginLogger,
  type PrChannelLinks,
} from '../../plugin-api.js'
import { LinearClient } from './linear-api.js'
import { LinearAttachmentResolver, makeBatchedAttachmentQuery, prKey, type AttachmentQuery } from './linear-link.js'

interface LinearIssuesSliceShape {
  watched?: Array<{ identifier?: unknown; channels?: unknown }>
}

// Identifier → the channels `config.plugins['linear-issues'].watched` routes
// that issue to: its declared channels, or its per-issue channel when it
// declares none. A PR cross-linked to the issue routes to the same place.
// Defensive against operator hand-edits via the `typeof` filters.
export function linearWatchChannels(config: PluginConfig, project: string): Map<string, string[]> {
  const slice = config.plugins?.['linear-issues'] as LinearIssuesSliceShape | undefined
  const out = new Map<string, Set<string>>()
  for (const e of slice?.watched ?? []) {
    if (typeof e?.identifier !== 'string') continue
    const declared = Array.isArray(e.channels) ? e.channels.filter((c): c is string => typeof c === 'string') : []
    const chans = out.get(e.identifier) ?? new Set<string>()
    for (const c of declared.length ? declared : [linearIssueChannel(project, e.identifier)]) chans.add(c)
    out.set(e.identifier, chans)
  }
  return new Map([...out].map(([ident, chans]) => [ident, [...chans]]))
}

export class LinearPrChannelLinks implements PrChannelLinks {
  // Lazy: the env-built client reads LINEAR_API_KEY, so it's only built once a
  // non-empty watch set is seen. A dispatcher with no Linear watches never
  // touches Linear. Tests pass a query to skip the client.
  private resolver: LinearAttachmentResolver | null = null

  constructor(private readonly query?: AttachmentQuery) {}

  // Boot-time: a misconfigured project yields [] here. linear-issues' own
  // desiredChannels throws on the same misconfig with the clearer message.
  watchChannels(config: PluginConfig): string[] {
    let project: string
    try { project = defaultProject(config) } catch { return [] }
    return [...new Set([...linearWatchChannels(config, project).values()].flat())]
  }

  async resolve(config: PluginConfig, log: PluginLogger): Promise<(repo: string, number: number) => string[]> {
    const project = defaultProject(config)
    const watches = linearWatchChannels(config, project)
    // Empty-watched is the load-bearing fast path: no client, no API call.
    if (!watches.size) return () => []
    this.resolver ??= new LinearAttachmentResolver(
      this.query ?? makeBatchedAttachmentQuery(LinearClient.fromEnv(log)),
      log,
    )
    const links = await this.resolver.resolve([...watches.keys()])
    // Linear can spell an identifier differently than the watch config; an
    // unmatched one keeps the per-issue channel.
    return (repo, number) =>
      (links.get(prKey(repo, number)) ?? []).flatMap(ident => watches.get(ident) ?? [linearIssueChannel(project, ident)])
  }
}
