/**
 * 観測所ごとの実測の履歴 (毎正時) を、3時間ファイルから少しずつ集める。
 *
 * 一度取り終えた過去のファイルは二度と取らない。初回だけ7日ぶん (56ファイル) を
 * 取るので、画面表示を待たせないよう「まず最新だけ」「残りは後で」に分けて呼べる。
 */

import type { ObsHour } from './calibration'
import { blockEnd, blockStart, fetchBlock, type ObsEntry } from './amedas'

const HOUR_MS = 3_600_000
const BLOCK_MS = 3 * HOUR_MS
/** これより古い実測は捨てる (検証期間7日 + 余裕) */
const RETENTION_MS = 9 * 24 * HOUR_MS
/** 同時に取るファイル数 */
const CONCURRENCY = 4

export interface ObsHistory {
  stationId: string
  /** 毎正時の実測 (時刻の昇順) */
  hours: ObsHour[]
  /** 取り終えた (もう変わらない) 3時間ファイルの開始時刻 */
  doneBlocks: number[]
  /** 最新の10分値 */
  latest: ObsEntry | null
  updatedAt: number
}

export function emptyHistory(stationId: string): ObsHistory {
  return { stationId, hours: [], doneBlocks: [], latest: null, updatedAt: 0 }
}

/** from〜to の間で、まだ取り終えていないファイルを新しい順に返す */
export function blocksNeeded(history: ObsHistory, from: number, to: number): number[] {
  const done = new Set(history.doneBlocks)
  const needed: number[] = []
  for (let start = blockStart(to); blockEnd(start) > from; start -= BLOCK_MS) {
    if (!done.has(start)) needed.push(start)
  }
  return needed
}

function toObsHour(entry: ObsEntry): ObsHour {
  return {
    time: entry.time,
    temperature: entry.temperature,
    pressureMsl: entry.pressureMsl,
    humidity: entry.humidity,
    windSpeed: entry.windSpeed,
  }
}

/**
 * 取得した1ファイルを履歴に取り込む (新しい履歴を返す)。
 * latestTime (最新の観測時刻) より前に終わるファイルは「取り終えた」と記録する。
 */
export function mergeBlock(
  history: ObsHistory,
  start: number,
  entries: ObsEntry[],
  latestTime: number,
  now: number
): ObsHistory {
  const byTime = new Map<number, ObsHour>()
  for (const h of history.hours) byTime.set(h.time, h)
  for (const e of entries) {
    if (e.time % HOUR_MS === 0) byTime.set(e.time, toObsHour(e))
  }
  const cutoff = now - RETENTION_MS
  const hours = [...byTime.values()]
    .filter((h) => h.time >= cutoff)
    .sort((a, b) => a.time - b.time)

  const complete = blockEnd(start) <= latestTime
  const doneBlocks = history.doneBlocks.filter((b) => blockEnd(b) > cutoff)
  if (complete && !doneBlocks.includes(start)) doneBlocks.push(start)

  const newest = entries.length > 0 ? entries[entries.length - 1] : null
  const latest =
    newest && (!history.latest || newest.time >= history.latest.time) ? newest : history.latest

  return { stationId: history.stationId, hours, doneBlocks, latest, updatedAt: now }
}

/**
 * 同じ観測所の履歴2つを1つにまとめる (新しい履歴を返す)。
 * 「最新だけ取る更新」と「7日ぶんを埋める更新」が同時に走っても、
 * 後から保存した側が先に保存した側の取得ぶんを消さないようにするためのもの。
 */
export function mergeHistories(a: ObsHistory, b: ObsHistory): ObsHistory {
  const [older, newer] = a.updatedAt <= b.updatedAt ? [a, b] : [b, a]
  const cutoff = newer.updatedAt - RETENTION_MS

  const byTime = new Map<number, ObsHour>()
  for (const h of older.hours) byTime.set(h.time, h)
  for (const h of newer.hours) byTime.set(h.time, h)
  const hours = [...byTime.values()]
    .filter((h) => h.time >= cutoff)
    .sort((x, y) => x.time - y.time)

  const doneBlocks = [...new Set([...older.doneBlocks, ...newer.doneBlocks])]
    .filter((start) => blockEnd(start) > cutoff)
    .sort((x, y) => x - y)

  const latest =
    older.latest && (!newer.latest || older.latest.time > newer.latest.time)
      ? older.latest
      : newer.latest

  return { stationId: newer.stationId, hours, doneBlocks, latest, updatedAt: newer.updatedAt }
}

export interface SyncOptions {
  /** 何日ぶん遡るか */
  days: number
  /** 一度に取るファイル数の上限 (新しいものから) */
  maxBlocks?: number
}

/**
 * 履歴を最新にする。1ファイルの失敗は無視して取れたぶんだけ取り込む。
 * @returns 取り込んだ後の履歴と、まだ残っているファイル数
 */
export async function syncObsHistory(
  history: ObsHistory,
  latestTime: number,
  now: number,
  options: SyncOptions
): Promise<{ history: ObsHistory; remaining: number }> {
  const needed = blocksNeeded(history, now - options.days * 24 * HOUR_MS, latestTime)
  const targets = options.maxBlocks != null ? needed.slice(0, options.maxBlocks) : needed

  let result = history
  let next = 0
  async function worker(): Promise<void> {
    while (next < targets.length) {
      const start = targets[next++]
      try {
        const entries = await fetchBlock(history.stationId, start)
        result = mergeBlock(result, start, entries, latestTime, now)
      } catch {
        // 取れなかったファイルは次回また試す
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, targets.length) }, worker))
  return { history: result, remaining: needed.length - targets.length }
}
