import IRC from 'irc-framework'
import type { IrcFrameworkClient, IrcRawMessage } from 'irc-framework'
import { MULTILINE_LINE_BYTES } from './constants.js'
import {
  packMultilineBatches,
  newBatchId,
  reassembleMultilineBatch,
} from './irc-lib.js'
import { historicalMeta, targetIsDirect } from './irc-client.js'
import type {
  RoostIrcClient,
  ClientConfig,
  ConnectOpts,
  IrcMessage,
  MessageMeta,
  MembershipExtras,
  UnreadInfo,
  SystemKind,
  SystemContent,
  JoinResult,
} from './irc-client.js'

// Cap name (IRCv3 draft) — what the server advertises. We intentionally do NOT
// negotiate it: against ergo, negotiating switches on-join replay to a per-session
// cursor mode that doesn't repeat the same messages on rejoin. That breaks the
// always-replay-on-join contract the rest of the code (and the SIGUSR1 dedupe
// recovery path) relies on. We detect availability from the CAP LS list instead
// and use it purely to gate the explicit CHATHISTORY LATEST query.
//
// Limit accounting: ergo stores membership changes as HistServ PRIVMSGs, which
// consume the CHATHISTORY limit and are then filtered out by HISTORY_SERVICE_SENDERS.
// The server honors the limit; we shrink the result. Hence the over-fetch below.
const CAP_CHATHISTORY = 'draft/chathistory'
// Batch type — what ergo tags chathistory BATCH start/end with. Not the same string
// as the cap; the spec keeps the type unscoped.
const BATCH_TYPE_CHATHISTORY = 'chathistory'
const BATCH_TYPE_MULTILINE = 'draft/multiline'

// Over-fetch headroom for the filtered service rows.
const CHATHISTORY_OVERFETCH_FACTOR = 8
const CHATHISTORY_OVERFETCH_FLOOR = 50
const CHATHISTORY_DEFAULT_MAX = 100

// Gap allowed between our send-time record of a message and the server's replay of it.
const OWN_MESSAGE_DEDUPE_WINDOW_MS = 5000

// Server-side service senders that synthesize PRIVMSGs into channel history for
// membership/admin events ("X joined the channel", "Y set channel modes: …",
// etc.). They're noise for agents — channel_history's contract is the PRIVMSG
// stream, not the membership log (which arrives live via the membership event).
// Ergo-specific; extend if other servers ship similar services.
const HISTORY_SERVICE_SENDERS = new Set(['histserv'])

// JOIN rejection numerics. irc-framework emits the mapped ones as 'irc error'
// with a named error; the rest arrive as 'unknown command' with the bare numeric.
const MAPPED_JOIN_ERRORS: Record<string, string> = {
  too_many_channels: '405',
  channel_is_full: '471',
  invite_only_channel: '473',
  banned_from_channel: '474',
  bad_channel_key: '475',
}
// 403 ERR_NOSUCHCHANNEL, 476 ERR_BADCHANMASK, 477 ERR_NEEDREGGEDNICK.
const UNMAPPED_JOIN_ERRORS = new Set(['403', '476', '477'])

// How long a join waits for the reply to our TOPIC query before leaving the topic unknown.
const TOPIC_QUERY_TIMEOUT_MS = 1000

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const buildMentionRegex = (nick: string) => new RegExp(`\\b${escapeRegex(nick)}\\b`, 'i')

// Mirrors IrcCommand.getServerTime(), including its znc.in/server-time numeric-unix
// fallback, so a synthesized command's time tag parses identically to a real one.
const SERVER_TIME_NUMERIC = /^[0-9.]{1,}$/
const parseServerTimeTag = (tag: string | undefined): number | undefined => {
  if (!tag) return undefined
  const time = Date.parse(tag) || undefined
  if (!time && SERVER_TIME_NUMERIC.test(tag)) return new Date(Number(tag) * 1000).getTime()
  return time
}

// ---- IRC event shapes ------------------------------------------------------

interface JoinEvent { nick: string; channel: string }
interface UserlistEvent { channel: string; users: Array<{ nick: string }> }
interface PartEvent { nick: string; channel: string; message?: string }
interface KickEvent { nick?: string; kicked: string; channel: string; message?: string }
interface QuitEvent { nick: string; message?: string }
interface NickEvent { nick: string; new_nick: string }
// nick is present only for a live TOPIC command; the 331/332 numerics carry none.
interface TopicEvent { channel: string; topic: string; nick?: string }
interface MessageEvent {
  nick: string
  target: string
  message: string
  type: string
  batch?: { id: string; type: string; params: string[] }
  tags?: Record<string, string>
}
interface BatchCommand {
  command: string
  params: string[]
  nick: string
  tags: Record<string, unknown>
  getServerTime?: () => number | undefined
  // Set only on a PRIVMSG synthesized by installNestedMultilineBatchIntake, to the
  // number of wire lines it was built from.
  reassembledFrom?: number
}
interface BatchEndEvent { id: string; params: string[]; commands: BatchCommand[] }

// Accumulator for a draft/multiline batch nested inside another batch (chathistory
// replay or JOIN auto-replay) — see installNestedMultilineBatchIntake.
interface NestedMultilineBatch {
  outerBatchId: string
  target: string
  startNick: string
  startTags: Record<string, string>
  members: BatchCommand[]
}

// ---- Implementation --------------------------------------------------------

interface ChathistoryResolver {
  resolve: (msgs: IrcMessage[] | null) => void
  timer: ReturnType<typeof setTimeout>
  limit: number
}

interface PendingJoinReplay {
  timer: ReturnType<typeof setTimeout>
  done: Promise<void>
  resolve: () => void
}

export interface BackoffOpts {
  baseMs: number
  maxMs: number
  jitterMinMs?: number
  jitterMaxMs?: number
}

// Delay before retry number `attempt` (from 0): doubles from baseMs up to maxMs, then
// adds jitter.
export function backoffMs(attempt: number, opts: BackoffOpts, random: () => number = Math.random): number {
  const min = opts.jitterMinMs ?? 0
  const span = Math.max((opts.jitterMaxMs ?? min) - min, 0)
  const jitter = min + Math.floor(random() * span)
  return Math.min(opts.baseMs * 2 ** attempt, opts.maxMs) + jitter
}

export class RoostIrcClientImpl implements RoostIrcClient {
  private readonly nick: string
  private readonly nickMentionRegex: RegExp
  private readonly historySize: number
  private readonly joinHistoryLines: number
  private readonly joinHistoryMinutes: number
  private readonly autoJoin: string[]
  private readonly whoisTimeoutMs: number
  private readonly chathistoryDisabled: boolean
  private readonly chathistoryQueryTimeoutMs: number
  private readonly pendingJoinReplayMs: number
  private readonly nickRetryLimit: number
  private readonly nickRetryBaseMs: number
  private readonly reconnectBackoff: BackoffOpts
  private readonly reconnectStableMs: number

  private readonly irc: IrcFrameworkClient

  private ircReady = false
  private connectOpts: ConnectOpts | null = null
  private nickRetries = 0
  private nickRetryTimer: ReturnType<typeof setTimeout> | null = null
  // Set while we close the socket ourselves to retry a 433, so the close isn't announced as a drop.
  private closingForNickRetry = false
  private reconnectAttempts = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private readySince: number | null = null
  private outageAnnounced = false
  private quitting = false
  private failureReason: string | null = null
  private hasRegistered = false
  private chathistoryCapActive = false
  private readonly joinResolvers = new Map<string, Array<(result: JoinResult) => void>>()
  private readonly namesTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly partResolvers = new Map<string, Array<(ok: boolean) => void>>()
  // Channels for which we expect the server to push an auto-replay chathistory batch on
  // join. Set on self-join, cleared when the matching batch arrives (or after 5s, so a
  // server that sends no batch doesn't block a future explicit query indefinitely).
  // Exposes a Promise (done) so chathistoryLatest can wait for the auto-replay window
  // to close before issuing its own query — otherwise the explicit query's batch is
  // stolen by the pending-join guard and the agent times out into an empty fallback.
  private readonly pendingJoinReplays = new Map<string, PendingJoinReplay>()
  // Explicit `chathistoryLatest` resolvers keyed by lowercased target. At most one per
  // target at a time — chathistoryLatest serializes same-target queries via a Promise
  // chain (chathistoryQueriesByTarget) so the FIFO shift here can never mismatch.
  private readonly chathistoryResolvers = new Map<string, ChathistoryResolver[]>()
  // Per-target serialization chain. Concurrent chathistoryLatest(target, …) calls chain
  // sequentially so each gets its own batch from the server.
  private readonly chathistoryQueriesByTarget = new Map<string, Promise<IrcMessage[] | null>>()
  // If a chathistory query times out, mark the target so the FIRST late batch (if any)
  // is dropped rather than satisfying a subsequent query's resolver. TCP/IRC delivery
  // is FIFO, so dropping one batch is enough.
  private readonly chathistorySkipNextBatch = new Set<string>()
  // Nested draft/multiline batches currently being restored, keyed by the inner batch id.
  // See installNestedMultilineBatchIntake.
  private readonly nestedMultilineBatches = new Map<string, NestedMultilineBatch>()
  private multilineMaxLines = 100
  // Spec requires servers to advertise max-bytes; 4096 is the floor ergo ships with.
  private multilineMaxBytes = 4096
  private readonly history = new Map<string, IrcMessage[]>()
  private readonly unread = new Map<string, UnreadInfo>()
  private readonly seenFingerprints = new Map<string, Set<string>>()
  private readonly channelUsers = new Map<string, Set<string>>()
  // Lowercased channel -> topic as the server reported it. '' means the server said
  // there is none; a missing key means we haven't heard.
  private readonly topics = new Map<string, string>()
  // Joins waiting on the reply to our explicit TOPIC query (servers don't send 331
  // unprompted at JOIN), with the timer that gives up and resolves anyway.
  private readonly topicQueryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  // Channels to join again after a reconnect. An entry stays until its self-JOIN
  // arrives, so a drop in the middle of rejoining loses nothing.
  private readonly pendingRejoinChannels = new Set<string>()

  private readonly messageHandlers: Array<(msg: IrcMessage, meta: MessageMeta) => void> = []
  private readonly membershipHandlers: Array<(kind: 'join' | 'leave' | 'nick', nick: string, channel: string, extras: MembershipExtras) => void> = []
  private readonly topicHandlers: Array<(channel: string, topic: string, setter: string) => void> = []
  private readonly systemHandlers: Array<(kind: SystemKind, content: SystemContent) => void> = []

  constructor(config: ClientConfig) {
    this.nick = config.nick
    this.nickMentionRegex = buildMentionRegex(config.nick)
    this.historySize = config.historySize
    this.joinHistoryLines = config.joinHistoryLines
    this.joinHistoryMinutes = config.joinHistoryMinutes
    this.autoJoin = config.autoJoin
    this.whoisTimeoutMs = config.whoisTimeoutMs ?? 5000
    this.chathistoryDisabled = config.chathistoryDisabled ?? false
    this.chathistoryQueryTimeoutMs = config.chathistoryQueryTimeoutMs ?? 2000
    this.pendingJoinReplayMs = config.pendingJoinReplayMs ?? 500
    this.nickRetryLimit = config.nickRetryLimit ?? 12
    this.nickRetryBaseMs = config.nickRetryBaseMs ?? 1000
    this.reconnectBackoff = {
      baseMs: config.reconnectBaseMs ?? 1000,
      maxMs: config.reconnectMaxMs ?? 300_000,
      jitterMinMs: config.reconnectJitterMinMs ?? 1000,
      jitterMaxMs: config.reconnectJitterMaxMs ?? 6000,
    }
    this.reconnectStableMs = config.reconnectStableMs ?? 5000
    this.irc = new IRC.Client()
    this.registerHandlers()
    this.installNestedMultilineBatchIntake()
  }

  // ---- Public interface --------------------------------------------------

  connect(opts: ConnectOpts): void {
    this.connectOpts = opts
    this.quitting = false
    // See CAP_CHATHISTORY comment — we DON'T negotiate the chathistory cap on purpose.
    // Detection runs against the server's CAP LS advertisement list (network.cap.available).
    this.irc.requestCap(['draft/multiline', 'labeled-response', 'server-time'])
    this.irc.connect({
      host: opts.host,
      port: opts.port,
      nick: opts.nick,
      username: opts.username ?? opts.nick,
      gecos: opts.gecos ?? opts.nick,
      // We reconnect ourselves (armReconnect). The framework stops for good after a
      // drop soon after registering, or a socket closed before registration.
      auto_reconnect: false,
    })
  }

  isReady(): boolean { return this.ircReady }
  registrationFailure(): string | null { return this.failureReason }
  isJoined(channel: string): boolean { return this.channelUsers.has(channel.toLowerCase()) }

  async join(channel: string): Promise<JoinResult> {
    channel = channel.toLowerCase()
    if (this.channelUsers.has(channel)) return { ok: true, members: this.getUsers(channel) }
    return new Promise<JoinResult>((resolve) => {
      let settled = false
      const settle = (result: JoinResult) => {
        if (settled) return
        settled = true
        resolve(result)
      }
      const list = this.joinResolvers.get(channel) ?? []
      list.push(settle)
      this.joinResolvers.set(channel, list)
      this.irc.join(channel)
      setTimeout(() => {
        if (settled) return
        this.log(`join ${channel} timed out`)
        settle({ ok: false, members: [], reason: 'timeout' })
      }, 5000).unref?.()
    })
  }

  async leave(channel: string): Promise<boolean> {
    channel = channel.toLowerCase()
    return new Promise<boolean>((resolve) => {
      const list = this.partResolvers.get(channel) ?? []
      list.push(resolve)
      this.partResolvers.set(channel, list)
      this.irc.part(channel)
      setTimeout(() => resolve(false), 5000).unref?.()
    })
  }

  say(target: string, text: string): { chunks: number; mode: 'single' | 'multiline' } {
    if (text.length <= MULTILINE_LINE_BYTES && !text.includes('\n')) {
      this.irc.say(target, text)
      this.recordOwnMessage(target, text)
      return { chunks: 1, mode: 'single' }
    }

    const batches = packMultilineBatches(text, { maxBytes: this.multilineMaxBytes, maxLines: this.multilineMaxLines })
    let wireCount = 0
    for (const lines of batches) {
      wireCount += lines.length
      const only = lines[0]
      if (lines.length === 1 && only) {
        // A one-line batch is just a message.
        this.irc.say(target, only.body)
        continue
      }
      const id = newBatchId()
      this.irc.raw('BATCH', `+${id}`, 'draft/multiline', target)
      for (const { body, concat } of lines) {
        const tagStr = concat ? `batch=${id};draft/multiline-concat` : `batch=${id}`
        this.irc.connection.write(`@${tagStr} PRIVMSG ${target} :${body}`)
      }
      this.irc.raw('BATCH', `-${id}`)
      this.log(`multiline outbound to ${target} as batch ${id} (${lines.length} lines, ${lines.reduce((n, l) => n + Buffer.byteLength(l.body, 'utf8'), 0)} bytes)`)
    }
    this.recordOwnMessage(target, text)
    return { chunks: wireCount, mode: 'multiline' }
  }

  // Our own messages never come back to us: handleMessage drops self and we don't
  // negotiate echo-message. Timestamp is ours, not the server's — see
  // ringHasNearDuplicate.
  private recordOwnMessage(target: string, text: string): void {
    const msg: IrcMessage = {
      channel: target.toLowerCase(),
      sender: this.nick,
      text,
      ts: new Date().toISOString(),
      isDirect: targetIsDirect(target),
    }
    this.recordMessage(msg, true)
  }

  async whoisChannels(): Promise<string[] | null> {
    return new Promise<string[] | null>((resolve) => {
      this.irc.whois(this.nick, (event: { channels?: string }) => {
        if (!event.channels) { resolve([]); return }
        const list = event.channels
          .split(' ')
          .map((ch: string) => ch.replace(/^[@+%&~]+/, ''))
          .filter(Boolean)
          .sort()
        resolve(list)
      })
      setTimeout(() => resolve(null), this.whoisTimeoutMs).unref?.()
    })
  }

  getHistory(key: string, limit = 20): IrcMessage[] {
    const buf = this.history.get(key.toLowerCase()) ?? []
    return buf.slice(-limit)
  }

  async chathistoryLatest(target: string, limit: number): Promise<IrcMessage[] | null> {
    if (!this.chathistoryCapActive) return null
    if (limit <= 0) return []
    const key = target.toLowerCase()
    const prev = this.chathistoryQueriesByTarget.get(key) ?? Promise.resolve(null as IrcMessage[] | null)
    const next = prev.catch(() => null).then(() => this.sendChathistoryQuery(target, limit))
    this.chathistoryQueriesByTarget.set(key, next)
    void next.finally(() => {
      if (this.chathistoryQueriesByTarget.get(key) === next) this.chathistoryQueriesByTarget.delete(key)
    })
    return next
  }

  private async sendChathistoryQuery(target: string, limit: number): Promise<IrcMessage[] | null> {
    const key = target.toLowerCase()
    // Wait for any in-flight JOIN auto-replay window for this target to close first.
    // The pending-join guard would otherwise consume the explicit query's batch and the
    // query would time out into an empty fallback.
    const pending = this.pendingJoinReplays.get(key)
    if (pending) await pending.done
    return new Promise<IrcMessage[] | null>((resolve) => {
      const timer = setTimeout(() => {
        const list = this.chathistoryResolvers.get(key)
        if (list) {
          const idx = list.findIndex(r => r.resolve === resolve)
          if (idx !== -1) list.splice(idx, 1)
          if (list.length === 0) this.chathistoryResolvers.delete(key)
        }
        this.chathistorySkipNextBatch.add(key)
        this.log(`chathistory query timed out for ${target} after ${this.chathistoryQueryTimeoutMs}ms — falling back`)
        resolve(null)
      }, this.chathistoryQueryTimeoutMs)
      timer.unref?.()
      const list = this.chathistoryResolvers.get(key) ?? []
      list.push({ resolve, timer, limit })
      this.chathistoryResolvers.set(key, list)
      this.irc.raw('CHATHISTORY', 'LATEST', target, '*', String(this.chathistoryWireLimit(limit)))
    })
  }

  private chathistoryServerMax(): number {
    const raw = this.irc.network?.supports?.('CHATHISTORY')
    const n = typeof raw === 'string' ? parseInt(raw, 10) : NaN
    return Number.isFinite(n) && n > 0 ? n : CHATHISTORY_DEFAULT_MAX
  }

  private chathistoryWireLimit(limit: number): number {
    const want = Math.max(limit * CHATHISTORY_OVERFETCH_FACTOR, CHATHISTORY_OVERFETCH_FLOOR)
    return Math.min(want, this.chathistoryServerMax())
  }

  getUsers(channel: string): string[] {
    const set = this.channelUsers.get(channel.toLowerCase())
    return set ? [...set].sort() : []
  }

  getTopic(channel: string): string | undefined { return this.topics.get(channel.toLowerCase()) }

  getUnread(): ReadonlyMap<string, UnreadInfo> { return this.unread }
  ackUnread(key: string): void { this.unread.delete(key.toLowerCase()) }
  clearDedupeCache(): void { this.seenFingerprints.clear() }

  quit(): void {
    this.quitting = true
    if (this.nickRetryTimer) clearTimeout(this.nickRetryTimer)
    this.nickRetryTimer = null
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.irc.quit()
  }

  on(event: 'message', handler: (msg: IrcMessage, meta: MessageMeta) => void): void
  on(event: 'membership', handler: (kind: 'join' | 'leave' | 'nick', nick: string, channel: string, extras: MembershipExtras) => void): void
  on(event: 'topic', handler: (channel: string, topic: string, setter: string) => void): void
  on(event: 'system', handler: (kind: SystemKind, content: SystemContent) => void): void
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- implementation signature required by TS overload pattern
  on(event: string, handler: (...args: any[]) => void): void {
    if (event === 'message') this.messageHandlers.push(handler)
    else if (event === 'membership') this.membershipHandlers.push(handler)
    else if (event === 'topic') this.topicHandlers.push(handler)
    else if (event === 'system') this.systemHandlers.push(handler)
  }

  // ---- Logging -----------------------------------------------------------

  private log(msg: string): void {
    process.stderr.write(`roost-irc[${this.nick}]: ${msg}\n`)
  }

  // ---- State helpers -----------------------------------------------------

  private pushHistory(key: string, msg: IrcMessage): void {
    const buf = this.history.get(key) ?? []
    buf.push(msg)
    while (buf.length > this.historySize) buf.shift()
    this.history.set(key, buf)
  }

  private msgFingerprint(msg: IrcMessage): string {
    return `${msg.sender}|${msg.ts}|${msg.text}`
  }

  private addFingerprint(msg: IrcMessage): void {
    let set = this.seenFingerprints.get(msg.channel)
    if (!set) {
      set = new Set()
      this.seenFingerprints.set(msg.channel, set)
    }
    const fp = this.msgFingerprint(msg)
    if (set.has(fp)) return
    set.add(fp)
    while (set.size > this.historySize) set.delete(set.values().next().value!)
  }

  // Matched on sender+text since our timestamp and the server's differ. Coarse:
  // identical text twice inside the window collapses to one entry.
  private ringHasNearDuplicate(msg: IrcMessage, windowMs = OWN_MESSAGE_DEDUPE_WINDOW_MS): boolean {
    const buf = this.history.get(msg.channel)
    if (!buf) return false
    const at = Date.parse(msg.ts)
    for (let i = buf.length - 1; i >= 0; i--) {
      const prev = buf[i]
      if (prev.sender !== msg.sender || prev.text !== msg.text) continue
      if (Math.abs(Date.parse(prev.ts) - at) <= windowMs) return true
    }
    return false
  }

  private hasFingerprint(msg: IrcMessage): boolean {
    return this.seenFingerprints.get(msg.channel)?.has(this.msgFingerprint(msg)) ?? false
  }

  private ensureChannelSet(channel: string): Set<string> {
    let set = this.channelUsers.get(channel)
    if (!set) {
      set = new Set()
      this.channelUsers.set(channel, set)
    }
    return set
  }

  // Record a message in history and dedupe set. Always sets msg.mention (text-only regex).
  // Increments unread only for non-historical, non-empty-sender messages.
  // Returns true iff the message body contains a nick mention (same value as msg.mention after the call).
  private recordMessage(msg: IrcMessage, historical = false): boolean {
    const isMention = this.nickMentionRegex.test(msg.text)
    msg.mention = isMention
    this.pushHistory(msg.channel, msg)
    this.addFingerprint(msg)
    if (!historical && msg.sender !== '') {
      const prev = this.unread.get(msg.channel)
      this.unread.set(msg.channel, {
        count: (prev?.count ?? 0) + 1,
        lastSender: msg.sender,
        lastPreview: msg.text,
        mentionCount: (prev?.mentionCount ?? 0) + (isMention ? 1 : 0),
        lastMentionSender: isMention ? msg.sender : (prev?.lastMentionSender ?? ''),
        lastMentionPreview: isMention ? msg.text : (prev?.lastMentionPreview ?? ''),
      })
      return isMention
    }
    return false
  }

  // ---- Typed event emitters ----------------------------------------------

  private emitMessage(msg: IrcMessage, meta: MessageMeta): void {
    for (const h of this.messageHandlers) h(msg, meta)
  }

  private emitMembership(kind: 'join' | 'leave' | 'nick', nick: string, channel: string, extras: MembershipExtras = {}): void {
    for (const h of this.membershipHandlers) h(kind, nick, channel, extras)
  }

  private emitSystem(kind: SystemKind, content: SystemContent): void {
    for (const h of this.systemHandlers) h(kind, content)
  }

  // ---- IRC event handler registration ------------------------------------

  private registerHandlers(): void {
    this.irc.on('registered', () => this.handleRegistered())
    this.irc.on('join', (e: JoinEvent) => this.handleJoin(e))
    this.irc.on('userlist', (e: UserlistEvent) => this.handleUserlist(e))
    this.irc.on('topic', (e: TopicEvent) => this.handleTopic(e))
    this.irc.on('part', (e: PartEvent) => this.handlePart(e))
    this.irc.on('kick', (e: KickEvent) => this.handleKick(e))
    this.irc.on('quit', (e: QuitEvent) => this.handleQuit(e))
    this.irc.on('nick', (e: NickEvent) => this.handleNick(e))
    this.irc.on('message', (e: MessageEvent) => this.handleMessage(e))
    this.irc.on('batch end draft/multiline', (e: BatchEndEvent) => this.handleMultilineBatch(e))
    this.irc.on(`batch end ${BATCH_TYPE_CHATHISTORY}`, (e: BatchEndEvent) => this.handleChathistoryBatch(e))
    // A rejected batch (e.g. FAIL BATCH MULTILINE_MAX_BYTES) is dropped whole by the
    // server; without this the loss is invisible.
    this.irc.on('unknown command', (cmd: { command?: string; params?: string[] }) => {
      if (cmd?.command === 'FAIL') this.log(`server FAIL ${(cmd.params ?? []).join(' ')}`)
      // Join rejections irc-framework has no named event for. Params: <me> <channel> :<reason>.
      const code = cmd?.command ?? ''
      if (UNMAPPED_JOIN_ERRORS.has(code)) {
        const params = cmd.params ?? []
        if (params[1]) this.handleJoinRejected(params[1], `${code} ${params[params.length - 1] ?? ''}`.trim())
      }
    })
    // Join rejections irc-framework maps to named 'irc error' events. Without
    // this a rejected JOIN looks like a 5s timeout and the reason is lost.
    this.irc.on('irc error', (e: { error?: string; channel?: string; reason?: string }) => {
      const code = e?.error ? MAPPED_JOIN_ERRORS[e.error] : undefined
      if (code && e.channel) this.handleJoinRejected(e.channel, `${code} ${e.reason ?? e.error}`.trim())
    })
    this.irc.on('socket close', () => this.handleSocketClose())
    this.irc.on('socket error', (err: Error) => this.handleSocketError(err))
    // Forensic lifecycle events — surfaced for permbot's on-disk log. See SystemKind
    // declaration for why these are exposed despite being noisy.
    this.irc.on('ping', (e: { message?: string }) => this.emitSystem('ping', `PING received${e?.message ? ' ' + e.message : ''}, PONG sent`))
    this.irc.on('pong', (e: { message?: string }) => this.emitSystem('pong', `PONG received${e?.message ? ' ' + e.message : ''}`))
    this.irc.on('cap ls', (e: { capabilities?: Record<string, string | boolean> }) => {
      const names = e?.capabilities ? Object.keys(e.capabilities).sort().join(',') : ''
      this.emitSystem('cap-ls', `CAP LS: ${names || '(empty)'}`)
    })
    this.irc.on('cap ack', (e: { capabilities?: string[] | Record<string, unknown> }) => {
      const caps = Array.isArray(e?.capabilities) ? e.capabilities : Object.keys(e?.capabilities ?? {})
      this.emitSystem('cap-ack', `CAP ACK: ${caps.sort().join(',') || '(none)'}`)
    })
    this.irc.on('cap nak', (e: { capabilities?: string[] | Record<string, unknown> }) => {
      const caps = Array.isArray(e?.capabilities) ? e.capabilities : Object.keys(e?.capabilities ?? {})
      this.emitSystem('cap-nak', `CAP NAK: ${caps.sort().join(',') || '(none)'}`)
    })
    // Registration-failure detection. irc-framework remaps these numerics to
    // NAMED events before emitting — it never emits the bare numeric — so we
    // listen on the names, not '432'/'433'. 432 ERR_ERRONEOUSNICKNAME →
    // 'nick invalid', 433 ERR_NICKNAMEINUSE → 'nick in use'. The library does
    // no auto-rename and leaves the socket open, so neither numeric recovers on
    // its own. 432 is permanent. 433 is usually a ghost: our previous connection
    // still holds the nick until the server times it out, so we close and retry
    // ourselves (see retryNickInUse) and only report failure once retries run out.
    // The !ircReady gate scopes this to the handshake: a post-registration /NICK
    // rejection is not a registration failure. (436 ERR_NICKCOLLISION has no
    // irc-framework event mapping and is a server-to-server numeric that a
    // single-server ergo never emits, so there's nothing to listen for.)
    const onNickReject = (code: number) => (e: { nick?: string; reason?: string }) => {
      if (this.ircReady) return
      if (code === 433 && this.retryNickInUse(e)) return
      this.failRegistration(code, e?.nick, e?.reason)
    }
    this.irc.on('nick invalid', onNickReject(432))
    this.irc.on('nick in use', onNickReject(433))
  }

  private failRegistration(code: number, nickArg?: string, reasonArg?: string): void {
    const retries = code === 433 && this.nickRetries > 0 ? this.nickRetries : undefined
    const nick = nickArg ?? this.nick
    const reason = reasonArg?.trim() || (code === 432 ? 'Erroneous nickname' : 'Nickname is already in use')
    this.failureReason = `${code} ${reason} for nick '${nick}'` +
      (retries !== undefined ? ` (gave up after ${retries} retries)` : '')
    this.emitSystem('registration-failed', { code, nick: nickArg, reason: reasonArg, retries })
  }

  private canRetryNick(): boolean {
    return !!this.connectOpts?.autoReconnect && this.nickRetries < this.nickRetryLimit
  }

  // Close the socket and reconnect after exponential backoff. Returns false when
  // retrying isn't enabled or the limit is spent, so the caller reports the failure.
  // The framework won't do this itself: its reconnect only fires after a socket that
  // registered cleanly, and a 433 leaves the socket open.
  private retryNickInUse(e: { nick?: string }): boolean {
    if (!this.canRetryNick()) return false
    if (this.nickRetryTimer) return true // a retry is already scheduled
    this.closingForNickRetry = true
    this.irc.connection.end(null, true)
    this.armNickRetry(e?.nick ?? this.nick)
    return true
  }

  private armNickRetry(nick: string): void {
    const waitMs = backoffMs(this.nickRetries, { baseMs: this.nickRetryBaseMs, maxMs: 30_000 })
    this.nickRetries++
    this.emitSystem('registration-retry',
      `nick '${nick}' in use, retry ${this.nickRetries}/${this.nickRetryLimit} in ${waitMs}ms`)
    this.nickRetryTimer = setTimeout(() => {
      this.nickRetryTimer = null
      // The close that precedes this normally already cleared it; don't let a missed one
      // swallow the next real disconnect.
      this.closingForNickRetry = false
      this.irc.connection.connect()
    }, waitMs)
  }

  // Schedules the next connection attempt after a drop. There is no attempt limit:
  // only quit() or a rejected registration ends it.
  private armReconnect(): void {
    if (!this.connectOpts?.autoReconnect || this.quitting) return
    if (!this.hasRegistered || this.failureReason !== null) return
    if (this.reconnectTimer || this.nickRetryTimer) return
    const waitMs = backoffMs(this.reconnectAttempts, this.reconnectBackoff)
    this.reconnectAttempts++
    this.emitSystem('reconnecting', `reconnect attempt ${this.reconnectAttempts} in ${waitMs}ms`)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.irc.connection.connect()
    }, waitMs)
  }

  // ergo replays a draft/multiline post as a BATCH nested inside another batch
  // (chathistory replay, JOIN auto-replay). irc-framework's dispatch() never executes
  // a line carrying its own `batch` tag, so the nested batch's id never registers and
  // every member under it is silently dropped. This reopens the nested batch ourselves
  // and splices one reassembled PRIVMSG into the outer batch's own cache
  // (cache()/hasCache()) so parseChathistoryBatch never needs to know this happened.
  private installNestedMultilineBatchIntake(): void {
    const handler = this.irc.command_handler
    const originalDispatch = handler.dispatch.bind(handler)
    handler.dispatch = (message: IrcRawMessage) => {
      let handled = false
      try {
        handled = this.tryNestedMultilineIntake(message)
      } catch (e) {
        // Rides on irc-framework internals — degrade instead of crashing the connection.
        // originalDispatch below still runs exactly once either way; see its own comment.
        this.log(`nested multiline batch intake failed, falling back to default dispatch: ${(e as Error)?.stack ?? e}`)
        this.emitSystem('multiline-intake-degraded', '[roost] multiline chathistory reassembly failed for one message — a replayed post here may be missing or incomplete')
      }
      // Outside the try, and called exactly once: originalDispatch synchronously runs
      // every downstream handler, so wrapping it here would turn a handler's own throw
      // into a second dispatch of the same line.
      if (!handled) originalDispatch(message)
    }
  }

  // True when `message` was fully consumed by nested-batch reconstruction (a nested
  // multiline BATCH marker or one of its members) and must not reach normal dispatch.
  private tryNestedMultilineIntake(message: IrcRawMessage): boolean {
    const outerBatchTag = message.tags?.['batch']
    if (message.command === 'BATCH') {
      const raw = message.params[0] ?? ''
      const id = raw.slice(1)
      if (outerBatchTag === undefined) {
        // A top-level batch closing — sweep any nested batch left open under it (a
        // truncated replay that never got its own inner end).
        if (raw.startsWith('-')) {
          for (const [innerId, nested] of this.nestedMultilineBatches) {
            if (nested.outerBatchId === id) this.nestedMultilineBatches.delete(innerId)
          }
        }
        return false
      }
      if (raw.startsWith('+') && message.params[1] === BATCH_TYPE_MULTILINE && id) {
        this.nestedMultilineBatches.set(id, {
          outerBatchId: outerBatchTag,
          target: message.params[2] ?? '',
          startNick: message.nick ?? '',
          startTags: message.tags ?? {},
          members: [],
        })
        return true
      }
      if (raw.startsWith('-') && this.nestedMultilineBatches.has(id)) {
        const nested = this.nestedMultilineBatches.get(id)!
        this.nestedMultilineBatches.delete(id)
        this.spliceReassembledMultiline(nested)
        return true
      }
      return false
    }
    if (outerBatchTag !== undefined && this.nestedMultilineBatches.has(outerBatchTag)) {
      this.nestedMultilineBatches.get(outerBatchTag)!.members.push({
        command: message.command,
        params: message.params,
        nick: message.nick ?? '',
        tags: message.tags ?? {},
      })
      return true
    }
    return false
  }

  private spliceReassembledMultiline(nested: NestedMultilineBatch): void {
    const privmsgs = nested.members.filter(m => m.command === 'PRIVMSG')
    if (privmsgs.length === 0) return
    const cacheKey = `batch.${nested.outerBatchId}`
    if (!this.irc.command_handler.hasCache(cacheKey)) return
    const text = reassembleMultilineBatch(privmsgs)
    const serverTimeMs = parseServerTimeTag(nested.startTags['time'])
    const tags = nested.startTags
    // irc-framework replays every batch command through executeCommand() as if it
    // arrived top-level, so this must duck-type a full IrcCommand (getTag included).
    const synthesized: BatchCommand & { getTag: (name: string) => string | undefined; ident: string; hostname: string } = {
      command: 'PRIVMSG',
      params: [nested.target, text],
      nick: privmsgs[0].nick || nested.startNick,
      ident: '',
      hostname: '',
      tags,
      reassembledFrom: privmsgs.length,
      getServerTime: () => serverTimeMs,
      getTag: (name: string) => tags[name.toLowerCase()],
    }
    this.irc.command_handler.cache(cacheKey).commands.push(synthesized)
  }

  // ---- IRC event handlers ------------------------------------------------

  private handleRegistered(): void {
    this.log('registered with the IRC server')
    this.nickRetries = 0
    this.failureReason = null
    // The server took us back, so the next drop is a new outage, even if a missing
    // cap stops us short of ready.
    this.outageAnnounced = false
    if (!this.parseMultilineCap()) return
    const enabled: string[] = this.irc.network?.cap?.enabled ?? []
    if (!enabled.includes('server-time')) {
      this.log(`server-time NOT enabled (server caps: ${enabled.join(',') || '(none)'})`)
      this.emitSystem('cap-missing', 'server-time cap not enabled by server')
      return
    }
    this.ircReady = true
    this.readySince = Date.now()
    this.logChathistoryCap()
    if (this.hasRegistered) {
      this.handleReconnect()
      return
    }
    this.hasRegistered = true
    this.emitSystem('registered', { nick: this.nick })
    for (const ch of this.autoJoin) {
      this.pendingRejoinChannels.add(ch.toLowerCase())
      this.irc.join(ch)
      this.log(`auto-joining ${ch}`)
    }
  }

  private parseMultilineCap(): boolean {
    const enabled: string[] = this.irc.network?.cap?.enabled ?? []
    const available: Map<string, string> = this.irc.network?.cap?.available ?? new Map()
    if (enabled.includes('draft/multiline')) {
      const val = available.get('draft/multiline') || ''
      for (const kv of val.split(',')) {
        if (!kv) continue
        const [k, v] = kv.split('=')
        const n = Number(v)
        if (!Number.isFinite(n) || n <= 0) {
          process.stderr.write(`[roost] draft/multiline cap: ignoring malformed value ${k}=${v}\n`)
          continue
        }
        if (k === 'max-lines') this.multilineMaxLines = n
        if (k === 'max-bytes') this.multilineMaxBytes = n
      }
      this.log(`draft/multiline enabled (max-lines=${this.multilineMaxLines}, max-bytes=${this.multilineMaxBytes})`)
      return true
    } else {
      this.log(`draft/multiline NOT enabled (server caps: ${enabled.join(',') || '(none)'})`)
      this.emitSystem('cap-missing', 'draft/multiline cap not enabled by server')
      return false
    }
  }

  private logChathistoryCap(): void {
    const available: Map<string, string> = this.irc.network?.cap?.available ?? new Map()
    this.chathistoryCapActive = !this.chathistoryDisabled && available.has(CAP_CHATHISTORY)
    if (this.chathistoryCapActive) {
      this.log(`${CAP_CHATHISTORY} advertised — mid-session channel_history will issue server queries`)
      return
    }
    const why = this.chathistoryDisabled ? ' (disabled via config)' : ''
    this.log(`${CAP_CHATHISTORY} not advertised${why} — channel_history falls back to local ring`)
    // A silent degrade to the ring is indistinguishable from success.
    if (!this.chathistoryDisabled) {
      this.emitSystem('cap-missing', `${CAP_CHATHISTORY} cap not advertised by server — channel_history is limited to this session's local ring`)
    }
  }

  private handleReconnect(): void {
    const snapshot = [...this.pendingRejoinChannels].sort()
    const content = snapshot.length > 0
      ? `[roost] reconnected to IRC — rejoining: ${snapshot.join(', ')}`
      : '[roost] reconnected to IRC'
    this.emitSystem('reconnected', content)
    for (const ch of snapshot) {
      this.irc.join(ch)
      this.log(`reconnect-rejoining ${ch}`)
    }
  }

  private handleJoin(event: JoinEvent): void {
    const channel = event.channel.toLowerCase()
    if (event.nick === this.nick) {
      this.log(`joined ${channel}`)
      this.pendingRejoinChannels.delete(channel)
      this.channelUsers.set(channel, new Set([this.nick]))
      this.markPendingJoinReplay(channel)
      // Defer resolution until handleUserlist fires with the complete NAMES list.
      // Guard with a 2s timeout in case the server never sends NAMES.
      if (this.joinResolvers.has(channel)) {
        const timer = setTimeout(() => {
          this.namesTimers.delete(channel)
          const list = this.joinResolvers.get(channel)
          if (list?.length) {
            this.log(`NAMES timeout for ${channel} — resolving with self only`)
            const members = this.getUsers(channel)
            for (const r of list) r({ ok: true, members })
            this.joinResolvers.delete(channel)
          }
        }, 2000)
        timer.unref?.()
        this.namesTimers.set(channel, timer)
      }
      return
    }
    this.ensureChannelSet(channel).add(event.nick)
    this.emitMembership('join', event.nick, channel)
  }

  private handleJoinRejected(rawChannel: string, reason: string): void {
    const channel = rawChannel.toLowerCase()
    // A channel the server refuses isn't asked for again on the next reconnect.
    this.pendingRejoinChannels.delete(channel)
    // These numerics also answer PART, MODE, etc. Only a pending join makes
    // this a join rejection. A duplicate JOIN's second reply finds none, too.
    const list = this.joinResolvers.get(channel)
    if (!list?.length) return
    this.log(`join ${channel} rejected: ${reason}`)
    for (const r of list) r({ ok: false, members: [], reason })
    this.joinResolvers.delete(channel)
  }

  private handleUserlist(event: UserlistEvent): void {
    const channel = event.channel.toLowerCase()
    const set = new Set<string>()
    for (const u of event.users ?? []) {
      if (u?.nick) set.add(u.nick)
    }
    this.channelUsers.set(channel, set)
    const members = this.getUsers(channel)
    this.log(`userlist for ${channel}: ${members.length} nicks (${members.join(', ')})`)
    const timer = this.namesTimers.get(channel)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.namesTimers.delete(channel)
    }
    const joinPending = (this.joinResolvers.get(channel)?.length ?? 0) > 0
    if (this.topics.has(channel)) {
      if (joinPending) this.resolveJoin(channel)
      return
    }
    // No 332 came with this JOIN, and servers don't volunteer 331. Ask, whether or not a
    // join is waiting: auto-join and rejoin register no resolver but still need the cache.
    if (this.topicQueryTimers.has(channel)) return
    this.irc.raw('TOPIC', channel)
    if (!joinPending) return
    // A waiting join resolves on the reply, or gives up after a beat with the topic unknown.
    const t = setTimeout(() => {
      this.topicQueryTimers.delete(channel)
      this.log(`topic query for ${channel} timed out`)
      this.resolveJoin(channel)
    }, TOPIC_QUERY_TIMEOUT_MS)
    t.unref?.()
    this.topicQueryTimers.set(channel, t)
  }

  private resolveJoin(channel: string): void {
    const list = this.joinResolvers.get(channel)
    if (!list?.length) return
    const members = this.getUsers(channel)
    for (const r of list) r({ ok: true, members })
    this.joinResolvers.delete(channel)
  }

  private handleTopic(event: TopicEvent): void {
    const channel = event.channel.toLowerCase()
    this.topics.set(channel, event.topic)
    const timer = this.topicQueryTimers.get(channel)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.topicQueryTimers.delete(channel)
      this.resolveJoin(channel)
    }
    if (event.nick) for (const h of this.topicHandlers) h(channel, event.topic, event.nick)
  }

  private handlePart(event: PartEvent): void {
    const channel = event.channel.toLowerCase()
    if (event.nick === this.nick) {
      const list = this.partResolvers.get(channel)
      if (list?.length) {
        for (const r of list) r(true)
        this.partResolvers.delete(channel)
      }
      this.pendingRejoinChannels.delete(channel)
      this.channelUsers.delete(channel)
      this.topics.delete(channel)
      this.unread.delete(channel)
      return
    }
    this.channelUsers.get(channel)?.delete(event.nick)
    this.emitMembership('leave', event.nick, channel, {
      reason: event.message ? `parted: ${event.message}` : 'parted',
    })
  }

  private handleKick(event: KickEvent): void {
    const channel = event.channel.toLowerCase()
    const victim = event.kicked
    if (victim === this.nick) {
      this.pendingRejoinChannels.delete(channel)
      this.channelUsers.delete(channel)
      this.topics.delete(channel)
      this.unread.delete(channel)
      return
    }
    this.channelUsers.get(channel)?.delete(victim)
    this.emitMembership('leave', victim, channel, {
      reason: `kicked${event.message ? ': ' + event.message : ''}`,
    })
  }

  private handleQuit(event: QuitEvent): void {
    if (event.nick === this.nick) {
      this.channelUsers.clear()
      // don't clear unread on quit — reconnect replays as historical, badges don't double-count
      return
    }
    for (const [chan, set] of this.channelUsers) {
      if (set.delete(event.nick)) {
        this.emitMembership('leave', event.nick, chan, {
          reason: event.message ? `quit: ${event.message}` : 'quit',
        })
      }
    }
  }

  private handleNick(event: NickEvent): void {
    if (event.nick === this.nick) return
    const oldKey = event.nick.toLowerCase()
    const newKey = event.new_nick.toLowerCase()
    let hadState = false

    for (const [, set] of this.channelUsers) {
      if (set.delete(event.nick)) {
        set.add(event.new_nick)
        hadState = true
      }
    }

    const hist = this.history.get(oldKey)
    if (hist !== undefined) {
      this.history.delete(oldKey)
      this.history.set(newKey, hist)
      hadState = true
    }

    const ur = this.unread.get(oldKey)
    if (ur !== undefined) {
      this.unread.delete(oldKey)
      this.unread.set(newKey, ur)
      hadState = true
    }

    if (hadState) {
      this.emitMembership('nick', event.nick, '', { newNick: event.new_nick })
    }
  }

  private handleMessage(event: MessageEvent): void {
    if (event.nick === this.nick) return
    if (event.batch?.type === 'draft/multiline') return
    if (event.batch?.type === BATCH_TYPE_CHATHISTORY) return
    const isDirect = targetIsDirect(event.target)
    const channel = isDirect ? event.nick.toLowerCase() : event.target.toLowerCase()
    const ts = event.tags?.['time'] ?? new Date().toISOString()
    const msg: IrcMessage = { channel, sender: event.nick, text: event.message, ts, isDirect }
    const mention = this.recordMessage(msg)
    this.emitMessage(msg, mention ? { mention: true } : {})
  }

  private handleMultilineBatch(event: BatchEndEvent): void {
    const rawTarget = event.params[0]
    if (!rawTarget) return
    const cmds = event.commands.filter(c => c.command === 'PRIVMSG')
    if (cmds.length === 0) return
    const sender = cmds[0].nick
    if (sender === this.nick) return
    const text = reassembleMultilineBatch(cmds)
    const isDirect = targetIsDirect(rawTarget)
    const channel = isDirect ? sender.toLowerCase() : rawTarget.toLowerCase()
    const serverTimeMs = cmds[0].getServerTime?.()
    const ts = (serverTimeMs ? new Date(serverTimeMs) : new Date()).toISOString()
    const msg: IrcMessage = { channel, sender, text, ts, isDirect }
    const mention = this.recordMessage(msg)
    this.emitMessage(msg, { buffered: cmds.length > 1, chunkCount: cmds.length, ...(mention ? { mention: true } : {}) })
  }

  private handleChathistoryBatch(event: BatchEndEvent): void {
    const target = event.params[0]
    if (!target) return
    const key = target.toLowerCase()

    // Pending-join guard: ergo pushes an auto-replay batch on JOIN even when the
    // agent has an explicit chathistoryLatest() in flight for the same channel.
    // chathistoryLatest awaits the pending-join clear before sending, so we can
    // safely consume this batch as the auto-replay without racing the explicit
    // query's response.
    if (this.pendingJoinReplays.has(key)) {
      this.clearPendingJoinReplay(key)
      this.emitAutoReplayBatch(event.commands, target)
      return
    }

    // A previous query timed out — drop one late batch to keep it from satisfying
    // a subsequent query's resolver with stale data. FIFO socket delivery means a
    // single skip is sufficient.
    if (this.chathistorySkipNextBatch.has(key)) {
      this.chathistorySkipNextBatch.delete(key)
      return
    }

    const list = this.chathistoryResolvers.get(key)
    if (list && list.length > 0) {
      const { resolve, timer, limit } = list.shift()!
      if (list.length === 0) this.chathistoryResolvers.delete(key)
      clearTimeout(timer)
      const msgs = this.parseChathistoryBatch(event.commands, target, { applyJoinFilters: false })
      // A short reply alone is ambiguous; returning less than the ring holds is not.
      const ringDepth = Math.min(this.getHistory(key, limit).length, limit)
      if (msgs.length < ringDepth) {
        this.emitSystem(
          'chathistory-short',
          `[roost] channel_history for ${target}: server returned ${msgs.length} messages for a limit of ${limit} (asked the wire for ${this.chathistoryWireLimit(limit)}), fewer than the ${ringDepth} held locally`,
        )
      }
      resolve(msgs.slice(-limit))
      return
    }

    this.emitAutoReplayBatch(event.commands, target)
  }

  private emitAutoReplayBatch(commands: BatchCommand[], target: string): void {
    const msgs = this.parseChathistoryBatch(commands, target, { applyJoinFilters: true })
    for (const msg of msgs) {
      const meta = historicalMeta(msg)
      // Already ringed by say(), under our clock, so the fingerprint won't match.
      // Notify regardless: a rejoining agent needs its own words back.
      if (msg.sender === this.nick) {
        if (!this.ringHasNearDuplicate(msg)) this.recordMessage(msg, true)
        this.emitMessage(msg, meta)
        continue
      }
      if (this.hasFingerprint(msg)) {
        this.log(`chathistory dedup skip ${msg.sender}@${msg.channel} ${msg.ts}`)
        continue
      }
      this.recordMessage(msg, true)
      this.emitMessage(msg, meta)
    }
  }

  private parseChathistoryBatch(
    commands: BatchCommand[],
    target: string,
    opts: { applyJoinFilters: boolean },
  ): IrcMessage[] {
    const cutoffMs = opts.applyJoinFilters && this.joinHistoryMinutes > 0
      ? Date.now() - this.joinHistoryMinutes * 60_000
      : 0
    // Channel batches (target starts with '#') always carry channel messages. Nick-keyed
    // batches always carry DMs between us and that peer; key all rows under the peer nick.
    const isDirect = targetIsDirect(target)
    const channelKey = target.toLowerCase()
    const batch: IrcMessage[] = []
    for (const c of commands) {
      if (c.command !== 'PRIVMSG') continue
      const sender = c.nick
      if (!sender) continue
      if (HISTORY_SERVICE_SENDERS.has(sender.toLowerCase())) continue
      const text = c.params[c.params.length - 1] ?? ''
      const serverTimeMs = c.getServerTime?.()
      if (cutoffMs > 0 && serverTimeMs !== undefined && serverTimeMs < cutoffMs) continue
      const ts = (serverTimeMs ? new Date(serverTimeMs) : new Date()).toISOString()
      const msg: IrcMessage = { channel: channelKey, sender, text, ts, isDirect }
      msg.mention = this.nickMentionRegex.test(text)
      if (c.reassembledFrom !== undefined) msg.reassembledFrom = c.reassembledFrom
      batch.push(msg)
    }
    return opts.applyJoinFilters && this.joinHistoryLines > 0 ? batch.slice(-this.joinHistoryLines) : batch
  }

  // pendingJoinReplayMs (set from ClientConfig, default 500ms): window we expect a
  // chathistory auto-replay batch within after self-JOIN. chathistoryLatest awaits
  // this before sending its query; if no auto-replay arrives (empty channel, no
  // history), the timer fires and the awaiting query proceeds. Default tuned for
  // loopback ergo (~100ms in practice); raise via ROOST_IRC_PENDING_JOIN_REPLAY_MS
  // for higher-latency remote daemons.
  private markPendingJoinReplay(channel: string): void {
    this.clearPendingJoinReplay(channel)
    let resolveDone!: () => void
    const done = new Promise<void>((r) => { resolveDone = r })
    const timer = setTimeout(() => {
      this.pendingJoinReplays.delete(channel)
      resolveDone()
    }, this.pendingJoinReplayMs)
    timer.unref?.()
    this.pendingJoinReplays.set(channel, { timer, done, resolve: resolveDone })
  }

  private clearPendingJoinReplay(channel: string): void {
    const entry = this.pendingJoinReplays.get(channel)
    if (entry !== undefined) {
      clearTimeout(entry.timer)
      entry.resolve()
      this.pendingJoinReplays.delete(channel)
    }
  }

  private handleSocketClose(): void {
    this.log('socket closed')
    for (const channel of this.channelUsers.keys()) this.pendingRejoinChannels.add(channel)
    this.channelUsers.clear()
    this.topics.clear()
    for (const t of this.topicQueryTimers.values()) clearTimeout(t)
    this.topicQueryTimers.clear()
    // Pre-empt pending resolvers; stale setTimeouts still fire but calling resolve() again is a no-op.
    for (const list of this.joinResolvers.values()) for (const r of list) r({ ok: false, members: [], reason: 'disconnected' })
    this.joinResolvers.clear()
    for (const list of this.partResolvers.values()) for (const r of list) r(false)
    this.partResolvers.clear()
    for (const list of this.chathistoryResolvers.values()) {
      for (const r of list) { clearTimeout(r.timer); r.resolve(null) }
    }
    this.chathistoryResolvers.clear()
    this.chathistoryQueriesByTarget.clear()
    this.chathistorySkipNextBatch.clear()
    this.nestedMultilineBatches.clear()
    for (const entry of this.pendingJoinReplays.values()) {
      clearTimeout(entry.timer)
      entry.resolve()
    }
    this.pendingJoinReplays.clear()
    this.chathistoryCapActive = false
    this.ircReady = false
    // A session that lasted starts the backoff over; one dropped right away doesn't,
    // so a flapping server isn't hammered.
    if (this.readySince !== null && Date.now() - this.readySince > this.reconnectStableMs) this.reconnectAttempts = 0
    this.readySince = null
    if (this.closingForNickRetry) {
      // Our own close to retry a 433; the registration-retry event already said so.
      this.closingForNickRetry = false
      return
    }
    if (this.nickRetries > 0 && !this.nickRetryTimer && this.failureReason === null) {
      // A retry's connect died before any 433 (server down again), so nothing else
      // will re-arm it. Keep going on the same limit.
      if (this.canRetryNick()) {
        this.armNickRetry(this.nick)
        return
      }
      // Out of retries. A client that never registered gives up with the reason. One
      // that had is facing an unreachable server, so it goes back to reconnecting.
      if (!this.hasRegistered) {
        this.failRegistration(433, this.nick)
        return
      }
      this.nickRetries = 0
    }
    // Once per outage: every failed attempt closes a socket too.
    if (!this.outageAnnounced) this.emitSystem('disconnected', '[roost] disconnected from IRC')
    this.outageAnnounced = this.hasRegistered
    this.armReconnect()
  }

  private handleSocketError(err: Error): void {
    this.log(`socket error: ${err.message}`)
  }
}
