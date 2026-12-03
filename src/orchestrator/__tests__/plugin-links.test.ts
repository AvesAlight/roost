import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
// Through the public surface, so dropping an export from plugin-api fails here.
import { lookup, provide, PR_CHANNEL_LINKS, type PrChannelLinks } from '../plugin-api.js'
import { unprovide } from '../plugin-links.js'

function links(chan: string): PrChannelLinks {
  return {
    watchChannels: () => [chan],
    resolve: async () => (repo, number) => (repo === 'o/r' && number === 1 ? [chan] : []),
  }
}

describe('provide / lookup', () => {
  // The bundled registry may already have provided one; set it aside.
  let bundled: PrChannelLinks | undefined
  beforeAll(() => { bundled = lookup(PR_CHANNEL_LINKS); unprovide(PR_CHANNEL_LINKS) })
  afterEach(() => unprovide(PR_CHANNEL_LINKS))
  afterAll(() => { if (bundled) provide(PR_CHANNEL_LINKS, bundled) })

  it('returns undefined when nothing provides the name', () => {
    expect(lookup(PR_CHANNEL_LINKS)).toBeUndefined()
  })

  it('hands back what was provided', async () => {
    provide(PR_CHANNEL_LINKS, links('#a'))
    const got = lookup(PR_CHANNEL_LINKS)!
    expect(got.watchChannels({})).toEqual(['#a'])
    const forPr = await got.resolve({}, () => {})
    expect(forPr('o/r', 1)).toEqual(['#a'])
    expect(forPr('o/r', 2)).toEqual([])
  })

  it('lets a later provider replace an earlier one', () => {
    provide(PR_CHANNEL_LINKS, links('#a'))
    provide(PR_CHANNEL_LINKS, links('#b'))
    expect(lookup(PR_CHANNEL_LINKS)!.watchChannels({})).toEqual(['#b'])
  })
})
