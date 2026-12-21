/**
 * 予報補正のバックテスト: 過去の予報と実測を突き合わせ、
 * 「現行 (固定重み・補正なし)」と「補正あり (偏り除去 + 誤差に応じた重み)」の誤差を比べる。
 *
 * 補正の計算には本番と同じ src/lib/calibration.ts を使う。検証日 d の予報を補正するとき、
 * その予報が出た時点までの実測しか使わない (先の実測を見て補正しない)。
 *
 * 実行: npm run backtest            (データは .backtest-cache/ に保存して使い回す)
 *       BACKTEST_DAYS=10 npm run backtest
 * AMeDAS の過去データは約10日しか残らないので、検証できるのは直近10日ぶんまで。
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fetchMap, fetchStations, parseEntry } from '../src/lib/amedas'
import {
  CAL_VARS,
  biasAt,
  computeCalibration,
  hourJst,
  priorWeights,
  weightsAt,
  type CalVar,
  type ObsHour,
  type PastForecasts,
} from '../src/lib/calibration'
import { fetchPreviousRuns } from '../src/lib/open-meteo'
import { pickSites, type Station } from '../src/lib/stations'
import { API_CITIES } from './api-cities'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const DAYS = Number(process.env.BACKTEST_DAYS ?? 10)
const CACHE_DIR = process.env.BACKTEST_DIR ?? '.backtest-cache'
const LEADS = [0, 1, 2]
const VAR_LABEL: Record<CalVar, string> = {
  temperature: '気温 (℃)',
  pressureMsl: '気圧 (hPa)',
  humidity: '湿度 (%)',
  windSpeed: '風速 (m/s)',
}

async function cached<T>(name: string, load: () => Promise<T>): Promise<T> {
  const file = join(CACHE_DIR, name)
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T
  } catch {
    const value = await load()
    await writeFile(file, JSON.stringify(value), 'utf8')
    return value
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** 日本時間の 0 時 */
function startOfDayJst(time: number): number {
  return Math.floor((time + 9 * HOUR) / DAY) * DAY - 9 * HOUR
}

function clampValue(variable: CalVar, v: number): number {
  if (variable === 'humidity') return Math.max(0, Math.min(100, v))
  if (variable === 'windSpeed') return Math.max(0, v)
  return v
}

interface Sample {
  station: Station
  past: PastForecasts
  obs: ObsHour[]
}

async function loadSamples(end: number): Promise<{ temp: Sample[]; pressure: Sample[] }> {
  const stations = await cached('stations.json', fetchStations)
  const tempStations = new Map<string, Station>()
  const pressureStations = new Map<string, Station>()
  for (const city of API_CITIES) {
    const sites = pickSites(stations, city.lat, city.lon)
    if (sites.temp) tempStations.set(sites.temp.station.id, sites.temp.station)
    if (sites.pressure) pressureStations.set(sites.pressure.station.id, sites.pressure.station)
  }
  const all = new Map([...tempStations, ...pressureStations])

  // 実測: 全観測所ぶんが1時刻1ファイル
  const obsById = new Map<string, ObsHour[]>([...all.keys()].map((id) => [id, []]))
  const start = startOfDayJst(end - DAYS * DAY)
  for (let t = start; t <= end; t += HOUR) {
    const rows = await cached(`obs_${t}.json`, async () => {
      const map = await fetchMap(t)
      return [...all.keys()].map((id) => (map[id] ? parseEntry(t, map[id]) : null))
    }).catch(() => null)
    if (!rows) continue
    ;[...all.keys()].forEach((id, i) => {
      const e = rows[i]
      if (!e) return
      obsById.get(id)!.push({
        time: t,
        temperature: e.temperature,
        pressureMsl: e.pressureMsl,
        humidity: e.humidity,
        windSpeed: e.windSpeed,
      })
    })
  }

  const samples = new Map<string, Sample>()
  for (const station of all.values()) {
    const past = await cached(`past_${station.id}.json`, async () => {
      await sleep(1000) // Open-Meteo への配慮
      return fetchPreviousRuns(
        { latitude: station.latitude, longitude: station.longitude, elevation: station.altitude },
        DAYS + 2
      )
    })
    samples.set(station.id, { station, past, obs: obsById.get(station.id)! })
  }
  return {
    temp: [...tempStations.keys()].map((id) => samples.get(id)!),
    pressure: [...pressureStations.keys()].map((id) => samples.get(id)!),
  }
}

interface Result {
  n: number
  baseline: number
  corrected: number
}

function evaluate(samples: Sample[], variable: CalVar, lead: number, end: number): Result {
  let n = 0
  let baseSum = 0
  let corrSum = 0
  const prior = priorWeights(lead * 24)
  for (const { past, obs } of samples) {
    const obsByTime = new Map(obs.map((o) => [o.time, o[variable]]))
    for (let day = startOfDayJst(end - (DAYS - 3) * DAY); day <= end; day += DAY) {
      // この日の予報 (lead 日前に出たもの) を補正するのに使えるのは、出た時点までの実測
      const cal = computeCalibration(past, obs, day - lead * DAY)
      const weights = weightsAt(cal, variable, lead * 24)
      past.times.forEach((time, i) => {
        if (time < day || time >= day + DAY) return
        const observed = obsByTime.get(time)
        if (observed == null) return
        let base = 0, baseW = 0, corr = 0, corrW = 0
        for (const [model, perVariable] of Object.entries(past.values)) {
          const forecast = perVariable[variable]?.[lead]?.[i]
          if (forecast == null) continue
          base += forecast * (prior[model] ?? 0)
          baseW += prior[model] ?? 0
          const bias = biasAt(cal, variable, model, lead * 24, hourJst(time))
          corr += (forecast - bias) * (weights[model] ?? 0)
          corrW += weights[model] ?? 0
        }
        if (baseW === 0 || corrW === 0) return
        n++
        baseSum += Math.abs(clampValue(variable, base / baseW) - observed)
        corrSum += Math.abs(clampValue(variable, corr / corrW) - observed)
      })
    }
  }
  return { n, baseline: baseSum / n, corrected: corrSum / n }
}

async function main(): Promise<void> {
  await mkdir(CACHE_DIR, { recursive: true })
  const end = await cached('end.json', async () => Math.floor(Date.now() / HOUR) * HOUR - HOUR)
  console.log(`期間: ${new Date(end - DAYS * DAY).toISOString()} 〜 ${new Date(end).toISOString()}`)
  const { temp, pressure } = await loadSamples(end)
  console.log(`観測所: 気温 ${temp.length} / 気圧 ${pressure.length}\n`)

  console.log('要素          リード   件数    現行   補正後   変化')
  for (const variable of CAL_VARS) {
    const samples = variable === 'pressureMsl' ? pressure : temp
    for (const lead of LEADS) {
      const r = evaluate(samples, variable, lead, end)
      const change = ((r.corrected / r.baseline - 1) * 100).toFixed(1)
      console.log(
        `${VAR_LABEL[variable].padEnd(12)} ${lead}日前  ${String(r.n).padStart(6)}  ` +
          `${r.baseline.toFixed(3)}  ${r.corrected.toFixed(3)}  ${change}%`
      )
    }
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
