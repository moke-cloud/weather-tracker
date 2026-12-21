import { memo, useState, useEffect, useCallback, useMemo, useRef } from 'react'
import {
  DndContext,
  closestCenter,
  PointerSensor,
  TouchSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core'
import {
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import type { LocationWeather } from '../lib/types'
import {
  fetchWeatherForLocation,
  refreshCalibration,
  rebuildFromStore,
} from '../lib/weather-service'
import { loadWeatherSnapshot } from '../lib/weather-cache'
import type { Location } from '../lib/types'
import { useTileOrder, TILE_LABELS, type TileId } from '../lib/tile-order'
import { computeRiskForData } from '../lib/risk-service'
import { maybeNotify } from '../lib/notifications'
import { WeatherCard } from './WeatherCard'
import { WeatherIcon } from './WeatherIcon'
import { AirQualityCard } from './AirQualityCard'
import { HeadacheRiskPanel } from './HeadacheRiskPanel'
import { HeadacheDiary } from './HeadacheDiary'
import { HourlySummary } from './HourlySummary'
import { PressureChart } from './PressureChart'
import { ForecastTable } from './ForecastTable'
import { UmbrellaTimeline } from './UmbrellaTimeline'
import { RainNowcast } from './RainNowcast'
import { BottomNav } from './BottomNav'
import { ModelComparison } from './ModelComparison'
import { RefreshCountdown } from './RefreshCountdown'

/** 実測 (10分ごとに変わる) を取り直す間隔。予報は weather-service 側で30分使い回す */
const AUTO_REFRESH_MS = 10 * 60_000

// BottomNav からのジャンプ時に展開する折りたたみセクションのキー接頭辞
// (toggleSection のキー `${prefix}_${locId}` と一致させる)
const SECTION_KEY_PREFIX: Partial<Record<TileId, string>> = {
  pressure: 'pressure',
  airquality: 'aqi',
  models: 'models',
  diary: 'diary',
}

function sectionKey(tile: TileId, locId: string): string | null {
  const prefix = SECTION_KEY_PREFIX[tile]
  return prefix ? `${prefix}_${locId}` : null
}

interface DashboardProps {
  locations: Location[]
  onRemoveLocation: (id: string) => void
}

export function Dashboard({ locations, onRemoveLocation }: DashboardProps) {
  const [weatherData, setWeatherData] = useState<Map<string, LocationWeather>>(new Map())
  const [loading, setLoading] = useState<Set<string>>(new Set())
  const [errors, setErrors] = useState<Map<string, string>>(new Map())
  /** 前回保存したデータを仮表示中の地点 (最初の取得が終わるまで) */
  const [restored, setRestored] = useState<Set<string>>(new Set())
  const [expandedSections, setExpandedSections] = useState<Set<string>>(new Set())
  const [editMode, setEditMode] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [nextRefreshAt, setNextRefreshAt] = useState(() => Date.now() + AUTO_REFRESH_MS)
  const { order, reorder, resetOrder } = useTileOrder()

  // タイマーや非同期処理から「今の値」を読むための写し
  const weatherRef = useRef(weatherData)
  const locationsRef = useRef(locations)
  /** 最初の読み込みを始めた地点 (地点一覧が変わっても二重に取りに行かない) */
  const startedRef = useRef(new Set<string>())
  useEffect(() => {
    weatherRef.current = weatherData
    locationsRef.current = locations
  }, [weatherData, locations])

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 8 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 5 } })
  )

  const toggleSection = useCallback((key: string) => {
    setExpandedSections(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])

  const locationIds = useMemo(() => locations.map(l => l.id), [locations])

  // BottomNav ジャンプ前: 対象が折りたたみセクションなら展開しておく
  const ensureExpanded = useCallback((tile: TileId, locId: string) => {
    const key = sectionKey(tile, locId)
    if (!key) return
    setExpandedSections(prev => {
      if (prev.has(key)) return prev
      const next = new Set(prev)
      next.add(key)
      return next
    })
  }, [])

  const storeData = useCallback((id: string, data: LocationWeather) => {
    weatherRef.current = new Map(weatherRef.current).set(id, data)
    setWeatherData(weatherRef.current)
  }, [])

  const fetchData = useCallback(async (location: Location, force = false) => {
    setLoading(prev => new Set(prev).add(location.id))
    setErrors(prev => {
      if (!prev.has(location.id)) return prev
      const next = new Map(prev)
      next.delete(location.id)
      return next
    })

    try {
      const data = await fetchWeatherForLocation(location, {
        previous: weatherRef.current.get(location.id) ?? null,
        force,
      })
      storeData(location.id, data)

      // 補正値 (モデルの偏り・重み) が古ければ裏で計算し直し、終わったら合成し直す。
      // 初回は実測7日ぶんの取得があるので、表示を待たせないよう後回しにしている
      refreshCalibration(location)
        .then(async changed => {
          if (!changed) return
          // 待っている間に新しい取得結果へ置き換わっていたら、そちらを優先する
          if (weatherRef.current.get(location.id) !== data) return
          const rebuilt = await rebuildFromStore(data)
          if (weatherRef.current.get(location.id) === data) storeData(location.id, rebuilt)
        })
        .catch(() => {
          // 補正は補助機能。失敗しても今の表示を続ける
        })

      // Check headache notification (開いている間の通知。閉じている間は sw.ts が担当)
      // コンセンサス予報 + 日記個人化を適用した共通計算を使う
      try {
        const risk = await computeRiskForData(data)
        await maybeNotify(risk.level, risk.label, risk.summary)
      } catch {
        // 通知は補助機能。失敗しても、取れた天気の表示はそのまま続ける
      }
    } catch (err) {
      setErrors(prev =>
        new Map(prev).set(
          location.id,
          err instanceof Error ? err.message : 'データ取得に失敗しました'
        )
      )
    } finally {
      setLoading(prev => {
        const next = new Set(prev)
        next.delete(location.id)
        return next
      })
      setRestored(prev => {
        if (!prev.has(location.id)) return prev
        const next = new Set(prev)
        next.delete(location.id)
        return next
      })
    }
  }, [storeData])

  /** 取得から10分以上たった地点だけ取り直す */
  const refreshStale = useCallback(() => {
    for (const loc of locationsRef.current) {
      const existing = weatherRef.current.get(loc.id)
      if (!existing || Date.now() - existing.fetchedAt > AUTO_REFRESH_MS) {
        fetchData(loc)
      }
    }
  }, [fetchData])

  // 初回: 前回保存したデータがあればすぐ表示し、そのうえで取り直す
  useEffect(() => {
    // 削除された地点は、同じ id で登録し直されたらもう一度読み込めるようにしておく
    const ids = new Set(locations.map(l => l.id))
    for (const id of startedRef.current) {
      if (!ids.has(id)) startedRef.current.delete(id)
    }

    for (const loc of locations) {
      if (startedRef.current.has(loc.id)) continue
      startedRef.current.add(loc.id)
      // 途中で地点一覧が変わっても、始めた読み込みは最後までやる
      // (ここで打ち切ると、その地点は次の自動更新まで何も表示されなくなる)
      loadWeatherSnapshot(loc.id)
        .catch(() => null)
        .then(snapshot => {
          // 読んでいる間に地点が削除されていたら何もしない
          if (!locationsRef.current.some(l => l.id === loc.id)) return
          // 読んでいる間に取得が終わっていたら、古いデータで上書きしない
          if (snapshot && !weatherRef.current.has(loc.id)) {
            storeData(loc.id, snapshot)
            setRestored(prev => new Set(prev).add(loc.id))
          }
          fetchData(loc)
        })
    }
  }, [locations, fetchData, storeData])

  // 自動更新
  useEffect(() => {
    if (locations.length === 0) return

    const schedule = () => setNextRefreshAt(Date.now() + AUTO_REFRESH_MS)
    schedule()
    const timer = setInterval(() => {
      schedule()
      // 裏に回っている間は取りに行かない (戻ったときに古ければ取り直す)
      if (!document.hidden) refreshStale()
    }, AUTO_REFRESH_MS)

    const handleVisibility = () => {
      if (!document.hidden) refreshStale()
    }
    document.addEventListener('visibilitychange', handleVisibility)

    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [locations.length, refreshStale])

  function handleDragEnd(event: DragEndEvent) {
    setDragging(false)
    const { active, over } = event
    if (!over || active.id === over.id) return
    const oldIndex = order.indexOf(active.id as TileId)
    const newIndex = order.indexOf(over.id as TileId)
    if (oldIndex !== -1 && newIndex !== -1) {
      reorder(oldIndex, newIndex)
    }
  }

  if (locations.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-24 text-ink-muted">
        <WeatherIcon code={2} size={72} className="text-ink-subtle mb-4" />
        <p className="font-display text-lg font-semibold text-ink mb-2">地点が登録されていません</p>
        <p className="text-sm">右上の「+ 地点追加」から観測地点を追加してください</p>
      </div>
    )
  }

  return (
    <div className="space-y-10">
      {/* Toolbar */}
      <div className="flex items-center justify-between">
        <RefreshCountdown nextAt={nextRefreshAt} />
        <div className="flex items-center gap-2">
          {editMode && (
            <button
              onClick={resetOrder}
              className="text-xs px-3 py-1.5 rounded-md text-ink-muted hover:bg-surface-sunk transition-colors duration-200 ease-out"
            >
              初期順に戻す
            </button>
          )}
          <button
            onClick={() => setEditMode(v => !v)}
            className={`text-xs px-3 py-1.5 rounded-md transition-colors duration-200 ease-out ${
              editMode
                ? 'bg-accent text-accent-ink font-semibold'
                : 'bg-surface text-ink-muted hover:bg-surface-sunk border border-line'
            }`}
          >
            {editMode ? '完了' : '並び替え'}
          </button>
        </div>
      </div>

      {locations.map(loc => {
        const data = weatherData.get(loc.id)
        const isLoading = loading.has(loc.id)
        const error = errors.get(loc.id)
        const isRestored = restored.has(loc.id)

        return (
          <section key={loc.id}>
            {/* Location header */}
            <div className="flex items-center justify-between mb-4">
              <h2 className="font-display text-2xl font-bold tracking-tight text-ink">{loc.name}</h2>
              <div className="flex items-center gap-2">
                {data && (
                  <span className="nums text-xs text-ink-subtle">
                    {new Date(data.fetchedAt).toLocaleTimeString('ja-JP', {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                    {isRestored ? ' 時点' : ' 更新'}
                  </span>
                )}
                <button
                  onClick={() => fetchData(loc, true)}
                  disabled={isLoading}
                  aria-label={`${loc.name} を更新`}
                  className="text-xs px-3 py-1 rounded-md bg-surface border border-line text-ink-muted hover:bg-surface-sunk disabled:opacity-50 transition-colors duration-200 ease-out"
                >
                  {isLoading ? '更新中...' : '\u21BB'}
                </button>
                <button
                  onClick={() => onRemoveLocation(loc.id)}
                  aria-label={`${loc.name} を削除`}
                  className="text-xs px-2 py-1 rounded-md text-danger hover:bg-danger-soft transition-colors duration-200 ease-out"
                >
                  {'\u2715'}
                </button>
              </div>
            </div>

            {isLoading && !data && (
              <div className="flex items-center justify-center py-12">
                <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-accent" />
                <span className="ml-3 text-ink-muted">データ取得中...</span>
              </div>
            )}

            {error && (
              <div className="rounded-lg bg-danger-soft p-4 text-danger text-sm">
                {error}
              </div>
            )}

            {data && isRestored && !data.stale && (
              <div className="rounded-lg bg-surface p-2.5 mb-3 border border-line text-xs text-ink-muted">
                前回のデータを表示しています。最新のデータを取得中…
              </div>
            )}

            {data?.stale && (
              <div className="rounded-lg bg-caution-soft p-3 mb-3 text-sm text-ink flex items-start gap-2">
                <span className="font-semibold shrink-0">オフライン表示:</span>
                <span className="text-ink-muted">
                  天気APIに接続できないため、
                  {new Date(data.fetchedAt).toLocaleString('ja-JP', {
                    month: 'numeric',
                    day: 'numeric',
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                  時点の最終取得データを表示しています。
                </span>
              </div>
            )}

            {data && !data.stale && !isRestored && data.sources && hasDegradedSource(data.sources) && (
              <div className="rounded-lg bg-surface p-2.5 mb-3 border border-line text-xs text-ink-muted">
                一部のデータソースが応答していません:{' '}
                {describeDegradedSources(data.sources)}
                。取得できた範囲で表示しています。
              </div>
            )}

            {data && (
              <DndContext
                sensors={sensors}
                collisionDetection={closestCenter}
                onDragStart={() => setDragging(true)}
                onDragCancel={() => setDragging(false)}
                onDragEnd={handleDragEnd}
              >
                <SortableContext items={order} strategy={verticalListSortingStrategy}>
                  <div className="space-y-3">
                    {order.map(tileId => {
                      const key = sectionKey(tileId, loc.id)
                      return (
                        <SortableTile key={tileId} id={tileId} locId={loc.id} editMode={editMode}>
                          <TileContent
                            tileId={tileId}
                            data={data}
                            sectionKey={key}
                            isOpen={key != null && expandedSections.has(key)}
                            toggleSection={toggleSection}
                          />
                        </SortableTile>
                      )
                    })}
                  </div>
                </SortableContext>
              </DndContext>
            )}
          </section>
        )
      })}

      {/* モバイル用 下部セクションナビ */}
      <BottomNav
        order={order}
        locationIds={locationIds}
        suspendTracking={dragging}
        onBeforeJump={ensureExpanded}
      />
    </div>
  )
}

/* ── Sortable tile wrapper ── */

function SortableTile({
  id,
  locId,
  editMode,
  children,
}: {
  id: TileId
  locId: string
  editMode: boolean
  children: React.ReactNode
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id, disabled: !editMode })

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    // 下部ナビ (z-40) より下、静的な兄弟タイルより上
    zIndex: isDragging ? 30 : undefined,
    opacity: isDragging ? 0.85 : undefined,
  }

  return (
    <div
      ref={setNodeRef}
      style={style}
      id={`tile-${locId}-${id}`}
      data-tile-anchor
      data-tile={id}
      data-loc={locId}
      className="scroll-mt-[calc(4rem+env(safe-area-inset-top))]"
    >
      {editMode && (
        <div
          ref={setActivatorNodeRef}
          {...attributes}
          {...listeners}
          className="flex items-center gap-2 px-3 py-1.5 mb-1 rounded-t-md bg-accent-soft text-accent-strong text-xs cursor-grab active:cursor-grabbing select-none touch-none"
        >
          <span className="text-base leading-none" aria-hidden>{'\u2807'}</span>
          <span>{TILE_LABELS[id]}</span>
        </div>
      )}
      <div className={editMode ? 'ring-2 ring-accent/50 rounded-lg' : ''}>
        {children}
      </div>
    </div>
  )
}

/* ── Tile content router ── */

interface TileContentProps {
  tileId: TileId
  data: LocationWeather
  /** 折りたたみセクションのキー (折りたたまないタイルは null) */
  sectionKey: string | null
  isOpen: boolean
  toggleSection: (key: string) => void
}

/**
 * タイルの中身。props が変わらない限り描き直さない
 * (他の地点の読み込み状態や、別タイルの開閉で全タイルが描き直されるのを防ぐ)。
 */
const TileContent = memo(function TileContent({
  tileId,
  data,
  sectionKey,
  isOpen,
  toggleSection,
}: TileContentProps) {
  const onToggle = useCallback(() => {
    if (sectionKey) toggleSection(sectionKey)
  }, [sectionKey, toggleSection])

  switch (tileId) {
    case 'weather':
      return <WeatherCard amedas={data.amedas} models={data.models} consensus={data.consensus} />
    case 'rain':
      return (
        <RainNowcast
          latitude={data.location.latitude}
          longitude={data.location.longitude}
          refreshKey={data.fetchedAt}
        />
      )
    case 'headache':
      return <HeadacheRiskPanel data={data} />
    case 'umbrella':
      return <UmbrellaTimeline data={data} />
    case 'hourly':
      return <HourlySummary models={data.models} consensus={data.consensus} now={data.fetchedAt} />
    case 'forecast':
      return <ForecastTable daily={data.daily} />
    case 'pressure':
      return (
        <CollapsibleSection title={'気圧トレンド・アンサンブル'} isOpen={isOpen} onToggle={onToggle}>
          <PressureChart models={data.models} consensus={data.consensus} ensemble={data.ensemble} amedas={data.amedas} />
        </CollapsibleSection>
      )
    case 'airquality':
      return (
        <CollapsibleSection title={'UV・大気質 (PM2.5/AQI)'} isOpen={isOpen} onToggle={onToggle}>
          <AirQualityCard data={data.airQuality} />
        </CollapsibleSection>
      )
    case 'models':
      return (
        <CollapsibleSection title={'マルチモデル比較'} isOpen={isOpen} onToggle={onToggle}>
          <ModelComparison
            models={data.models}
            consensus={data.consensus}
            calibration={data.calibration}
            now={data.fetchedAt}
          />
        </CollapsibleSection>
      )
    case 'diary':
      return (
        <CollapsibleSection title={'頭痛日記'} isOpen={isOpen} onToggle={onToggle}>
          <HeadacheDiary />
        </CollapsibleSection>
      )
  }
})

/* ── Collapsible section ── */

function CollapsibleSection({
  title,
  isOpen,
  onToggle,
  children,
}: {
  title: string
  isOpen: boolean
  onToggle: () => void
  children: React.ReactNode
}) {
  return (
    <div className="rounded-lg bg-surface shadow-md overflow-hidden">
      <button
        onClick={onToggle}
        aria-expanded={isOpen}
        className="w-full flex items-center justify-between px-4 py-3 text-sm font-medium text-ink-muted hover:bg-surface-sunk transition-colors duration-200 ease-out"
      >
        <span>{title}</span>
        <span className={`transition-transform duration-200 ease-out text-ink-subtle ${isOpen ? 'rotate-180' : ''}`} aria-hidden>{'\u25BC'}</span>
      </button>
      {isOpen && <div className="px-0">{children}</div>}
    </div>
  )
}

/* ── Availability helpers ── */

function hasDegradedSource(sources: NonNullable<LocationWeather['sources']>): boolean {
  return (
    sources.forecast !== 'ok' ||
    sources.ensemble !== 'ok' ||
    sources.airQuality !== 'ok' ||
    sources.amedas !== 'ok'
  )
}

function describeDegradedSources(
  sources: NonNullable<LocationWeather['sources']>
): string {
  const parts: string[] = []
  if (sources.forecast === 'partial') parts.push('予報 (一部モデルのみ)')
  if (sources.ensemble === 'error') parts.push('アンサンブル')
  if (sources.airQuality === 'error') parts.push('大気質')
  if (sources.amedas === 'error') parts.push('AMeDAS実測')
  return parts.join('・')
}
