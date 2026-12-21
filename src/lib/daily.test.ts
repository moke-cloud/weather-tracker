import { describe, it, expect } from 'vitest'
import { deriveDaily } from './daily'
import type { DailyForecast, HourlyPoint, ModelForecast } from './types'

function point(time: string, overrides: Partial<HourlyPoint>): HourlyPoint {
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

function consensusOf(date: string, hours: number, fn: (h: number) => Partial<HourlyPoint>): ModelForecast {
  return {
    model: 'コンセンサス',
    color: '#000',
    hourly: Array.from({ length: hours }, (_, h) =>
      point(`${date}T${String(h).padStart(2, '0')}:00`, fn(h))
    ),
  }
}

const base: DailyForecast[] = [
  {
    date: '2026-12-21',
    weatherCode: 61,
    tempMax: 9,
    tempMin: 1,
    precipSum: 3,
    precipProbMax: 40,
    uvIndexMax: 2.5,
  },
]

describe('deriveDaily', () => {
  it('最高/最低気温・降水量・降水確率をコンセンサス予報の時間値から作り直す', () => {
    const consensus = consensusOf('2026-12-21', 24, (h) => ({
      temperature: 5 + (h === 14 ? 7 : 0) - (h === 5 ? 3 : 0),
      precipitation: h < 4 ? 0.5 : 0,
      precipitationProbability: h === 2 ? 72.6 : 10,
    }))
    const [day] = deriveDaily(base, consensus)
    expect(day.tempMax).toBe(12)
    expect(day.tempMin).toBe(2)
    expect(day.precipSum).toBeCloseTo(2, 5)
    expect(day.precipProbMax).toBe(73)
  })

  it('天気コードと紫外線は元の値のまま', () => {
    const consensus = consensusOf('2026-12-21', 24, () => ({ temperature: 5 }))
    const [day] = deriveDaily(base, consensus)
    expect(day.weatherCode).toBe(61)
    expect(day.uvIndexMax).toBe(2.5)
  })

  it('時間値が20時間ぶんそろわない日は元の値を使う', () => {
    const consensus = consensusOf('2026-12-21', 12, () => ({ temperature: 20, precipitation: 1 }))
    expect(deriveDaily(base, consensus)).toEqual(base)
  })

  it('コンセンサス予報が無ければ元のまま', () => {
    expect(deriveDaily(base, null)).toBe(base)
  })
})
