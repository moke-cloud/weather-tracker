import { describe, it, expect } from 'vitest'
import { blocksNeeded, emptyHistory, mergeBlock, mergeHistories } from './obs-history'
import type { ObsEntry } from './amedas'

const HOUR = 3_600_000
const BLOCK = 3 * HOUR
const NOW = Date.parse('2026-12-20T21:45:00+09:00')
const LATEST = Date.parse('2026-12-20T21:40:00+09:00')
const B21 = Date.parse('2026-12-20T21:00:00+09:00')
const B18 = B21 - BLOCK

function entry(time: number, temperature: number): ObsEntry {
  return {
    time,
    temperature,
    humidity: 60,
    pressureMsl: 1010,
    pressureStation: 1008,
    windSpeed: 2,
    windDirection: 1,
    precipitation1h: 0,
  }
}

describe('blocksNeeded', () => {
  it('期間内でまだ取り終えていないファイルを新しい順に返す', () => {
    const needed = blocksNeeded(emptyHistory('s'), NOW - 9 * HOUR, LATEST)
    expect(needed).toEqual([B21, B18, B18 - BLOCK, B18 - 2 * BLOCK])
  })

  it('取り終えたファイルは返さない', () => {
    const history = { ...emptyHistory('s'), doneBlocks: [B18] }
    expect(blocksNeeded(history, NOW - 6 * HOUR, LATEST)).toEqual([B21, B18 - BLOCK])
  })
})

describe('mergeBlock', () => {
  it('毎正時の値だけを履歴に入れ、最新の10分値は別に持つ', () => {
    const merged = mergeBlock(
      emptyHistory('s'),
      B21,
      [entry(B21, 5), entry(B21 + 10 * 60_000, 4.8), entry(LATEST, 4.5)],
      LATEST,
      NOW
    )
    expect(merged.hours).toEqual([
      { time: B21, temperature: 5, pressureMsl: 1010, humidity: 60, windSpeed: 2 },
    ])
    expect(merged.latest?.time).toBe(LATEST)
    expect(merged.latest?.temperature).toBe(4.5)
  })

  it('まだ途中のファイルは「取り終えた」にしない (次回また取る)', () => {
    const merged = mergeBlock(emptyHistory('s'), B21, [entry(B21, 5)], LATEST, NOW)
    expect(merged.doneBlocks).toEqual([])
  })

  it('終わったファイルは「取り終えた」にする (空でも。保存期間切れを取り直さない)', () => {
    const withData = mergeBlock(emptyHistory('s'), B18, [entry(B18, 7)], LATEST, NOW)
    expect(withData.doneBlocks).toEqual([B18])
    const empty = mergeBlock(emptyHistory('s'), B18, [], LATEST, NOW)
    expect(empty.doneBlocks).toEqual([B18])
  })

  it('古いファイルを後から取り込んでも、最新の10分値は巻き戻らない', () => {
    const first = mergeBlock(emptyHistory('s'), B21, [entry(LATEST, 4.5)], LATEST, NOW)
    const second = mergeBlock(first, B18, [entry(B18, 7)], LATEST, NOW)
    expect(second.latest?.time).toBe(LATEST)
    expect(second.hours.map((h) => h.time)).toEqual([B18])
  })

  it('9日より古い実測と、その頃のファイルの記録は捨てる', () => {
    const old = NOW - 10 * 24 * HOUR
    const history = {
      ...emptyHistory('s'),
      hours: [{ time: old, temperature: 1, pressureMsl: 1, humidity: 1, windSpeed: 1 }],
      doneBlocks: [Math.floor(old / BLOCK) * BLOCK],
    }
    const merged = mergeBlock(history, B18, [entry(B18, 7)], LATEST, NOW)
    expect(merged.hours.map((h) => h.time)).toEqual([B18])
    expect(merged.doneBlocks).toEqual([B18])
  })

  it('元の履歴は書き換えない', () => {
    const history = emptyHistory('s')
    mergeBlock(history, B18, [entry(B18, 7)], LATEST, NOW)
    expect(history.hours).toEqual([])
    expect(history.doneBlocks).toEqual([])
  })
})

describe('mergeHistories', () => {
  const quick = mergeBlock(
    emptyHistory('s'),
    B21,
    [entry(B21, 5), entry(B21 + 40 * 60_000, 4.5)],
    LATEST,
    NOW
  )
  const backfill = mergeBlock(emptyHistory('s'), B18, [entry(B18, 8), entry(B18 + HOUR, 7)], LATEST, NOW - 1000)

  it('両方の取得ぶんを残す (どちらを後に保存しても同じ)', () => {
    for (const merged of [mergeHistories(quick, backfill), mergeHistories(backfill, quick)]) {
      expect(merged.hours.map((h) => h.time)).toEqual([B18, B18 + HOUR, B21])
      expect(merged.doneBlocks).toEqual([B18])
      // 最新の10分値は、古い側の保存で巻き戻らない
      expect(merged.latest?.time).toBe(B21 + 40 * 60_000)
      expect(merged.updatedAt).toBe(NOW)
    }
  })

  it('同じ時刻は新しく保存した側の値を採る', () => {
    const older = { ...backfill, hours: [{ ...backfill.hours[0], temperature: 1 }] }
    const newer = { ...quick, hours: [{ ...backfill.hours[0], temperature: 2 }] }
    expect(mergeHistories(older, newer).hours[0].temperature).toBe(2)
    expect(mergeHistories(newer, older).hours[0].temperature).toBe(2)
  })

  it('保存期間 (9日) を過ぎた実測と取得記録は捨てる', () => {
    const oldTime = B21 - 10 * 24 * HOUR
    const old = {
      ...emptyHistory('s'),
      hours: [{ time: oldTime, temperature: 3, pressureMsl: 1000, humidity: 50, windSpeed: 1 }],
      doneBlocks: [oldTime],
      updatedAt: NOW - 1000,
    }
    const merged = mergeHistories(old, quick)
    expect(merged.hours.map((h) => h.time)).toEqual([B21])
    expect(merged.doneBlocks).toEqual([])
  })

  it('元の履歴を書き換えない', () => {
    const before = JSON.stringify([quick, backfill])
    mergeHistories(quick, backfill)
    expect(JSON.stringify([quick, backfill])).toBe(before)
  })
})
