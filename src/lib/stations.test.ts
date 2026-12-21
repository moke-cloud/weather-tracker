import { describe, it, expect } from 'vitest'
import { parseStations, pickSites, distanceKm, transferFor, type StationRaw } from './stations'

const raw: Record<string, StationRaw> = {
  // 雨量だけの観測所 (地点のすぐそば)
  rain: { lat: [35, 0], lon: [139, 0], alt: 10, kjName: '雨量計', elems: '01000000' },
  // 気温・風・湿度はあるが気圧は無い (約9km)
  temp: { lat: [35, 5], lon: [139, 0], alt: 50, kjName: '四要素', elems: '11112010' },
  // 気象台 (全部あり・約55km)
  full: { lat: [35, 30], lon: [139, 0], alt: 5, kjName: '気象台', elems: '11111111' },
}
const stations = parseStations(raw)

describe('parseStations', () => {
  it('度分を10進に直し、測っている要素を読み取る', () => {
    const temp = stations.find((s) => s.id === 'temp')!
    expect(temp.latitude).toBeCloseTo(35 + 5 / 60, 5)
    expect(temp.altitude).toBe(50)
    expect(temp.hasTemp).toBe(true)
    expect(temp.hasHumidity).toBe(true)
    expect(temp.hasPressure).toBe(false)
    const rain = stations.find((s) => s.id === 'rain')!
    expect(rain.hasTemp).toBe(false)
    expect(rain.hasPrecip).toBe(true)
  })
})

describe('distanceKm', () => {
  it('緯度1度は約111km', () => {
    expect(distanceKm(35, 139, 36, 139)).toBeCloseTo(111.2, 0)
  })
})

describe('pickSites', () => {
  it('いちばん近い観測所が雨量だけでも、気温は気温を測っている観測所から取る', () => {
    const sites = pickSites(stations, 35, 139)
    expect(sites.temp?.station.id).toBe('temp')
    expect(sites.temp?.distanceKm).toBeCloseTo(9.3, 0)
  })

  it('気圧は遠くても気圧を測っている観測所から取る', () => {
    const sites = pickSites(stations, 35, 139)
    expect(sites.pressure?.station.id).toBe('full')
  })

  it('気温の観測所が30km以内に無ければ、降水だけ近くの雨量計から取る', () => {
    const onlyRainNearby = stations.filter((s) => s.id !== 'temp')
    const sites = pickSites(onlyRainNearby, 35, 139)
    expect(sites.temp).toBeNull()
    expect(sites.precip?.station.id).toBe('rain')
  })

  it('範囲内に観測所が無ければ null', () => {
    const sites = pickSites(stations, 25, 125)
    expect(sites.temp).toBeNull()
    expect(sites.pressure).toBeNull()
    expect(sites.precip).toBeNull()
  })
})

describe('transferFor', () => {
  it('10km以内は観測所と同じ場所として全量効かせる', () => {
    for (const v of ['temperature', 'pressureMsl', 'humidity', 'windSpeed'] as const) {
      const t = transferFor(v, 5)
      expect(t.biasScale).toEqual([1, 1])
      expect(t.nudgeGain).toBe(1)
      expect(t.useWeights).toBe(true)
    }
  })

  it('風は観測所から離れるとすぐ効かせなくなる', () => {
    const t = transferFor('windSpeed', 30)
    expect(t.nudgeGain).toBeLessThan(0.1)
    expect(t.biasScale[0]).toBeLessThan(0.1)
    expect(t.useWeights).toBe(false)
  })

  it('気圧の偏りは、当日は距離で弱め、翌日以降は半分以上を保つ', () => {
    const t = transferFor('pressureMsl', 120)
    expect(t.biasScale[0]).toBeLessThan(0.3)
    expect(t.biasScale[1]).toBe(0.5)
    expect(t.useWeights).toBe(true)
  })

  it('湿度の偏りは翌日以降には持ち越さない', () => {
    const t = transferFor('humidity', 30)
    expect(t.biasScale[0]).toBeGreaterThan(0.5)
    expect(t.biasScale[1]).toBeLessThan(0.1)
  })
})
