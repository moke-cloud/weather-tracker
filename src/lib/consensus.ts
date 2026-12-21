/**
 * コンセンサス予報エンジン
 *
 * 6モデルを合成して「単一のベスト予報」を作る。手順:
 * 1. 偏りの除去: モデルごと・要素ごと・リード時間ごとの偏り (calibration.ts) を引く
 * 2. 重みづけ合成: 偏りを除いた後の誤差が小さいモデルほど重くする
 * 3. 実測への引き寄せ: 観測所での「実測 − 予報」を、過ぎた時刻にはそのまま、
 *    先の時刻には時間とともに弱めながら足す
 *
 * 検証データが無いとき (初回・観測所が遠い) は既定の重みだけで合成する。
 * 降水量・降水確率は検証しても重みを変える利点が無かったため、常に既定の重み。
 */

import type { ModelForecast, HourlyPoint } from './types'
import {
  CAL_VARS,
  biasAt,
  hourJst,
  priorWeights,
  weightsAt,
  type CalVar,
  type Calibration,
} from './calibration'
import { parseJst } from './time'

export const CONSENSUS_LABEL = 'コンセンサス'
/* CSS 変数参照 (index.css で light/dark 別に定義)。light 白地は #6366f1 だと 4.5:1 未満 */
export const CONSENSUS_COLOR = 'var(--chart-consensus)'

const HOUR_MS = 3_600_000

/** 観測所での誤差 (実測 − 補正後の予報) */
export interface SiteError {
  /** epoch ms */
  time: number
  value: number
}

/** 1要素ぶんの補正 */
export interface VariableCorrection {
  /** 観測所で検証した偏りと重み (無ければ null) */
  calibration: Calibration | null
  /** 偏り補正の効かせ方 [当日, 翌日以降] (観測所が遠いほど小さい) */
  biasScale: [number, number]
  /** 実測への引き寄せの効かせ方 (0〜1) */
  nudgeGain: number
  /** 検証で出した重みを使うか */
  useWeights: boolean
  /** 観測所での誤差の時系列 (時刻の昇順) */
  errors: SiteError[]
}

export type Corrections = Partial<Record<CalVar, VariableCorrection>>

export interface ConsensusOptions {
  /** 現在時刻 (epoch ms)。リード時間の基準 */
  now?: number
  corrections?: Corrections | null
}

/**
 * 実測への引き寄せの強さ。「今の誤差が k 時間後にどれだけ残るか」を
 * 過去データで回帰して決めた (initial × exp(−k / tauHours))。
 * cap は異常な観測値で予報を壊さないための上限。
 *
 * smooth: 誤差を前後の時刻と均してから使うか。
 * 気圧と風の実測には1時間ごとの細かい揺れがあり、そのまま当てると
 * 「3時間の最大降下」(頭痛リスクの主入力) が見かけ上大きくなる
 * (1.5hPa以上の割合: 実測そのまま 20.1% / 均す 17.1% / 予報 17.5%)。
 * 気温と湿度は均すと先の時刻の当たりが悪くなったので、そのまま使う。
 */
const NUDGE: Record<
  CalVar,
  { initial: number; tauHours: number; cap: number; smooth: boolean }
> = {
  temperature: { initial: 1, tauHours: 6, cap: 5, smooth: false },
  pressureMsl: { initial: 0.68, tauHours: 6.5, cap: 5, smooth: true },
  humidity: { initial: 1, tauHours: 5, cap: 20, smooth: false },
  windSpeed: { initial: 0.8, tauHours: 6, cap: 5, smooth: true },
}
/** この時間差までは「その時刻の実測」として全量を当てる */
const EXACT_OBS_HOURS = 0.5

/** 既定の重みで合成する要素 */
type PriorField =
  | 'precipitation'
  | 'precipitationProbability'
  | 'apparentTemperature'
  | 'surfacePressure'

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v))
}

function clampVariable(variable: CalVar, value: number): number {
  if (variable === 'humidity') return clamp(value, 0, 100)
  if (variable === 'windSpeed') return Math.max(0, value)
  return value
}

/** 均すときに「隣の時刻」とみなす最大の時間差 */
const NEIGHBOR_MS = 1.5 * HOUR_MS

/**
 * 誤差の列を前後の時刻と均す (1:2:1。端は 6:4)。
 * 1.5時間より離れた隣は使わない (欠測をまたいで均さない)。
 */
export function smoothErrors(errors: SiteError[]): SiteError[] {
  return errors.map((e, i) => {
    const prev = errors[i - 1]
    const next = errors[i + 1]
    const hasPrev = prev != null && e.time - prev.time <= NEIGHBOR_MS
    const hasNext = next != null && next.time - e.time <= NEIGHBOR_MS
    if (hasPrev && hasNext) {
      return { time: e.time, value: 0.25 * prev.value + 0.5 * e.value + 0.25 * next.value }
    }
    if (hasPrev) return { time: e.time, value: 0.6 * e.value + 0.4 * prev.value }
    if (hasNext) return { time: e.time, value: 0.6 * e.value + 0.4 * next.value }
    return e
  })
}

/** 時刻 t に最も近い誤差を返す (errors は昇順) */
function nearestError(errors: SiteError[], t: number): SiteError {
  let lo = 0
  let hi = errors.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (errors[mid].time < t) lo = mid + 1
    else hi = mid
  }
  const after = errors[lo]
  const before = errors[lo - 1]
  if (!before) return after
  return t - before.time <= after.time - t ? before : after
}

/** 時刻 t の予報に足す引き寄せ量 */
function nudgeOffset(variable: CalVar, correction: VariableCorrection, t: number): number {
  const { errors, nudgeGain } = correction
  if (errors.length === 0 || nudgeGain <= 0) return 0
  const latest = errors[errors.length - 1]
  // 最新の実測より前は「その時刻に近い実測」、後は「最新の実測」を使う
  const source = t <= latest.time ? nearestError(errors, t) : latest
  const hours = Math.abs(t - source.time) / HOUR_MS
  const { initial, tauHours, cap } = NUDGE[variable]
  const persistence = hours <= EXACT_OBS_HOURS ? 1 : initial * Math.exp(-hours / tauHours)
  return clamp(source.value, -cap, cap) * persistence * nudgeGain
}

/** 均す要素の誤差を、使う前に1回だけ均しておく */
function prepareCorrections(corrections: Corrections | null): Corrections | null {
  if (!corrections) return null
  const prepared: Corrections = {}
  for (const variable of CAL_VARS) {
    const correction = corrections[variable]
    if (!correction) continue
    prepared[variable] = NUDGE[variable].smooth
      ? { ...correction, errors: smoothErrors(correction.errors) }
      : correction
  }
  return prepared
}

/** 水蒸気圧 (hPa)。体感温度 (Steadman) の湿度項 */
function vaporPressure(temperature: number, humidity: number): number {
  return (humidity / 100) * 6.105 * Math.exp((17.27 * temperature) / (237.7 + temperature))
}

interface Blend {
  /** 補正して合成した値 */
  corrected: number | null
  /** 既定の重みで補正なしに合成した値 (体感温度などの差分計算用) */
  raw: number | null
}

function blendVariable(
  models: ModelForecast[],
  index: number,
  variable: CalVar,
  correction: VariableCorrection | undefined,
  leadHours: number,
  hour: number
): Blend {
  const prior = priorWeights(leadHours)
  const cal = correction?.calibration ?? null
  const weights = correction?.useWeights && cal ? weightsAt(cal, variable, leadHours) : prior
  // 当日 (リード0) と翌日以降で効かせ方が違うので、その間は直線でつなぐ
  const dayPosition = clamp(leadHours / 24, 0, 1)
  const biasScale = correction
    ? correction.biasScale[0] * (1 - dayPosition) + correction.biasScale[1] * dayPosition
    : 0

  let sum = 0
  let weightSum = 0
  let rawSum = 0
  let rawWeightSum = 0
  for (const m of models) {
    const value = m.hourly[index]?.[variable]
    if (value == null) continue
    const bias = cal && biasScale > 0 ? biasAt(cal, variable, m.model, leadHours, hour) * biasScale : 0
    const w = weights[m.model] ?? 0
    sum += (value - bias) * w
    weightSum += w
    const pw = prior[m.model] ?? 0
    rawSum += value * pw
    rawWeightSum += pw
  }
  return {
    corrected: weightSum > 0 ? sum / weightSum : null,
    raw: rawWeightSum > 0 ? rawSum / rawWeightSum : null,
  }
}

function blendPrior(
  models: ModelForecast[],
  index: number,
  field: PriorField,
  weights: Record<string, number>
): number | null {
  let sum = 0
  let weightSum = 0
  for (const m of models) {
    const value = m.hourly[index]?.[field]
    if (value == null) continue
    const w = weights[m.model] ?? 0
    sum += value * w
    weightSum += w
  }
  return weightSum > 0 ? sum / weightSum : null
}

/** weatherCode はカテゴリ値: 最重みの非nullモデルから採用 */
function pickWeatherCode(
  models: ModelForecast[],
  index: number,
  weights: Record<string, number>
): number | null {
  let best: number | null = null
  let bestWeight = -1
  for (const m of models) {
    const code = m.hourly[index]?.weatherCode
    if (code == null) continue
    const w = weights[m.model] ?? 0
    if (w > bestWeight) {
      bestWeight = w
      best = code
    }
  }
  return best
}

/**
 * 体感温度: モデルの体感温度 (日射込み) を土台に、気温・湿度・風の補正ぶんだけ
 * Steadman の式に沿って動かす。
 */
function adjustApparent(
  rawApparent: number | null,
  final: Record<CalVar, number | null>,
  raw: Record<CalVar, number | null>
): number | null {
  if (rawApparent == null) return null
  const tFinal = final.temperature
  const tRaw = raw.temperature
  if (tFinal == null || tRaw == null) return rawApparent
  let adjusted = rawApparent + (tFinal - tRaw)
  if (final.humidity != null && raw.humidity != null) {
    adjusted += 0.33 * (vaporPressure(tFinal, final.humidity) - vaporPressure(tRaw, raw.humidity))
  }
  if (final.windSpeed != null && raw.windSpeed != null) {
    adjusted -= 0.7 * (final.windSpeed - raw.windSpeed)
  }
  return adjusted
}

/**
 * コンセンサス予報を生成する。
 * @param models 取得できたモデル予報 (1つ以上)
 */
export function computeConsensus(
  models: ModelForecast[],
  options: ConsensusOptions = {}
): ModelForecast | null {
  const withData = models.filter((m) => m.hourly.length > 0)
  if (withData.length === 0) return null
  const now = options.now ?? Date.now()
  const corrections = prepareCorrections(options.corrections ?? null)

  // 時間軸は最長のモデルに合わせる (全モデル同一時間軸が前提だが欠損に備える)
  const base = withData.reduce((a, b) => (a.hourly.length >= b.hourly.length ? a : b))

  const points = base.hourly.map((h, index): HourlyPoint => {
    const t = parseJst(h.time)
    const leadHours = Math.max(0, (t - now) / HOUR_MS)
    const hour = hourJst(t)
    const prior = priorWeights(leadHours)

    const final = {} as Record<CalVar, number | null>
    const raw = {} as Record<CalVar, number | null>
    for (const variable of CAL_VARS) {
      const correction = corrections?.[variable]
      const blend = blendVariable(withData, index, variable, correction, leadHours, hour)
      raw[variable] = blend.raw
      final[variable] =
        blend.corrected == null
          ? null
          : clampVariable(
              variable,
              blend.corrected + (correction ? nudgeOffset(variable, correction, t) : 0)
            )
    }

    const rawSurface = blendPrior(withData, index, 'surfacePressure', prior)
    const pressureShift =
      final.pressureMsl != null && raw.pressureMsl != null ? final.pressureMsl - raw.pressureMsl : 0

    return {
      time: h.time,
      temperature: final.temperature,
      apparentTemperature: adjustApparent(
        blendPrior(withData, index, 'apparentTemperature', prior),
        final,
        raw
      ),
      weatherCode: pickWeatherCode(withData, index, prior),
      pressureMsl: final.pressureMsl,
      surfacePressure: rawSurface == null ? null : rawSurface + pressureShift,
      precipitation: blendPrior(withData, index, 'precipitation', prior),
      precipitationProbability: blendPrior(withData, index, 'precipitationProbability', prior),
      humidity: final.humidity,
      windSpeed: final.windSpeed,
    }
  })

  return { model: CONSENSUS_LABEL, color: CONSENSUS_COLOR, hourly: points }
}

/** 1要素の実測値 */
export interface ObsValue {
  /** epoch ms */
  time: number
  value: number | null
}

/**
 * 観測所での誤差 (実測 − 予報) の時系列を作る。
 * forecast は観測所の座標で取った予報を、引き寄せ無しで合成したもの。
 * 実測の時刻が正時でなければ前後の予報を直線補間する。
 */
export function computeSiteErrors(
  forecast: ModelForecast,
  variable: CalVar,
  observations: ObsValue[]
): SiteError[] {
  const times = forecast.hourly.map((h) => parseJst(h.time))
  const errors: SiteError[] = []
  for (const obs of observations) {
    if (obs.value == null) continue
    const predicted = interpolate(forecast.hourly, times, variable, obs.time)
    if (predicted == null) continue
    errors.push({ time: obs.time, value: obs.value - predicted })
  }
  return errors.sort((a, b) => a.time - b.time)
}

function interpolate(
  points: HourlyPoint[],
  times: number[],
  variable: CalVar,
  t: number
): number | null {
  if (times.length === 0 || t < times[0] || t > times[times.length - 1]) return null
  let lo = 0
  let hi = times.length - 1
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1
    if (times[mid] <= t) lo = mid
    else hi = mid
  }
  const a = points[lo][variable]
  const b = points[hi][variable]
  if (times[lo] === t) return a
  if (times[hi] === t) return b
  if (a == null || b == null) return null
  const ratio = (t - times[lo]) / (times[hi] - times[lo])
  return a + (b - a) * ratio
}
