import { describe, it, expect } from 'vitest'
import { buildCorrections, mergeObservation, summarizeSkills, type SiteData } from './site-corrections'
import type { ObsEntry } from './amedas'
import type { Calibration, LeadStats } from './calibration'
import type { Site, Station } from './stations'
import type { HourlyPoint, ModelForecast } from './types'

const HOUR = 3_600_000
const NOW = Date.parse('2026-12-20T21:00:00+09:00')

function station(overrides: Partial<Station> = {}): Station {
  return {
    id: 's1',
    name: '東京',
    latitude: 35.69,
    longitude: 139.75,
    altitude: 25,
    hasTemp: true,
    hasPrecip: true,
    hasWind: true,
    hasHumidity: true,
    hasPressure: true,
    ...overrides,
  }
}

function site(distanceKm: number, overrides: Partial<Station> = {}): Site {
  return { station: station(overrides), distanceKm }
}

function model(label: string, fn: (i: number) => Partial<HourlyPoint>): ModelForecast {
  return {
    model: label,
    color: '#000',
    hourly: Array.from({ length: 9 }, (_, i) => ({
      time: new Date(NOW + (i - 6) * HOUR).toISOString(),
      temperature: null,
      apparentTemperature: null,
      weatherCode: null,
      pressureMsl: null,
      surfacePressure: null,
      precipitation: null,
      precipitationProbability: null,
      humidity: null,
      windSpeed: null,
      ...fn(i),
    })),
  }
}

function entry(time: number, overrides: Partial<ObsEntry> = {}): ObsEntry {
  return {
    time,
    temperature: null,
    humidity: null,
    pressureMsl: null,
    pressureStation: null,
    windSpeed: null,
    windDirection: null,
    precipitation1h: null,
    ...overrides,
  }
}

function siteData(overrides: Partial<SiteData> = {}): SiteData {
  return {
    site: site(2),
    models: [model('JMA', () => ({ temperature: 10, pressureMsl: 1010, humidity: 50, windSpeed: 3 }))],
    hours: [
      { time: NOW - 2 * HOUR, temperature: 11, pressureMsl: 1010.5, humidity: 55, windSpeed: 4 },
      { time: NOW - HOUR, temperature: 12, pressureMsl: 1011, humidity: 60, windSpeed: 5 },
    ],
    latest: entry(NOW - 20 * 60_000, { temperature: 12.5, pressureMsl: 1011.2 }),
    calibration: null,
    ...overrides,
  }
}

describe('buildCorrections', () => {
  it('観測所での誤差 (実測 − 予報) を、履歴と最新の10分値から時刻順に作る', () => {
    const c = buildCorrections(siteData(), null, NOW)
    expect(c.temperature?.errors).toEqual([
      { time: NOW - 2 * HOUR, value: 1 },
      { time: NOW - HOUR, value: 2 },
      { time: NOW - 20 * 60_000, value: 2.5 },
    ])
  })

  it('気温の観測所からは気温・湿度・風、気圧の観測所からは気圧だけを作る', () => {
    const c = buildCorrections(siteData(), siteData({ site: site(60) }), NOW)
    expect(Object.keys(c).sort()).toEqual(['humidity', 'pressureMsl', 'temperature', 'windSpeed'])
    // 気圧は60km離れた観測所なので弱く効かせる
    expect(c.pressureMsl!.nudgeGain).toBeLessThan(0.6)
    expect(c.temperature!.nudgeGain).toBe(1)
  })

  it('観測所が測っていない要素は補正しない', () => {
    const c = buildCorrections(
      siteData({ site: site(2, { hasHumidity: false, hasWind: false }) }),
      null,
      NOW
    )
    expect(Object.keys(c)).toEqual(['temperature'])
  })

  it('観測所の予報が取れていなければ誤差は空 (偏り・重みの補正だけ効く)', () => {
    const c = buildCorrections(siteData({ models: null }), null, NOW)
    expect(c.temperature?.errors).toEqual([])
  })

  it('観測所の予報は、その観測所の偏りを引いてから実測と比べる', () => {
    const stats: LeadStats = { n: 100, mae: 1, mse: 1, bias: [1] }
    const none = [null, null, null, null]
    const calibration: Calibration = {
      computedAt: NOW,
      stats: {
        temperature: { JMA: [stats, stats, stats, stats] },
        pressureMsl: {},
        humidity: {},
        windSpeed: {},
      },
      weights: { temperature: none, pressureMsl: none, humidity: none, windSpeed: none },
    }
    const c = buildCorrections(siteData({ calibration }), null, NOW)
    // 予報10℃ − 偏り1℃ = 9℃ に対して実測11℃ → 誤差 +2℃
    expect(c.temperature?.errors[0]).toEqual({ time: NOW - 2 * HOUR, value: 2 })
  })

  it('観測所が無ければ補正も無い', () => {
    expect(buildCorrections(null, null, NOW)).toEqual({})
  })
})

describe('mergeObservation', () => {
  const tempLatest = entry(NOW - 20 * 60_000, {
    temperature: 12.5,
    humidity: 60,
    windSpeed: 3,
    windDirection: 4,
    precipitation1h: 0.5,
  })
  const pressureLatest = entry(NOW - 20 * 60_000, { pressureMsl: 1011.2, pressureStation: 1008 })

  it('気温の観測所と、30km以内の気圧の観測所を1つの実測にまとめる', () => {
    const obs = mergeObservation(
      { site: site(5), latest: tempLatest },
      { site: site(20), latest: pressureLatest },
      null
    )
    expect(obs).toEqual({
      time: '2026-12-20T20:40:00',
      temp: 12.5,
      humidity: 60,
      pressureSea: 1011.2,
      pressureStation: 1008,
      precipitation1h: 0.5,
      windSpeed: 3,
      windDirection: '4',
    })
  })

  it('気圧の観測所が30kmより遠ければ、気圧は載せない', () => {
    const obs = mergeObservation(
      { site: site(5), latest: tempLatest },
      { site: site(80), latest: pressureLatest },
      null
    )
    expect(obs?.pressureSea).toBeNull()
    expect(obs?.temp).toBe(12.5)
  })

  it('気温の観測所が無ければ、近くの雨量計から降水だけ載せる', () => {
    const obs = mergeObservation(null, null, {
      site: site(3),
      latest: entry(NOW, { precipitation1h: 2 }),
    })
    expect(obs?.precipitation1h).toBe(2)
    expect(obs?.temp).toBeNull()
  })

  it('実測がひとつも無ければ null', () => {
    expect(mergeObservation(null, { site: site(5), latest: pressureLatest }, null)).toBeNull()
  })
})

describe('summarizeSkills', () => {
  it('1日前の予報の誤差と重みをモデルごとに並べる', () => {
    const day0: LeadStats = { n: 150, mae: 0.9, mse: 1, bias: [0] }
    const day1: LeadStats = { n: 140, mae: 1.3, mse: 1, bias: [0] }
    const none = [null, null, null, null]
    const temp: Calibration = {
      computedAt: NOW,
      stats: { temperature: { JMA: [day0, day1, null, null] }, pressureMsl: {}, humidity: {}, windSpeed: {} },
      weights: {
        temperature: [{ JMA: 0.4 }, { JMA: 0.25 }, null, null],
        pressureMsl: none,
        humidity: none,
        windSpeed: none,
      },
    }
    const skills = summarizeSkills(temp, null)
    expect(skills).toEqual([
      { model: 'JMA', sampleCount: 140, maeTemp: 1.3, maePressure: null, weight: 0.25, weightPressure: null },
    ])
  })

  it('検証結果が無ければ空', () => {
    expect(summarizeSkills(null, null)).toEqual([])
  })
})
