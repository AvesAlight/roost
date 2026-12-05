import { describe, it, expect, spyOn } from 'bun:test'
import { RoostIrcClientImpl } from '../src/irc-client-impl.js'
import { connectAndWait } from '../src/orchestrator/dispatch.js'
import type { ClientConfig, ConnectOpts, RoostIrcClient, SystemContent, SystemKind } from '../src/irc-client.js'
import { startErgoDedicated, isErgoAvailable } from './helpers/ergo.js'
import { connectPeer } from './helpers/peer.js'
import { sleep } from './helpers/tool.js'

const FAST = { reconnectBaseMs: 5, reconnectMaxMs: 20, reconnectJitterMinMs: 0, reconnectJitterMaxMs: 5 }

function makeClient(nick: string, extra: Partial<ClientConfig> = {}) {
  const client = new RoostIrcClientImpl({
    nick, autoJoin: [], historySize: 0, joinHistoryLines: 0, joinHistoryMinutes: 0, ...FAST, ...extra,
  })
  const events: Array<{ kind: SystemKind; content: SystemContent }> = []
  client.on('system', (kind, content) => { events.push({ kind, content }) })
  const count = (kind: SystemKind) => events.filter(e => e.kind === kind).length
  return { client, count }
}

async function until(predicate: () => boolean, what: string, deadlineMs = 10_000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > deadlineMs) throw new Error(`timed out waiting for ${what}`)
    await sleep(10)
  }
}

describe.if(isErgoAvailable())('first connect retry (real ergo)', () => {
  it('a client started while ergo is down registers and auto-joins once it is up', async () => {
    const ergo = (await startErgoDedicated())!
    await ergo.kill()
    const { client, count } = makeClient('fc-agent', { autoJoin: ['#fc-agent'] })
    try {
      client.connect({ host: ergo.host, port: ergo.port, nick: 'fc-agent', autoReconnect: true })
      await until(() => count('reconnecting') > 3, 'several attempts')
      await ergo.restart()
      await until(() => client.isJoined('#fc-agent'), 'auto-join')
      expect(count('registered')).toBe(1)
      expect(count('disconnected')).toBe(1)
      expect(count('registration-failed')).toBe(0)
    } finally {
      client.quit()
      await ergo.cleanup()
    }
  }, 30_000)

  it('connectAndWait resolves once a retried first connect registers', async () => {
    const ergo = (await startErgoDedicated())!
    await ergo.kill()
    const { client, count } = makeClient('fc-dispatch')
    try {
      const connected = connectAndWait(client,
        { host: ergo.host, port: ergo.port, nick: 'fc-dispatch', autoReconnect: true }, ['#fc-dispatch'])
      await until(() => count('reconnecting') > 3, 'several attempts')
      await ergo.restart()
      await connected
      expect(client.isJoined('#fc-dispatch')).toBe(true)
    } finally {
      client.quit()
      await ergo.cleanup()
    }
  }, 30_000)

  it('433 retries that run out while ergo is unreachable hand back to reconnecting', async () => {
    const ergo = (await startErgoDedicated())!
    const nick = 'fc-ghost'
    const { client, count } = makeClient(nick, { nickRetryLimit: 1, nickRetryBaseMs: 1000 })
    try {
      await connectPeer(ergo, nick)
      client.connect({ host: ergo.host, port: ergo.port, nick, autoReconnect: true })
      await until(() => count('registration-retry') === 1, 'a 433 retry')
      // Takes the nick's holder down with it; the retry then finds no server.
      await ergo.kill()
      await until(() => count('reconnecting') > 2, 'the reconnect loop to take over')
      await ergo.restart()
      await until(() => client.isReady(), 'registration')
      expect(count('registration-failed')).toBe(0)
    } finally {
      client.quit()
      await ergo.cleanup()
    }
  }, 30_000)
})

// A client that never gets anywhere on its own; the test drives its system events.
function fakeClient() {
  const handlers: Array<(kind: SystemKind, content: SystemContent) => void> = []
  const state = { ready: false }
  const client = {
    connect: () => {},
    isReady: () => state.ready,
    on: (_event: string, handler: (kind: SystemKind, content: SystemContent) => void) => { handlers.push(handler) },
  } as unknown as RoostIrcClient
  const emit = (kind: SystemKind, content: SystemContent = '') => { for (const h of handlers) h(kind, content) }
  return { client, state, emit }
}

// Starts connectAndWait, then fires every timer it armed, as if any amount of time had passed.
function connectThenExpireTimers(client: RoostIrcClient, opts: Partial<ConnectOpts>): Promise<void> {
  const armed: Array<() => void> = []
  const spy = spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => { armed.push(fn); return 0 }) as unknown as typeof setTimeout)
  let connected: Promise<void>
  try {
    connected = connectAndWait(client, { host: 'h', port: 1, nick: 'n', ...opts }, [])
  } finally {
    spy.mockRestore()
  }
  for (const fire of armed) fire()
  return connected
}

// How a promise stands now. Awaiting expect().rejects on one that never settles hangs bun.
function outcome(p: Promise<void>): Promise<string> {
  return Promise.race([p.then(() => 'resolved', (e: Error) => e.message), sleep(50).then(() => 'pending')])
}

describe('connectAndWait', () => {
  it('has no time limit with autoReconnect', async () => {
    const { client, emit } = fakeClient()
    const connected = connectThenExpireTimers(client, { autoReconnect: true })
    emit('registered')
    expect(await outcome(connected)).toBe('resolved')
  })

  it('still times out without autoReconnect', async () => {
    const { client } = fakeClient()
    expect(await outcome(connectThenExpireTimers(client, {}))).toContain('timed out')
  })

  it('rejects when a missing cap stops the client short of ready', async () => {
    const { client, emit } = fakeClient()
    const connected = connectThenExpireTimers(client, { autoReconnect: true })
    emit('cap-missing', 'server-time cap not enabled by server')
    expect(await outcome(connected)).toContain('server-time cap not enabled')
  })

  it('ignores a cap notice from a client that is ready', async () => {
    const { client, state, emit } = fakeClient()
    const connected = connectThenExpireTimers(client, { autoReconnect: true })
    state.ready = true
    emit('cap-missing', 'draft/chathistory cap not advertised')
    emit('registered')
    expect(await outcome(connected)).toBe('resolved')
  })
})
