import type { CalibrationInfo, LocationWeather } from '../lib/types'
import { CONSENSUS_LABEL } from '../lib/consensus'
import { floorToHour, formatJst, parseJst } from '../lib/time'
import { InfoTooltip } from './InfoTooltip'
import type { GlossaryKey } from '../lib/glossary'

const MODEL_TERM: Record<string, GlossaryKey> = {
  JMA: 'jmaMsm',
  ECMWF: 'ecmwfIfs',
  ICON: 'iconModel',
  UKMO: 'ukmoModel',
  GFS: 'gfs',
  GEM: 'gemModel',
  [CONSENSUS_LABEL]: 'consensusForecast',
}

const HOUR_MS = 3_600_000
const OFFSETS_H = [0, 3, 6, 9, 12, 15, 18, 21, 24]

interface ModelComparisonProps {
  models: LocationWeather['models']
  consensus: LocationWeather['consensus']
  calibration: CalibrationInfo | undefined
  /** 「現在」として使う時刻 (データ取得時刻) */
  now: number
}

/** モデル別の気温を3時間おきに並べた比較表 */
export function ModelComparison({ models, consensus, calibration, now }: ModelComparisonProps) {
  // 予報は正時刻みなので、列も正時にそろえる (見出しと中身の時刻を一致させる)
  const base = floorToHour(now)
  const targets = OFFSETS_H.map((offset) => base + offset * HOUR_MS)
  const rows = consensus ? [consensus, ...models] : models

  return (
    <div className="p-4 pt-0">
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead>
            <tr className="border-b border-line">
              <th className="text-left py-1 px-2 font-medium text-ink-muted">モデル</th>
              {targets.map((t) => (
                <th key={t} className="nums py-1 px-1 font-medium text-center min-w-[44px] text-ink-muted">
                  {Number(formatJst(t).slice(11, 13))}時
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((m) => {
              // 時刻の解釈はモデルごとに1回だけ
              const indexByTime = new Map(m.hourly.map((p, i) => [parseJst(p.time), i]))
              return (
                <tr key={m.model} className="border-b border-line/60">
                  <td className="py-1.5 px-2 text-ink">
                    <span className="inline-flex items-center gap-1">
                      <span className="inline-block w-2 h-2 rounded-full" style={{ backgroundColor: m.color }} />
                      {m.model}
                      {MODEL_TERM[m.model] && <InfoTooltip term={MODEL_TERM[m.model]} />}
                    </span>
                  </td>
                  {targets.map((t) => {
                    const index = indexByTime.get(t)
                    const temperature = index != null ? m.hourly[index].temperature : null
                    return (
                      <td key={t} className="nums py-1.5 px-1 text-center text-ink" title="気温 (℃)">
                        {temperature != null ? `${temperature.toFixed(0)}\u00B0C` : '--'}
                      </td>
                    )
                  })}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <p className="inline-flex items-center gap-1 text-[10px] text-ink-subtle mt-2">
        数値は予報気温(℃)。モデル間の温度差が大きいほど予報の不確実性が高い
        <InfoTooltip term="modelDivergence" />
      </p>
      <ModelSkillFooter calibration={calibration} />
    </div>
  )
}

function stationLabel(station: { name: string; distanceKm: number } | null): string | null {
  if (!station) return null
  return `${station.name} (${station.distanceKm < 1 ? '1km未満' : `約${Math.round(station.distanceKm)}km`})`
}

/** 実測との突き合わせ成績と、合成に使っている重み */
function ModelSkillFooter({ calibration }: { calibration: CalibrationInfo | undefined }) {
  const verified = (calibration?.skills ?? []).filter((s) => s.sampleCount > 0)
  const temp = stationLabel(calibration?.tempStation ?? null)
  const pressure = stationLabel(calibration?.pressureStation ?? null)

  if (verified.length === 0) {
    return (
      <p className="text-[10px] text-ink-subtle mt-2">
        {/* calibration が無い = 旧形式の保存データを仮表示中 (観測所はまだ選んでいない) */}
        {!calibration || temp || pressure
          ? '過去7日の予報と AMeDAS 実測を突き合わせています。終わると、外し方の癖 (偏り) を除き、精度の良いモデルを重くして合成します。'
          : '近くに観測所が無いため、実測との突き合わせはしていません (既定の重みで合成)。'}
      </p>
    )
  }

  const percent = (w: number | null) => (w == null ? '--' : `${Math.round(w * 100)}%`)

  return (
    <div className="mt-3 pt-2 border-t border-line">
      <p className="inline-flex items-center gap-1 text-[10px] font-medium text-ink-muted mb-1">
        実測との突き合わせ (直近7日・1日前の予報の誤差。小さいほど正確)
        <InfoTooltip term="modelSkill" />
      </p>
      <div className="overflow-x-auto">
        <table className="nums text-[10px] text-ink-muted">
          <thead>
            <tr>
              <th className="text-left font-medium pr-3">モデル</th>
              <th className="text-right font-medium pr-3">気温の誤差</th>
              <th className="text-right font-medium pr-3">重み</th>
              <th className="text-right font-medium pr-3">気圧の誤差</th>
              <th className="text-right font-medium">重み</th>
            </tr>
          </thead>
          <tbody>
            {verified.map((s) => (
              <tr key={s.model}>
                <td className="pr-3 font-medium text-ink">{s.model}</td>
                <td className="text-right pr-3">{s.maeTemp != null ? `±${s.maeTemp.toFixed(1)}℃` : '--'}</td>
                <td className="text-right pr-3">{percent(s.weight)}</td>
                <td className="text-right pr-3">
                  {s.maePressure != null ? `±${s.maePressure.toFixed(1)}hPa` : '--'}
                </td>
                <td className="text-right">{percent(s.weightPressure)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-[10px] text-ink-subtle mt-1.5">
        突き合わせ先:
        {temp && ` 気温・湿度・風 = ${temp}`}
        {temp && pressure && ' /'}
        {pressure && ` 気圧 = ${pressure}`}
      </p>
    </div>
  )
}
