// Pure types — typed seam between the IRC client layer and the MCP layer.

import type { IrcMessage } from './irc-lib.js'
export type { IrcMessage }

export interface UnreadInfo {
  count: number
  lastSender: string
  lastPreview: string
  mentionCount: number
  lastMentionSender: string
  lastMentionPreview: string
}

export interface ClientConfig {
  nick: string
  autoJoin: string[]
  historySize: number
  joinHistoryLines: number
  joinHistoryMinutes: number
  whoisTimeoutMs?: number
  /** Suppress the chathistory cap request — forces the local-ring fallback path. Test hook. */
  chathistoryDisabled?: boolean
  /** Timeout for mid-session CHATHISTORY queries before falling back to the local ring. Default 2000ms. */
  chathistoryQueryTimeoutMs?: number
  /** Window we expect a chathistory auto-replay batch within after self-JOIN.
   *  chathistoryLatest awaits this before issuing its query so the auto-replay
   *  isn't stolen off the resolver queue. Default 500ms (tuned for loopback ergo;
   *  raise for higher-latency remote daemons). */
  pendingJoinReplayMs?: number
  /** How many times a registration rejected with 433 (nick in use) is retried before
   *  giving up. Needed because a reconnect can register before the server has dropped
   *  our previous connection, which still holds the nick. Default 12, about 4 minutes of
   *  backoff, which outlasts ergo's 2m30s idle disconnect. Only applies with autoReconnect. */
  nickRetryLimit?: number
  /** First backoff delay for a 433 retry; doubles each attempt up to 30s. Default 1000ms. */
  nickRetryBaseMs?: number
  /** First backoff delay for a reconnect; doubles each attempt up to reconnectMaxMs. Default 1000ms. */
  reconnectBaseMs?: number
  /** Cap on the doubling reconnect delay, before jitter. Default 5 minutes. */
  reconnectMaxMs?: number
  /** Random extra delay added to each reconnect, so clients don't return in lockstep.
   *  Default 1000-6000ms. */
  reconnectJitterMinMs?: number
  reconnectJitterMaxMs?: number
  /** How long a session has to stay registered for the next drop to start the backoff
   *  over. Default 5000ms. */
  reconnectStableMs?: number
}

// Extras attached to inbound message events (buffered = reassembled multiline batch).
export interface MessageMeta {
  buffered?: boolean
  chunkCount?: number
  historical?: boolean
  mention?: boolean
}

// Shared by the JOIN auto-replay path and channel_history's tool response — both
// build the same historical MessageMeta for a possibly-reassembled IrcMessage.
export function historicalMeta(msg: IrcMessage): MessageMeta {
  const meta: MessageMeta = { historical: true, mention: msg.mention }
  if (msg.reassembledFrom !== undefined) { meta.buffered = true; meta.chunkCount = msg.reassembledFrom }
  return meta
}

// Extras on membership events from join/part/kick/quit/nick.
export interface MembershipExtras {
  reason?: string
  newNick?: string
}

export interface ConnectOpts {
  host: string
  port: number
  nick: string
  username?: string
  gecos?: string
  /** Reconnect after a drop, with no attempt limit, until quit(). Starts once the
   *  client has registered; a failed first connect isn't retried. */
  autoReconnect?: boolean
}

// The 'lifecycle' kinds (ping/pong/reconnecting/cap-*) are forensic — the permbot
// listens to them and appends to its on-disk log so an operator can confirm post-hoc
// that PING/PONG handshakes are healthy and a disconnect was followed by a reconnect
// attempt. Without these, a permbot that drops at ~60s into a session leaves no trail
// to distinguish "missed PONG" from "cap-negotiation race" from "real network drop".
// Other consumers (the worker MCP) only need the registered/disconnected/reconnected
// signals and can ignore the lifecycle kinds.
export type SystemKind =
  | 'disconnected' | 'reconnected' | 'cap-missing' | 'chathistory-short' | 'registered' | 'registration-failed'
  | 'registration-retry' | 'ping' | 'pong' | 'reconnecting' | 'cap-ack' | 'cap-nak' | 'cap-ls' | 'multiline-intake-degraded'
// string for disconnected/reconnected/cap-missing/chathistory-short/ping/pong/reconnecting/cap-*/
// multiline-intake-degraded; { nick } for registered; { code, nick, reason } for registration-failed
// (reason is the server's text for the numeric, e.g. "Erroneous nickname"; retries is set when a
// 433 was retried that many times before giving up). registration-retry carries a string.
export type SystemContent = string | { code?: number; nick?: string; reason?: string; retries?: number }

export type MembershipKind = 'join' | 'leave' | 'nick'

export interface JoinResult {
  ok: boolean
  members: string[]
  // Set when ok is false: the server's rejection (e.g. "405 too many channels") or "timeout".
  reason?: string
}

export interface RoostIrcClient {
  // Fire-and-forget: MCP starts serving before IRC connects (returns isError until isReady()).
  // Use isReady() + on('system') to track connection state.
  connect(opts: ConnectOpts): void
  isReady(): boolean
  // Why registration was given up on (432, or 433 after the retry limit), or null while
  // connecting, retrying, or registered. Tool calls surface this instead of "still connecting".
  registrationFailure(): string | null

  join(channel: string): Promise<JoinResult>
  leave(channel: string): Promise<boolean>
  // Synchronous socket write — no protocol-level delivery ack for PRIVMSG.
  say(target: string, text: string): { chunks: number; mode: 'single' | 'multiline' }
  quit(): void
  whoisChannels(): Promise<string[] | null>

  // Served from local cache — no network round-trip.
  getHistory(key: string, limit?: number): IrcMessage[]

  // Server-authoritative history via IRCv3 CHATHISTORY LATEST. Returns null when the
  // server didn't advertise the chathistory cap (caller falls back to getHistory) or
  // when the query times out. Includes the requester's own outbound messages and
  // pre-startup activity; the local ring does not.
  chathistoryLatest(target: string, limit: number): Promise<IrcMessage[] | null>
  getUsers(channel: string): string[]
  // Topic as the server reported it: '' means it said there is none, undefined means unknown.
  getTopic(channel: string): string | undefined
  // Incremented on every non-historical inbound message; tool handlers read this to build the unread suffix.
  getUnread(): ReadonlyMap<string, UnreadInfo>
  ackUnread(key: string): void

  clearDedupeCache(): void

  // Returns true if the local cache shows we are currently in the channel.
  isJoined(channel: string): boolean

  on(event: 'message',    handler: (msg: IrcMessage, meta: MessageMeta) => void): void
  on(event: 'membership', handler: (kind: MembershipKind, nick: string, channel: string, extras: MembershipExtras) => void): void
  on(event: 'topic',      handler: (channel: string, topic: string, setter: string) => void): void
  on(event: 'system',     handler: (kind: SystemKind, content: SystemContent) => void): void
}

// Canonical "is this a DM" predicate: an IRC PRIVMSG target is a channel iff it
// starts with '#' (we don't care about '&'/'+'/'!' in this codebase). Used by
// the client's live and chathistory message paths and the dispatcher's
// hold-unjoined check. Keeping a single derivation drops the risk of them
// drifting on the DM/channel boundary.
export const targetIsDirect = (target: string): boolean => !target.startsWith('#')
