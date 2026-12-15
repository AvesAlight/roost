import {
  channelSlug,
  defaultProject,
  isMultiRepo,
  issueChannel,
  lookup,
  PR_CHANNEL_LINKS,
  resolveProjectChannel,
  type PluginConfig,
  type PluginLogger,
  type PluginMessage,
  type PluginTickResult,
} from '../../plugin-api.js'
import { resolveRepoEntry } from './entries.js'
import { GhBase } from './base.js'
import { snapshotPrFromNode } from './scraper.js'
import { GhError, isRateLimitError, rateLimitKind, type BatchOutcome, type GhPrNode } from './github-api.js'
import { formatMessage } from './format.js'
import { shouldPush, type OrchestratorEvent } from './diff.js'
import type { LinkedIssue, PrSnap, PrPluginState } from './types.js'
export class GitHubPrsPlugin extends GhBase {
  readonly name = 'github-prs'
  protected readonly target = 'pr'
  protected readonly label = 'pr'

  // Logged once per instance, not per tick.
  private warnedNoLinks = false

  desiredChannels(config: PluginConfig): string[] {
    const chans = new Set(this.entryChannels(config, this.watched(config)))
    // Static, config-only: every channel a cross-linked PR may route to. The
    // provider already joins these, but joining is idempotent and declaring
    // interest keeps the boot-time channel union accurate.
    for (const c of lookup(PR_CHANNEL_LINKS)?.watchChannels(config) ?? []) chans.add(c)
    return [...chans]
  }

  // Routable = same-repo in single-mode, everything in multi-mode. Dropped =
  // foreign-repo in single-mode. One partition per scrape, threaded everywhere.
  private static partitionLinked(
    config: PluginConfig,
    prRepo: string,
    linked: LinkedIssue[],
  ): { routable: LinkedIssue[]; dropped: LinkedIssue[] } {
    if (isMultiRepo(config)) return { routable: linked, dropped: [] }
    const routable: LinkedIssue[] = []
    const dropped: LinkedIssue[] = []
    for (const li of linked) {
      if (li.repo === prRepo) routable.push(li)
      else dropped.push(li)
    }
    return { routable, dropped }
  }

  // Channels for a PR event: linked-issue channels (each slugged per its own
  // repo), or Linear channels when no GitHub issues are linked. Returns []
  // when both are absent so resolveChannels falls back to entryChannels or
  // defaultChannel. pr_no_linked_issues is handled inline in runTick and
  // never reaches this function.
  //
  // Per-linked-issue try/catch: one closed issue whose repo's slug fails to
  // derive must not drop routing for every other linked issue on the same PR.
  private static prEventChannels(
    config: PluginConfig,
    project: string,
    event: OrchestratorEvent,
    projectChannel: string,
    prRepo: string,
    routable: LinkedIssue[],
    linearChannels: string[],
    log: PluginLogger,
  ): string[] {
    if (event.pr == null) return []
    if (routable.length) {
      const linkedChannels: string[] = []
      for (const li of routable) {
        try {
          linkedChannels.push(issueChannel(project, li.number, channelSlug(config, li.repo)))
        } catch (e) {
          log(`[github-prs] skipping linked-issue channel for ${li.repo}#${li.number}: ${e}\n`)
        }
      }
      return [...linkedChannels, ...linearChannels]
    }
    // No GitHub linked issues: route to Linear channels when present; otherwise
    // return [] so resolveChannels falls back to entryChannels or defaultChannel.
    return linearChannels
  }

  // Per-linked-issue try/catch, same reasoning as prEventChannels above —
  // one bad repo among several linked issues must not drop the rest.
  private static addRoutableChannels(
    channels: Set<string>,
    config: PluginConfig,
    project: string,
    routable: LinkedIssue[],
    log: PluginLogger,
  ): void {
    for (const li of routable) {
      try {
        channels.add(issueChannel(project, li.number, channelSlug(config, li.repo)))
      } catch (e) {
        log(`[github-prs] skipping linked-issue channel for ${li.repo}#${li.number}: ${e}\n`)
      }
    }
  }

  // Stderr-only — operator-visible in daemon.log without IRC noise.
  private static logDroppedLinked(
    log: PluginLogger,
    prRepo: string,
    prNumber: number,
    dropped: LinkedIssue[],
  ): void {
    for (const li of dropped) {
      log(
        `[github-prs] PR ${prRepo}#${prNumber} closes ${li.repo}#${li.number} ` +
        `but dispatcher is single-mode on ${prRepo}; cross-repo closure not routed. ` +
        `add ${li.repo} to config or switch to multi-repo mode.\n`
      )
    }
  }

  // Best-effort cross-link lookup through whichever plugin provides
  // PR_CHANNEL_LINKS (linear, when bundled). A failure (auth, rate-limit,
  // network) routes nothing extra rather than aborting the github tick, with
  // a stderr log.
  private async resolvePrLinks(config: PluginConfig): Promise<(repo: string, number: number) => string[]> {
    const links = lookup(PR_CHANNEL_LINKS)
    if (!links) {
      if (config.plugins?.['linear-issues'] && !this.warnedNoLinks) {
        this.warnedNoLinks = true
        this.log(`[github-prs] linear-issues is configured but nothing provides ${PR_CHANNEL_LINKS}; PRs won't route to Linear issue channels\n`)
      }
      return () => []
    }
    try {
      return await links.resolve(config, this.log)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      this.log(`[github-prs] PR cross-link lookup failed: ${msg}\n`)
      return () => []
    }
  }

  // Node → (snapshot, events) for one clean batch entry. A thin instance wrapper
  // over the pure scraper transform, kept as a seam so plugin-routing tests can
  // inject a controlled (snap, events) pair here without building a full GraphQL
  // node and running the diff. The node→snapshot mapping itself is covered
  // directly in the scraper/graphql tests.
  protected snapshotPr(
    repo: string,
    number: number,
    node: GhPrNode,
    prevPr: PrSnap | null | undefined,
    agentLogins: Set<string>,
  ): { snap: PrSnap; events: OrchestratorEvent[] } {
    return snapshotPrFromNode(repo, number, node, prevPr, agentLogins)
  }

  async runTick(
    config: PluginConfig,
    prevState: unknown
  ): Promise<PluginTickResult> {
    const project = defaultProject(config)
    const projectChannel = resolveProjectChannel(config)
    const defaultRepo = config.repo
    const watched = this.watched(config)
    // Nothing to poll: return before the breaker block. An idle plugin must not
    // reset the shared breaker — at half-open it would clear a sibling's
    // in-flight escalation every tick and pin the backoff at its first window.
    if (!watched.length) return { state: prevState ?? { prs: {} }, messages: [], channels: [] }
    const agentLogins = this.agentLogins(config)

    const prev = prevState as PrPluginState | null
    const now = Date.now()
    if (this.breakerOpen(now)) return this.breakerSkipResult(prevState ?? { prs: {} }, config)

    // Resolve every watched entry once. prevPr: undefined = seed; null = new
    // entry; PrSnap = normal diff. Degraded entries (past the read-failure
    // threshold, inside their probe cooldown) are omitted from the batch query
    // and carried forward — probing them every tick is what we're throttling.
    const resolved = watched.map(entry => {
      const { repo, number, channels: entryChannels } = resolveRepoEntry(entry, defaultRepo)
      const key = `${repo}#${number}`
      return {
        key, repo, number, entryChannels,
        recoveryCmd: `unwatch pr ${number}${repo !== defaultRepo ? ` ${repo}` : ''}`,
        prevPr: (prev === null ? undefined : (prev.prs[key] ?? null)) as PrSnap | null | undefined,
      }
    })
    const toQuery = resolved.filter(e => !this.entryThrottled(e.key, now))

    // Batched GraphQL read over every non-throttled entry: one request per
    // chunk (sized under GitHub's node limit), vs ~6 REST calls per PR.
    let batch: Map<string, BatchOutcome<GhPrNode>>
    try {
      batch = await this.client.fetchPrsBatch(toQuery.map(e => ({ repo: e.repo, number: e.number })))
    } catch (e) {
      // Non-GhError = real infra/code bug — fail loud (don't swallow a defect).
      if (!(e instanceof GhError)) throw e
      // Rate-limit → back off the whole tick; discard partial work, preserve
      // prev. `kind` picks the schedule (secondary burst gets the ~1m floor).
      if (isRateLimitError(e)) return this.breakerTripResult(now, prevState ?? { prs: {} }, projectChannel, config, rateLimitKind(e), e.retryAfterMs)
      // Whole-batch transient failure isn't a per-entry condition, so it doesn't
      // spike per-entry counts. Preserve prev, replay channels, and surface one
      // throttled batch-level warn so a sustained outage doesn't go silent.
      const messages = this.recordBatchFailure(projectChannel, toQuery.length, e, now)
      return { state: prevState ?? { prs: {} }, messages, channels: this.skipChannels(config) }
    }
    this.breakerReset(now)
    this.clearBatchFailure()

    // Cross-link lookup: one resolve per tick. The provider owns the
    // empty-watch fast path, so no watches means no API call.
    const linkedChannels = await this.resolvePrLinks(config)

    const curState: PrPluginState = { prs: {} }
    const messages: PluginMessage[] = []
    // Static (config) + dynamic (linked-issues from scrape). Each linked-issue
    // channel is slugged against its own repo (closures can cross repos). An
    // entry with declared channels adds no dynamic ones: its events go only
    // to what it declared, so there is nothing else to join.
    const channels = new Set<string>(this.desiredChannels(config))
    for (const { key, repo, number, entryChannels, recoveryCmd, prevPr } of resolved) {
      const outcome = batch.get(key)
      // No outcome = throttled this tick (omitted from the query). A per-alias
      // failure = outcome.ok false. Both carry the prev snapshot forward and
      // re-add its dynamic linked-issue/Linear channels so a skip doesn't PART
      // them (the PR's own #issue-N is already in desiredChannels). A per-alias
      // miss (404/renamed/forbidden) also bumps the entry's failure counter and
      // warns past the threshold; a throttle skip stays silent.
      if (!outcome || !outcome.ok) {
        if (outcome && !outcome.ok) {
          messages.push(...this.recordEntryFailure(key, [projectChannel], recoveryCmd, outcome.reason, outcome.logDetail, now))
        }
        if (prevPr) {
          curState.prs[key] = prevPr
          if (!entryChannels.length) {
            const { routable } = GitHubPrsPlugin.partitionLinked(config, prevPr.repo, prevPr.linked_issues ?? [])
            GitHubPrsPlugin.addRoutableChannels(channels, config, project, routable, this.log)
            for (const c of linkedChannels(prevPr.repo, prevPr.number)) channels.add(c)
          }
        }
        continue
      }
      // Clean read → clear any prior failure state and build the snapshot.
      this.clearEntryFailure(key)
      const { snap, events } = this.snapshotPr(repo, number, outcome.node, prevPr, agentLogins)
      curState.prs[key] = snap
      const { routable, dropped } = GitHubPrsPlugin.partitionLinked(config, snap.repo, snap.linked_issues ?? [])
      if (!entryChannels.length) GitHubPrsPlugin.addRoutableChannels(channels, config, project, routable, this.log)
      // Cross-link channels for this PR. A PR can be attached to several
      // Linear issues; all of them route.
      const linearChannels = linkedChannels(snap.repo, snap.number)
      if (!entryChannels.length) for (const ch of linearChannels) channels.add(ch)
      // Cross-repo drop warning debounced per head_oid (force-push re-triggers).
      const prevWarnedOid = prev?.prs[key]?.warned_drops_for_oid ?? null
      if (dropped.length) {
        if (prevWarnedOid !== snap.head_oid) {
          GitHubPrsPlugin.logDroppedLinked(this.log, snap.repo, snap.number, dropped)
        }
        snap.warned_drops_for_oid = snap.head_oid
      }
      for (const event of events) {
        if (event.kind === 'pr_no_linked_issues') {
          // Notification to project channel only — distinct from review/CI event
          // routing, which reaches the watch channel via resolveChannels below.
          // Derive the routing destination from the same resolveChannels result
          // the events use, so the note stays accurate when Linear cross-links exist.
          const actualChannels = this.resolveChannels(linearChannels, entryChannels)
          const nonProjectChannels = actualChannels.filter(ch => ch !== projectChannel)
          const text = nonProjectChannels.length
            ? `routing PR ${key} events → ${nonProjectChannels.join(' ')} (no linked issue)`
            : `PR ${key} has no linked issues — routing events to ${projectChannel}. Add Closes #<issue> (or Fixes/Resolves) or specify #channels at watch time: ${event.url ?? ''}`
          messages.push({ channels: [projectChannel], text })
          continue
        }
        if (event.kind === 'pr_added_to_watch') {
          const linked = event.linked_issues ?? []
          // Suppress only when there are neither github linked-issues nor
          // Linear cross-links — pr_no_linked_issues already fires that tick.
          // A Linear-only match is a real routing target and earns a heads-up.
          if (linked.length || linearChannels.length) {
            const routingChannels = this.resolveChannels(
              GitHubPrsPlugin.prEventChannels(config, project, event, projectChannel, snap.repo, routable, linearChannels, this.log),
              entryChannels
            ).filter(ch => ch !== projectChannel)
            const routingStr = routingChannels.length ? routingChannels.join(', ') : projectChannel
            messages.push({
              channels: [projectChannel],
              text: `now watching PR ${key} — routing events to ${routingStr}`,
            })
          }
          continue
        }
        if (!shouldPush(event)) continue
        messages.push({
          channels: this.resolveChannels(GitHubPrsPlugin.prEventChannels(config, project, event, projectChannel, snap.repo, routable, linearChannels, this.log), entryChannels),
          text: formatMessage(event),
        })
      }
    }

    messages.push(...await this.observeRateLimit(projectChannel))
    return { state: curState, messages, channels: this.rememberChannels([...channels]) }
  }
}
