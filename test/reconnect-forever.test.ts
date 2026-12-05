import { describe, it, expect } from 'bun:test'
import * as net from 'node:net'
import * as impl from '../src/irc-client-impl.js'
import type { ClientConfig, SystemContent, SystemKind } from '../src/irc-client.js'
import { startErgoDedicated, isErgoAvailable, type ErgoContext } from './helpers/ergo.js'
import { startMcpInProcess } from './helpers/mcp-inprocess.js'
import { connectPeer } from './helpers/peer.js'
import { eventPredicate, messagePredicate } from './helpers/mcp-core.js'
import { sleep } from './helpers/tool.js'

const FAST = { reconnectBaseMs: 5, reconnectMaxMs: 20, reconnectJitterMinMs: 0, reconnectJitterMaxMs: 5 }
// The highest retry limit any connection used to have.
const OLD_LIMIT = 30

const { RoostIrcClientImpl } = impl
type Client = impl.RoostIrcClientImpl

function config(nick: string, extra: Partial<ClientConfig> = {}): ClientConfig {
  return { nick, autoJoin: [], historySize: 10, joinHistoryLines: 0, joinHistoryMinutes: 0, ...FAST, ...extra }
}

type Events = Array<{ kind: SystemKind; content: SystemContent }>

function start(ergo: ErgoContext, cfg: ClientConfig): { client: Client; events: Events } {
  const client = new RoostIrcClientImpl(cfg)
  const events: Events = []
  client.on('system', (kind, content) => { events.push({ kind, content }) })
  client.connect({ host: ergo.host, port: ergo.port, nick: cfg.nick, autoReconnect: true })
  return { client, events }
}

const count = (events: Events, kind: SystemKind) => events.filter(e => e.kind === kind).length

async function until(predicate: () => boolean, what: string, deadlineMs = 15_000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > deadlineMs) throw new Error(`timed out waiting for ${what}`)
    await sleep(10)
  }
}

describe('backoffMs', () => {
  const opts = { baseMs: 1000, maxMs: 300_000, jitterMinMs: 1000, jitterMaxMs: 6000 }

  it('doubles from the base and caps at the max, plus jitter', () => {
    expect([0, 1, 2, 8, 9, 10_000].map(n => impl.backoffMs(n, opts, () => 0)))
      .toEqual([2000, 3000, 5000, 257_000, 301_000, 301_000])
    expect(impl.backoffMs(20, opts, () => 0.9999)).toBe(305_999)
  })

  it('adds no jitter when none is asked for', () => {
    expect(impl.backoffMs(3, { baseMs: 1000, maxMs: 30_000 })).toBe(8000)
  })
})

describe.if(isErgoAvailable())('reconnect without limit', () => {
  it('agent rejoins after an outage longer than the old retry limit', async () => {
    const ergo = (await startErgoDedicated())!
    try {
      const mcp = await startMcpInProcess(ergo, 'rf-agent', { autoReconnect: true, backoff: FAST })
      await mcp.client.callTool({ name: 'channel_join', arguments: { channel: '#rf-agent' } })

      await ergo.kill()
      // The worker doesn't get 'reconnecting' as a notification, so count wall time:
      // at 20-25ms a try this is well over the old limit.
      await sleep(OLD_LIMIT * 25 * 3)
      expect(mcp.notifications.filter(n => n.meta.event === 'disconnected').length).toBe(1)
      await ergo.restart()

      await mcp.waitForNotification(eventPredicate('reconnected'), 15_000)
      const peer = await connectPeer(ergo, 'rf-agent-peer')
      await peer.joinChannel('#rf-agent')
      peer.say('#rf-agent', 'back again')
      await mcp.waitForNotification(messagePredicate({ channel: '#rf-agent', content: 'back again' }), 10_000)
      expect(mcp.notifications.filter(n => n.meta.event === 'disconnected').length).toBe(1)
    } finally {
      await ergo.cleanup()
    }
  }, 40_000)

  it('keeps trying past the old limit and announces the outage once', async () => {
    const ergo = (await startErgoDedicated())!
    const { client, events } = start(ergo, config('rf-count', { autoJoin: ['#rf-count'] }))
    try {
      await until(() => client.isJoined('#rf-count'), 'first join')
      await ergo.kill()
      await until(() => count(events, 'reconnecting') > OLD_LIMIT + 5, 'attempts past the old limit')
      await ergo.restart()
      await until(() => client.isJoined('#rf-count'), 'rejoin')
      expect(count(events, 'disconnected')).toBe(1)
    } finally {
      client.quit()
      await ergo.cleanup()
    }
  }, 40_000)

  it('survives drops right after registering, keeping its channels', async () => {
    const ergo = (await startErgoDedicated())!
    const { client, events } = start(ergo, config('rf-flap', { autoJoin: ['#rf-flap'] }))
    // Both events fire just before the JOINs go out, so cutting the socket there loses
    // them: first the auto-join, then the rejoin.
    let drops = 0
    client.on('system', kind => {
      if ((kind === 'registered' || kind === 'reconnected') && drops < 2) {
        drops++
        ;(client as unknown as { irc: { connection: { end(data: null, hadError: boolean): void } } })
          .irc.connection.end(null, true)
      }
    })
    try {
      await until(() => client.isJoined('#rf-flap'), 'join after two early drops')
      expect(drops).toBe(2)
      expect(count(events, 'reconnected')).toBe(2)
    } finally {
      client.quit()
      await ergo.cleanup()
    }
  }, 30_000)

  it('keeps trying when the port closes the socket before registration', async () => {
    const ergo = (await startErgoDedicated())!
    const { client, events } = start(ergo, config('rf-prereg'))
    let hits = 0
    const rude = net.createServer(socket => { hits++; socket.destroy() })
    try {
      await until(() => client.isReady(), 'registration')
      await ergo.kill()
      await new Promise<void>(res => rude.listen(ergo.port, ergo.host, () => res()))
      await until(() => hits >= 3, 'repeated attempts against a closing port')
      await new Promise<void>(res => rude.close(() => res()))
      await ergo.restart()
      await until(() => count(events, 'reconnected') === 1, 'reconnect')
    } finally {
      client.quit()
      rude.close()
      await ergo.cleanup()
    }
  }, 40_000)

  it('restarts the backoff only after a session that lasted', async () => {
    const ergo = (await startErgoDedicated())!
    const { client, events } = start(ergo, config('rf-stable', { reconnectStableMs: 1000 }))
    const attempts = () => events.filter(e => e.kind === 'reconnecting').map(e => String(e.content))
    const dropAndReturn = async (nth: number) => {
      const before = attempts().length
      await ergo.kill()
      await until(() => attempts().length > before, 'an attempt')
      const first = attempts()[before]
      await ergo.restart()
      await until(() => count(events, 'reconnected') === nth, `reconnect ${nth}`)
      return first
    }
    try {
      await until(() => client.isReady(), 'registration')
      await sleep(1200)
      expect(await dropAndReturn(1)).toStartWith('reconnect attempt 1 ')
      expect(await dropAndReturn(2)).not.toStartWith('reconnect attempt 1 ')
      await sleep(1200)
      expect(await dropAndReturn(3)).toStartWith('reconnect attempt 1 ')
    } finally {
      client.quit()
      await ergo.cleanup()
    }
  }, 40_000)

  it('an outage that outlasts the 433 retries falls back to reconnecting', async () => {
    const ergo = (await startErgoDedicated())!
    const nick = 'rf-ghost'
    // A slow reconnect loop, so the nick can be taken before its first attempt.
    const { client, events } = start(ergo, config(nick, {
      nickRetryLimit: 1, nickRetryBaseMs: 1000, reconnectBaseMs: 1500, reconnectMaxMs: 1500,
    }))
    try {
      await until(() => client.isReady(), 'registration')
      await ergo.kill()
      await ergo.restart()
      // Take the nick before the client's first attempt can, so that attempt draws a 433.
      await connectPeer(ergo, nick)
      await until(() => count(events, 'registration-retry') === 1, 'a 433 retry')
      await ergo.kill()
      const before = count(events, 'reconnecting')
      await until(() => count(events, 'reconnecting') > before + 2, 'the reconnect loop to take over')
      await ergo.restart()
      await until(() => client.isReady(), 'reconnect')
      expect(count(events, 'registration-failed')).toBe(0)
    } finally {
      client.quit()
      await ergo.cleanup()
    }
  }, 40_000)

  it('quit() during an outage stops the attempts', async () => {
    const ergo = (await startErgoDedicated())!
    const { client, events } = start(ergo, config('rf-quit'))
    try {
      await until(() => client.isReady(), 'registration')
      await ergo.kill()
      await until(() => count(events, 'reconnecting') >= 2, 'attempts')
      client.quit()
      const after = count(events, 'reconnecting')
      await sleep(300)
      expect(count(events, 'reconnecting')).toBe(after)
    } finally {
      client.quit()
      await ergo.cleanup()
    }
  }, 30_000)
})
