import { beforeAll, afterAll, spyOn } from 'bun:test'
import { GhPluginBase } from '../base.js'
import { lookup, provide, PR_CHANNEL_LINKS, type PrChannelLinks } from '../../../plugin-api.js'
import { unprovide } from '../../../plugin-links.js'
import { LinearPrChannelLinks } from '../../linear/pr-links.js'
import type { AttachmentQuery } from '../../linear/linear-link.js'

// Call inside a describe block to suppress the real `gh api /rate_limit`
// subprocess that observeRateLimit fires at the end of every runTick.
export function stubRateLimit(): void {
  let spy: { mockRestore(): void }
  beforeAll(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    spy = spyOn(GhPluginBase.prototype as any, 'observeRateLimit').mockResolvedValue([])
  })
  afterAll(() => { spy.mockRestore() })
}

// Call inside a describe block that exercises PR cross-link routing. Returns
// a setter that provides the real Linear PR-link provider over a stubbed
// attachment query (null = nothing provides it). Restores whatever was
// provided before the block.
export function stubPrLinks(): (query: AttachmentQuery | null) => void {
  let saved: PrChannelLinks | undefined
  beforeAll(() => { saved = lookup(PR_CHANNEL_LINKS) })
  afterAll(() => { if (saved) provide(PR_CHANNEL_LINKS, saved); else unprovide(PR_CHANNEL_LINKS) })
  return query => {
    if (query) provide(PR_CHANNEL_LINKS, new LinearPrChannelLinks(query))
    else unprovide(PR_CHANNEL_LINKS)
  }
}
