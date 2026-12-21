import { describe, it, expect, vi, afterEach } from 'vitest'
import { blockStart, blockEnd, blockUrl, fetchLatestTime, parseBlock } from './amedas'

const HOUR = 3_600_000

describe('3時間ファイルの区切り', () => {
  it('日本時間 0,3,…,21時で区切る', () => {
    const t = Date.parse('2026-12-20T21:40:00+09:00')
    expect(blockStart(t)).toBe(Date.parse('2026-12-20T21:00:00+09:00'))
    expect(blockEnd(blockStart(t))).toBe(Date.parse('2026-12-21T00:00:00+09:00'))
    expect(blockStart(Date.parse('2026-12-20T02:59:00+09:00'))).toBe(
      Date.parse('2026-12-20T00:00:00+09:00')
    )
  })

  it('ファイル名は日本時間の日付と開始時', () => {
    expect(blockUrl('44132', Date.parse('2026-12-20T21:00:00+09:00'))).toBe(
      'https://www.jma.go.jp/bosai/amedas/data/point/44132/20261220_21.json'
    )
    // UTC では前日になる時刻でも、日本時間の日付を使う
    expect(blockUrl('44132', Date.parse('2026-12-20T00:00:00+09:00'))).toBe(
      'https://www.jma.go.jp/bosai/amedas/data/point/44132/20261220_00.json'
    )
  })
})

describe('parseBlock', () => {
  it('10分値を時刻順に読み、品質フラグが正常 (0) の値だけ採る', () => {
    const entries = parseBlock({
      '20261220211000': { temp: [4.4, 0], normalPressure: [1020.5, 0] },
      '20261220210000': {
        temp: [4.6, 0],
        humidity: [91, 0],
        normalPressure: [1020.9, 0],
        pressure: [1017.9, 0],
        wind: [3.9, 0],
        windDirection: [1, 0],
        precipitation1h: [1.5, 0],
      },
      '20261220212000': { temp: [99, 4], humidity: [null, 5] },
    })
    expect(entries.map((e) => e.time)).toEqual([
      Date.parse('2026-12-20T21:00:00+09:00'),
      Date.parse('2026-12-20T21:10:00+09:00'),
      Date.parse('2026-12-20T21:20:00+09:00'),
    ])
    expect(entries[0]).toMatchObject({
      temperature: 4.6,
      humidity: 91,
      pressureMsl: 1020.9,
      pressureStation: 1017.9,
      windSpeed: 3.9,
      windDirection: 1,
      precipitation1h: 1.5,
    })
    // 測っていない要素は null
    expect(entries[1].humidity).toBeNull()
    // 品質フラグが異常の値は捨てる
    expect(entries[2].temperature).toBeNull()
    expect(entries[2].humidity).toBeNull()
    expect(entries[1].time - entries[0].time).toBe(HOUR / 6)
  })
})

describe('fetchLatestTime', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('最新の観測時刻を epoch ms で返す', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('2026-12-20T21:40:00+09:00\n')))
    expect(await fetchLatestTime()).toBe(Date.parse('2026-12-20T21:40:00+09:00'))
  })

  it('解釈できない内容は失敗にする', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html>error</html>')))
    await expect(fetchLatestTime()).rejects.toThrow()
  })

  it('応答が返らないときは待ち続けず、タイムアウトで失敗にする', async () => {
    vi.useFakeTimers()
    try {
      const mock = vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError'))
            )
          })
      )
      vi.stubGlobal('fetch', mock)
      const result = fetchLatestTime().then(
        () => 'resolved',
        () => 'rejected'
      )
      await vi.advanceTimersByTimeAsync(60_000)
      expect(await result).toBe('rejected')
    } finally {
      vi.useRealTimers()
    }
  })
})
