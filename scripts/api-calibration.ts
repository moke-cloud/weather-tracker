/**
 * 公開API生成用: 予報の補正に必要な材料 (観測所・実測の履歴・補正値・観測所の予報) を集める。
 *
 * 定期実行は状態を持てないので、前回公開した内部ファイルを取り直して続きから使う:
 * - internal/observations.json … 観測所ごとの毎正時の実測 (直近7日)
 * - internal/calibration.json  … 観測所ごとの補正値 (12時間ごとに計算し直す)
 * どちらも内部用で、形式は予告なく変わる (API.md に明記)。
 *
 * ここで何が失敗しても null を返し、呼び出し側は補正なしで生成を続ける。
 */

import { fetchLatestTime, fetchMap, fetchStations, parseEntry, type ObsEntry } from '../src/lib/amedas'
import { computeCalibration, type Calibration, type ObsHour } from '../src/lib/calibration'
import { fetchPreviousRuns, fetchSiteForecasts } from '../src/lib/open-meteo'
import { fetchJson } from '../src/lib/resilient-fetch'
import { pickSites, type Sites, type Station } from '../src/lib/stations'
import type { ModelForecast } from '../src/lib/types'
import type { ApiCity } from './api-cities'

const HOUR_MS = 3_600_000
/** 検証に使う実測の日数 */
const HISTORY_DAYS = 7
/** 補正値を計算し直す間隔。Open-Meteo の利用回数を抑えるため長め */
const CALIBRATION_TTL_MS = 12 * HOUR_MS
const MAP_CONCURRENCY = 4
const PREVIOUS_RUNS_CONCURRENCY = 3
/** 観測所の予報を1リクエストにまとめる地点数 */
const SITE_CHUNK = 12

export interface StationObservations {
  hours: ObsHour[]
  latest: ObsEntry | null
}

export interface CalibrationContext {
  sitesBySlug: Map<string, Sites>
  observations: Map<string, StationObservations>
  calibrations: Map<string, Calibration>
  siteModels: Map<string, ModelForecast[]>
  /** 実測を取り込み済みの正時 (epoch ms) */
  coveredHours: number[]
}

/** internal/observations.json の形式: 値は [時刻, 気温, 気圧, 湿度, 風速] */
interface ObservationCache {
  coveredHours: number[]
  stations: Record<string, [number, number | null, number | null, number | null, number | null][]>
}

interface CalibrationCache {
  stations: Record<string, Calibration>
}

async function runLimited<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  async function worker(): Promise<void> {
    while (next < items.length) {
      const item = items[next++]
      try {
        await fn(item)
      } catch (err) {
        console.error('  補正用データの取得に失敗 (続行):', err instanceof Error ? err.message : err)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
}

async function fetchCache<T>(url: string): Promise<T | null> {
  try {
    return await fetchJson<T>(url, { retries: 1, timeoutMs: 8_000 })
  } catch {
    return null // 初回や障害時は無いものとして最初から集める
  }
}

function distinct(sites: Iterable<Sites>, pick: (s: Sites) => (Station | undefined)[]): Station[] {
  const byId = new Map<string, Station>()
  for (const s of sites) {
    for (const station of pick(s)) if (station) byId.set(station.id, station)
  }
  return [...byId.values()]
}

/** 観測から値が出そろうまでの余裕 */
const SETTLE_MS = 2 * HOUR_MS

/** 実測の履歴を、前回の続きから毎正時ぶん取り足す */
async function collectObservations(
  cache: ObservationCache | null,
  stationIds: Set<string>,
  latestTime: number,
  now: number
): Promise<{ hoursByStation: Map<string, Map<number, ObsHour>>; coveredHours: number[] }> {
  const from = now - HISTORY_DAYS * 24 * HOUR_MS
  const hoursByStation = new Map<string, Map<number, ObsHour>>()
  for (const id of stationIds) hoursByStation.set(id, new Map())

  const covered = new Set<number>()
  if (cache) {
    for (const t of cache.coveredHours) if (t >= from) covered.add(t)
    for (const [id, rows] of Object.entries(cache.stations)) {
      const target = hoursByStation.get(id)
      if (!target) continue
      for (const [time, temperature, pressureMsl, humidity, windSpeed] of rows) {
        if (time >= from) target.set(time, { time, temperature, pressureMsl, humidity, windSpeed })
      }
    }
  }

  const missing: number[] = []
  for (let t = Math.floor(latestTime / HOUR_MS) * HOUR_MS; t >= from; t -= HOUR_MS) {
    // 前回の一覧に無かった観測所があれば、その時刻も取り直す
    const complete = covered.has(t) && [...hoursByStation.values()].every((m) => m.has(t))
    if (!complete) missing.push(t)
  }
  console.log(`  実測の取り足し: ${missing.length}時刻`)

  await runLimited(missing, MAP_CONCURRENCY, async (time) => {
    const map = await fetchMap(time)
    for (const [id, target] of hoursByStation) {
      const raw = map[id]
      const entry = raw ? parseEntry(time, raw) : null
      target.set(time, {
        time,
        temperature: entry?.temperature ?? null,
        pressureMsl: entry?.pressureMsl ?? null,
        humidity: entry?.humidity ?? null,
        windSpeed: entry?.windSpeed ?? null,
      })
    }
    // 直近の時刻は、遅れて届く観測所があるので「取り終えた」と記録しない (次回もう一度取る)。
    // 記録してしまうと、たまたま欠けていた値が7日間そのまま残る
    if (time <= latestTime - SETTLE_MS) covered.add(time)
  })

  return { hoursByStation, coveredHours: [...covered].sort((a, b) => a - b) }
}

export async function prepareCalibration(
  cities: ApiCity[],
  baseUrl: string,
  now: number
): Promise<CalibrationContext | null> {
  try {
    const stations = await fetchStations()
    const sitesBySlug = new Map<string, Sites>()
    for (const city of cities) sitesBySlug.set(city.slug, pickSites(stations, city.lat, city.lon))

    const all = distinct(sitesBySlug.values(), (s) => [
      s.temp?.station,
      s.pressure?.station,
      s.precip?.station,
    ])
    // 予報と突き合わせるのは気温と気圧の観測所だけ
    const verified = distinct(sitesBySlug.values(), (s) => [s.temp?.station, s.pressure?.station])

    const latestTime = await fetchLatestTime()
    const [obsCache, calCache] = await Promise.all([
      fetchCache<ObservationCache>(`${baseUrl}/internal/observations.json`),
      fetchCache<CalibrationCache>(`${baseUrl}/internal/calibration.json`),
    ])

    const { hoursByStation, coveredHours } = await collectObservations(
      obsCache,
      new Set(all.map((s) => s.id)),
      latestTime,
      now
    )

    // 最新の10分値 (全観測所ぶんが1ファイル)
    const latestById = new Map<string, ObsEntry>()
    try {
      const map = await fetchMap(latestTime)
      for (const s of all) {
        if (map[s.id]) latestById.set(s.id, parseEntry(latestTime, map[s.id]))
      }
    } catch (err) {
      console.error('  最新の実測を取得できません (続行):', err instanceof Error ? err.message : err)
    }

    const observations = new Map<string, StationObservations>()
    for (const [id, byTime] of hoursByStation) {
      observations.set(id, {
        hours: [...byTime.values()].sort((a, b) => a.time - b.time),
        latest: latestById.get(id) ?? null,
      })
    }

    // 補正値: 前回ぶんが新しければ使い、古ければ過去予報を取り直して計算する
    const calibrations = new Map<string, Calibration>()
    const stale: Station[] = []
    for (const station of verified) {
      const cached = calCache?.stations?.[station.id]
      if (cached && now - cached.computedAt < CALIBRATION_TTL_MS) calibrations.set(station.id, cached)
      else stale.push(station)
    }
    console.log(`  補正値: 使い回し ${calibrations.size} / 計算し直し ${stale.length}`)
    await runLimited(stale, PREVIOUS_RUNS_CONCURRENCY, async (station) => {
      const past = await fetchPreviousRuns({
        latitude: station.latitude,
        longitude: station.longitude,
        elevation: station.altitude,
      })
      const hours = observations.get(station.id)?.hours ?? []
      calibrations.set(station.id, computeCalibration(past, hours, now))
    })
    // 計算し直せなかった観測所は、古くても前回の補正値を使う
    for (const station of stale) {
      const cached = calCache?.stations?.[station.id]
      if (!calibrations.has(station.id) && cached) calibrations.set(station.id, cached)
    }

    // 観測所の座標での予報 (実測との差を出すため)
    const siteModels = new Map<string, ModelForecast[]>()
    const chunks: Station[][] = []
    for (let i = 0; i < verified.length; i += SITE_CHUNK) chunks.push(verified.slice(i, i + SITE_CHUNK))
    await runLimited(chunks, 2, async (chunk) => {
      const forecasts = await fetchSiteForecasts(
        chunk.map((s) => ({ latitude: s.latitude, longitude: s.longitude, elevation: s.altitude }))
      )
      chunk.forEach((s, i) => siteModels.set(s.id, forecasts[i]))
    })

    return { sitesBySlug, observations, calibrations, siteModels, coveredHours }
  } catch (err) {
    console.error('補正用データを準備できません。補正なしで生成します:', err)
    return null
  }
}

const round = (v: number, digits: number) => Math.round(v * 10 ** digits) / 10 ** digits

/** 次回の実行が続きから使えるよう、内部ファイルの中身を作る */
export function serializeCaches(ctx: CalibrationContext): {
  observations: ObservationCache
  calibration: CalibrationCache
} {
  const stations: ObservationCache['stations'] = {}
  for (const [id, obs] of ctx.observations) {
    stations[id] = obs.hours.map((h) => [h.time, h.temperature, h.pressureMsl, h.humidity, h.windSpeed])
  }
  const calibration: CalibrationCache = { stations: {} }
  for (const [id, cal] of ctx.calibrations) {
    // ファイルを小さくするため小数3桁に丸める
    const stats = {} as Calibration['stats']
    for (const [variable, byModel] of Object.entries(cal.stats)) {
      const rounded: Record<string, (Calibration['stats']['temperature'][string][number])[]> = {}
      for (const [model, leads] of Object.entries(byModel)) {
        rounded[model] = leads.map((s) =>
          s
            ? { n: s.n, mae: round(s.mae, 3), mse: round(s.mse, 4), bias: s.bias.map((b) => round(b, 3)) }
            : null
        )
      }
      stats[variable as keyof Calibration['stats']] = rounded
    }
    calibration.stations[id] = { ...cal, stats }
  }
  return { observations: { coveredHours: ctx.coveredHours, stations }, calibration }
}
