import { describe, it, expect } from 'vitest'
import { parsePreviousRuns } from './open-meteo'

describe('parsePreviousRuns', () => {
  it('モデル・要素・リード日数ごとの列に分け、時刻は日本時間として読む', () => {
    const past = parsePreviousRuns({
      time: ['2026-12-20T20:00', '2026-12-20T21:00'],
      temperature_2m_jma_seamless: [5, 4.5],
      temperature_2m_previous_day1_jma_seamless: [6, 5.5],
      temperature_2m_previous_day3_jma_seamless: [8, null],
      pressure_msl_ecmwf_ifs025: [1010, 1011],
      wind_speed_10m_previous_day2_gfs_seamless: [3, 4],
    })
    expect(past.times).toEqual([
      Date.parse('2026-12-20T20:00:00+09:00'),
      Date.parse('2026-12-20T21:00:00+09:00'),
    ])
    expect(past.values.JMA.temperature).toEqual([[5, 4.5], [6, 5.5], [], [8, null]])
    expect(past.values.ECMWF.pressureMsl?.[0]).toEqual([1010, 1011])
    expect(past.values.GFS.windSpeed?.[2]).toEqual([3, 4])
    // 返ってこなかった列は空
    expect(past.values.GEM.humidity).toEqual([[], [], [], []])
  })
})
