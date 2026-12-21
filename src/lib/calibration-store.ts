import { openDB, type IDBPDatabase } from 'idb'
import type { Calibration } from './calibration'
import { mergeHistories, type ObsHistory } from './obs-history'
import type { Sites } from './stations'

/**
 * IndexedDB: 予報の補正に使う派生データ (ページ / Service Worker 共用)
 * - obs  : 観測所ごとの実測の履歴
 * - cal  : 観測所ごとの補正値 (偏り・重み)
 * - sites: 地点ごとに選んだ観測所
 *
 * どれも消えても取り直せるデータ。読み書きの失敗は本体を止めない。
 *
 * ⚠️ DB_NAME (`tenki-calibration`) を変更しない。schema 変更時は upgrade() で移行。
 * 旧 `tenki-accuracy` (予報ログ方式) は使わなくなったので削除する。DB のバージョンを
 * 上げる方式にしなかったのは、古いタブや Service Worker が旧 DB を開いたままだと
 * 新しい側の open が待たされ、天気の表示まで止まるため。
 */
const DB_NAME = 'tenki-calibration'
const DB_VERSION = 1
const LEGACY_DB_NAME = 'tenki-accuracy'

export interface StoredCalibration {
  stationId: string
  calibration: Calibration
}

export interface StoredSites {
  locationId: string
  sites: Sites
  resolvedAt: number
}

interface CalibrationDB {
  obs: { key: string; value: ObsHistory }
  cal: { key: string; value: StoredCalibration }
  sites: { key: string; value: StoredSites }
}

let dbPromise: Promise<IDBPDatabase<CalibrationDB>> | null = null

function getDB(): Promise<IDBPDatabase<CalibrationDB>> {
  if (!dbPromise) {
    dbPromise = openDB<CalibrationDB>(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('obs')) db.createObjectStore('obs', { keyPath: 'stationId' })
        if (!db.objectStoreNames.contains('cal')) db.createObjectStore('cal', { keyPath: 'stationId' })
        if (!db.objectStoreNames.contains('sites')) {
          db.createObjectStore('sites', { keyPath: 'locationId' })
        }
      },
    })
    dropLegacyDatabase()
  }
  return dbPromise
}

/** 旧方式の DB を消す。開いている接続があれば、閉じられた後に消える */
function dropLegacyDatabase(): void {
  try {
    indexedDB.deleteDatabase(LEGACY_DB_NAME)
  } catch {
    // 消せなくても害は無い (使われないだけ)
  }
}

async function read<T>(run: (db: IDBPDatabase<CalibrationDB>) => Promise<T | undefined>): Promise<T | null> {
  try {
    return (await run(await getDB())) ?? null
  } catch {
    return null
  }
}

async function write(run: (db: IDBPDatabase<CalibrationDB>) => Promise<unknown>): Promise<void> {
  try {
    await run(await getDB())
  } catch {
    // 保存できなくても次回取り直すだけ
  }
}

export function loadObsHistory(stationId: string): Promise<ObsHistory | null> {
  return read((db) => db.get('obs', stationId))
}

/**
 * 実測の履歴を保存する。保存済みのものがあれば、1つのトランザクションの中で
 * 読んでまとめてから書く (同時に走った別の更新の取得ぶんを消さない)。
 */
export function saveObsHistory(history: ObsHistory): Promise<void> {
  return write(async (db) => {
    const tx = db.transaction('obs', 'readwrite')
    const existing = await tx.store.get(history.stationId)
    await tx.store.put(existing ? mergeHistories(existing, history) : history)
    await tx.done
  })
}

export function loadCalibration(stationId: string): Promise<StoredCalibration | null> {
  return read((db) => db.get('cal', stationId))
}

export function saveCalibration(stationId: string, calibration: Calibration): Promise<void> {
  return write((db) => db.put('cal', { stationId, calibration }))
}

export function loadSites(locationId: string): Promise<StoredSites | null> {
  return read((db) => db.get('sites', locationId))
}

export function saveSites(locationId: string, sites: Sites, resolvedAt: number): Promise<void> {
  return write((db) => db.put('sites', { locationId, sites, resolvedAt }))
}

export function removeSites(locationId: string): Promise<void> {
  return write((db) => db.delete('sites', locationId))
}
