import type {
  CalibrationInfo,
  DailyForecast,
  Location,
  LocationWeather,
  ModelForecast,
  SourceStatus,
  AirQualityData,
  EnsembleBand,
} from './types'
import { fetchLatestTime, fetchStations } from './amedas'
import {
  fetchMultiModelForecast,
  fetchEnsembleForecast,
  fetchAirQuality,
  fetchPreviousRuns,
  fetchSiteForecasts,
} from './open-meteo'
import { computeConsensus } from './consensus'
import { computeCalibration } from './calibration'
import { deriveDaily } from './daily'
import { blocksNeeded, emptyHistory, syncObsHistory, type ObsHistory } from './obs-history'
import {
  loadCalibration,
  loadObsHistory,
  loadSites,
  removeSites,
  saveCalibration,
  saveObsHistory,
  saveSites,
} from './calibration-store'
import {
  buildCorrections,
  mergeObservation,
  summarizeSkills,
  type SiteData,
} from './site-corrections'
import { pickSites, type Site, type Sites, type Station } from './stations'
import { saveWeatherSnapshot, loadWeatherSnapshot, removeWeatherSnapshot } from './weather-cache'

/** 予報 (モデル・アンサンブル・大気質) を取り直す間隔。モデルの更新は3〜6時間ごと */
export const FORECAST_TTL_MS = 30 * 60_000
/** 観測所の選び直し間隔 */
const SITES_TTL_MS = 7 * 24 * 3_600_000
/** 補正値 (偏り・重み) の計算し直し間隔 */
const CALIBRATION_TTL_MS = 6 * 3_600_000
/** 検証に使う実測の日数 */
const HISTORY_DAYS = 7
/** 表示を待たせないよう、通常の更新で取る実測ファイルは新しい2つ (直近3〜6時間) まで */
const QUICK_BLOCKS = 2
/** これより古い実測は「現在の天気」に出さない */
const OBSERVATION_MAX_AGE_MS = 90 * 60_000
/** 取り残しが埋まったとみなす時間数 (3時間ファイル1つぶん) */
const BACKFILL_MIN_HOURS = 3
/** 実測の取得を待つ上限。超えたら保存済みの実測で先に進む (予報の表示を実測で止めない) */
const OBSERVATION_BUDGET_MS = 6_000

export interface FetchOptions {
  /** 直前のデータ。予報が新しければ使い回し、実測だけ取り直す */
  previous?: LocationWeather | null
  /** true = 予報も必ず取り直す (手動更新) */
  force?: boolean
}

/** 予報側の取得結果 (30分は使い回す) */
interface ForecastBundle {
  models: ModelForecast[]
  daily: DailyForecast[]
  ensemble: EnsembleBand[]
  airQuality: AirQualityData | null
  siteModels: Record<string, ModelForecast[]>
  fetchedAt: number
  forecastStatus: SourceStatus['forecast']
}

/**
 * 地点の天気データを取得する。
 *
 * 可用性設計:
 * - 必須なのは予報のみ。予報が全滅した場合は last-good キャッシュを
 *   stale フラグ付きで返す (48時間以内のもの)。キャッシュも無いときだけ throw。
 * - アンサンブル・大気質・実測・観測所の予報・補正値は、取れなくても本体を止めない。
 *
 * 更新の分け方:
 * - 実測 (10分ごとに変わる) は毎回取り直す
 * - 予報 (数時間ごとにしか変わらない) は30分使い回す
 */
export async function fetchWeatherForLocation(
  location: Location,
  options: FetchOptions = {}
): Promise<LocationWeather> {
  const now = Date.now()
  const sites = await resolveSites(location, now)
  const stations = distinctStations(sites)
  const reusable = reusableBundle(location, options, now)

  const [bundleR, historiesR] = await Promise.allSettled([
    reusable ? withSiteModels(reusable, sites) : fetchForecastBundle(location, sites, now),
    within(syncObservations(stations, now, QUICK_BLOCKS), OBSERVATION_BUDGET_MS),
  ])

  if (bundleR.status === 'rejected') {
    const cached = await loadWeatherSnapshot(location.id)
    if (cached) return { ...cached, stale: true }
    throw new Error('予報データの取得に失敗しました。時間をおいて再試行してください。')
  }

  const histories =
    historiesR.status === 'fulfilled' ? historiesR.value : await storedHistories(stations)
  const data = await assemble(location, bundleR.value, sites, histories, now)
  await saveWeatherSnapshot(data)
  return data
}

/** 地点を削除したときに、その地点のために保存したデータを消す */
export async function forgetLocation(locationId: string): Promise<void> {
  await Promise.all([removeSites(locationId), removeWeatherSnapshot(locationId)])
}

/** ms 以内に終わらなければ失敗にする (元の処理は裏で続き、結果は保存される) */
function within<T>(task: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('時間切れ')), ms)
    task.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err: unknown) => {
        clearTimeout(timer)
        reject(err)
      }
    )
  })
}

/**
 * 補正値 (偏り・重み) が古ければ計算し直す。初回は実測7日ぶんの取得があるため
 * 数秒かかるので、表示の後に裏で呼ぶ。
 * @returns 補正値が新しくなったら true (呼び出し側は rebuildFromStore で再合成する)
 */
export async function refreshCalibration(location: Location): Promise<boolean> {
  const now = Date.now()
  const sites = await resolveSites(location, now)
  if (!sites) return false
  const candidates = correctionStations(sites)
  // 補正値が新しく、実測の取り残しも無い観測所は通信せずに飛ばす
  const needs = await Promise.all(candidates.map((station) => stationNeedsRefresh(station, now)))
  const targets = candidates.filter((_, i) => needs[i])
  if (targets.length === 0) return false

  let latestTime: number
  try {
    latestTime = await fetchLatestTime()
  } catch {
    return false
  }
  const results = await Promise.all(
    targets.map((station) => refreshStation(station, latestTime, now))
  )
  return results.some(Boolean)
}

/** 取得済みの予報はそのままに、保存済みの実測・補正値でコンセンサス予報を作り直す */
export async function rebuildFromStore(data: LocationWeather): Promise<LocationWeather> {
  const now = Date.now()
  const sites = await resolveSites(data.location, now)
  const histories = await storedHistories(distinctStations(sites))
  const bundle: ForecastBundle = {
    models: data.models,
    daily: data.daily,
    ensemble: data.ensemble,
    airQuality: data.airQuality,
    siteModels: data.siteModels ?? {},
    fetchedAt: data.forecastFetchedAt ?? data.fetchedAt,
    forecastStatus: data.sources?.forecast ?? 'ok',
  }
  const rebuilt = await assemble(data.location, bundle, sites, histories, now)
  // 作り直しは通信をしていないので、取得時刻は元のまま
  const result = { ...rebuilt, fetchedAt: data.fetchedAt, stale: data.stale }
  // 作り直している間に新しい取得結果が保存されていたら、古いもので上書きしない
  const saved = await loadWeatherSnapshot(data.location.id)
  if (!saved || saved.fetchedAt <= data.fetchedAt) await saveWeatherSnapshot(result)
  return result
}

/* ── 観測所の選定 ── */

async function resolveSites(location: Location, now: number): Promise<Sites | null> {
  const stored = await loadSites(location.id)
  if (stored && now - stored.resolvedAt < SITES_TTL_MS) return stored.sites
  try {
    const stations = await fetchStations()
    const sites = pickSites(stations, location.latitude, location.longitude)
    await saveSites(location.id, sites, now)
    return sites
  } catch {
    // 観測所一覧が取れなければ、前に選んだ観測所を使い続ける
    return stored?.sites ?? null
  }
}

function distinctStations(sites: Sites | null): Station[] {
  if (!sites) return []
  const byId = new Map<string, Station>()
  for (const site of [sites.temp, sites.pressure, sites.precip]) {
    if (site) byId.set(site.station.id, site.station)
  }
  return [...byId.values()]
}

/** 補正に使う観測所 (気温と気圧)。降水だけの観測所は予報と突き合わせない */
function correctionStations(sites: Sites | null): Station[] {
  return distinctStations(sites ? { temp: sites.temp, pressure: sites.pressure, precip: null } : null)
}

/* ── 予報の取得 ── */

function reusableBundle(
  location: Location,
  options: FetchOptions,
  now: number
): ForecastBundle | null {
  const prev = options.previous
  if (!prev || options.force || prev.stale || prev.forecastFetchedAt == null) return null
  if (now - prev.forecastFetchedAt >= FORECAST_TTL_MS) return null
  if (
    prev.location.latitude !== location.latitude ||
    prev.location.longitude !== location.longitude
  ) {
    return null
  }
  return {
    models: prev.models,
    daily: prev.daily,
    ensemble: prev.ensemble,
    airQuality: prev.airQuality,
    siteModels: prev.siteModels ?? {},
    fetchedAt: prev.forecastFetchedAt,
    forecastStatus: prev.sources?.forecast ?? 'ok',
  }
}

async function fetchForecastBundle(
  location: Location,
  sites: Sites | null,
  now: number
): Promise<ForecastBundle> {
  const [forecastR, ensembleR, airQualityR, siteR] = await Promise.allSettled([
    fetchMultiModelForecast(location.latitude, location.longitude),
    fetchEnsembleForecast(location.latitude, location.longitude),
    fetchAirQuality(location.latitude, location.longitude),
    fetchSiteModels(correctionStations(sites)),
  ])
  if (forecastR.status === 'rejected') throw forecastR.reason

  return {
    models: forecastR.value.models,
    daily: forecastR.value.daily,
    ensemble: ensembleR.status === 'fulfilled' ? ensembleR.value : [],
    airQuality: airQualityR.status === 'fulfilled' ? airQualityR.value : null,
    siteModels: siteR.status === 'fulfilled' ? siteR.value : {},
    fetchedAt: now,
    forecastStatus: forecastR.value.status,
  }
}

/** 観測所の位置での予報 (実測との突き合わせ用) を観測所IDごとに返す */
async function fetchSiteModels(stations: Station[]): Promise<Record<string, ModelForecast[]>> {
  const forecasts = await fetchSiteForecasts(
    stations.map((s) => ({ latitude: s.latitude, longitude: s.longitude, elevation: s.altitude }))
  )
  return Object.fromEntries(stations.map((station, i) => [station.id, forecasts[i]]))
}

/**
 * 使い回す予報に観測所の予報が欠けていたら (前回の取得で失敗した)、それだけ取り直す。
 * 欠けたまま30分使い回すと、その間ずっと実測による補正が効かなくなるため。
 */
async function withSiteModels(bundle: ForecastBundle, sites: Sites | null): Promise<ForecastBundle> {
  const stations = correctionStations(sites)
  if (stations.every((s) => (bundle.siteModels[s.id]?.length ?? 0) > 0)) return bundle
  try {
    // 補助データなので、待つのは実測と同じ上限まで
    const siteModels = await within(fetchSiteModels(stations), OBSERVATION_BUDGET_MS)
    return { ...bundle, siteModels }
  } catch {
    return bundle
  }
}

/* ── 実測の取得 ── */

/** 保存済みの実測履歴 (通信なし) */
async function storedHistories(stations: Station[]): Promise<Map<string, ObsHistory>> {
  const entries = await Promise.all(
    stations.map(async (station) => [station.id, await loadObsHistory(station.id)] as const)
  )
  const histories = new Map<string, ObsHistory>()
  for (const [id, history] of entries) {
    if (history) histories.set(id, history)
  }
  return histories
}

/** 各観測所の実測履歴を最新にする。取れなければ保存済みの履歴を返す */
async function syncObservations(
  stations: Station[],
  now: number,
  maxBlocks: number
): Promise<Map<string, ObsHistory>> {
  if (stations.length === 0) return new Map()

  let latestTime: number
  try {
    latestTime = await fetchLatestTime()
  } catch {
    // 実測は補助データ。取れなければ保存済みぶんだけで続ける
    return storedHistories(stations)
  }

  const synced = await Promise.all(
    stations.map((station) => syncStation(station, latestTime, now, maxBlocks))
  )
  return new Map(synced.map((history) => [history.stationId, history]))
}

const syncing = new Map<string, Promise<ObsHistory>>()

/** 同じ観測所を複数の地点が使っていても、同じファイルを二重に取らない */
function syncStation(
  station: Station,
  latestTime: number,
  now: number,
  maxBlocks: number
): Promise<ObsHistory> {
  const running = syncing.get(station.id)
  if (running) return running
  const task = (async () => {
    const stored = (await loadObsHistory(station.id)) ?? emptyHistory(station.id)
    const { history } = await syncObsHistory(stored, latestTime, now, {
      days: HISTORY_DAYS,
      maxBlocks,
    })
    if (history !== stored) await saveObsHistory(history)
    return history
  })().finally(() => {
    syncing.delete(station.id)
  })
  syncing.set(station.id, task)
  return task
}

/* ── 補正値の更新 ── */

async function stationNeedsRefresh(station: Station, now: number): Promise<boolean> {
  const stored = await loadCalibration(station.id)
  if (!stored || now - stored.calibration.computedAt >= CALIBRATION_TTL_MS) return true
  const history = await loadObsHistory(station.id)
  if (!history) return true
  // 直近の取りかけのファイルは通常の更新で取るので、それより多く残っているときだけ
  const missing = blocksNeeded(history, now - HISTORY_DAYS * 24 * 3_600_000, now)
  return missing.length > QUICK_BLOCKS
}

const refreshing = new Map<string, Promise<boolean>>()

/** 同じ観測所を複数の地点が使っていても、計算は1回にまとめる */
function refreshStation(station: Station, latestTime: number, now: number): Promise<boolean> {
  const running = refreshing.get(station.id)
  if (running) return running
  const task = doRefreshStation(station, latestTime, now).finally(() => {
    refreshing.delete(station.id)
  })
  refreshing.set(station.id, task)
  return task
}

async function doRefreshStation(
  station: Station,
  latestTime: number,
  now: number
): Promise<boolean> {
  try {
    const stored = await loadCalibration(station.id)
    const fresh = stored != null && now - stored.calibration.computedAt < CALIBRATION_TTL_MS

    const before = (await loadObsHistory(station.id)) ?? emptyHistory(station.id)
    const { history } = await syncObsHistory(before, latestTime, now, { days: HISTORY_DAYS })
    const known = new Set(before.hours.map((h) => h.time))
    const addedHours = history.hours.filter((h) => !known.has(h.time)).length
    if (history !== before) await saveObsHistory(history)

    // 補正値が新しくても、取り残していた実測が埋まったなら計算し直す
    // (一部の実測だけで計算した補正値を6時間使い続けない)
    if (fresh && addedHours < BACKFILL_MIN_HOURS) return false

    const past = await fetchPreviousRuns({
      latitude: station.latitude,
      longitude: station.longitude,
      elevation: station.altitude,
    })
    await saveCalibration(station.id, computeCalibration(past, history.hours, now))
    return true
  } catch {
    // 補正値は補助機能。失敗したら次回また試す
    return false
  }
}

/* ── 組み立て ── */

async function siteDataOf(
  site: Site | null,
  bundle: ForecastBundle,
  histories: Map<string, ObsHistory>
): Promise<SiteData | null> {
  if (!site) return null
  const history = histories.get(site.station.id)
  const stored = await loadCalibration(site.station.id)
  return {
    site,
    models: bundle.siteModels[site.station.id] ?? null,
    hours: history?.hours ?? [],
    latest: history?.latest ?? null,
    calibration: stored?.calibration ?? null,
  }
}

function stationInfo(site: Site | null): CalibrationInfo['tempStation'] {
  return site ? { name: site.station.name, distanceKm: site.distanceKm } : null
}

async function assemble(
  location: Location,
  bundle: ForecastBundle,
  sites: Sites | null,
  histories: Map<string, ObsHistory>,
  now: number
): Promise<LocationWeather> {
  const [temp, pressure] = await Promise.all([
    siteDataOf(sites?.temp ?? null, bundle, histories),
    siteDataOf(sites?.pressure ?? null, bundle, histories),
  ])
  const corrections = buildCorrections(temp, pressure, now)
  const consensus = computeConsensus(bundle.models, { now, corrections })

  // 「現在の天気」には新しい実測だけを出す
  const freshLatest = (site: Site | null) => {
    if (!site) return null
    const latest = histories.get(site.station.id)?.latest ?? null
    return latest && now - latest.time <= OBSERVATION_MAX_AGE_MS ? { site, latest } : null
  }
  const amedas = mergeObservation(
    freshLatest(sites?.temp ?? null),
    freshLatest(sites?.pressure ?? null),
    freshLatest(sites?.precip ?? null)
  )

  const sources: SourceStatus = {
    forecast: bundle.forecastStatus === 'ok' ? 'ok' : 'partial',
    ensemble: bundle.ensemble.length > 0 ? 'ok' : 'error',
    airQuality: bundle.airQuality ? 'ok' : 'error',
    amedas: amedas ? 'ok' : 'error',
  }

  return {
    location,
    amedas,
    models: bundle.models,
    consensus,
    ensemble: bundle.ensemble,
    airQuality: bundle.airQuality,
    daily: deriveDaily(bundle.daily, consensus),
    fetchedAt: now,
    sources,
    forecastFetchedAt: bundle.fetchedAt,
    siteModels: bundle.siteModels,
    calibration: {
      skills: summarizeSkills(temp?.calibration ?? null, pressure?.calibration ?? null),
      tempStation: stationInfo(sites?.temp ?? null),
      pressureStation: stationInfo(sites?.pressure ?? null),
    },
  }
}
