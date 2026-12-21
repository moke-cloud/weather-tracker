/**
 * 予報の検証と補正値の算出 (純関数)。
 *
 * 「各モデルが過去にどう予報していたか」(Open-Meteo Previous Runs API) と
 * 「実際にどうだったか」(AMeDAS 実測) を直近7日ぶん突き合わせ、
 * モデル・要素・リード日数 (何日前の予報か) ごとに
 *   - 偏り (予報 − 実測 の平均。気温と湿度は時刻別)
 *   - 偏りを除いた後の誤差 (重みの元)
 * を出す。コンセンサス予報 (consensus.ts) はこれを使って
 * 各モデルの偏りを引き、誤差の小さいモデルほど重く合成する。
 *
 * 手法と定数は 47都市・約10日の過去データで比較して決めた (scripts/backtest.ts)。
 * 現行 (固定重み・補正なし) に対する誤差の変化:
 *   気温 −22〜27% / 気圧 当日−7%・翌日−19%・翌々日−45% / 風 −4〜8% / 湿度 当日−15%
 */

export type CalVar = 'temperature' | 'pressureMsl' | 'humidity' | 'windSpeed'

export const CAL_VARS: CalVar[] = ['temperature', 'pressureMsl', 'humidity', 'windSpeed']

/** 検証するリード日数: 0 = 最新の予報, 1 = 24時間前の予報, … */
export const LEAD_DAY_COUNT = 4

/** 毎正時の実測値 */
export interface ObsHour {
  /** epoch ms */
  time: number
  temperature: number | null
  pressureMsl: number | null
  humidity: number | null
  windSpeed: number | null
}

/** 過去の予報: values[モデル][要素][リード日数][時刻index] */
export interface PastForecasts {
  /** epoch ms */
  times: number[]
  values: Record<string, Partial<Record<CalVar, (number | null)[][]>>>
}

export interface LeadStats {
  /** 突き合わせた件数 */
  n: number
  /** 補正前の平均絶対誤差 */
  mae: number
  /** 偏りを除いた後の二乗平均誤差 */
  mse: number
  /** 予報 − 実測 の平均。24要素 = 時刻別 (日本時間の0〜23時)、1要素 = 全時刻共通 */
  bias: number[]
}

export interface Calibration {
  computedAt: number
  /** stats[要素][モデル][リード日数] */
  stats: Record<CalVar, Record<string, (LeadStats | null)[]>>
  /** weights[要素][リード日数][モデル] (合計1)。検証できなかった日数は null */
  weights: Record<CalVar, (Record<string, number> | null)[]>
}

/* ── 既定の重み (検証データが無いとき・降水など検証しない要素に使う) ── */

/** 短期 (〜36h): 日本域は高解像度の JMA MSM を最重視 */
export const SHORT_WEIGHTS: Record<string, number> = {
  JMA: 0.3,
  ECMWF: 0.2,
  ICON: 0.14,
  UKMO: 0.14,
  GFS: 0.11,
  GEM: 0.11,
}
/** 中期 (60h〜): 全球モデルの検証成績が良い ECMWF を重視 */
export const MEDIUM_WEIGHTS: Record<string, number> = {
  JMA: 0.14,
  ECMWF: 0.28,
  ICON: 0.16,
  UKMO: 0.17,
  GFS: 0.13,
  GEM: 0.12,
}
const TRANSITION_START_H = 36
const TRANSITION_END_H = 60

/** リード時間に応じた既定の重み */
export function priorWeights(leadHours: number): Record<string, number> {
  if (leadHours <= TRANSITION_START_H) return SHORT_WEIGHTS
  if (leadHours >= TRANSITION_END_H) return MEDIUM_WEIGHTS
  const t = (leadHours - TRANSITION_START_H) / (TRANSITION_END_H - TRANSITION_START_H)
  const blended: Record<string, number> = {}
  for (const key of Object.keys(MEDIUM_WEIGHTS)) {
    blended[key] = (SHORT_WEIGHTS[key] ?? 0) * (1 - t) + MEDIUM_WEIGHTS[key] * t
  }
  return blended
}

/* ── 検証の設定 ── */

/** 検証に使う期間 (3・5・7日を比べて7日が最良) */
const WINDOW_MS = 7 * 24 * 3_600_000
/** これ未満の件数では補正値を出さない */
const MIN_SAMPLES = 12
/** 重みを検証結果へ寄せる速さ (件数 n のとき n/(n+24) だけ寄せる) */
const PRIOR_STRENGTH = 24
/** 時刻別の偏りを使う要素 (気圧と風は全時刻共通のほうが成績が良かった) */
const DIURNAL: Record<CalVar, boolean> = {
  temperature: true,
  pressureMsl: false,
  humidity: true,
  windSpeed: false,
}
/** 時刻別の偏りは前後2時間ぶんをまとめて平均する */
const DIURNAL_HALF_WINDOW_H = 2
/** 時刻別の偏りを全時刻平均へ縮める強さ (件数 n のとき n/(n+20) だけ時刻別を信じる) */
const DIURNAL_SHRINK = 20
/** 誤差ゼロでの発散を防ぐ下限 (観測の刻みの二乗程度) */
const MSE_FLOOR: Record<CalVar, number> = {
  temperature: 0.01,
  pressureMsl: 0.01,
  humidity: 1,
  windSpeed: 0.01,
}

/** epoch ms → 日本時間の時 (0〜23) */
export function hourJst(time: number): number {
  return (((Math.floor(time / 3_600_000) + 9) % 24) + 24) % 24
}

function mean(values: number[]): number {
  let sum = 0
  for (const v of values) sum += v
  return sum / values.length
}

function hourDistance(a: number, b: number): number {
  const d = Math.abs(a - b)
  return Math.min(d, 24 - d)
}

function computeLeadStats(
  variable: CalVar,
  errors: number[],
  hours: number[]
): LeadStats | null {
  const n = errors.length
  if (n < MIN_SAMPLES) return null

  const flat = mean(errors)
  let bias: number[]
  if (DIURNAL[variable]) {
    bias = Array.from({ length: 24 }, (_, h) => {
      let sum = 0
      let count = 0
      for (let i = 0; i < n; i++) {
        if (hourDistance(hours[i], h) > DIURNAL_HALF_WINDOW_H) continue
        sum += errors[i]
        count++
      }
      if (count === 0) return flat
      return flat + (sum / count - flat) * (count / (count + DIURNAL_SHRINK))
    })
  } else {
    bias = [flat]
  }

  let absSum = 0
  let sqSum = 0
  for (let i = 0; i < n; i++) {
    absSum += Math.abs(errors[i])
    const b = bias.length === 24 ? bias[hours[i]] : bias[0]
    sqSum += (errors[i] - b) ** 2
  }
  return { n, mae: absSum / n, mse: sqSum / n, bias }
}

function computeWeights(
  variable: CalVar,
  leadDay: number,
  statsByModel: Record<string, (LeadStats | null)[]>
): Record<string, number> | null {
  const prior = priorWeights(leadDay * 24)
  const models = Object.keys(prior)
  const withStats = models.filter((m) => statsByModel[m]?.[leadDay] != null)
  if (withStats.length === 0) return null

  const inverse: Record<string, number> = {}
  let inverseSum = 0
  let priorOfVerified = 0
  let minSamples = Infinity
  for (const m of withStats) {
    const s = statsByModel[m][leadDay]!
    inverse[m] = 1 / (s.mse + MSE_FLOOR[variable])
    inverseSum += inverse[m]
    priorOfVerified += prior[m]
    minSamples = Math.min(minSamples, s.n)
  }
  const alpha = minSamples / (minSamples + PRIOR_STRENGTH)

  const weights: Record<string, number> = {}
  let total = 0
  for (const m of models) {
    const skill =
      inverse[m] != null ? (inverse[m] / inverseSum) * priorOfVerified : prior[m]
    weights[m] = prior[m] * (1 - alpha) + skill * alpha
    total += weights[m]
  }
  for (const m of models) weights[m] = weights[m] / total
  return weights
}

/**
 * 過去の予報と実測を突き合わせて補正値を出す。
 * now より後・検証期間より前の時刻は使わない。
 */
export function computeCalibration(
  past: PastForecasts,
  observations: ObsHour[],
  now: number
): Calibration {
  const obsByTime = new Map<number, ObsHour>()
  for (const o of observations) obsByTime.set(o.time, o)

  const stats = {} as Calibration['stats']
  const weights = {} as Calibration['weights']

  for (const variable of CAL_VARS) {
    const byModel: Record<string, (LeadStats | null)[]> = {}
    for (const [model, perVariable] of Object.entries(past.values)) {
      const series = perVariable[variable]
      byModel[model] = Array.from({ length: LEAD_DAY_COUNT }, (_, leadDay) => {
        const values = series?.[leadDay]
        if (!values) return null
        const errors: number[] = []
        const hours: number[] = []
        for (let i = 0; i < past.times.length; i++) {
          const time = past.times[i]
          if (time > now || time < now - WINDOW_MS) continue
          const forecast = values[i]
          const observed = obsByTime.get(time)?.[variable]
          if (forecast == null || observed == null) continue
          errors.push(forecast - observed)
          hours.push(hourJst(time))
        }
        return computeLeadStats(variable, errors, hours)
      })
    }
    stats[variable] = byModel
    weights[variable] = Array.from({ length: LEAD_DAY_COUNT }, (_, leadDay) =>
      computeWeights(variable, leadDay, byModel)
    )
  }

  return { computedAt: now, stats, weights }
}

/* ── 補正値の参照 (リード時間で補間) ── */

interface LeadPosition {
  lo: number
  hi: number
  /** lo と hi の間の位置 (0〜1) */
  t: number
}

/** リード時間 (h) → 検証したリード日数のどこに当たるか */
export function leadPosition(leadHours: number): LeadPosition {
  const k = Math.max(0, Math.min(LEAD_DAY_COUNT - 1, leadHours / 24))
  const lo = Math.floor(k)
  const hi = Math.min(LEAD_DAY_COUNT - 1, lo + 1)
  return { lo, hi, t: k - lo }
}

function biasOfLead(stats: (LeadStats | null)[] | undefined, leadDay: number, hour: number): number | null {
  const s = stats?.[leadDay]
  if (!s) return null
  return s.bias.length === 24 ? s.bias[hour] : s.bias[0]
}

/**
 * そのモデル・要素の偏り (予報 − 実測)。
 * 検証できていないリード日数は、検証できた近い日数の値で代用する。
 */
export function biasAt(
  cal: Calibration,
  variable: CalVar,
  model: string,
  leadHours: number,
  hour: number
): number {
  const stats = cal.stats[variable]?.[model]
  if (!stats) return 0
  const { lo, hi, t } = leadPosition(leadHours)
  const a = biasOfLead(stats, lo, hour)
  const b = biasOfLead(stats, hi, hour)
  if (a == null && b == null) return 0
  if (a == null) return b!
  if (b == null) return a
  return a * (1 - t) + b * t
}

/** その要素・リード時間の重み。検証データが無ければ既定の重み */
export function weightsAt(
  cal: Calibration | null,
  variable: CalVar,
  leadHours: number
): Record<string, number> {
  const fallback = priorWeights(leadHours)
  if (!cal) return fallback
  const { lo, hi, t } = leadPosition(leadHours)
  const a = cal.weights[variable]?.[lo] ?? null
  const b = cal.weights[variable]?.[hi] ?? null
  if (!a && !b) return fallback
  const wa = a ?? b!
  const wb = b ?? a!
  if (t === 0) return wa
  const blended: Record<string, number> = {}
  for (const model of Object.keys(wa)) {
    blended[model] = wa[model] * (1 - t) + (wb[model] ?? 0) * t
  }
  return blended
}
