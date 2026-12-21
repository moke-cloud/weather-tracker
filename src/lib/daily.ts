/**
 * 日別予報 (週間予報) を、補正後のコンセンサス予報から作り直す。
 *
 * 元の日別値は JMA 単独の予報。過去データで比べると、補正後の合成値から
 * 最高・最低気温を取るほうが誤差が3〜5割小さかった (scripts/backtest.ts)。
 * 天気コードと紫外線は合成できないので元の値のまま。
 */

import type { DailyForecast, ModelForecast } from './types'

/** 1日のうちこの時間数以上そろっていれば、その日の値を作り直す */
const MIN_HOURS = 20

export function deriveDaily(
  base: DailyForecast[],
  consensus: ModelForecast | null
): DailyForecast[] {
  if (!consensus) return base

  // 時刻文字列は日本時間 ("YYYY-MM-DDTHH:MM") なので、先頭10文字が日付
  const byDate = new Map<string, ModelForecast['hourly']>()
  for (const h of consensus.hourly) {
    const date = h.time.slice(0, 10)
    const list = byDate.get(date)
    if (list) list.push(h)
    else byDate.set(date, [h])
  }

  return base.map((day) => {
    const hours = byDate.get(day.date) ?? []
    const temps = hours.map((h) => h.temperature).filter((v): v is number => v != null)
    const rains = hours.map((h) => h.precipitation).filter((v): v is number => v != null)
    const probs = hours
      .map((h) => h.precipitationProbability)
      .filter((v): v is number => v != null)

    return {
      ...day,
      tempMax: temps.length >= MIN_HOURS ? Math.max(...temps) : day.tempMax,
      tempMin: temps.length >= MIN_HOURS ? Math.min(...temps) : day.tempMin,
      precipSum:
        rains.length >= MIN_HOURS ? rains.reduce((sum, v) => sum + v, 0) : day.precipSum,
      precipProbMax:
        probs.length >= MIN_HOURS ? Math.round(Math.max(...probs)) : day.precipProbMax,
    }
  })
}
