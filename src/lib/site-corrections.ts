/**
 * 観測所での検証結果・実測を、地点の予報に当てる補正へまとめる (純関数)。
 *
 * 手順: 観測所の座標で取った予報を、その観測所の補正値で合成する (引き寄せ無し)
 *       → 実測との差 = 観測所での誤差 → 距離に応じた効かせ方を付けて返す。
 * 観測所の予報が取れていなければ誤差は空 (偏りと重みの補正だけ効く)。
 */

import type { AmedasObservation, ModelForecast, ModelSkill } from './types'
import type { CalVar, Calibration, ObsHour } from './calibration'
import type { ObsEntry } from './amedas'
import {
  computeConsensus,
  computeSiteErrors,
  type Corrections,
  type ObsValue,
  type VariableCorrection,
} from './consensus'
import { NEAR_RADIUS_KM, transferFor, type Site } from './stations'
import { formatJst } from './time'

/** 1観測所ぶんの材料 */
export interface SiteData {
  site: Site
  /** 観測所の座標での6モデル予報 (取れなければ null) */
  models: ModelForecast[] | null
  /** 毎正時の実測 */
  hours: ObsHour[]
  /** 最新の10分値 */
  latest: ObsEntry | null
  calibration: Calibration | null
}

/** 履歴 (毎正時) に最新の10分値を足した、1要素ぶんの実測の列 */
function observationsOf(data: SiteData, variable: CalVar): ObsValue[] {
  const list: ObsValue[] = data.hours.map((h) => ({ time: h.time, value: h[variable] }))
  const lastHour = data.hours.length > 0 ? data.hours[data.hours.length - 1].time : -Infinity
  if (data.latest && data.latest.time > lastHour) {
    list.push({ time: data.latest.time, value: data.latest[variable] })
  }
  return list
}

function correctionsOfSite(
  data: SiteData,
  variables: CalVar[],
  now: number
): Partial<Record<CalVar, VariableCorrection>> {
  // 観測所そのものの場所なので、偏りは全量で引き、引き寄せはしない
  const atSite: Corrections = {}
  for (const variable of variables) {
    atSite[variable] = {
      calibration: data.calibration,
      biasScale: [1, 1],
      nudgeGain: 0,
      useWeights: true,
      errors: [],
    }
  }
  const siteForecast = data.models ? computeConsensus(data.models, { now, corrections: atSite }) : null

  const result: Partial<Record<CalVar, VariableCorrection>> = {}
  for (const variable of variables) {
    const transfer = transferFor(variable, data.site.distanceKm)
    result[variable] = {
      calibration: data.calibration,
      biasScale: transfer.biasScale,
      nudgeGain: transfer.nudgeGain,
      useWeights: transfer.useWeights,
      errors: siteForecast
        ? computeSiteErrors(siteForecast, variable, observationsOf(data, variable))
        : [],
    }
  }
  return result
}

/** 気温の観測所 (気温・湿度・風) と気圧の観測所 (気圧) から、地点に当てる補正を作る */
export function buildCorrections(
  temp: SiteData | null,
  pressure: SiteData | null,
  now: number
): Corrections {
  const corrections: Corrections = {}
  if (temp) {
    const variables: CalVar[] = ['temperature']
    if (temp.site.station.hasHumidity) variables.push('humidity')
    if (temp.site.station.hasWind) variables.push('windSpeed')
    Object.assign(corrections, correctionsOfSite(temp, variables, now))
  }
  if (pressure) {
    Object.assign(corrections, correctionsOfSite(pressure, ['pressureMsl'], now))
  }
  return corrections
}

/**
 * 画面に出す「現在の実測」。気温・湿度・風・降水は気温の観測所から、
 * 気圧は30km以内に気圧の観測所があるときだけ載せる (遠い観測所の気圧を
 * 「ここの気圧」として見せない)。
 */
export function mergeObservation(
  temp: { site: Site; latest: ObsEntry | null } | null,
  pressure: { site: Site; latest: ObsEntry | null } | null,
  precip: { site: Site; latest: ObsEntry | null } | null
): AmedasObservation | null {
  const main = temp?.latest ?? precip?.latest ?? null
  if (!main) return null
  const nearPressure =
    pressure?.latest && pressure.site.distanceKm <= NEAR_RADIUS_KM ? pressure.latest : null
  return {
    time: `${formatJst(main.time)}:00`,
    temp: temp?.latest?.temperature ?? null,
    humidity: temp?.latest?.humidity ?? null,
    pressureSea: nearPressure?.pressureMsl ?? null,
    pressureStation: nearPressure?.pressureStation ?? null,
    precipitation1h: main.precipitation1h,
    windSpeed: temp?.latest?.windSpeed ?? null,
    windDirection:
      temp?.latest?.windDirection != null ? String(temp.latest.windDirection) : null,
  }
}

/** 表示用: 「1日前の予報」の成績と重み (無ければ最新の予報のもの) */
export function summarizeSkills(
  temp: Calibration | null,
  pressure: Calibration | null
): ModelSkill[] {
  const models = new Set<string>([
    ...Object.keys(temp?.stats.temperature ?? {}),
    ...Object.keys(pressure?.stats.pressureMsl ?? {}),
  ])
  const pickLead = (cal: Calibration | null, variable: CalVar, model: string) => {
    const stats = cal?.stats[variable]?.[model]
    if (!stats) return { stats: null, lead: 1 }
    return stats[1] ? { stats: stats[1], lead: 1 } : { stats: stats[0] ?? null, lead: 0 }
  }
  return [...models].map((model) => {
    const t = pickLead(temp, 'temperature', model)
    const p = pickLead(pressure, 'pressureMsl', model)
    return {
      model,
      sampleCount: (t.stats?.n ?? 0) + (p.stats?.n ?? 0),
      maeTemp: t.stats?.mae ?? null,
      maePressure: p.stats?.mae ?? null,
      weight: temp?.weights.temperature?.[t.lead]?.[model] ?? null,
      weightPressure: pressure?.weights.pressureMsl?.[p.lead]?.[model] ?? null,
    }
  })
}
