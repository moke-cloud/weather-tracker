/**
 * 観測所 (AMeDAS) の選び方と、離れた観測所の補正をどこまで信用するか。
 *
 * AMeDAS は観測所ごとに測っている要素が違う (約3割は雨量だけ、気圧があるのは
 * 約150地点)。そこで「いちばん近い観測所」ではなく、要素ごとに
 * 「その要素を測っている、いちばん近い観測所」を選ぶ。
 *
 * 離れた観測所の補正がどこまで効くかは、47都市の過去予報と実測を
 * 突き合わせて測った値に基づく (scripts/backtest.ts)。
 * - 気温: 35km以内なら誤差 −36〜42% (隣の補正をそのまま使ってよい)
 * - 気圧: 当日の偏りは35kmを超えると逆効果。翌日以降の偏りと重みは遠くても効く
 * - 湿度: 当日は35km以内で −13%、翌日以降は逆効果
 * - 風  : 観測所のすぐそば以外は逆効果
 */

import type { CalVar } from './calibration'

export interface Station {
  id: string
  name: string
  latitude: number
  longitude: number
  /** 標高 (m) */
  altitude: number
  hasTemp: boolean
  hasPrecip: boolean
  hasWind: boolean
  hasHumidity: boolean
  hasPressure: boolean
}

/** amedastable.json の1観測所 */
export interface StationRaw {
  lat: [number, number]
  lon: [number, number]
  alt?: number
  kjName: string
  /** 観測要素フラグ: [気温, 降水, 風向, 風速, 日照, 積雪, 湿度, 気圧] ('0' = 観測なし) */
  elems?: string
}

function toDecimal(dms: [number, number]): number {
  return dms[0] + dms[1] / 60
}

export function parseStations(raw: Record<string, StationRaw>): Station[] {
  return Object.entries(raw).map(([id, s]) => {
    // elems が無い古い形式は「全部測っている」とみなす (実際の値が無ければ null になるだけ)
    const has = (i: number) => (s.elems ? s.elems[i] !== '0' && s.elems[i] !== undefined : true)
    return {
      id,
      name: s.kjName,
      latitude: toDecimal(s.lat),
      longitude: toDecimal(s.lon),
      altitude: s.alt ?? 0,
      hasTemp: has(0),
      hasPrecip: has(1),
      hasWind: has(3),
      hasHumidity: has(6),
      hasPressure: has(7),
    }
  })
}

/** 2点間の距離 (km)。数十〜数百kmなら平面近似で十分 */
export function distanceKm(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const dy = (lat1 - lat2) * 111.2
  const dx = (lon1 - lon2) * 111.2 * Math.cos(((lat1 + lat2) / 2) * (Math.PI / 180))
  return Math.hypot(dx, dy)
}

/** 補正に使う観測所と、そこまでの距離 */
export interface Site {
  station: Station
  distanceKm: number
}

export interface Sites {
  /** 気温・湿度・風・降水の実測元 (30km以内) */
  temp: Site | null
  /** 気圧の実測元 (150km以内) */
  pressure: Site | null
  /** 気温の観測所が無いときの降水の実測元 (30km以内) */
  precip: Site | null
}

/** 気温・降水の観測所を探す範囲 (従来の「約30km」と同じ) */
export const NEAR_RADIUS_KM = 30
/** 気圧の観測所を探す範囲。気圧の予報誤差は広い範囲で似るので遠くまで使う */
export const PRESSURE_RADIUS_KM = 150

function nearest(
  stations: Station[],
  lat: number,
  lon: number,
  maxKm: number,
  accept: (s: Station) => boolean
): Site | null {
  let best: Site | null = null
  for (const s of stations) {
    if (!accept(s)) continue
    const d = distanceKm(lat, lon, s.latitude, s.longitude)
    if (d > maxKm) continue
    if (!best || d < best.distanceKm) best = { station: s, distanceKm: d }
  }
  return best
}

export function pickSites(stations: Station[], lat: number, lon: number): Sites {
  const temp = nearest(stations, lat, lon, NEAR_RADIUS_KM, (s) => s.hasTemp)
  const pressure = nearest(stations, lat, lon, PRESSURE_RADIUS_KM, (s) => s.hasPressure)
  const precip = temp
    ? null
    : nearest(stations, lat, lon, NEAR_RADIUS_KM, (s) => s.hasPrecip)
  return { temp, pressure, precip }
}

/** この距離までは「観測所と同じ場所」として扱う */
const SAME_PLACE_KM = 10

/** 10kmまでは1、そこから先は距離 scaleKm ごとに 1/e ずつ弱める */
function decay(km: number, scaleKm: number): number {
  return Math.exp(-Math.max(0, km - SAME_PLACE_KM) / scaleKm)
}

/** 離れた観測所の補正を、この地点にどれだけ効かせるか (0〜1) */
export interface Transfer {
  /** 偏り補正の効かせ方 [当日 (リード0日), 翌日以降] */
  biasScale: [number, number]
  /** 実測への引き寄せの効かせ方 */
  nudgeGain: number
  /** 検証で出した重みを使うか (false なら既定の重み) */
  useWeights: boolean
}

export function transferFor(variable: CalVar, km: number): Transfer {
  switch (variable) {
    case 'temperature':
      return { biasScale: [1, 1], nudgeGain: decay(km, 60), useWeights: true }
    case 'pressureMsl': {
      const near = decay(km, 80)
      // 翌日以降の気圧の偏りは広い範囲で共通 (半分効かせるのが最良だった)
      return { biasScale: [near, Math.max(near, 0.5)], nudgeGain: near, useWeights: true }
    }
    case 'humidity':
      return {
        biasScale: [decay(km, 40), decay(km, 8)],
        nudgeGain: decay(km, 50),
        useWeights: true,
      }
    case 'windSpeed': {
      const near = decay(km, 8)
      return { biasScale: [near, near], nudgeGain: near, useWeights: km <= SAME_PLACE_KM }
    }
  }
}
