# Writing a roost plugin

A plugin polls a source on each dispatcher tick and returns IRC events. It owns a config slice at `config.plugins[name]` and a state slice at `state.plugins[name]`. The same name keys both.

There is one contract. The bundled plugins (`github-prs`, `github-issues`, `github-new-issues`, `github-new-prs`, `github-commits`, `circleci`, `linear-issues`, `linear-new-issues`) are written exactly like an external one: each imports only `roost/plugin` and its own directory, and registers from its directory's `index.ts`. External plugins load via `plugin_paths` in your dispatcher config.

## The seam

Import from `roost/plugin`. Deep imports into `src/orchestrator/...` are not supported and may change.

```ts
import {
  BasePlugin,
  registerPlugin,
  type Plugin,
  type PluginConfig,
  type PluginTickResult,
  type PluginMessage,
  type PluginFactory,
  type PluginLogger,
  type Command,
} from 'roost/plugin'
```

`PluginConfig` is `{ project?, repo?, irc?: { project_channel? }, agent_logins?, plugins? }`. The dispatcher passes the full config at runtime. Type your method parameters as `PluginConfig` and read your slice via `BasePlugin.pluginConfig<T>(config)`. Put everything else you need in your slice.

Shared helpers, so you don't copy the built-ins' internals:

| Export | Use |
|---|---|
| `tryClaimWatch`, `tryClaimPerN`, `tryClaimPerRepo` | DM grammar. See "DM grammar" below. |
| `addChannelsToEntry(entry, channels, label)` | Watch reply when the entry already exists locally: unions channels in. |
| `applyUnwatchEntry(merged, local, match, label)` | Unwatch reply: removes a local entry, refuses a tracked one. |
| `trackedRefusal(label, action)` | Reply when a DM tries to change an entry in tracked `config.json`. |
| `CooldownGate` | One warning per window per key. `claim(key, now)` checks and records; `clear(key)` resets. |
| `resolveProjectChannel(config)` | The project channel. Your constructor already gets it as `defaultChannel`, so use this only on config-only paths. |
| `defaultProject`, `isMultiRepo`, `channelSlug`, `issueChannel`, `linearIssueChannel` | Project name and per-issue channel names, matching what the dispatcher and the bundled plugins use. |
| `shortSha(sha)` | Short form of a commit sha for messages. |
| `observeRateLimitFromInfo`, `WARN_COOLDOWN_MS`, `RateLimitInfo`, `RateLimitStatics` | Warn once before an API's rate limit runs out. |
| `provide(name, value)`, `lookup(name)` | Hand another plugin a value without importing it. See "Plugin-to-plugin" below. |
| `noteFailure(prevError, why, say, failText)` | One post per distinct failure. Returns `{ error, messages }`; store `error` in your state slice and pass it back as `prevError` next tick. Survives a dispatcher restart because it lives in your state. |
| `noteRecovery(prevError, say, text)` | One post when a source that was failing reads again. Pair it with `noteFailure`. |
| `mergeSeen(ids, prevSeen, max)` | Newest-first list of handled ids, capped at `max`. |
| `capPosts(items, max, render, moreText, say)` | At most `max` posts for a batch, then one "N more" line. |
| `runWithTimeout(timeoutMs, bin)` | Returns a `Runner`: `(args) => Promise<RunResult>`. Spawns `bin` with no shell and drains both pipes. If the process is killed by a signal, including the timeout kill, it returns `timedOut: true` with empty output. |
| `defaultPluginLogger` | Stderr logger, for constructing a plugin directly in tests. |

`Say` is `(text) => PluginMessage`: close over your channels and pass it to `noteFailure`, `noteRecovery` and `capPosts`.

`noteFailure` and `CooldownGate` both limit repeat warnings. Use `noteFailure` when you want one post per distinct reason, a recovery post, and memory across restarts. Use `CooldownGate` when you want a time window held in memory with no recovery post.

Every bundled plugin under `src/orchestrator/plugins/<dir>/` imports only from this surface, and lint enforces it. `circleci/` is the smallest working example.

## Contract

| Method | Purpose |
|---|---|
| `name` | Slot key for both slices. Must match the string passed to `registerPlugin`. |
| `desiredChannels(config)` | Channels to join at boot. The orchestrator adds the project channel. |
| `runTick(config, prevState)` | Returns `{ state, messages, channels }`. `prevState === null` on a seed tick. `channels` is the post-scrape set. |
| `parseCommand?(line)` | Optional. Claim a single watch/unwatch DM line. See "DM grammar" below. |
| `grammarPriority?` | Optional. Higher = parsed first when two plugins overlap. Default 0. Operator override: `config.plugin_priorities[name]` replaces this outright. |
| `handleCommand?(merged, local, cmd)` | Optional. Receives `list`/`help` broadcasts + any command this plugin's own `parseCommand` claimed. Returns a reply or `null`. Return `"error: ..."` on failure. Don't throw. |

The dispatcher writes each `PluginMessage`'s text to every channel in `message.channels`, batching same-channel texts into one IRC message per channel per tick. Your `runTick` returns fully-rendered text — the dispatcher does no formatting, only grouping.

## DM grammar

The dispatcher knows only three global verbs (`help`, `help plugins`, `watch list`) and an allowlist. Everything else — `watch <N>`, `watch pr 5`, `watch repo org/r@main`, your own `watch deploy …` — is parsed by the plugin that claims the shape. The canonical semantics live on `Plugin.parseCommand` in `src/orchestrator/plugin.ts` (defer with `null`, claim with `{kind:'ok',cmd}`, fail with `{kind:'error',message}`).

`tryClaimWatch(target, line, { missingSpec, matchSpec })` handles the shared parts: the verb, your target keyword, `unwatch` taking no channels, and channel validation. You supply the spec shape. `matchSpec(rest, verb)` gets the tokens after the target and returns `{ spec, consumed }` to claim, `{ error }` to fail, or `null` to defer to another plugin. The command is `{ ...spec, verb, channels }`. The target keyword must be lowercase. A `null` target only claims bare `watch <N>` and `watch <owner>/<repo>`, so a custom spec shape needs a keyword.

```ts
parseCommand(line: string) {
  // Claims `watch deploy <env> [#chan ...]`.
  return tryClaimWatch('deploy', line, {
    missingSpec: verb => `${verb} deploy requires an environment`,
    matchSpec: (rest, verb) => /^[a-z]+$/.test(rest[0])
      ? { spec: { env: rest[0] }, consumed: 1 }
      : { error: `${verb} deploy: "${rest[0]}" is not an environment` },
  })
}
```

Two shipped shapes are built on it:

```ts
import { tryClaimPerN, tryClaimPerRepo } from 'roost/plugin'

class MyPlugin extends BasePlugin {
  readonly name = 'acme-deploy'
  parseCommand(line: string) {
    // Claims `watch deploy <N>` / `unwatch deploy <N>`.
    return tryClaimPerN('deploy', line)
  }
  handleCommand(merged, local, cmd) {
    if (cmd.kind === 'list') return `${this.name}: …`
    if (cmd.kind === 'help') return `${this.name}: …`
    if (cmd.kind === 'plugin' && cmd.plugin === this.name) {
      const c = cmd.cmd as { verb: 'watch'|'unwatch'; number: number; repo: string|null; channels: string[] }
      // …
    }
    return null
  }
}
```

When two plugins want overlapping shapes (e.g. a linear plugin claiming bare `watch <N>` alongside `github-issues`), pick a `grammarPriority` (higher wins) or let the operator set `config.plugin_priorities`. Once a plugin returns `{kind:'error'}`, no other plugin gets a second crack at that line — the producing plugin's parser is the authority on its shape.

### Migration from pre-0.7.0

Plugins that used to receive every `Command` via `handleCommand` (the central parser model) need to add a `parseCommand` to claim what they want. `handleCommand` now only fires for `list`, `help`, and the plugin's own claimed commands. There are no built-in `watch`/`unwatch`/`watch-repo`/`unwatch-repo` Command kinds anymore; the dispatcher wraps claimed payloads as `{kind:'plugin', plugin:<name>, cmd:<your shape>, raw:<original DM line>}`. `raw` is dispatcher-injected for logging — plugin authors don't set it, but test code constructing synthetic `plugin` Commands must include it.

## Register on load

Each `plugin_paths` entry is imported for its side effects. The module must call `registerPlugin(name, factory, description?)` at the top level. If you bury the call in a function or a default export, the module registers nothing and the dispatcher fails at boot with `plugin_paths module registered no plugin: <path>`. The optional `description` string appears in `help plugins` output, so operators discovering plugins before touching config get a one-liner for each.

`registerPlugin` throws on a duplicate name, with one exception: a `plugin_paths` plugin may take a bundled plugin's name. It replaces the bundled one, and the dispatcher logs the replacement. Two `plugin_paths` plugins with the same name still throw. For a new plugin, pick a unique slug like `acme-deploys`.

## Forking a bundled plugin

Copy the plugin's directory into your project, for example `src/orchestrator/plugins/circleci/` without its `__tests__/`. Change every `'../../plugin-api.js'` import to `'roost/plugin'`. Point `plugin_paths` at the copy's `index.ts`. Your copy keeps the bundled name, so it reads the same config slice and state slice and replaces the bundled plugin at boot.

## Plugin-to-plugin

Plugins don't import each other. When one needs something another knows, the knowing plugin calls `provide(name, value)` from its entry module and the other calls `lookup(name)` at use time. `lookup` returns `undefined` when nothing provides the name, so handle that. The last `provide` wins, so a forked copy's provider replaces the bundled one.

One name ships today. `PR_CHANNEL_LINKS` is a `PrChannelLinks`: `watchChannels(config)` lists every channel a linked PR could route to, and `resolve(config, log)` returns a per-tick `(repo, number) => channels` lookup. `linear/` provides it from Linear issue attachments. `github-prs` uses it to route a PR's events to the Linear issue channels it's attached to.

## Minimal example

```ts
// my-plugin.ts
import { BasePlugin, registerPlugin, type PluginConfig, type PluginTickResult } from 'roost/plugin'

interface MySlice {
  rooms?: string[]
}

class MyPlugin extends BasePlugin {
  readonly name = 'acme-pulse'

  desiredChannels(config: PluginConfig): string[] {
    return this.pluginConfig<MySlice>(config)?.rooms ?? []
  }

  async runTick(config: PluginConfig): Promise<PluginTickResult> {
    const rooms = this.pluginConfig<MySlice>(config)?.rooms ?? []
    return {
      state: null,
      messages: rooms.map(channel => ({
        channels: [channel],
        text: '[acme_pulse] still alive',
      })),
      channels: rooms,
    }
  }
}

registerPlugin('acme-pulse', (defaultChannel) => new MyPlugin(defaultChannel), 'one-line description shown in help plugins')
```

Operator config:

```json
{
  "project": "acme",
  "irc": { "nick": "acme-dispatcher" },
  "plugin_paths": ["../plugins/my-plugin.ts"],
  "plugins": {
    "acme-pulse": { "rooms": ["#acme-pulse"] }
  }
}
```

Relative `plugin_paths` resolve against `.orchestrator/`. Absolute paths work too.

## Failure modes (all fatal at boot)

- `plugin_paths` entry won't import: missing file, syntax error, top-level throw.
- `plugin_paths` module that registers nothing: `plugin_paths module registered no plugin: <path>`. Check that it calls `registerPlugin` from `roost/plugin` at top level.
- Duplicate `registerPlugin` name, other than a `plugin_paths` plugin replacing a bundled one.
- `config.plugins[name]` with no matching registration: `unknown plugin in config: <name>. available: ...`.

## Development workflow

From a fresh repo:

1. **Bootstrap.** `bun init` (or pnpm/npm). Add roost via one of the [install patterns](#installing-roostplugin) below: `bun link` for dev, git-dep for stable consumption.

2. **Write the module.** A single file, top-level `registerPlugin(name, factory, description?)`, no default export. See [Minimal example](#minimal-example).

3. **Wire into a target project's `.orchestrator/config.json`.** `plugin_paths` points at the module file (relative to the config dir, or absolute):

   ```json
   {
     "project": "demo",
     "plugin_paths": ["/abs/path/to/my-plugin-repo/src/my-plugin.ts"],
     "plugins": { "my-plugin": { /* your slice */ } }
   }
   ```

4. **Dry-run the dispatcher.** Prints `PluginMessage` JSON to stdout. No IRC, no state written.

   ```sh
   "$(roost root)/bin/dispatcher" --dry-run --config-dir .orchestrator
   ```

   From a roost checkout: `bin/dispatcher --dry-run --config-dir .orchestrator`.

5. **Iterate.** Edit and re-run step 4. For a running daemon, restart it: `bin/stop-dispatcher` then `bin/start-dispatcher`.

## Testing

**Unit tests.** Construct the plugin and call its methods. Stub network calls with `bun:test`'s `spyOn(...).mockImplementation(...)`. Reference: `src/orchestrator/plugins/github/__tests__/commits-plugin.test.ts`.

```ts
import { describe, it, expect } from 'bun:test'
import { MyPlugin } from '../my-plugin.js'
import type { PluginConfig } from 'roost/plugin'

const config: PluginConfig = { plugins: { 'my-plugin': { rooms: ['#x'] } } }

describe('MyPlugin.runTick', () => {
  it('seeds without emitting on first run', async () => {
    const result = await new MyPlugin('#proj-leads').runTick(config, null)
    expect(result.messages).toHaveLength(0)
  })

  it('emits on the second tick when state changes', async () => {
    const prev = { /* ... */ }
    const result = await new MyPlugin('#proj-leads').runTick(config, prev)
    expect(result.messages[0]?.channels).toEqual(['#x'])
  })
})
```

Mock IO at the boundary your plugin owns. Assert on `state` and `messages`.

**Integration tests** are optional. Spin up a test IRC server and run the dispatcher with only your plugin loaded. Worth doing only if your plugin depends on the dispatch layer (channel sync, DM handling).

## Installing `roost/plugin`

You don't need roost installed at runtime. When the dispatcher loads a `plugin_paths` module, it resolves `roost/plugin` to its own `plugin-api.ts`, so your plugin registers into the registry the dispatcher reads. That holds even if your project has its own copy of roost in `node_modules`.

Install roost as a dev dependency if you want types and typecheck. Roost ships via Homebrew tap, not npm, so the import path doesn't resolve out of the box for `tsc`. Two ways:

- **`bun link`.** Clone roost, `bun link` in its root, `bun link roost` in your project.
- **Git dependency.** Pin roost in your `package.json`:

  ```json
  { "devDependencies": { "roost": "github:AvesAlight/roost#<tag>" } }
  ```

Both expose only `roost/plugin`. Deep imports may change.

## Versioning

No compile-time API check yet. The seam types are `Plugin`, `BasePlugin`, `PluginMessage`, and `PluginTickResult`. Plugins emit fully-rendered `PluginMessage { channels, text }` values; the dispatcher groups by channel and posts. Pin a tag if you need stability. A `requires` field may land once a second external plugin exists.
