export interface ModelPricePerMillion {
  input: number
  output: number
  cacheWrite5m: number
  cacheWrite1h: number
  cacheRead: number
}

export interface ModelTokenUsage {
  inputTokens: number
  outputTokens: number
  cacheWrite5mTokens: number
  cacheWrite1hTokens: number
  cacheReadTokens: number
  totalTokens: number
  costUsd: number
}

export type CustomPricingOverrides = Record<
  string,
  Partial<ModelPricePerMillion>
>

/**
 * Default API pricing in USD per 1M tokens.
 * Anthropic cache multipliers: 5m write = 1.25x input, 1h write = 2.0x input, read = 0.1x input.
 * OpenAI GPT-5 / Codex / o3 and Google Gemini 2.5+/4 implicit caching: read = 0.1x input (90% off).
 * Users can override any model via the `customPricingJson` plugin setting.
 */
const DEFAULT_RULES: Array<{ pattern: RegExp; price: ModelPricePerMillion }> = [
  // Anthropic Claude Opus 4.5 / 4.6 / 5.x ($5 in / $25 out / $0.50 cacheRead)
  {
    pattern: /^claude-opus-(?:4-[5-9]|[5-9])/i,
    price: { input: 5, output: 25, cacheWrite5m: 6.25, cacheWrite1h: 10, cacheRead: 0.5 }
  },
  // Anthropic Claude Opus 3 / 4 / 4.1 ($15 in / $75 out / $1.50 cacheRead)
  {
    pattern: /opus/i,
    price: { input: 15, output: 75, cacheWrite5m: 18.75, cacheWrite1h: 30, cacheRead: 1.5 }
  },
  // Anthropic Claude Sonnet ($3 in / $15 out / $0.30 cacheRead)
  {
    pattern: /sonnet/i,
    price: { input: 3, output: 15, cacheWrite5m: 3.75, cacheWrite1h: 6, cacheRead: 0.3 }
  },
  // Anthropic Claude Haiku / Fable ($1 in / $5 out / $0.10 cacheRead)
  {
    pattern: /haiku|fable/i,
    price: { input: 1, output: 5, cacheWrite5m: 1.25, cacheWrite1h: 2, cacheRead: 0.1 }
  },
  // OpenAI / Codex (mini & nano tiers first)
  {
    pattern: /gpt-4o-mini/i,
    price: { input: 0.15, output: 0.6, cacheWrite5m: 0.15, cacheWrite1h: 0.15, cacheRead: 0.075 }
  },
  {
    pattern: /^o3-mini|^o4-mini|gpt-5(?:\.\d+)?-(?:mini|nano)|codex-mini/i,
    price: { input: 0.6, output: 2.4, cacheWrite5m: 0.6, cacheWrite1h: 0.6, cacheRead: 0.06 }
  },
  {
    pattern: /^gpt-5|^gpt-6|^o[134]\b|codex/i,
    price: { input: 2.5, output: 10, cacheWrite5m: 2.5, cacheWrite1h: 2.5, cacheRead: 0.25 }
  },
  {
    pattern: /^gpt-4o/i,
    price: { input: 2.5, output: 10, cacheWrite5m: 2.5, cacheWrite1h: 2.5, cacheRead: 1.25 }
  },
  // Google Gemini (90% implicit cache read discount = 0.1x input)
  {
    pattern: /gemini.*(?:flash|hydrogen)/i,
    price: { input: 0.15, output: 0.6, cacheWrite5m: 0.15, cacheWrite1h: 0.15, cacheRead: 0.015 }
  },
  {
    pattern: /gemini.*carbon/i,
    price: { input: 0.5, output: 3, cacheWrite5m: 0.5, cacheWrite1h: 0.5, cacheRead: 0.05 }
  },
  {
    pattern: /gemini.*(?:pro|argon|neon)|orchestrator/i,
    price: { input: 1.25, output: 10, cacheWrite5m: 1.25, cacheWrite1h: 1.25, cacheRead: 0.125 }
  },
  // Other coding providers (approximate public API tiers)
  {
    pattern: /kimi/i,
    price: { input: 0.6, output: 2.5, cacheWrite5m: 0.6, cacheWrite1h: 0.6, cacheRead: 0.15 }
  },
  {
    pattern: /grok/i,
    price: { input: 3, output: 15, cacheWrite5m: 3, cacheWrite1h: 3, cacheRead: 0.75 }
  }
]

const FALLBACK_PRICE: ModelPricePerMillion = {
  input: 3,
  output: 15,
  cacheWrite5m: 3.75,
  cacheWrite1h: 6,
  cacheRead: 0.3
}

/**
 * Provider-level blended USD per 1M total tokens when only aggregate token counts are available
 * (no local JSONL logs). Assumes typical agentic ~85% prompt cache hit rate so estimates do not
 * wildly overstate API dollar value compared to cached local-log providers.
 */
const PROVIDER_FALLBACK_BLENDED_PER_MILLION: Record<string, number> = {
  claude: 1.1,
  codex: 0.65,
  gemini: 0.35,
  antigravity: 0.45,
  opencodeGo: 0.85,
  kimi: 0.35,
  grok: 1.0,
  cursor: 0.9,
  minimax: 0.3,
  zcode: 0.6,
  muse: 0.6
}

export function parseCustomPricing(jsonText: unknown): CustomPricingOverrides {
  if (typeof jsonText !== 'string' || jsonText.trim().length === 0) return {}
  try {
    const parsed: unknown = JSON.parse(jsonText)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as CustomPricingOverrides
  } catch {
    return {}
  }
}

export function getModelPrice(
  model: string,
  overrides?: CustomPricingOverrides
): ModelPricePerMillion {
  const base =
    DEFAULT_RULES.find((r) => r.pattern.test(model))?.price ?? FALLBACK_PRICE

  const custom = overrides?.[model]
  if (!custom) return base

  const input = typeof custom.input === 'number' && custom.input >= 0 ? custom.input : base.input
  const output =
    typeof custom.output === 'number' && custom.output >= 0 ? custom.output : base.output
  return {
    input,
    output,
    cacheWrite5m:
      typeof custom.cacheWrite5m === 'number' && custom.cacheWrite5m >= 0
        ? custom.cacheWrite5m
        : input * 1.25,
    cacheWrite1h:
      typeof custom.cacheWrite1h === 'number' && custom.cacheWrite1h >= 0
        ? custom.cacheWrite1h
        : input * 2.0,
    cacheRead:
      typeof custom.cacheRead === 'number' && custom.cacheRead >= 0
        ? custom.cacheRead
        : input * 0.1
  }
}

export const CURRENT_PRICING_REVISION = 2

export function computeUsageCostUsd(
  model: string,
  tokens: {
    inputTokens: number
    outputTokens: number
    cacheWrite5mTokens: number
    cacheWrite1hTokens: number
    cacheReadTokens: number
  },
  overrides?: CustomPricingOverrides
): number {
  if (!model || model === '<synthetic>') return 0
  const p = getModelPrice(model, overrides)
  const usd =
    (tokens.inputTokens * p.input +
      tokens.outputTokens * p.output +
      tokens.cacheWrite5mTokens * p.cacheWrite5m +
      tokens.cacheWrite1hTokens * p.cacheWrite1h +
      tokens.cacheReadTokens * p.cacheRead) /
    1_000_000
  return Number.isFinite(usd) && usd > 0 ? usd : 0
}

/**
 * Computes what the same turn(s) would have cost at full list input price
 * if no prompt caching existed (all prompt tokens billed at standard `input` rate).
 */
export function computeUncachedCostUsd(
  model: string,
  tokens: {
    inputTokens: number
    outputTokens: number
    cacheWrite5mTokens: number
    cacheWrite1hTokens: number
    cacheReadTokens: number
  },
  overrides?: CustomPricingOverrides
): number {
  if (!model || model === '<synthetic>') return 0
  const p = getModelPrice(model, overrides)
  const totalPromptTokens =
    tokens.inputTokens +
    tokens.cacheWrite5mTokens +
    tokens.cacheWrite1hTokens +
    tokens.cacheReadTokens
  const usd = (totalPromptTokens * p.input + tokens.outputTokens * p.output) / 1_000_000
  return Number.isFinite(usd) && usd > 0 ? usd : 0
}

export function hasDetailedTokenBreakdown(usage: ModelTokenUsage): boolean {
  return (
    usage.inputTokens > 0 ||
    usage.outputTokens > 0 ||
    usage.cacheWrite5mTokens > 0 ||
    usage.cacheWrite1hTokens > 0 ||
    usage.cacheReadTokens > 0
  )
}

export interface CacheCostStats {
  cacheHitPercent: number | null
  uncachedCostUsd: number
  cacheSavingsUsd: number
}

export function computeModelCacheStats(
  model: string,
  usage: ModelTokenUsage,
  overrides?: CustomPricingOverrides
): CacheCostStats {
  if (!hasDetailedTokenBreakdown(usage)) {
    return { cacheHitPercent: null, uncachedCostUsd: usage.costUsd, cacheSavingsUsd: 0 }
  }
  const promptTokens =
    usage.inputTokens +
    usage.cacheReadTokens +
    usage.cacheWrite5mTokens +
    usage.cacheWrite1hTokens
  const cacheHitPercent = promptTokens > 0 ? (usage.cacheReadTokens / promptTokens) * 100 : null
  const uncachedCostUsd = computeUncachedCostUsd(model, usage, overrides)
  const cacheSavingsUsd = Math.max(0, uncachedCostUsd - usage.costUsd)
  return { cacheHitPercent, uncachedCostUsd, cacheSavingsUsd }
}

export function computeAggregateCacheStats(
  models: Record<string, ModelTokenUsage> | undefined,
  overrides?: CustomPricingOverrides
): CacheCostStats {
  if (!models) {
    return { cacheHitPercent: null, uncachedCostUsd: 0, cacheSavingsUsd: 0 }
  }
  let totalPromptTokens = 0
  let totalCacheReadTokens = 0
  let detailedUncachedUsd = 0
  let detailedActualUsd = 0
  let totalUncachedUsd = 0

  for (const [model, usage] of Object.entries(models)) {
    if (hasDetailedTokenBreakdown(usage)) {
      const prompt =
        usage.inputTokens +
        usage.cacheReadTokens +
        usage.cacheWrite5mTokens +
        usage.cacheWrite1hTokens
      totalPromptTokens += prompt
      totalCacheReadTokens += usage.cacheReadTokens
      const uncached = computeUncachedCostUsd(model, usage, overrides)
      detailedUncachedUsd += uncached
      detailedActualUsd += usage.costUsd
      totalUncachedUsd += uncached
    } else {
      totalUncachedUsd += usage.costUsd
    }
  }

  return {
    cacheHitPercent:
      totalPromptTokens > 0 ? (totalCacheReadTokens / totalPromptTokens) * 100 : null,
    uncachedCostUsd: totalUncachedUsd,
    cacheSavingsUsd: Math.max(0, detailedUncachedUsd - detailedActualUsd)
  }
}

export function repriceModelUsageMap(
  models: Record<string, ModelTokenUsage>,
  overrides?: CustomPricingOverrides
): { models: Record<string, ModelTokenUsage>; totalCostUsd: number } {
  const out: Record<string, ModelTokenUsage> = {}
  let totalCostUsd = 0
  for (const [model, usage] of Object.entries(models)) {
    const nextCost = hasDetailedTokenBreakdown(usage)
      ? computeUsageCostUsd(model, usage, overrides)
      : usage.costUsd
    out[model] = { ...usage, costUsd: nextCost }
    totalCostUsd += nextCost
  }
  return { models: out, totalCostUsd }
}

export function estimateBlendedCostUsd(provider: string, totalTokens: number): number {
  if (totalTokens <= 0) return 0
  const rate = PROVIDER_FALLBACK_BLENDED_PER_MILLION[provider] ?? 2.0
  return (totalTokens * rate) / 1_000_000
}

export function createEmptyModelUsage(): ModelTokenUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheWrite5mTokens: 0,
    cacheWrite1hTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 0,
    costUsd: 0
  }
}

export function addModelUsage(a: ModelTokenUsage, b: ModelTokenUsage): ModelTokenUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheWrite5mTokens: a.cacheWrite5mTokens + b.cacheWrite5mTokens,
    cacheWrite1hTokens: a.cacheWrite1hTokens + b.cacheWrite1hTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    costUsd: a.costUsd + b.costUsd
  }
}

export function mergeModelUsageMaps(
  target: Record<string, ModelTokenUsage>,
  addition: Record<string, ModelTokenUsage>
): Record<string, ModelTokenUsage> {
  const out: Record<string, ModelTokenUsage> = { ...target }
  for (const [model, usage] of Object.entries(addition)) {
    if (usage.totalTokens <= 0 && usage.costUsd <= 0) continue
    out[model] = out[model] ? addModelUsage(out[model], usage) : { ...usage }
  }
  return out
}

export function shortenModelName(model: string): string {
  return model
    .replace(/^claude-/, '')
    .replace(/-\d{8}$/, '')
}

export function formatUsd(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return '-'
  const abs = Math.abs(usd)
  if (abs === 0) return '$0.00'
  if (abs < 0.01) return `$${usd.toFixed(4)}`
  if (abs < 100) return `$${usd.toFixed(2)}`
  const sign = usd < 0 ? '-' : ''
  return `${sign}$${Math.round(abs).toLocaleString('en-US')}`
}

export function formatUsdCompact(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return '-'
  const abs = Math.abs(usd)
  const sign = usd < 0 ? '-' : ''
  if (abs === 0) return '$0'
  if (abs >= 10_000) return `${sign}$${(abs / 1_000).toFixed(1)}K`
  if (abs >= 100) return `${sign}$${Math.round(abs).toLocaleString('en-US')}`
  if (abs >= 10) return `${sign}$${abs.toFixed(1)}`
  if (abs >= 0.01) return `${sign}$${abs.toFixed(2)}`
  return `${sign}$${abs.toFixed(4)}`
}
