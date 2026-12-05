import { describe, it, expect } from 'bun:test'
import { join } from 'node:path'
import { startErgoDedicated, isErgoAvailable } from './helpers/ergo.js'
import { sleep } from './helpers/tool.js'

async function until(predicate: () => boolean, what: string, deadlineMs = 15_000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > deadlineMs) throw new Error(`timed out waiting for ${what}`)
    await sleep(10)
  }
}

describe.if(isErgoAvailable())('MCP process exits when its stdin closes', () => {
  for (const outage of [false, true]) {
    it(outage ? 'during an ergo outage' : 'while connected', async () => {
      const ergo = (await startErgoDedicated())!
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('ROOST_')))
      const proc = Bun.spawn(['bun', 'run', join(import.meta.dirname, '..', 'src', 'irc-server.ts')], {
        env: { ...env, ROOST_IRC_SERVER: ergo.host, ROOST_IRC_PORT: String(ergo.port), ROOST_IRC_NICK: 'rf-orphan' },
        stdin: 'pipe',
        stdout: 'ignore',
        stderr: 'pipe',
      })
      let log = ''
      void (async () => { for await (const chunk of proc.stderr) log += new TextDecoder().decode(chunk) })()
      try {
        await until(() => log.includes('registered with the IRC server'), 'registration')
        if (outage) {
          await ergo.kill()
          await until(() => log.includes('[reconnecting]'), 'an attempt')
        }
        await proc.stdin.end()
        const code = await Promise.race([proc.exited, sleep(5000).then(() => 'still running')])
        expect(code).toBe(0)
      } finally {
        proc.kill(9)
        await ergo.cleanup()
      }
    }, 30_000)
  }
})
