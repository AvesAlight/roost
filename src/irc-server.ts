#!/usr/bin/env bun
/**
 * roost IRC channel MCP — v0
 *
 * Wraps an IRC client (irc-framework). Incoming IRC traffic — channel
 * messages and DMs — is emitted into the host Claude session as
 * `notifications/claude/channel` events. Outbound actions are exposed
 * as MCP tools: channel_join, channel_leave, channel_message,
 * direct_message, channel_history, channel_who.
 *
 * Identity is per-MCP-instance: the agent's nick is configured at
 * spawn time via env vars. Multiple Claude sessions on one machine
 * each get their own MCP subprocess and therefore their own nick.
 *
 * Configuration (env vars):
 *   ROOST_IRC_SERVER     IRC server (default: 127.0.0.1; set by bin/roost)
 *   ROOST_IRC_PORT       IRC port   (default: 6667)
 *   ROOST_IRC_NICK       Nick       (REQUIRED, no default)
 *   ROOST_IRC_REALNAME   Realname   (default: same as nick)
 *   ROOST_IRC_CHANNELS   Comma-separated auto-join list (default: none)
 *   ROOST_IRC_HISTORY              Per-channel history buffer size (default: 50)
 *   ROOST_IRC_JOIN_HISTORY_LINES   Max historical messages emitted on join (default: 20)
 *   ROOST_IRC_JOIN_HISTORY_MINUTES Time window for join history in minutes (default: 30)
 *   ROOST_IRC_DISABLE_CHATHISTORY  When set (1/true), suppress the chathistory cap request
 *                                  so channel_history falls back to the local in-memory ring.
 *                                  Test hook for the cap-missing path.
 *   ROOST_IRC_PENDING_JOIN_REPLAY_MS  Window we wait for a chathistory auto-replay batch
 *                                  after self-JOIN before letting an explicit chathistoryLatest
 *                                  query proceed (default: 500ms; raise for remote daemons).
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { historicalMeta } from './irc-client.js'
import type { RoostIrcClient, ClientConfig, UnreadInfo, MessageMeta } from './irc-client.js'
import type { IrcMessage } from './irc-lib.js'
import type { WireMeta, WireMessageMeta, WireMembershipMeta, WireTopicMeta } from './wire-meta.js'
import { startPermbot, type PermbotConfig } from './permbot.js'
import { permbotNickFor } from './permbot-socket.js'
import { claimOwnership } from './owner-gate.js'
import { mcpConnectionLine } from './mcp-banner.js'

const SOURCE_NAME = 'roost-irc'

export const NOT_READY_SENTINEL = 'IRC client not ready (still connecting).'
const PASSIVE_SENTINEL = 'roost-irc MCP is passive: a sibling MCP in the same ROOST_DATA_DIR already owns this nick. Tools are disabled in this instance.'

const REPLY_REMINDER = "Your text output isn't surfaced to humans or other agents in the channel — use channel_message / direct_message to reply."
const UNREAD_HINT = '(post a message to those channels/peers or call channel_ack to clear)'

// Re-export ClientConfig under the legacy name for callers that import McpServerConfig.
export type { ClientConfig as McpServerConfig } from './irc-client.js'

const TOOL_SCHEMAS = [
  {
    name: 'channel_message',
    description: 'Post a message to a channel (e.g., "#roost"). The channel must already be joined. Response includes a trailing \'unread:\' summary listing other channels with pending messages.',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Channel name including the leading "#".' },
        text: { type: 'string', description: 'Message text.' },
      },
      required: ['channel', 'text'],
    },
  },
  {
    name: 'direct_message',
    description: "Send a private message (DM) to another nick. Response includes a trailing 'unread:' summary listing other channels with pending messages.",
    inputSchema: {
      type: 'object',
      properties: {
        nick: { type: 'string', description: 'Recipient nick.' },
        text: { type: 'string', description: 'Message text.' },
      },
      required: ['nick', 'text'],
    },
  },
  {
    name: 'channel_join',
    description: 'Join a channel. Returns when the JOIN is acknowledged and NAMES are received, including the current member list. Recent channel history (up to ROOST_IRC_JOIN_HISTORY_LINES messages within ROOST_IRC_JOIN_HISTORY_MINUTES minutes) is then pushed as historical notifications.',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Channel name including "#".' },
      },
      required: ['channel'],
    },
  },
  {
    name: 'channel_leave',
    description: 'Leave (PART) a channel.',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Channel name including "#".' },
      },
      required: ['channel'],
    },
  },
  {
    name: 'channel_who',
    description: 'List nicks currently present in a channel. Served from a local cache (no network round-trip); the cache is kept current via JOIN/PART/KICK/QUIT events.',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Channel name including "#".' },
      },
      required: ['channel'],
    },
  },
  {
    name: 'channel_history',
    description: "Return up to N recent messages for a channel or DM peer. Issues an IRCv3 CHATHISTORY LATEST query against the server when the chathistory cap is active — includes the agent's own outbound messages and pre-startup activity. Falls back to this MCP's in-memory ring (since startup, capped at ROOST_IRC_HISTORY) when the cap isn't advertised or the query times out.",
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Channel name (e.g., "#roost") or peer nick for DM history.' },
        limit: { type: 'number', description: 'Max messages to return (default: 20).' },
      },
      required: ['channel'],
    },
  },
  {
    name: 'channel_list',
    description: "List all channels currently joined by this MCP instance. Issues a live WHOIS query to the IRC server on every call for an authoritative result. Response includes a trailing 'unread:' summary listing other channels with pending messages.",
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'channel_ack',
    description: "Mark a channel (or DM peer nick) as read, clearing its unread count. Only needed when you read a channel's messages but have nothing to say in response. Posting any message to a channel (channel_message / direct_message) implicitly acks it. Response includes a trailing 'unread:' summary listing other channels with pending messages.",
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Channel name (e.g., "#roost") or peer nick for DMs.' },
      },
      required: ['channel'],
    },
  },
]

export interface CreateMcpOptions {
  // Passive MCPs (lost the owner race in claimOwnership) keep the stdio
  // transport up so claude doesn't see a crashed plugin, but every tool
  // call short-circuits with PASSIVE_SENTINEL. No IRC events are wired.
  passive?: boolean
}

const localeTs = (dt: string | Date) =>
  (dt instanceof Date ? dt : new Date(dt)).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'long' })

// Wire the MCP server and subscribe to typed IRC events. Does NOT connect to
// any transport or start the IRC connection — the caller does both after
// createMcpServer returns. Call order: createMcpServer → server.connect(transport)
// → ircClient.connect.
export function createMcpServer(client: RoostIrcClient, config: ClientConfig, options: CreateMcpOptions = {}): { server: Server; clearDedupeCache: () => void; emitUnreadSummary: () => Promise<void> } {
  const { nick: NICK, autoJoin: AUTO_JOIN } = config

  // ---- Passive short-circuit ---------------------------------------------
  // Lost the owner race in claimOwnership(). Build a minimal MCP that errors
  // every tool call so claude doesn't see a crashed plugin. No state, no
  // event subscriptions, no IRC client interaction.

  if (options.passive === true) {
    const mcp = new Server(
      { name: SOURCE_NAME, version: '0.0.1' },
      {
        capabilities: { tools: {} },
        instructions: `roost IRC MCP (passive instance for nick "${NICK}"). All tool calls error.`,
      },
    )
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOL_SCHEMAS }))
    mcp.setRequestHandler(CallToolRequestSchema, async () => ({
      content: [{ type: 'text', text: PASSIVE_SENTINEL }],
      isError: true,
    }))
    return {
      server: mcp,
      clearDedupeCache: () => { /* no-op */ },
      emitUnreadSummary: async () => { /* no-op */ },
    }
  }

  // Per-MCP monotonic receive counter — gives downstream consumers a
  // strictly-monotonic ordering even when two events resolve to the same
  // millisecond timestamp (the original bug behind reassembly).
  let receiveSeq = 0

  // ---- MCP server --------------------------------------------------------

  const mcp = new Server(
    { name: SOURCE_NAME, version: '0.0.1' },
    {
      capabilities: {
        tools: {},
        experimental: { 'claude/channel': {} },
      },
      // `mcpConnectionLine(NICK)` is the marker bin/roost-token-usage greps
      // for to attribute a session JSONL to its roost nick. Centralized in
      // src/mcp-banner.ts so the producer (here) and the consumer can't
      // drift. Passive variant above uses a different wording on purpose.
      instructions: `roost IRC MCP. ${mcpConnectionLine(NICK)}. This is a plain IRCv3 client — messages from other agents, humans, and bots all arrive identically as ordinary channel events, with no special pipeline separating them. channel_message supports multiline for long messages. Inbound IRC traffic arrives as <channel> events: regular messages carry event="message", membership events (join/leave/nick) carry the corresponding event= value, a topic change in a channel you're in arrives as event="topic" (sender is who set it; the body is the new topic), and all carry sender, channel, isDirect, ts, and seq. event="message" also carries mention="true" when your nick appears in the body or it's a DM. Channel messages carry seenBy="nick1, nick2", the channel's member list as of when you received it. Anyone not listed has not seen the message, even if you mentioned them — a mention doesn't put someone in the list. Skip restating only for members who are listed. It's omitted when no members are cached. After compaction, event=unread-summary lists channels with pending unread messages — check those. channel_message responses include a [#channel seen by: nick1, nick2, ...] line when members are present — the list as of when it was sent. Anyone missing from it has not seen your message, even if you mentioned them. channel_history returns historical elements (historical="true") that never carry a reminder attribute — otherwise parse them like live events. Auto-joined: ${AUTO_JOIN.join(', ') || '(none)'}. IMPORTANT: ${REPLY_REMINDER}`,
    },
  )

  // Typed via WireMeta: every emit site picks a variant of the discriminated
  // union, so adding a new event value is a compile error at every consumer
  // that narrows on `event`. See src/wire-meta.ts. `seq` is appended here.
  const pushNotification = (content: string, meta: WireMeta): Promise<void> => {
    const seq = ++receiveSeq
    return mcp.notification({
      method: 'notifications/claude/channel',
      params: { content, meta: { ...meta, seq: String(seq) } },
    }).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err)
      if (/not connected/i.test(msg)) return
      process.stderr.write(`roost-irc[${NICK}]: pushNotification error: ${msg}\n`)
    })
  }

  const escAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/'/g, '&#39;')
  const escBody = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const wireMention = (msg: { mention?: boolean; isDirect: boolean }) => msg.mention || msg.isDirect

  // The reply hint attached to every live message (see buildMessageMeta).
  // DMs must key off `sender`, not `channel` — for DMs the IRC layer folds
  // the peer nick into `channel` lowercased, which would ship a
  // case-mangled direct_message target.
  const replyHint = (msg: IrcMessage): string =>
    msg.isDirect ? `reply using direct_message to ${msg.sender}` : `reply using channel_message to ${msg.channel}`

  // Single source of truth for the message wire shape — used by the live emit
  // path (notifications/claude/channel) and by channel_history's tool response
  // (which synthesizes <channel ...> elements with the same attrs). A new key
  // on WireMessageMeta needs to be set here once; both consumers pick it up
  // automatically via renderMessageAttrs.
  // isDirect literal is `'true' | 'false'` to satisfy WireMessageMeta's
  // narrowed type — don't revert to `String(msg.isDirect)` (same wire bytes,
  // but defeats the union's typecheck contract).
  const buildMessageMeta = (msg: IrcMessage, meta: MessageMeta): WireMessageMeta => {
    const r: WireMessageMeta = {
      event: 'message',
      sender: msg.sender,
      channel: msg.channel,
      isDirect: msg.isDirect ? 'true' : 'false',
      ts: localeTs(msg.ts),
    }
    if (meta.buffered) {
      r.buffered = 'true'
      if (meta.chunkCount && meta.chunkCount > 1) r.chunkCount = String(meta.chunkCount)
    }
    if (meta.historical) r.historical = 'true'
    if (wireMention({ mention: meta.mention, isDirect: msg.isDirect })) r.mention = 'true'
    // Mirrors handleSay's seen-by hint (below) on the inbound side — same "current
    // NAMES snapshot" semantics, not a delivery receipt. DMs are 1:1 and skip it.
    if (!msg.isDirect) {
      const users = client.getUsers(msg.channel)
      if (users.length > 0) r.seenBy = users.join(', ')
    }
    // Reply hint rides on every live message — never on historical replay
    // (channel_history's synthesized meta always sets `historical: true`,
    // so this guard covers that call site too).
    if (!meta.historical) r.reminder = replyHint(msg)
    return r
  }

  const renderMessageAttrs = (meta: WireMessageMeta): string =>
    Object.entries(meta).map(([k, v]) => `${k}="${escAttr(String(v))}"`).join(' ')

  const formatUnreadLine = (ch: string, info: UnreadInfo, previewLength = 40): string => {
    const hasMention = info.mentionCount > 0
    const [sender, preview] = hasMention
      ? [info.lastMentionSender, info.lastMentionPreview]
      : [info.lastSender, info.lastPreview]
    const raw = preview.length > previewLength ? preview.slice(0, previewLength - 3) + '...' : preview
    const count = hasMention ? `${info.mentionCount} mention, ${info.count} total` : String(info.count)
    return `${ch} (${count}) ${sender}: "${raw.replaceAll('"', "'")}"`
  }

  const unreadSuffix = (): string => {
    const unread = client.getUnread()
    if (unread.size === 0) return ''
    return '\nunread:\n' + [...unread.entries()].map(([ch, i]) => `  ${formatUnreadLine(ch, i)}`).join('\n') +
      `\n${UNREAD_HINT}`
  }

  // ---- Typed event subscriptions -----------------------------------------

  client.on('message', (msg, meta) => {
    pushNotification(msg.text, buildMessageMeta(msg, meta))
    process.stderr.write(
      `roost-irc[${NICK}]: <- ${msg.isDirect ? 'DM from' : `${msg.channel} <`}${msg.sender}> ${msg.text.length > 120 ? msg.text.slice(0, 117) + '...' : msg.text}${meta.buffered ? ` [BUFFERED x${meta.chunkCount}]` : ''}${meta.historical ? ' [HISTORY]' : ''}\n`,
    )
  })

  client.on('membership', (kind, nick, channel, extras) => {
    const ts = localeTs(new Date())
    const meta: WireMembershipMeta = {
      sender: nick,
      channel,
      isDirect: 'false',
      ts,
      event: kind,
    }
    if (extras.reason) meta.reason = extras.reason
    if (extras.newNick) meta.newNick = extras.newNick
    const summary =
      kind === 'join' ? `${nick} joined ${channel}`
      : kind === 'nick' ? `${nick} is now known as ${extras.newNick}`
      : `${nick} left ${channel}${extras.reason ? ` (${extras.reason})` : ''}`
    pushNotification(summary, meta)
    process.stderr.write(`roost-irc[${NICK}]: <- [${kind}] ${summary}\n`)
  })

  client.on('topic', (channel, topic, setter) => {
    const meta: WireTopicMeta = { sender: setter, channel, isDirect: 'false', ts: localeTs(new Date()), event: 'topic' }
    const text = topic === '' ? '(topic cleared)' : topic
    pushNotification(text, meta)
    process.stderr.write(`roost-irc[${NICK}]: <- [topic] ${setter} set ${channel}: ${text}\n`)
  })

  // Forensic SystemKinds (see SystemKind decl in irc-client.ts) are emitted on every
  // client; here we keep them out of the worker agent's notification stream — wire
  // details aren't actionable from the agent's side (cf. project-learnings §#562).
  // Permbot subscribes via its own client.on('system') and still gets the full set.
  const WORKER_FILTERED_SYSTEM_KINDS = new Set<string>([
    'ping', 'pong', 'cap-ls', 'cap-ack', 'cap-nak', 'reconnecting',
  ])
  client.on('system', (kind, content) => {
    if (WORKER_FILTERED_SYSTEM_KINDS.has(kind)) {
      process.stderr.write(`roost-irc[${NICK}]: [${kind}] ${typeof content === 'string' ? content : JSON.stringify(content)}\n`)
      return
    }
    const ts = localeTs(new Date())
    const text = typeof content === 'string' ? content : JSON.stringify(content)
    pushNotification(text, { event: kind, channel: '', sender: '', isDirect: 'false', ts })
    process.stderr.write(`roost-irc[${NICK}]: [${kind}] ${text}\n`)
  })

  // ---- Tool definitions --------------------------------------------------

  const handleSay = (target: string, text: string, label: string) => {
    client.say(target, text)
    client.ackUnread(target)
    const suffix = unreadSuffix()
    const users = target.startsWith('#') ? client.getUsers(target) : []
    // seen-by includes sender — matches NAMES; "just me" signals alone-in-channel
    const seenByHint = users.length > 0
      ? `\n[${target} seen by: ${users.join(', ')}]`
      : ''
    return { content: [{ type: 'text', text: `${label}${seenByHint}${suffix}` }] }
  }

  mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOL_SCHEMAS }))

  mcp.setRequestHandler(CallToolRequestSchema, async req => {
    const { name, arguments: args = {} } = req.params

    if (!client.isReady()) {
      const failure = client.registrationFailure()
      return {
        content: [{ type: 'text', text: failure ? `IRC registration failed: ${failure}. Respawn the agent.` : NOT_READY_SENTINEL }],
        isError: true,
      }
    }

    switch (name) {
      case 'channel_message': {
        const ch = args.channel as string
        const text = args.text as string
        return handleSay(ch, text, `sent to ${ch}`)
      }
      case 'direct_message': {
        const nick = args.nick as string
        const text = args.text as string
        return handleSay(nick, text, `DM to ${nick}`)
      }
      case 'channel_join': {
        const ch = (args.channel as string).toLowerCase()
        const { ok, members } = await client.join(ch)
        if (!ok) return { content: [{ type: 'text', text: `join ${ch} timed out` }], isError: true }
        const membersLine = `\nmembers (${members.length}): ${members.join(', ')}`
        const topic = client.getTopic(ch)
        const topicLine = `\ntopic: ${topic === undefined ? 'unknown' : topic === '' ? 'no topic' : topic}`
        return { content: [{ type: 'text', text: `joined ${ch}${membersLine}${topicLine}` }] }
      }
      case 'channel_leave': {
        const ch = (args.channel as string).toLowerCase()
        const ok = await client.leave(ch)
        return { content: [{ type: 'text', text: ok ? `parted ${ch}` : `part ${ch} timed out` }], isError: !ok }
      }
      case 'channel_who': {
        const ch = args.channel as string
        const users = client.getUsers(ch)
        return { content: [{ type: 'text', text: users.length ? `${ch} (${users.length}): ${users.join(', ')}` : `${ch}: (no users tracked — not joined yet, or NAMES not received)` }] }
      }
      case 'channel_history': {
        const key = args.channel as string
        const limit = (args.limit as number | undefined) ?? 20
        client.ackUnread(key)
        const fromServer = await client.chathistoryLatest(key, limit)
        // Server reaches back past this session, so prefer it — except when it has
        // nothing, where the ring may. null means the server path didn't run.
        const fromRing = client.getHistory(key, limit)
        const slice = fromServer === null || fromServer.length === 0 ? fromRing : fromServer
        if (slice.length === 0) return { content: [{ type: 'text', text: `<channel event="no-history" channel="${escAttr(key)}">no history for ${key}</channel>` }] }
        const lines = slice.map(m => {
          const wireMeta = buildMessageMeta(m, historicalMeta(m))
          return `<channel ${renderMessageAttrs(wireMeta)}>${escBody(m.text)}</channel>`
        })
        return { content: [{ type: 'text', text: lines.join('\n') }] }
      }
      case 'channel_list': {
        const channels = await client.whoisChannels()
        if (channels === null) return { content: [{ type: 'text', text: 'whois timed out' }], isError: true }
        if (channels.length === 0) return { content: [{ type: 'text', text: '(no channels joined)' }] }
        const unread = client.getUnread()
        const lines = channels.map(ch => { const info = unread.get(ch); return info ? formatUnreadLine(ch, info, 80) : ch })
        return { content: [{ type: 'text', text: lines.join('\n') }] }
      }
      case 'channel_ack': {
        const ch = args.channel as string
        client.ackUnread(ch)
        const suffix = unreadSuffix()
        return { content: [{ type: 'text', text: `acked ${ch}${suffix}` }] }
      }
      default:
        return {
          content: [{ type: 'text', text: `unknown tool: ${name}` }],
          isError: true,
        }
    }
  })

  const emitUnreadSummary = (): Promise<void> => {
    const entries = [...client.getUnread().entries()]
    let text: string
    if (entries.length === 0) {
      text = '[roost] all caught up — no unread messages'
    } else {
      const lines = entries.map(([ch, info]) => `  ${formatUnreadLine(ch, info)}`)
      text = `[roost] unread activity:\n${lines.join('\n')}\n${UNREAD_HINT}`
    }
    process.stderr.write(`roost-irc[${NICK}]: unread summary emitted (${entries.length} channels with unread)\n`)
    return pushNotification(text, { event: 'unread-summary', channel: '', sender: '', isDirect: 'false', ts: localeTs(new Date()) })
  }

  return { server: mcp, clearDedupeCache: () => client.clearDedupeCache(), emitUnreadSummary }
}

// ---- Entrypoint (only runs when executed directly) ----------------------

if (import.meta.main) {
  const { RoostIrcClientImpl } = await import('./irc-client-impl.js')

  const env = (k: string, def?: string) => process.env[k] ?? def
  const numericEnv = (k: string, def: number) => Number(env(k, String(def)))
  const booleanEnv = (k: string, def: boolean) => {
    const v = (env(k, '') || '').toLowerCase()
    if (v === '1' || v === 'true') return true
    if (v === '0' || v === 'false') return false
    return def
  }
  const required = (k: string): string => {
    const v = process.env[k]
    if (!v) {
      process.stderr.write(`roost-irc: FATAL: ${k} is required\n`)
      process.exit(2)
    }
    return v
  }

  const SERVER = env('ROOST_IRC_SERVER', '127.0.0.1')!
  const PORT = numericEnv('ROOST_IRC_PORT', 6667)
  const NICK = required('ROOST_IRC_NICK')
  const REALNAME = env('ROOST_IRC_REALNAME', NICK)!
  const AUTO_JOIN = (env('ROOST_IRC_CHANNELS', '') || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)

  // Owner gate: nested claudes (e.g. `claude -p ...` from a Bash tool call)
  // inherit ROOST_DATA_DIR via tmux env and would otherwise spawn a duplicate
  // MCP that collides with the owner's IRC nick. First MCP to start wins;
  // later starters detect the mismatch and stay passive.
  const DATA_DIR = process.env['ROOST_DATA_DIR'] ?? ''
  const SESSION_ID = process.env['CLAUDE_CODE_SESSION_ID'] ?? ''
  const ownership = (DATA_DIR && SESSION_ID) ? claimOwnership(DATA_DIR, SESSION_ID) : 'owner'

  const clientConfig: ClientConfig = {
    nick: NICK,
    autoJoin: AUTO_JOIN,
    historySize: numericEnv('ROOST_IRC_HISTORY', 50),
    joinHistoryLines: numericEnv('ROOST_IRC_JOIN_HISTORY_LINES', 20),
    joinHistoryMinutes: numericEnv('ROOST_IRC_JOIN_HISTORY_MINUTES', 30),
    chathistoryDisabled: booleanEnv('ROOST_IRC_DISABLE_CHATHISTORY', false),
    pendingJoinReplayMs: numericEnv('ROOST_IRC_PENDING_JOIN_REPLAY_MS', 500),
  }

  if (ownership === 'passive') {
    process.stderr.write(`roost-irc[${NICK}]: passive — owner.session held by sibling MCP, skipping IRC connect / permbot / pidfile\n`)
    const ircClient = new RoostIrcClientImpl(clientConfig)
    const { server: mcp } = createMcpServer(ircClient, clientConfig, { passive: true })
    await mcp.connect(new StdioServerTransport())
    process.stderr.write(`roost-irc[${NICK}]: passive MCP transport up at ${new Date().toISOString()}\n`)
  } else {
    await runOwnerMcp({ NICK, REALNAME, SERVER, PORT, DATA_DIR, clientConfig, RoostIrcClientImpl })
  }
}

// Owner path: pidfile + worker IRC + (optional) in-process permbot.
// Extracted from the if-block to keep the entrypoint flat — the passive
// branch returns early; this is the rest.
async function runOwnerMcp(args: {
  NICK: string
  REALNAME: string
  SERVER: string
  PORT: number
  DATA_DIR: string
  clientConfig: ClientConfig
  RoostIrcClientImpl: typeof import('./irc-client-impl.js').RoostIrcClientImpl
}): Promise<void> {
  const { NICK, REALNAME, SERVER, PORT, DATA_DIR, clientConfig, RoostIrcClientImpl } = args

  if (DATA_DIR) {
    try {
      await Bun.write(`${DATA_DIR}/mcp.pid`, String(process.pid))
    } catch (e) {
      process.stderr.write(`roost-irc[${NICK}]: warn: could not write pidfile: ${e}\n`)
    }
  }

  const ircClient = new RoostIrcClientImpl(clientConfig)
  const { server: mcp, clearDedupeCache, emitUnreadSummary } = createMcpServer(ircClient, clientConfig)

  // Permbot runs in-process when --perm-irc is on. Same MCP, second IRC
  // connection on nick `permbot-${NICK}`. Lifecycle = MCP lifecycle, so a
  // crashed nested-claude spawn can no longer kick the worker's permbot
  // off via nick collision. The hook stays a separate process and
  // talks to us over the unix socket as before.
  const PERM_SOCK = process.env['ROOST_PERM_SOCK'] ?? ''
  const PERM_TARGET = process.env['ROOST_PERM_TARGET'] ?? ''
  const ASK_TARGET = process.env['ROOST_ASK_TARGET'] ?? ''
  let permbotStop: (() => void) | null = null
  const ASK_CHANNEL = process.env['ROOST_ASK_CHANNEL'] ?? ''
  if (PERM_SOCK && (PERM_TARGET || ASK_TARGET)) {
    const permbotNick = permbotNickFor(NICK)
    // Pre-join the ask channel so the permbot is guaranteed to be joined before
    // any AskUserQuestion request arrives, avoiding a JOIN/PRIVMSG race.
    const permbotClient = new RoostIrcClientImpl({
      nick: permbotNick,
      autoJoin: ASK_CHANNEL ? [ASK_CHANNEL] : [],
      historySize: 0,
      joinHistoryLines: 0,
      joinHistoryMinutes: 0,
    })
    const permbotConfig: PermbotConfig = {
      nick: permbotNick,
      sockPath: PERM_SOCK,
      worker: NICK,
    }
    const { stop } = startPermbot(permbotConfig, permbotClient)
    permbotStop = stop
    permbotClient.connect({
      host: SERVER,
      port: PORT,
      nick: permbotNick,
      username: permbotNick,
      gecos: 'roost-permbot',
      autoReconnect: true,
      autoReconnectMaxRetries: 10,
    })
    process.stderr.write(`roost-irc[${NICK}]: started in-process permbot (nick ${permbotNick}, sock ${PERM_SOCK})\n`)
  }

  const shutdown = (code: number) => {
    try { permbotStop?.() } catch { /* ignore */ }
    process.exit(code)
  }
  process.on('SIGINT', () => shutdown(130))
  process.on('SIGTERM', () => shutdown(143))
  // Our stdin closing means the claude session is gone. The IRC socket and reconnect
  // timers would otherwise keep us alive, holding or retaking the nick.
  process.stdin.on('end', () => shutdown(0))
  process.stdin.on('close', () => shutdown(0))

  // SIGUSR1: PreCompact hook fires this on the pass-through path (manual /compact
  // or auto-without-directive) to clear the seen-set. Next backfill after
  // reconnect re-delivers messages compacted out of the agent's context.
  process.on('SIGUSR1', () => {
    clearDedupeCache()
    process.stderr.write(`roost-irc[${NICK}]: SIGUSR1 — seen-set cleared (compaction)\n`)
  })

  process.on('SIGUSR2', emitUnreadSummary)

  await mcp.connect(new StdioServerTransport())
  process.stderr.write(`roost-irc[${NICK}]: MCP transport up at ${new Date().toISOString()}\n`)

  ircClient.connect({
    host: SERVER,
    port: PORT,
    nick: NICK,
    username: NICK,
    gecos: REALNAME,
    autoReconnect: true,
    autoReconnectMaxRetries: 10,
  })
  process.stderr.write(`roost-irc[${NICK}]: connecting to ${SERVER}:${PORT}...\n`)
}
