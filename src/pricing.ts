// Pricing for Anthropic models keyed by the exact `message.model` value
// that appears in Claude Code session JSONLs. Used by bin/roost-token-usage
// to estimate cost from token counts.
//
// Source: https://platform.claude.com/docs/en/about-claude/pricing
// Retrieved: 2026-12-22
//
// All rates are USD per 1M tokens. When Anthropic publishes new rates or a
// model ID we don't yet recognize appears in transcripts, bump this table
// (and the retrieval date). Unknown model IDs cause roost-token-usage to
// print `$?` for that nick and stderr-warn the unknown ID rather than
// silently defaulting to a rate that could mislead in either direction.
//
// Claude Code often records a dated snapshot id (e.g.
// `claude-opus-4-8-20260115`) rather than the bare alias. costFor/missCostFor
// look up the exact id first, then fall back to the id with its trailing
// `-YYYYMMDD` stamp stripped — so a new dated snapshot of an already-priced
// model resolves without a manual table entry. A literal entry still wins
// over the fallback, so a one-off pinned rate for a specific snapshot stays
// possible.
//
// Cache-write tier: Anthropic bills 5-minute cache writes at 1.25x the base
// input rate and 1-hour cache writes at 2x. The JSONL `usage.cache_creation`
// nested object breaks these out (`ephemeral_5m_input_tokens` and
// `ephemeral_1h_input_tokens`). When only the aggregate
// `cache_creation_input_tokens` is present, token-usage defaults to the 5m
// rate (the common case under default `cache_control`).

export interface ModelPricing {
  input: number
  output: number
  cache_creation_5m: number
  cache_creation_1h: number
  cache_read: number
}

export const PRICING: Readonly<Record<string, ModelPricing>> = {
  // Fable 5.2 — $8 base input, cache reads at 0.025x input.
  'claude-fable-5-2':           { input: 8,  output: 40, cache_creation_5m: 10,    cache_creation_1h: 16,  cache_read: 0.20 },
  // Fable 5 — higher-powered tier above Opus, priced accordingly.
  'claude-fable-5':             { input: 10, output: 50, cache_creation_5m: 12.50, cache_creation_1h: 20,  cache_read: 1.00 },
  // Fable 5.1 — same input/output/cache-write rates as Fable 5, but cache reads
  // at 0.025x input this generation (not the usual 0.1x).
  'claude-fable-5-1':           { input: 10, output: 50, cache_creation_5m: 12.50, cache_creation_1h: 20,  cache_read: 0.25 },
  // Opus 5.6 — $4 base input, cache reads at 0.05x input. Rates from the Anthropic pricing page, retrieved 2026-12-22.
  'claude-opus-5-6':            { input: 4,  output: 20, cache_creation_5m: 5,     cache_creation_1h: 8,   cache_read: 0.20 },
  // Opus 5.5 — $4 base input, cache reads at 0.05x input this generation (not the usual 0.1x).
  'claude-opus-5-5':            { input: 4,  output: 20, cache_creation_5m: 5,     cache_creation_1h: 8,   cache_read: 0.20 },
  // Opus 5 and Opus 4.x current generation — $5 base input. Opus 4.1 and earlier use the $15 tier.
  'claude-opus-5':              { input: 5,  output: 25, cache_creation_5m: 6.25,  cache_creation_1h: 10,  cache_read: 0.50 },
  'claude-opus-4-8':            { input: 5,  output: 25, cache_creation_5m: 6.25,  cache_creation_1h: 10,  cache_read: 0.50 },
  'claude-opus-4-7':            { input: 5,  output: 25, cache_creation_5m: 6.25,  cache_creation_1h: 10,  cache_read: 0.50 },
  'claude-opus-4-6':            { input: 5,  output: 25, cache_creation_5m: 6.25,  cache_creation_1h: 10,  cache_read: 0.50 },
  'claude-opus-4-5':            { input: 5,  output: 25, cache_creation_5m: 6.25,  cache_creation_1h: 10,  cache_read: 0.50 },
  'claude-opus-4-1':            { input: 15, output: 75, cache_creation_5m: 18.75, cache_creation_1h: 30,  cache_read: 1.50 },
  // Sonnet 5.6 — $2 base input, cache reads at 0.05x input. Rates from the Anthropic pricing page, retrieved 2026-12-22.
  'claude-sonnet-5-6':              { input: 2,  output: 10, cache_creation_5m: 2.50,  cache_creation_1h: 4,   cache_read: 0.10 },
  // Sonnet 5.5 — $2 base input, cache reads at 0.05x input. Rates from the Anthropic pricing page, retrieved 2026-12-22.
  'claude-sonnet-5-5':              { input: 2,  output: 10, cache_creation_5m: 2.50,  cache_creation_1h: 4,   cache_read: 0.10 },
  // Sonnet 5 — separate pricing tier from Sonnet 4.x below. Introductory
  // pricing (this row) was scheduled to convert to standard pricing on
  // 2026-09-01, but Anthropic canceled that flip, so the introductory rates
  // hold.
  'claude-sonnet-5':                { input: 2,  output: 10, cache_creation_5m: 2.50,  cache_creation_1h: 4,   cache_read: 0.20 },
  // Sonnet 4.x.
  'claude-sonnet-4-6':              { input: 3,  output: 15, cache_creation_5m: 3.75,  cache_creation_1h: 6,   cache_read: 0.30 },
  'claude-sonnet-4-5':              { input: 3,  output: 15, cache_creation_5m: 3.75,  cache_creation_1h: 6,   cache_read: 0.30 },
  // Haiku 5.5 — priced by prompt length: $0.10 in / $0.50 out up to 100,000
  // prompt tokens, $0.50 in / $2.50 out above. The table holds one rate per
  // model, so this row is the over-100k tier. Short-prompt turns read high
  // (up to 5x) rather than low.
  'claude-haiku-5-5':          { input: 0.50, output: 2.50, cache_creation_5m: 0.625, cache_creation_1h: 1, cache_read: 0.05 },
  // Haiku 4.5.
  'claude-haiku-4-5':          { input: 1,  output: 5,  cache_creation_5m: 1.25,  cache_creation_1h: 2,   cache_read: 0.10 },

  // --- ollama-cloud models -------------------------------------------------
  // Keyed by the exact ollama reference string Claude Code records in
  // `message.model`. Rates from https://ollama.com/pricing (per 1M USD,
  // retrieved 2026-09-01). Ollama bills cache writes at the input rate and
  // discounts cache reads to the cached-input rate, with no 5m/1h write tier,
  // so cache_creation_5m and cache_creation_1h mirror `input`.
  'deepseek-v4-flash':        { input: 0.44,  output: 1.32,  cache_creation_5m: 0.44,  cache_creation_1h: 0.44,  cache_read: 0.014 },
  'deepseek-v4-pro':          { input: 1.32,  output: 3.96,  cache_creation_5m: 1.32,  cache_creation_1h: 1.32,  cache_read: 0.044 },
  'gemma4':                   { input: 0.14,  output: 0.40,  cache_creation_5m: 0.14,  cache_creation_1h: 0.14,  cache_read: 0.05 },
  'glm-5.3':                  { input: 1.40,  output: 4.40,  cache_creation_5m: 1.40,  cache_creation_1h: 1.40,  cache_read: 0.26 },
  'glm-5.3-flash':            { input: 0.15,  output: 0.50,  cache_creation_5m: 0.15,  cache_creation_1h: 0.15,  cache_read: 0.03 },
  'glm-5.2':                  { input: 1.40,  output: 4.40,  cache_creation_5m: 1.40,  cache_creation_1h: 1.40,  cache_read: 0.26 },
  'glm-5.1':                  { input: 1.00,  output: 3.20,  cache_creation_5m: 1.00,  cache_creation_1h: 1.00,  cache_read: 0.20 },
  'gpt-oss:120b':             { input: 0.15,  output: 0.60,  cache_creation_5m: 0.15,  cache_creation_1h: 0.15,  cache_read: 0.014 },
  'gpt-oss:20b':              { input: 0.07,  output: 0.30,  cache_creation_5m: 0.07,  cache_creation_1h: 0.07,  cache_read: 0.035 },
  'kimi-k3':                  { input: 3.00,  output: 15.00, cache_creation_5m: 3.00,  cache_creation_1h: 3.00,  cache_read: 0.30 },
  'kimi-k2.7-code':           { input: 0.95,  output: 4.00,  cache_creation_5m: 0.95,  cache_creation_1h: 0.95,  cache_read: 0.19 },
  'kimi-k2.6':                { input: 0.95,  output: 4.00,  cache_creation_5m: 0.95,  cache_creation_1h: 0.95,  cache_read: 0.16 },
  'minimax-m3':               { input: 0.60,  output: 2.40,  cache_creation_5m: 0.60,  cache_creation_1h: 0.60,  cache_read: 0.12 },
  'minimax-m2.7':             { input: 0.30,  output: 1.20,  cache_creation_5m: 0.30,  cache_creation_1h: 0.30,  cache_read: 0.06 },
  'mistral-large-3':          { input: 0.50,  output: 1.50,  cache_creation_5m: 0.50,  cache_creation_1h: 0.50,  cache_read: 0.50 },
  'nemotron-3-nano':          { input: 0.06,  output: 0.24,  cache_creation_5m: 0.06,  cache_creation_1h: 0.06,  cache_read: 0.06 },
  'nemotron-3-super':         { input: 0.015, output: 0.60,  cache_creation_5m: 0.015, cache_creation_1h: 0.015, cache_read: 0.015 },
  'nemotron-3-ultra':         { input: 0.10,  output: 3.00,  cache_creation_5m: 0.10,  cache_creation_1h: 0.10,  cache_read: 0.10 },
  'qwen3.5:397b':             { input: 0.60,  output: 3.60,  cache_creation_5m: 0.60,  cache_creation_1h: 0.60,  cache_read: 0.60 },
  // Local MLX compute, no cloud rate. Counted as $0 API spend so token-usage
  // doesn't warn on it. Both recorded spellings are keyed — `ornith-mlx8:latest`
  // is the dominant transcript form.
  'ornith-mlx8:latest':       { input: 0,    output: 0,     cache_creation_5m: 0,    cache_creation_1h: 0,    cache_read: 0 },
  'ornith-mlx8-o:latest':     { input: 0,    output: 0,     cache_creation_5m: 0,    cache_creation_1h: 0,    cache_read: 0 },
}

// IDs that appear in transcripts but don't represent real API spend —
// internal placeholders we count as zero cost without warning.
export const SKIPPED_MODELS: ReadonlySet<string> = new Set(['<synthetic>'])

export interface UsageCounts {
  input: number
  output: number
  cache_creation_5m: number
  cache_creation_1h: number
  cache_read: number
}

// Strips a trailing `-YYYYMMDD` snapshot date stamp, e.g.
// `claude-opus-4-8-20260115` -> `claude-opus-4-8`. Ids without a trailing
// 8-digit group pass through unchanged.
export function normalizeModelId(model: string): string {
  return model.replace(/-\d{8}$/, '')
}

function lookupPricing(model: string): ModelPricing | undefined {
  return PRICING[model] ?? PRICING[normalizeModelId(model)]
}

// Returns the USD cost for the given counts at the given model's rates, or
// `null` if the model is unknown (caller surfaces `$?` and warns).
export function costFor(model: string, u: UsageCounts): number | null {
  if (SKIPPED_MODELS.has(model)) return 0
  const p = lookupPricing(model)
  if (!p) return null
  return (
    p.input * u.input
    + p.output * u.output
    + p.cache_creation_5m * u.cache_creation_5m
    + p.cache_creation_1h * u.cache_creation_1h
    + p.cache_read * u.cache_read
  ) / 1_000_000
}

// Returns the USD cost premium for cache miss tokens — the extra spend vs what
// a cache read would have cost. `tokens5m` and `tokens1h` are the miss token
// counts split by the creation tier of the row that reported the miss (so the
// premium is computed at the correct rate per tier). Returns `null` for unknown models.
export function missCostFor(model: string, tokens5m: number, tokens1h: number): number | null {
  if (SKIPPED_MODELS.has(model)) return 0
  const p = lookupPricing(model)
  if (!p) return null
  return (
    (p.cache_creation_5m - p.cache_read) * tokens5m
    + (p.cache_creation_1h - p.cache_read) * tokens1h
  ) / 1_000_000
}
