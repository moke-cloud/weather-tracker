import type { AmedasObservation, ModelForecast } from '../lib/types'
import {
  windDirectionLabel,
  weatherLabel,
  computeApparentTemperature,
} from '../lib/utils'
import { currentSky } from '../lib/sky'
import { parseJst } from '../lib/time'
import { WeatherIcon } from './WeatherIcon'
import { InfoTooltip } from './InfoTooltip'
import type { GlossaryKey } from '../lib/glossary'

interface WeatherCardProps {
  amedas: AmedasObservation | null
  models: ModelForecast[]
  /** コンセンサス予報 (実測に無い値の代わりに使う。無ければ先頭モデル) */
  consensus?: ModelForecast | null
}

export function WeatherCard({ amedas, models, consensus }: WeatherCardProps) {
  const now = new Date()
  const currentModel = consensus ?? models[0]
  // 今にいちばん近い時刻の予報 (30分以内)。予報の時刻は日本時間で届く
  const currentHour = currentModel?.hourly.find(
    (h) => Math.abs(parseJst(h.time) - now.getTime()) <= 30 * 60_000
  )

  const temp = amedas?.temp ?? currentHour?.temperature ?? null
  const humidity = amedas?.humidity ?? currentHour?.humidity ?? null
  const pressureSea = amedas?.pressureSea ?? currentHour?.pressureMsl
  const windSpeed = amedas?.windSpeed ?? currentHour?.windSpeed ?? null
  const precip = amedas?.precipitation1h ?? currentHour?.precipitation
  const wCode = currentHour?.weatherCode ?? null
  // 見出しのバッジは、大きく出している気温の出どころに合わせる
  // (近くの観測所が降水しか測っていないときは、気温は予報値になる)
  const observedTemp = amedas?.temp != null
  const source = observedTemp ? 'AMeDAS実測' : consensus ? 'コンセンサス予報' : 'JMA予報'
  const sourceTerm: GlossaryKey = observedTemp ? 'amedas' : consensus ? 'consensusForecast' : 'jmaMsm'
  // 実測バッジの下で、その項目だけ予報値を出しているときの注記
  // (例: 気圧を測る観測所が近くに無い地点の海面気圧)
  const forecastNote = (observed: number | null | undefined, shown: number | null | undefined) =>
    observedTemp && observed == null && shown != null ? '予報' : undefined

  // 体感温度: AMeDAS実測があれば計算、なければ予報モデルの apparent_temperature を使用
  const apparentTemp = observedTemp
    ? computeApparentTemperature(temp, humidity, windSpeed)
    : currentHour?.apparentTemperature ?? computeApparentTemperature(temp, humidity, windSpeed)
  const apparentSource = observedTemp ? '計算値' : '予報値'

  // 今の空 (天気 × 時間帯) を背景グラデーションに反映
  const sky = currentSky(wCode, now)
  const onDark = sky.textOn === 'dark'
  // 空バンドはシーン色 (テーマ非依存) なので、文字もテーマで反転しない sky-ink / white を使う
  const skyText = onDark ? 'text-white' : 'text-sky-ink'
  const skyMuted = onDark ? 'text-white/90' : 'text-sky-ink/85'
  const badge = onDark
    ? 'bg-sky-ink/30 text-white ring-1 ring-white/25'
    : 'bg-sky-ink/8 text-sky-ink ring-1 ring-sky-ink/10'

  return (
    <div className="rounded-lg bg-surface shadow-md overflow-hidden">
      {/* Sky band — 今の空をそのまま色で表現 */}
      <div className="relative px-4 pt-3.5 pb-4" style={{ background: sky.gradient }}>
        <div className="flex items-center justify-between">
          <h3 className={`text-xs font-medium tracking-wide ${skyMuted}`}>現在の天気</h3>
          <span className={`inline-flex items-center gap-1 text-xs px-2 py-0.5 rounded-full ${badge}`}>
            {source}
            <InfoTooltip term={sourceTerm} className={onDark ? 'text-white/90' : 'text-sky-ink'} />
          </span>
        </div>

        <div className="flex items-center gap-3 mt-2">
          <WeatherIcon
            code={wCode}
            date={now}
            size={60}
            className={onDark ? 'text-white/90 drop-shadow-sm' : 'text-sky-ink/85 drop-shadow-sm'}
          />
          <div className="min-w-0">
            <div className={`font-display nums text-4xl font-bold leading-none ${skyText}`}>
              {temp !== null && temp !== undefined ? `${temp.toFixed(1)}°` : '--'}
              <span className="text-xl font-semibold">C</span>
            </div>
            {apparentTemp !== null && temp != null && (
              <div className={`inline-flex items-center gap-1 mt-1 text-xs ${skyMuted}`}>
                <span className="nums">体感 {apparentTemp.toFixed(1)}{'°'}C</span>
                <span className="text-[10px] opacity-80">({apparentSource})</span>
                <InfoTooltip term="apparentTemperature" className={onDark ? 'text-white/90' : 'text-sky-ink'} />
              </div>
            )}
            <div className={`text-sm mt-0.5 ${skyText}`}>{weatherLabel(wCode)}</div>
          </div>
        </div>
      </div>

      {/* Readings */}
      <div className="p-4">
        <div className="grid grid-cols-2 gap-2.5 text-sm">
          <Stat
            label="海面気圧"
            term="pressureHpa"
            note={forecastNote(amedas?.pressureSea, pressureSea)}
            value={pressureSea != null ? `${pressureSea.toFixed(1)} hPa` : '--'}
          />
          <Stat
            label="湿度"
            term="humidity"
            note={forecastNote(amedas?.humidity, humidity)}
            value={humidity != null ? `${humidity}%` : '--'}
          />
          <Stat
            label="風速"
            term="windSpeed"
            note={forecastNote(amedas?.windSpeed, windSpeed)}
            value={
              windSpeed != null
                ? `${windSpeed.toFixed(1)} m/s ${amedas?.windDirection ? windDirectionLabel(Number(amedas.windDirection)) : ''}`
                : '--'
            }
          />
          <Stat
            label="降水量"
            term="precipitation"
            note={forecastNote(amedas?.precipitation1h, precip)}
            value={precip != null ? `${precip.toFixed(1)} mm/h` : '--'}
          />
        </div>

        {amedas && (
          <div className="inline-flex items-center gap-1 mt-3 text-xs text-ink-subtle">
            <span className="nums">
              観測時刻 {new Date(amedas.time).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })}
            </span>
            <InfoTooltip term="observationTime" />
          </div>
        )}
      </div>
    </div>
  )
}

interface StatProps {
  label: string
  value: string
  term?: GlossaryKey
  /** 値の出どころの注記 (例: "予報") */
  note?: string
}

function Stat({ label, value, term, note }: StatProps) {
  return (
    <div className="bg-surface-sunk rounded-md px-3 py-2">
      <div className="inline-flex items-center gap-1 text-xs text-ink-muted">
        {label}
        {note && <span className="text-[10px] text-ink-subtle">({note})</span>}
        {term && <InfoTooltip term={term} />}
      </div>
      <div className="nums font-semibold text-ink mt-0.5">{value}</div>
    </div>
  )
}
