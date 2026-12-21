import { describe, it, expect } from 'vitest'
import {
  computeCalibration,
  biasAt,
  weightsAt,
  priorWeights,
  hourJst,
  leadPosition,
  type ObsHour,
  type PastForecasts,
} from './calibration'

const HOUR = 3_600_000
const NOW = Date.parse('2026-12-20T12:00:00Z') // 日本時間 21:00
const HOURS = 72

/** NOW から遡る72時間ぶんの正時 */
const times = Array.from({ length: HOURS }, (_, i) => NOW - (HOURS - 1 - i) * HOUR)

function obsOf(value: (time: number) => number): ObsHour[] {
  return times.map((time) => ({
    time,
    temperature: value(time),
    pressureMsl: 1010,
    humidity: 60,
    windSpeed: 3,
  }))
}

function pastOf(
  perModel: Record<string, (time: number, leadDay: number) => number | null>
): PastForecasts {
  const values: PastForecasts['values'] = {}
  for (const [model, fn] of Object.entries(perModel)) {
    values[model] = {
      temperature: [0, 1, 2, 3].map((lead) => times.map((t) => fn(t, lead))),
      pressureMsl: [0, 1, 2, 3].map(() => times.map(() => 1010)),
    }
  }
  return { times, values }
}

describe('hourJst / leadPosition', () => {
  it('epoch ms を日本時間の時にする', () => {
    expect(hourJst(NOW)).toBe(21)
    expect(hourJst(NOW + 4 * HOUR)).toBe(1)
  })

  it('リード時間を検証済みの日数の間の位置に直す', () => {
    expect(leadPosition(0)).toEqual({ lo: 0, hi: 1, t: 0 })
    expect(leadPosition(36)).toEqual({ lo: 1, hi: 2, t: 0.5 })
    // 検証は3日前の予報まで。それより先は3日の値を使う
    expect(leadPosition(200)).toEqual({ lo: 3, hi: 3, t: 0 })
  })
})

describe('priorWeights', () => {
  it('短期は JMA、60時間以降は ECMWF を重くし、その間は直線でつなぐ', () => {
    expect(priorWeights(6).JMA).toBeCloseTo(0.3)
    expect(priorWeights(72).ECMWF).toBeCloseTo(0.28)
    expect(priorWeights(48).JMA).toBeCloseTo((0.3 + 0.14) / 2)
  })
})

describe('computeCalibration', () => {
  it('予報 − 実測 の平均を偏りとして出す (リード日数ごと)', () => {
    const cal = computeCalibration(
      pastOf({ JMA: (_t, lead) => 10 + 1 + lead }), // 当日+1℃、1日前の予報は+2℃…
      obsOf(() => 10),
      NOW
    )
    expect(biasAt(cal, 'temperature', 'JMA', 0, 12)).toBeCloseTo(1, 5)
    expect(biasAt(cal, 'temperature', 'JMA', 24, 12)).toBeCloseTo(2, 5)
    // 12時間先は当日と1日前の中間
    expect(biasAt(cal, 'temperature', 'JMA', 12, 12)).toBeCloseTo(1.5, 5)
    expect(cal.stats.temperature.JMA[0]?.n).toBe(HOURS)
    expect(cal.stats.temperature.JMA[0]?.mae).toBeCloseTo(1, 5)
    // 偏りを除けば誤差は残らない
    expect(cal.stats.temperature.JMA[0]?.mse).toBeCloseTo(0, 5)
  })

  it('気温の偏りは時刻別に出す (昼だけ高く外すモデル)', () => {
    const cal = computeCalibration(
      pastOf({ JMA: (t) => 10 + (hourJst(t) >= 11 && hourJst(t) <= 15 ? 3 : 0) }),
      obsOf(() => 10),
      NOW
    )
    const noon = biasAt(cal, 'temperature', 'JMA', 0, 13)
    const night = biasAt(cal, 'temperature', 'JMA', 0, 2)
    expect(noon).toBeGreaterThan(1)
    expect(night).toBeLessThan(0.5)
    expect(cal.stats.temperature.JMA[0]?.bias).toHaveLength(24)
  })

  it('気圧の偏りは全時刻共通の1値', () => {
    const cal = computeCalibration(pastOf({ JMA: () => 10 }), obsOf(() => 10), NOW)
    expect(cal.stats.pressureMsl.JMA[0]?.bias).toHaveLength(1)
  })

  it('偏りを除いた後の誤差が小さいモデルほど重くなる', () => {
    // JMA は一定の偏りだけ (除けば完璧)、ECMWF は時刻でばらつく
    const cal = computeCalibration(
      pastOf({
        JMA: () => 12,
        ECMWF: (t) => 10 + ((t / HOUR) % 2 === 0 ? 2 : -2),
        ICON: (t) => 10 + ((t / HOUR) % 2 === 0 ? 2 : -2),
        UKMO: (t) => 10 + ((t / HOUR) % 2 === 0 ? 2 : -2),
        GFS: (t) => 10 + ((t / HOUR) % 2 === 0 ? 2 : -2),
        GEM: (t) => 10 + ((t / HOUR) % 2 === 0 ? 2 : -2),
      }),
      obsOf(() => 10),
      NOW
    )
    const w = weightsAt(cal, 'temperature', 0)
    expect(w.JMA).toBeGreaterThan(0.6)
    const total = Object.values(w).reduce((s, v) => s + v, 0)
    expect(total).toBeCloseTo(1, 5)
  })

  it('件数が足りない (12件未満) ときは補正値を出さず、既定の重みに戻る', () => {
    const fewObs = obsOf(() => 10).slice(-6)
    const cal = computeCalibration(pastOf({ JMA: () => 15 }), fewObs, NOW)
    expect(cal.stats.temperature.JMA[0]).toBeNull()
    expect(biasAt(cal, 'temperature', 'JMA', 0, 12)).toBe(0)
    expect(weightsAt(cal, 'temperature', 0)).toEqual(priorWeights(0))
  })

  it('now より後と、7日より前の時刻は使わない', () => {
    const past = pastOf({ JMA: () => 15 })
    const obs = obsOf(() => 10)
    // 検証時点を24時間前に置くと、直近24時間ぶんは「未来」なので使われない
    const cal = computeCalibration(past, obs, NOW - 24 * HOUR)
    expect(cal.stats.temperature.JMA[0]?.n).toBe(HOURS - 24)
  })

  it('予報か実測が欠けた時刻は飛ばす', () => {
    const cal = computeCalibration(
      pastOf({ JMA: (t) => ((t / HOUR) % 2 === 0 ? null : 11) }),
      obsOf(() => 10),
      NOW
    )
    expect(cal.stats.temperature.JMA[0]?.n).toBe(HOURS / 2)
  })

  it('検証できたモデルが一部だけなら、残りは既定の重みの比率を保つ', () => {
    const cal = computeCalibration(
      pastOf({ JMA: () => 10, ECMWF: () => 10 }),
      obsOf(() => 10),
      NOW
    )
    const w = weightsAt(cal, 'temperature', 0)
    const prior = priorWeights(0)
    expect(w.ICON / w.UKMO).toBeCloseTo(prior.ICON / prior.UKMO, 5)
    expect(w.JMA + w.ECMWF).toBeCloseTo(prior.JMA + prior.ECMWF, 5)
  })
})

describe('weightsAt', () => {
  it('検証データが無ければ既定の重み', () => {
    expect(weightsAt(null, 'temperature', 6)).toEqual(priorWeights(6))
  })
})
