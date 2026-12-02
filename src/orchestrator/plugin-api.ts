// Public surface for every plugin, bundled or external — reach here via the `roost/plugin`
// exports map: extend, register, type, plus the shared grammar, watch-list and
// bookkeeping helpers (failure notes, seen ids, post cap, runner) the built-ins
// or external plugins would otherwise copy. Adding to this is a deliberate API
// change. See docs/PLUGINS.md.
export {
  BasePlugin,
  defaultPluginLogger,
  registerPlugin,
  type ParseResult,
  type Plugin,
  type PluginConfig,
  type PluginFactory,
  type PluginLogger,
  type PluginTickResult,
  type PluginMessage,
} from './plugin.js'

export type { Command } from './dispatcher-dm-handler.js'

export {
  tryClaimWatch,
  tryClaimPerN,
  tryClaimPerRepo,
  type ClaimWatchOptions,
  type PerNCommand,
  type PerRepoCommand,
  type SpecMatch,
  type Verb,
  type WatchCommand,
} from './plugins/grammar.js'

export { addChannelsToEntry, applyUnwatchEntry, shortSha, trackedRefusal } from './plugins/_shared.js'

export {
  capPosts,
  mergeSeen,
  noteFailure,
  noteRecovery,
  runWithTimeout,
  type RunResult,
  type Runner,
  type Say,
} from './plugins/_helpers.js'

export {
  CooldownGate,
  observeRateLimitFromInfo,
  WARN_COOLDOWN_MS,
  type RateLimitInfo,
  type RateLimitStatics,
} from './plugins/_rate-limit.js'

export {
  channelSlug,
  defaultProject,
  isMultiRepo,
  issueChannel,
  linearIssueChannel,
  resolveProjectChannel,
} from './naming.js'

export { lookup, provide, PR_CHANNEL_LINKS, type PrChannelLinks } from './plugin-links.js'
