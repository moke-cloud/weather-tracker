/**
 * 時刻文字列の解釈。
 *
 * Open-Meteo (timezone=Asia/Tokyo) と AMeDAS の時刻は「2026-12-20T21:00」のように
 * タイムゾーン表記の無い日本時間で届く。`new Date(文字列)` は端末のタイムゾーンで
 * 解釈するため、日本時間以外の端末ではずれる。ここでは常に日本時間として読む。
 */

const HAS_ZONE = /(?:[zZ]|[+-]\d{2}:?\d{2})$/

/** 時刻文字列 → epoch ms。タイムゾーン表記が無ければ日本時間とみなす */
export function parseJst(time: string): number {
  if (HAS_ZONE.test(time)) return Date.parse(time)
  // "YYYY-MM-DDTHH:MM" は秒を補ってから +09:00 を付ける
  const withSeconds = time.length === 16 ? `${time}:00` : time
  return Date.parse(`${withSeconds}+09:00`)
}

const HOUR_MS = 3_600_000
const JST_OFFSET_MS = 9 * HOUR_MS

/** epoch ms → 日本時間の "YYYY-MM-DDTHH:MM" */
export function formatJst(time: number): string {
  return new Date(time + JST_OFFSET_MS).toISOString().slice(0, 16)
}

/** その時刻を含む正時 (切り捨て) */
export function floorToHour(time: number): number {
  return Math.floor(time / HOUR_MS) * HOUR_MS
}
