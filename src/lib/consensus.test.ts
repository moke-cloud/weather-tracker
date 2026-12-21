import { describe, it, expect } from 'vitest'
import {
  computeConsensus,
  computeSiteErrors,
  smoothErrors,
  CONSENSUS_LABEL,
  type VariableCorrection,
} from './consensus'
import type { Calibration, LeadStats } from './calibration'
import type { ModelForecast, HourlyPoint } from './types'

const HOUR = 3_600_000
const NOW = new Date('2026-07-03T12:00:00+09:00').getTime()

function makePoint(time: string, overrides: Partial<HourlyPoint> = {}): HourlyPoint {
  return {
    time,
    temperature: null,
    apparentTemperature: null,
    weatherCode: null,
    pressureMsl: null,
    surfacePressure: null,
    precipitation: null,
    precipitationProbability: null,
    humidity: null,
    windSpeed: null,
    ...overrides,
  }
}

/** startOffset 時間前から hours 時間ぶんのモデル */
function makeModel(
  label: string,
  hours: number,
  overrides: (i: number) => Partial<HourlyPoint>,
  startOffset = 0
): ModelForecast {
  return {
    model: label,
    color: '#000',
    hourly: Array.from({ length: hours }, (_, i) =>
      makePoint(new Date(NOW + (i - startOffset) * HOUR).toISOString(), overrides(i))
    ),
  }
}

function flatStats(bias: number): LeadStats {
  return { n: 100, mae: Math.abs(bias), mse: 1, bias: [bias] }
}

/** 全リード日数で同じ偏り・同じ重みを持つ検証結果 */
function calibrationOf(
  variable: 'temperature' | 'pressureMsl' | 'humidity' | 'windSpeed',
  biases: Record<string, number | number[]>,
  weights: Record<string, number> | null = null
): Calibration {
  const empty = () => ({}) as Record<string, (LeadStats | null)[]>
  const stats = {
    temperature: empty(),
    pressureMsl: empty(),
    humidity: empty(),
    windSpeed: empty(),
  }
  for (const [model, b] of Object.entries(biases)) {
    const perLead = Array.isArray(b) ? b : [b, b, b, b]
    stats[variable][model] = perLead.map(flatStats)
  }
  const none = [null, null, null, null]
  return {
    computedAt: NOW,
    stats,
    weights: {
      temperature: none,
      pressureMsl: none,
      humidity: none,
      windSpeed: none,
      [variable]: weights ? [weights, weights, weights, weights] : none,
    },
  }
}

function correction(overrides: Partial<VariableCorrection> = {}): VariableCorrection {
  return {
    calibration: null,
    biasScale: [1, 1],
    nudgeGain: 1,
    useWeights: true,
    errors: [],
    ...overrides,
  }
}

describe('computeConsensus: 合成', () => {
  it('補正が無ければ既定の重みで加重平均する (欠けたモデル分は再正規化)', () => {
    const models = [
      makeModel('JMA', 3, () => ({ temperature: 20 })),
      makeModel('ECMWF', 3, () => ({ temperature: 24 })),
      makeModel('GFS', 3, () => ({ temperature: 30 })),
    ]
    const c = computeConsensus(models, { now: NOW })
    expect(c).not.toBeNull()
    expect(c!.model).toBe(CONSENSUS_LABEL)
    // (0.30*20 + 0.20*24 + 0.11*30) / 0.61 = 23.11
    expect(c!.hourly[0].temperature).toBeCloseTo(23.11, 1)
  })

  it('null のモデルは除外し、残りの重みで再正規化する (JMAに降水確率が無いケース)', () => {
    const models = [
      makeModel('JMA', 3, () => ({ precipitationProbability: null })),
      makeModel('ECMWF', 3, () => ({ precipitationProbability: 60 })),
      makeModel('GFS', 3, () => ({ precipitationProbability: 80 })),
    ]
    const c = computeConsensus(models, { now: NOW })
    // (0.20*60 + 0.11*80) / 0.31 = 67.10
    expect(c!.hourly[0].precipitationProbability).toBeCloseTo(67.1, 1)
  })

  it('weatherCode は最重みの非nullモデルから採用する', () => {
    const models = [
      makeModel('JMA', 3, () => ({ weatherCode: null })),
      makeModel('ECMWF', 3, () => ({ weatherCode: 61 })),
      makeModel('GFS', 3, () => ({ weatherCode: 3 })),
    ]
    const c = computeConsensus(models, { now: NOW })
    expect(c!.hourly[0].weatherCode).toBe(61)
  })

  it('検証で出した重みがあれば、その要素はその重みで合成する', () => {
    const models = [
      makeModel('JMA', 3, () => ({ temperature: 20, precipitation: 0 })),
      makeModel('ECMWF', 3, () => ({ temperature: 30, precipitation: 10 })),
    ]
    const cal = calibrationOf('temperature', { JMA: 0, ECMWF: 0 }, { JMA: 0.1, ECMWF: 0.9 })
    const c = computeConsensus(models, {
      now: NOW,
      corrections: { temperature: correction({ calibration: cal }) },
    })
    expect(c!.hourly[0].temperature).toBeCloseTo(29, 5)
    // 降水は検証対象外なので既定の重みのまま (0.3:0.2)
    expect(c!.hourly[0].precipitation).toBeCloseTo(4, 5)
  })

  it('useWeights が false なら既定の重みを使う (観測所が遠い風など)', () => {
    const models = [
      makeModel('JMA', 3, () => ({ windSpeed: 2 })),
      makeModel('ECMWF', 3, () => ({ windSpeed: 7 })),
    ]
    const cal = calibrationOf('windSpeed', { JMA: 0, ECMWF: 0 }, { JMA: 0, ECMWF: 1 })
    const c = computeConsensus(models, {
      now: NOW,
      corrections: { windSpeed: correction({ calibration: cal, useWeights: false }) },
    })
    expect(c!.hourly[0].windSpeed).toBeCloseTo(4, 5)
  })

  it('モデルが空なら null', () => {
    expect(computeConsensus([], { now: NOW })).toBeNull()
  })
})

describe('computeConsensus: 偏りの除去', () => {
  it('モデルの偏りを合成前に引く', () => {
    const models = [makeModel('JMA', 3, () => ({ temperature: 20, pressureMsl: 1012 }))]
    const c = computeConsensus(models, {
      now: NOW,
      corrections: {
        // JMAは気温+2℃高め・気圧1hPa低めに外す癖
        temperature: correction({ calibration: calibrationOf('temperature', { JMA: 2 }) }),
        pressureMsl: correction({ calibration: calibrationOf('pressureMsl', { JMA: -1 }) }),
      },
    })
    expect(c!.hourly[0].temperature).toBeCloseTo(18, 5)
    expect(c!.hourly[0].pressureMsl).toBeCloseTo(1013, 5)
  })

  it('リード時間に応じた偏りを使う (翌日の予報ほど大きく外すモデル)', () => {
    const models = [makeModel('JMA', 30, () => ({ pressureMsl: 1010 }))]
    const c = computeConsensus(models, {
      now: NOW,
      corrections: {
        pressureMsl: correction({
          calibration: calibrationOf('pressureMsl', { JMA: [0, 2, 2, 2] }),
        }),
      },
    })
    expect(c!.hourly[0].pressureMsl).toBeCloseTo(1010, 5)
    expect(c!.hourly[12].pressureMsl).toBeCloseTo(1009, 5)
    expect(c!.hourly[24].pressureMsl).toBeCloseTo(1008, 5)
  })

  it('観測所が遠いときは偏りを弱めて引く (当日と翌日以降で別の効かせ方)', () => {
    const models = [makeModel('JMA', 30, () => ({ pressureMsl: 1010 }))]
    const c = computeConsensus(models, {
      now: NOW,
      corrections: {
        pressureMsl: correction({
          calibration: calibrationOf('pressureMsl', { JMA: 2 }),
          biasScale: [0, 0.5],
        }),
      },
    })
    expect(c!.hourly[0].pressureMsl).toBeCloseTo(1010, 5)
    expect(c!.hourly[24].pressureMsl).toBeCloseTo(1009, 5)
  })

  it('湿度は0〜100、風速は0以上に収める', () => {
    const models = [makeModel('JMA', 3, () => ({ humidity: 98, windSpeed: 1 }))]
    const c = computeConsensus(models, {
      now: NOW,
      corrections: {
        humidity: correction({ calibration: calibrationOf('humidity', { JMA: -10 }) }),
        windSpeed: correction({ calibration: calibrationOf('windSpeed', { JMA: 3 }) }),
      },
    })
    expect(c!.hourly[0].humidity).toBe(100)
    expect(c!.hourly[0].windSpeed).toBe(0)
  })
})

describe('computeConsensus: 実測への引き寄せ', () => {
  const models = [
    makeModel('JMA', 30, () => ({ temperature: 20, pressureMsl: 1010 }), 6),
  ]
  const at = (c: ModelForecast, hoursFromNow: number) => c.hourly[hoursFromNow + 6]

  it('実測の時刻は全量、先の時刻は時間とともに弱めて足す (気温は6時間で約1/e)', () => {
    const c = computeConsensus(models, {
      now: NOW,
      corrections: { temperature: correction({ errors: [{ time: NOW, value: 2 }] }) },
    })!
    expect(at(c, 0).temperature).toBeCloseTo(22, 5)
    expect(at(c, 6).temperature).toBeCloseTo(20 + 2 * Math.exp(-1), 3)
    expect(at(c, 23).temperature).toBeCloseTo(20 + 2 * Math.exp(-23 / 6), 3)
  })

  it('気圧は先の時刻には7割弱だけ効かせる', () => {
    const c = computeConsensus(models, {
      now: NOW,
      corrections: { pressureMsl: correction({ errors: [{ time: NOW, value: 1 }] }) },
    })!
    expect(at(c, 0).pressureMsl).toBeCloseTo(1011, 5)
    expect(at(c, 1).pressureMsl).toBeCloseTo(1010 + 0.68 * Math.exp(-1 / 6.5), 3)
  })

  it('過ぎた時刻は、その時刻の実測に合わせる (気温はそのまま)', () => {
    const c = computeConsensus(models, {
      now: NOW,
      corrections: {
        temperature: correction({
          errors: [
            { time: NOW - 3 * HOUR, value: 0.8 },
            { time: NOW - 2 * HOUR, value: -0.6 },
            { time: NOW - 1 * HOUR, value: 0.9 },
            { time: NOW, value: 1 },
          ],
        }),
      },
    })!
    expect(at(c, -3).temperature).toBeCloseTo(20.8, 5)
    expect(at(c, -2).temperature).toBeCloseTo(19.4, 5)
    expect(at(c, -1).temperature).toBeCloseTo(20.9, 5)
    expect(at(c, 0).temperature).toBeCloseTo(21, 5)
  })

  it('気圧は実測の細かい揺れを均してから合わせる (見かけの急降下を作らない)', () => {
    // 実測が1時間だけ 1hPa 低く出た (揺れ)。そのまま当てると「1時間で1hPa降下」に見える
    const c = computeConsensus(models, {
      now: NOW,
      corrections: {
        pressureMsl: correction({
          errors: [
            { time: NOW - 3 * HOUR, value: 0 },
            { time: NOW - 2 * HOUR, value: -1 },
            { time: NOW - 1 * HOUR, value: 0 },
            { time: NOW, value: 0 },
          ],
        }),
      },
    })!
    expect(at(c, -3).pressureMsl).toBeCloseTo(1010 - 0.4, 5)
    expect(at(c, -2).pressureMsl).toBeCloseTo(1010 - 0.5, 5)
    expect(at(c, -1).pressureMsl).toBeCloseTo(1010 - 0.25, 5)
    expect(at(c, 0).pressureMsl).toBeCloseTo(1010, 5)
  })

  it('実測が正時でなくても、30分以内の時刻には全量を当てる', () => {
    const c = computeConsensus(models, {
      now: NOW,
      corrections: {
        temperature: correction({ errors: [{ time: NOW - 20 * 60_000, value: 2 }] }),
      },
    })!
    expect(at(c, 0).temperature).toBeCloseTo(22, 5)
  })

  it('観測所が遠いほど弱く効かせる', () => {
    const c = computeConsensus(models, {
      now: NOW,
      corrections: {
        temperature: correction({ errors: [{ time: NOW, value: 2 }], nudgeGain: 0.5 }),
      },
    })!
    expect(at(c, 0).temperature).toBeCloseTo(21, 5)
  })

  it('異常な観測差は上限で抑える', () => {
    const c = computeConsensus(models, {
      now: NOW,
      corrections: { temperature: correction({ errors: [{ time: NOW, value: 20 }] }) },
    })!
    expect(at(c, 0).temperature).toBeCloseTo(25, 5)
  })
})

describe('computeConsensus: 体感温度と現地気圧', () => {
  it('気温の補正ぶんだけ体感温度も動かす', () => {
    const models = [
      makeModel('JMA', 3, () => ({ temperature: 20, apparentTemperature: 18 })),
    ]
    const c = computeConsensus(models, {
      now: NOW,
      corrections: {
        temperature: correction({ calibration: calibrationOf('temperature', { JMA: -1.5 }) }),
      },
    })
    expect(c!.hourly[0].temperature).toBeCloseTo(21.5, 5)
    expect(c!.hourly[0].apparentTemperature).toBeCloseTo(19.5, 5)
  })

  it('風の補正は体感温度に 0.7℃/(m/s) で効く', () => {
    const models = [
      makeModel('JMA', 3, () => ({ temperature: 20, apparentTemperature: 18, windSpeed: 5 })),
    ]
    const c = computeConsensus(models, {
      now: NOW,
      corrections: {
        windSpeed: correction({ calibration: calibrationOf('windSpeed', { JMA: 2 }) }),
      },
    })
    expect(c!.hourly[0].windSpeed).toBeCloseTo(3, 5)
    expect(c!.hourly[0].apparentTemperature).toBeCloseTo(18 + 0.7 * 2, 5)
  })

  it('海面気圧の補正ぶんだけ現地気圧も動かす', () => {
    const models = [
      makeModel('JMA', 3, () => ({ pressureMsl: 1010, surfacePressure: 1000 })),
    ]
    const c = computeConsensus(models, {
      now: NOW,
      corrections: {
        pressureMsl: correction({ calibration: calibrationOf('pressureMsl', { JMA: 1 }) }),
      },
    })
    expect(c!.hourly[0].surfacePressure).toBeCloseTo(999, 5)
  })
})

describe('smoothErrors', () => {
  it('前後の時刻と 1:2:1 で均し、端は 6:4 で均す', () => {
    const smoothed = smoothErrors([
      { time: 0, value: 1 },
      { time: HOUR, value: 3 },
      { time: 2 * HOUR, value: 1 },
    ])
    expect(smoothed.map((e) => e.value)).toEqual([0.6 * 1 + 0.4 * 3, 2, 0.6 * 1 + 0.4 * 3])
    expect(smoothed.map((e) => e.time)).toEqual([0, HOUR, 2 * HOUR])
  })

  it('1.5時間より離れた時刻とは均さない (欠測をまたがない)', () => {
    const smoothed = smoothErrors([
      { time: 0, value: 1 },
      { time: 5 * HOUR, value: 3 },
    ])
    expect(smoothed.map((e) => e.value)).toEqual([1, 3])
  })

  it('1件だけならそのまま', () => {
    expect(smoothErrors([{ time: 0, value: 2 }])).toEqual([{ time: 0, value: 2 }])
  })
})

describe('computeSiteErrors', () => {
  const forecast = makeModel('コンセンサス', 4, (i) => ({ temperature: 10 + i * 2 }))

  it('実測 − 予報 を時刻順に返す', () => {
    const errors = computeSiteErrors(forecast, 'temperature', [
      { time: NOW + HOUR, value: 13 },
      { time: NOW, value: 9 },
    ])
    expect(errors).toEqual([
      { time: NOW, value: -1 },
      { time: NOW + HOUR, value: 1 },
    ])
  })

  it('正時でない実測は前後の予報を直線補間して比べる', () => {
    const errors = computeSiteErrors(forecast, 'temperature', [
      { time: NOW + 30 * 60_000, value: 11.5 },
    ])
    expect(errors[0].value).toBeCloseTo(0.5, 5)
  })

  it('値の無い実測と、予報の範囲外の実測は飛ばす', () => {
    const errors = computeSiteErrors(forecast, 'temperature', [
      { time: NOW, value: null },
      { time: NOW - HOUR, value: 5 },
      { time: NOW + 10 * HOUR, value: 5 },
    ])
    expect(errors).toEqual([])
  })
})
