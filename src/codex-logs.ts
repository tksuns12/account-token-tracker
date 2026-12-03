import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  computeUsageCostUsd,
  createEmptyModelUsage,
  mergeModelUsageMaps,
  type CustomPricingOverrides,
  type ModelTokenUsage
} from './pricing'

export interface CodexTokenTotals {
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  reasoningOutputTokens: number
}

export interface CodexFileWatermark extends CodexTokenTotals {
  model: string | null
}

export interface CodexDeltaScanResult {
  nextOffsets: Record<string, number>
  nextWatermarks: Record<string, CodexFileWatermark>
  deltaModels: Record<string, ModelTokenUsage>
  deltaTokens: number
  deltaCostUsd: number
  hasLocalLogs: boolean
}

const DEFAULT_CODEX_MODEL = 'gpt-5-codex'
const MAX_STORED_OFFSETS = 150
const MAX_STORED_WATERMARKS = 150
const OFFSET_RETENTION_MS = 48 * 60 * 60 * 1000
const RESUMED_TAIL_BYTES = 256 * 1024

function asNonNegInt(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0
}

function asNonEmptyString(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null
}

function parseIsoMs(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.length > 0) {
    const ms = Date.parse(v)
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

function extractTotals(raw: unknown): CodexTokenTotals | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const inputTokens = asNonNegInt(r.input_tokens)
  const cachedInputTokens = asNonNegInt(r.cached_input_tokens ?? r.cache_read_input_tokens)
  const outputTokens = asNonNegInt(r.output_tokens)
  const reasoningOutputTokens = asNonNegInt(r.reasoning_output_tokens)
  if (
    inputTokens === 0 &&
    cachedInputTokens === 0 &&
    outputTokens === 0 &&
    reasoningOutputTokens === 0
  ) {
    return null
  }
  return { inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens }
}

function totalsEqual(a: CodexTokenTotals, b: CodexTokenTotals): boolean {
  return (
    a.inputTokens === b.inputTokens &&
    a.cachedInputTokens === b.cachedInputTokens &&
    a.outputTokens === b.outputTokens &&
    a.reasoningOutputTokens === b.reasoningOutputTokens
  )
}

function totalsGte(a: CodexTokenTotals, b: CodexTokenTotals): boolean {
  return (
    a.inputTokens >= b.inputTokens &&
    a.cachedInputTokens >= b.cachedInputTokens &&
    a.outputTokens >= b.outputTokens &&
    a.reasoningOutputTokens >= b.reasoningOutputTokens
  )
}

function subtractTotals(a: CodexTokenTotals, b: CodexTokenTotals): CodexTokenTotals {
  return {
    inputTokens: Math.max(0, a.inputTokens - b.inputTokens),
    cachedInputTokens: Math.max(0, a.cachedInputTokens - b.cachedInputTokens),
    outputTokens: Math.max(0, a.outputTokens - b.outputTokens),
    reasoningOutputTokens: Math.max(0, a.reasoningOutputTokens - b.reasoningOutputTokens)
  }
}

function addTotals(a: CodexTokenTotals, b: CodexTokenTotals): CodexTokenTotals {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    reasoningOutputTokens: a.reasoningOutputTokens + b.reasoningOutputTokens
  }
}

function sumTotalsWeight(t: CodexTokenTotals): number {
  return t.inputTokens + t.cachedInputTokens + t.outputTokens + t.reasoningOutputTokens
}

function isNearRollback(
  total: CodexTokenTotals,
  prev: CodexTokenTotals,
  last: CodexTokenTotals
): boolean {
  const prevW = sumTotalsWeight(prev)
  const totalW = sumTotalsWeight(total)
  const lastW = sumTotalsWeight(last)
  if (prevW <= 0 || totalW <= 0 || lastW <= 0) return false
  return totalW * 100 >= prevW * 98 || totalW + lastW * 2 >= prevW
}

function extractModelFromPayload(payload: Record<string, unknown>): string | null {
  const direct = asNonEmptyString(payload.model) ?? asNonEmptyString(payload.model_name)
  if (direct) return direct
  const info = payload.info
  if (info && typeof info === 'object' && !Array.isArray(info)) {
    const infoObj = info as Record<string, unknown>
    const fromInfo = asNonEmptyString(infoObj.model) ?? asNonEmptyString(infoObj.model_name)
    if (fromInfo) return fromInfo
    const infoMeta = infoObj.metadata
    if (infoMeta && typeof infoMeta === 'object' && !Array.isArray(infoMeta)) {
      const fromMeta = asNonEmptyString((infoMeta as Record<string, unknown>).model)
      if (fromMeta) return fromMeta
    }
  }
  const meta = payload.metadata
  if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
    return asNonEmptyString((meta as Record<string, unknown>).model)
  }
  return null
}

function hasNonZeroWatermark(w: CodexFileWatermark | undefined): w is CodexFileWatermark {
  return Boolean(
    w &&
      (w.inputTokens > 0 ||
        w.cachedInputTokens > 0 ||
        w.outputTokens > 0 ||
        w.reasoningOutputTokens > 0)
  )
}

export interface CodexParseOptions {
  /** Skip token_count events strictly older than this epoch ms (still tracks model & baseline totals). */
  sinceMs?: number | null
  /** Previous per-file cumulative watermark to deduplicate repeated token_count heartbeats. */
  prevWatermark?: CodexFileWatermark | null
  /** When tailing a resumed file without a prior watermark, treat a total-only first event as baseline. */
  isResumedTail?: boolean
}

/**
 * Parses a Codex `rollout-*.jsonl` chunk into per-model token deltas with exact cache-hit extraction.
 * OpenAI/Codex `input_tokens` INCLUDES `cached_input_tokens`, so cached tokens are subtracted from
 * `input_tokens` before pricing (`uncachedInput = input_tokens - cached_input_tokens`).
 */
export function parseCodexJsonlIncremental(
  content: string,
  overrides?: CustomPricingOverrides,
  options?: CodexParseOptions
): {
  models: Record<string, ModelTokenUsage>
  nextWatermark: CodexFileWatermark | null
} {
  const sinceMs =
    typeof options?.sinceMs === 'number' && Number.isFinite(options.sinceMs)
      ? options.sinceMs
      : null
  const isResumedTail = Boolean(options?.isResumedTail)

  let currentModel: string | null = options?.prevWatermark?.model ?? null
  let prevTotals: CodexTokenTotals | null = hasNonZeroWatermark(options?.prevWatermark ?? undefined)
    ? {
        inputTokens: options!.prevWatermark!.inputTokens,
        cachedInputTokens: options!.prevWatermark!.cachedInputTokens,
        outputTokens: options!.prevWatermark!.outputTokens,
        reasoningOutputTokens: options!.prevWatermark!.reasoningOutputTokens
      }
    : null
  let totalOnlyBaselinePending = isResumedTail && prevTotals === null

  const models: Record<string, ModelTokenUsage> = {}
  const lines = content.split('\n')

  for (const line of lines) {
    if (!line.includes('"turn_context"') && !line.includes('"token_count"')) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    const rec = parsed as {
      timestamp?: unknown
      type?: unknown
      payload?: unknown
    }
    if (!rec.payload || typeof rec.payload !== 'object' || Array.isArray(rec.payload)) continue
    const payload = rec.payload as Record<string, unknown>

    if (rec.type === 'turn_context') {
      const m = extractModelFromPayload(payload)
      if (m) currentModel = m
      continue
    }

    if (rec.type !== 'event_msg' || payload.type !== 'token_count') continue

    const info = payload.info
    if (!info || typeof info !== 'object' || Array.isArray(info)) continue
    const infoObj = info as Record<string, unknown>

    const totalUsage = extractTotals(infoObj.total_token_usage)
    const lastUsage = extractTotals(infoObj.last_token_usage)

    const eventModel = extractModelFromPayload(payload)
    if (eventModel) currentModel = eventModel

    if (sinceMs !== null) {
      const recMs = parseIsoMs(rec.timestamp)
      if (recMs !== null && recMs < sinceMs) {
        if (totalUsage) {
          prevTotals = totalUsage
          totalOnlyBaselinePending = false
        }
        continue
      }
    }

    if (totalOnlyBaselinePending) {
      totalOnlyBaselinePending = false
      if (totalUsage && !lastUsage && !prevTotals) {
        prevTotals = totalUsage
        continue
      }
    }

    let delta: CodexTokenTotals | null = null
    if (totalUsage && lastUsage && prevTotals) {
      if (totalsEqual(totalUsage, prevTotals)) continue
      if (!totalsGte(totalUsage, prevTotals) && isNearRollback(totalUsage, prevTotals, lastUsage)) {
        continue
      }
      delta = lastUsage
      prevTotals = totalUsage
    } else if (totalUsage && lastUsage) {
      delta = lastUsage
      prevTotals = totalUsage
    } else if (totalUsage && prevTotals) {
      if (totalsEqual(totalUsage, prevTotals)) continue
      if (totalsGte(totalUsage, prevTotals)) {
        delta = subtractTotals(totalUsage, prevTotals)
        prevTotals = totalUsage
      } else {
        prevTotals = totalUsage
        continue
      }
    } else if (totalUsage) {
      delta = totalUsage
      prevTotals = totalUsage
    } else if (lastUsage) {
      delta = lastUsage
      if (prevTotals) prevTotals = addTotals(prevTotals, lastUsage)
    }

    if (!delta) continue

    // Codex/OpenAI `input_tokens` includes `cached_input_tokens`; subtract to avoid double billing.
    const cacheReadTokens = Math.min(delta.cachedInputTokens, delta.inputTokens)
    const uncachedInputTokens = Math.max(0, delta.inputTokens - cacheReadTokens)
    // OpenAI `output_tokens` already includes `reasoning_output_tokens`; fall back if output is 0.
    const outputTokens =
      delta.outputTokens > 0 ? delta.outputTokens : delta.reasoningOutputTokens
    const totalTokens = uncachedInputTokens + cacheReadTokens + outputTokens
    if (totalTokens <= 0) continue

    const model = currentModel ?? DEFAULT_CODEX_MODEL
    const bucket = (models[model] ??= createEmptyModelUsage())
    bucket.inputTokens += uncachedInputTokens
    bucket.outputTokens += outputTokens
    bucket.cacheReadTokens += cacheReadTokens
    bucket.totalTokens += totalTokens
  }

  for (const [model, bucket] of Object.entries(models)) {
    bucket.costUsd = computeUsageCostUsd(model, bucket, overrides)
  }

  const nextWatermark: CodexFileWatermark | null =
    prevTotals || currentModel
      ? {
          model: currentModel,
          inputTokens: prevTotals?.inputTokens ?? 0,
          cachedInputTokens: prevTotals?.cachedInputTokens ?? 0,
          outputTokens: prevTotals?.outputTokens ?? 0,
          reasoningOutputTokens: prevTotals?.reasoningOutputTokens ?? 0
        }
      : null

  return { models, nextWatermark }
}

function getOrcaDataDirs(): string[] {
  const home = os.homedir()
  if (process.platform === 'darwin') {
    return [path.join(home, 'Library', 'Application Support', 'orca')]
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming')
    return [path.join(appData, 'orca')]
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(home, '.config')
  return [path.join(xdg, 'orca'), path.join(home, '.local', 'share', 'orca')]
}

function canonicalDir(dirPath: string): string {
  try {
    return fs.realpathSync(dirPath)
  } catch {
    return path.resolve(dirPath)
  }
}

export function discoverCodexSessionDirs(): Array<{ tag: string; dirPath: string }> {
  const home = os.homedir()
  const candidates: Array<{ tag: string; dirPath: string }> = []

  const envHome = process.env.CODEX_HOME?.trim()
  if (envHome) {
    candidates.push({ tag: 'env-codex', dirPath: path.join(envHome, 'sessions') })
    candidates.push({ tag: 'env-codex-arch', dirPath: path.join(envHome, 'archived_sessions') })
  }

  candidates.push({ tag: 'codex', dirPath: path.join(home, '.codex', 'sessions') })
  candidates.push({ tag: 'codex-arch', dirPath: path.join(home, '.codex', 'archived_sessions') })

  for (const dataDir of getOrcaDataDirs()) {
    candidates.push({
      tag: 'orca-codex-rt',
      dirPath: path.join(dataDir, 'codex-runtime-home', 'home', 'sessions')
    })
    candidates.push({
      tag: 'orca-codex-rt-flat',
      dirPath: path.join(dataDir, 'codex-runtime-home', 'sessions')
    })

    const accountsDir = path.join(dataDir, 'codex-accounts')
    if (fs.existsSync(accountsDir)) {
      try {
        for (const entry of fs.readdirSync(accountsDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue
          candidates.push({
            tag: `orca-codex-${entry.name}`,
            dirPath: path.join(accountsDir, entry.name, 'home', 'sessions')
          })
          candidates.push({
            tag: `orca-codex-${entry.name}-arch`,
            dirPath: path.join(accountsDir, entry.name, 'home', 'archived_sessions')
          })
        }
      } catch {
        // Ignore unreadable Orca accounts dir
      }
    }
  }

  const seenReal = new Set<string>()
  const existing: Array<{ tag: string; dirPath: string }> = []
  for (const item of candidates) {
    if (!fs.existsSync(item.dirPath)) continue
    const real = canonicalDir(item.dirPath)
    if (seenReal.has(real)) continue
    seenReal.add(real)
    existing.push(item)
  }
  return existing
}

function collectJsonlFiles(dir: string, out: string[], maxDepth: number): void {
  if (maxDepth < 0) return
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      collectJsonlFiles(full, out, maxDepth - 1)
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      out.push(full)
    }
  }
}

function readNewLines(
  filePath: string,
  startOffset: number,
  fileSize: number,
  maxBytes: number
): { text: string; nextOffset: number } {
  const bytesToRead = Math.min(fileSize - startOffset, maxBytes)
  if (bytesToRead <= 0) return { text: '', nextOffset: startOffset }

  const fd = fs.openSync(filePath, 'r')
  try {
    const buf = Buffer.allocUnsafe(bytesToRead)
    const read = fs.readSync(fd, buf, 0, bytesToRead, startOffset)
    if (read <= 0) return { text: '', nextOffset: startOffset }

    const slice = buf.subarray(0, read)
    const lastNewline = slice.lastIndexOf(0x0a)
    if (lastNewline === -1) {
      if (read >= maxBytes) {
        return { text: slice.toString('utf8'), nextOffset: startOffset + read }
      }
      return { text: '', nextOffset: startOffset }
    }
    const consumed = lastNewline + 1
    return {
      text: slice.subarray(0, consumed).toString('utf8'),
      nextOffset: startOffset + consumed
    }
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * Incrementally tails Codex `rollout-*.jsonl` files under `~/.codex/sessions`, `CODEX_HOME`,
 * and Orca's managed Codex runtime/account homes by byte offset, extracting exact uncached input,
 * cached input (`cached_input_tokens`), and output tokens per model.
 */
export function scanCodexLocalDeltas(
  prevOffsets: Record<string, number>,
  isBaseline: boolean,
  lastPollAt: number | null,
  overrides?: CustomPricingOverrides,
  options?: {
    sessionDirs?: string[]
    maxReadBytesPerFile?: number
    prevWatermarks?: Record<string, CodexFileWatermark>
  }
): CodexDeltaScanResult {
  const roots = options?.sessionDirs
    ? options.sessionDirs
        .filter((d) => fs.existsSync(d))
        .map((d, idx) => ({ tag: idx === 0 ? 'codex' : `codex-${idx}`, dirPath: d }))
    : discoverCodexSessionDirs()

  const prevWatermarks = options?.prevWatermarks ?? {}
  const collected: Array<{ key: string; filePath: string }> = []
  for (const { tag, dirPath } of roots) {
    const found: string[] = []
    collectJsonlFiles(dirPath, found, 4)
    for (const filePath of found) {
      const rel = path.relative(dirPath, filePath)
      collected.push({ key: `${tag}/${rel}`, filePath })
    }
  }

  if (collected.length === 0) {
    return {
      nextOffsets: {},
      nextWatermarks: {},
      deltaModels: {},
      deltaTokens: 0,
      deltaCostUsd: 0,
      hasLocalLogs: false
    }
  }

  const maxBytes = options?.maxReadBytesPerFile ?? 8 * 1024 * 1024
  const effectiveBaseline = isBaseline || Object.keys(prevOffsets).length === 0
  const now = Date.now()
  const retentionCutoff = now - OFFSET_RETENTION_MS
  const newFileCutoff = (lastPollAt ?? now) - 60_000

  const candidateOffsets: Array<{ key: string; offset: number; mtimeMs: number }> = []
  const nextWatermarksAll: Record<string, CodexFileWatermark> = { ...prevWatermarks }
  let deltaModels: Record<string, ModelTokenUsage> = {}

  for (const { key, filePath } of collected) {
    let stat: fs.Stats
    try {
      stat = fs.statSync(filePath)
    } catch {
      continue
    }

    const prevOffset = prevOffsets[key]

    if (effectiveBaseline) {
      if (stat.mtimeMs >= retentionCutoff) {
        candidateOffsets.push({ key, offset: stat.size, mtimeMs: stat.mtimeMs })
      }
      continue
    }

    let readStart: number | null = null
    let filterSinceMs: number | null = null
    let isResumedTail = false

    if (typeof prevOffset === 'number') {
      if (stat.size > prevOffset) {
        readStart = prevOffset
      } else {
        if (stat.mtimeMs >= retentionCutoff) {
          candidateOffsets.push({ key, offset: stat.size, mtimeMs: stat.mtimeMs })
        }
        continue
      }
    } else if (stat.mtimeMs >= newFileCutoff) {
      const birthMs =
        typeof stat.birthtimeMs === 'number' && stat.birthtimeMs > 0 ? stat.birthtimeMs : null
      const isTrulyNewFile = birthMs !== null && birthMs >= newFileCutoff
      if (isTrulyNewFile) {
        readStart = 0
        filterSinceMs = newFileCutoff
      } else {
        readStart = Math.max(0, stat.size - RESUMED_TAIL_BYTES)
        filterSinceMs = newFileCutoff
        isResumedTail = true
      }
    } else {
      if (stat.mtimeMs >= retentionCutoff) {
        candidateOffsets.push({ key, offset: stat.size, mtimeMs: stat.mtimeMs })
      }
      continue
    }

    try {
      const { text, nextOffset } = readNewLines(filePath, readStart, stat.size, maxBytes)
      candidateOffsets.push({ key, offset: nextOffset, mtimeMs: stat.mtimeMs })
      if (text.length > 0) {
        const res = parseCodexJsonlIncremental(text, overrides, {
          sinceMs: filterSinceMs,
          prevWatermark: nextWatermarksAll[key] ?? null,
          isResumedTail
        })
        if (res.nextWatermark) {
          nextWatermarksAll[key] = res.nextWatermark
        }
        deltaModels = mergeModelUsageMaps(deltaModels, res.models)
      }
    } catch {
      candidateOffsets.push({ key, offset: prevOffset ?? stat.size, mtimeMs: stat.mtimeMs })
    }
  }

  candidateOffsets.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const nextOffsets: Record<string, number> = {}
  const keptKeys = new Set<string>()
  for (const item of candidateOffsets.slice(0, MAX_STORED_OFFSETS)) {
    nextOffsets[item.key] = item.offset
    keptKeys.add(item.key)
  }

  const nextWatermarks: Record<string, CodexFileWatermark> = {}
  let wmCount = 0
  for (const item of candidateOffsets) {
    if (wmCount >= MAX_STORED_WATERMARKS) break
    if (keptKeys.has(item.key) && nextWatermarksAll[item.key]) {
      nextWatermarks[item.key] = nextWatermarksAll[item.key]
      wmCount++
    }
  }

  let deltaTokens = 0
  let deltaCostUsd = 0
  for (const u of Object.values(deltaModels)) {
    deltaTokens += u.totalTokens
    deltaCostUsd += u.costUsd
  }

  return {
    nextOffsets,
    nextWatermarks,
    deltaModels,
    deltaTokens,
    deltaCostUsd,
    hasLocalLogs: true
  }
}
