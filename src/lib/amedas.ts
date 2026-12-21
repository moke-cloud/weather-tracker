/**
 * 気象庁 AMeDAS の取得。
 *
 * 実測は観測所ごと・3時間ごとのファイル (10分値が18件) で配られる。
 * 過去ぶんは約10日残るので、最新値だけでなく履歴 (予報の検証用) もここから取る。
 */

import { fetchJson, fetchText, NonRetryableError } from './resilient-fetch'
import { parseStations, type Station, type StationRaw } from './stations'
import { formatJst, parseJst } from './time'

const BASE = 'https://www.jma.go.jp/bosai/amedas'
const BLOCK_MS = 3 * 3_600_000
/** 実測は補助データなので、待たせすぎない */
const FETCH_OPTIONS = { retries: 1, timeoutMs: 8_000 }

/** 10分ごとの実測1件 */
export interface ObsEntry {
  /** epoch ms */
  time: number
  temperature: number | null
  humidity: number | null
  /** 海面気圧 (hPa) */
  pressureMsl: number | null
  /** 現地気圧 (hPa) */
  pressureStation: number | null
  windSpeed: number | null
  /** 16方位コード (0 = 静穏) */
  windDirection: number | null
  precipitation1h: number | null
}

let stationCache: Station[] | null = null

export async function fetchStations(): Promise<Station[]> {
  if (stationCache) return stationCache
  const raw = await fetchJson<Record<string, StationRaw>>(
    `${BASE}/const/amedastable.json`,
    FETCH_OPTIONS
  )
  stationCache = parseStations(raw)
  return stationCache
}

/** 最新の観測時刻 (epoch ms) */
export async function fetchLatestTime(): Promise<number> {
  const text = await fetchText(`${BASE}/data/latest_time.txt`, FETCH_OPTIONS)
  const time = Date.parse(text.trim())
  if (Number.isNaN(time)) throw new Error('AMeDAS latest_time を解釈できません')
  return time
}

/** その時刻を含む3時間ファイルの開始時刻 (日本時間 0,3,…,21時。UTCでも3時間の倍数) */
export function blockStart(time: number): number {
  return Math.floor(time / BLOCK_MS) * BLOCK_MS
}

export function blockEnd(start: number): number {
  return start + BLOCK_MS
}

export function blockUrl(stationId: string, start: number): string {
  const jst = formatJst(start) // "YYYY-MM-DDTHH:MM"
  const date = jst.slice(0, 10).replace(/-/g, '')
  const hour = jst.slice(11, 13)
  return `${BASE}/data/point/${stationId}/${date}_${hour}.json`
}

/** [値, 品質フラグ]。品質フラグ 0 = 正常 */
type RawValue = [number | null, number | null] | undefined
export type RawEntry = Record<string, RawValue>

function pick(entry: RawEntry, key: string): number | null {
  const raw = entry[key]
  if (!raw) return null
  const [value, quality] = raw
  if (value == null || quality !== 0) return null
  return value
}

/** "20261220214000" (日本時間) → epoch ms */
function parseEntryKey(key: string): number {
  return parseJst(
    `${key.slice(0, 4)}-${key.slice(4, 6)}-${key.slice(6, 8)}T${key.slice(8, 10)}:${key.slice(10, 12)}:00`
  )
}

/** 生の観測値1件 → ObsEntry (品質フラグが正常の値だけ採る) */
export function parseEntry(time: number, entry: RawEntry): ObsEntry {
  return {
    time,
    temperature: pick(entry, 'temp'),
    humidity: pick(entry, 'humidity'),
    pressureMsl: pick(entry, 'normalPressure'),
    pressureStation: pick(entry, 'pressure'),
    windSpeed: pick(entry, 'wind'),
    windDirection: pick(entry, 'windDirection'),
    precipitation1h: pick(entry, 'precipitation1h'),
  }
}

export function parseBlock(data: Record<string, RawEntry>): ObsEntry[] {
  const entries: ObsEntry[] = []
  for (const [key, entry] of Object.entries(data)) {
    const time = parseEntryKey(key)
    if (Number.isNaN(time)) continue
    entries.push(parseEntry(time, entry))
  }
  return entries.sort((a, b) => a.time - b.time)
}

/** 全観測所ぶんを1ファイルにまとめた実測 (その時刻の値)。定期実行 (公開API生成) 用 */
export async function fetchMap(time: number): Promise<Record<string, RawEntry>> {
  const name = formatJst(time).replace(/[-:T]/g, '') + '00'
  return fetchJson<Record<string, RawEntry>>(`${BASE}/data/map/${name}.json`, FETCH_OPTIONS)
}

/**
 * 3時間ぶんの実測を取る。
 * ファイルが無い (保存期間切れ・まだ出ていない) ときは空配列、通信失敗は例外。
 */
export async function fetchBlock(stationId: string, start: number): Promise<ObsEntry[]> {
  try {
    const data = await fetchJson<Record<string, RawEntry>>(
      blockUrl(stationId, start),
      FETCH_OPTIONS
    )
    return parseBlock(data)
  } catch (err) {
    if (err instanceof NonRetryableError) return []
    throw err
  }
}
