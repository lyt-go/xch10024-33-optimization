// 现场观察 → 日志复核回执 → 定位记录核定 的本地工作流。
//
// 存储约定（与移动工作台 /desk 同源、同浏览器 origin 共享）：
// - 现场确认日志：IndexedDB `field-notebook-v1` / `observations`（由 public/desk 写入）。
// - 复核案、读数版本、回执、核定记录、纠正记录：localStorage `field-notebook:field-workflow-v1`。
// - 同步到共享工作台的 review / location 模块行：`field-notebook:entries`（既有数据层）。
//
// 所有跨草稿/跨观察的处理都以「原观察编号」（desk 记录的 keyPath id）为归属键，
// 北坡等已核对完的记录不会被南坡流程串改。

import { listRows, saveRows } from './local-store'
import type { EntryRow } from './types'

export const FIELD_WORKFLOW_KEY = 'field-notebook:field-workflow-v1'
export const DESK_DB_NAME = 'field-notebook-v1'
export const DESK_DB_VERSION = 1
export const DESK_OBSERVATIONS_STORE = 'observations'

/** 精确位置确认的误差门槛（米）：实际采纳依据有效且误差 <= 25 才允许精确确认。 */
export const PRECISE_ACCURACY_LIMIT_METERS = 25

export type DeskPoint = {
  lat: number
  lon: number
  accuracy?: number | null
  precision?: number | string | null
  accuracyMeters?: number | string | null
  at?: string | null
}

export type DeskObservation = {
  id: string | number
  site?: string
  note?: string
  point?: DeskPoint | null
  created?: string
  code?: string
  reviewHandoff?: { state?: string; at?: string } | null
  [key: string]: unknown
}

/** 同一次采样的一个定位读数版本（初测 32 米 / 设备补齐误差后的更正 18 米）。 */
export type LocationReading = {
  version: string
  revisionLabel: string
  lat: number
  lon: number
  accuracy: number
  receivedAt: string
  source: string
  note?: string
  /** 依据是否仍有效（未被撤回/作废）。 */
  valid: boolean
}

export type ReviewReceipt = {
  receiptId: string
  /** 原观察编号 = 现场日志在 IndexedDB 的 keyPath id。 */
  observationId: string
  observationCode: string
  site: string
  reviewer: string
  note: string
  /** 同一复核案的第几次提交（回执版本）。 */
  revision: number
  adoptedVersion: string
  adoptedReading: LocationReading
  /** 提交时该采样可见的全部读数版本（含未采纳的旧依据）。 */
  readings: LocationReading[]
  submittedAt: string
  status: '已确认'
}

export type ReviewCase = {
  observationId: string
  observationCode: string
  site: string
  reviewer: string
  note: string
  adoptedVersion: string | null
  status: '草稿' | '已确认'
  revision: number
  receipts: ReviewReceipt[]
  /** 每个复核案只允许据此纠正一次应用错误的定位。 */
  correctionUsed: boolean
  createdAt: string
  updatedAt: string
}

export type LocationCheck = {
  checkId: string
  observationId: string
  receiptId: string
  revision: number
  kind: 'rough' | 'precise'
  adoptedVersion: string
  accuracy: number
  lat: number
  lon: number
  createdAt: string
  resultLabel: string
}

export type LocationCorrection = {
  correctionId: string
  observationId: string
  receiptId: string
  reviewer: string
  from: { lat: number; lon: number; accuracy: number | null } | null
  to: LocationReading
  at: string
}

export type WorkflowState = {
  readings: Record<string, LocationReading[]>
  cases: Record<string, ReviewCase>
  checks: LocationCheck[]
  corrections: LocationCorrection[]
}

export function emptyWorkflowState(): WorkflowState {
  return { readings: {}, cases: {}, checks: [], corrections: [] }
}

export function loadWorkflowState(): WorkflowState {
  if (typeof window === 'undefined' || !window.localStorage) return emptyWorkflowState()
  const raw = window.localStorage.getItem(FIELD_WORKFLOW_KEY)
  if (!raw) return emptyWorkflowState()
  try {
    const parsed = JSON.parse(raw) as Partial<WorkflowState>
    return {
      readings: parsed.readings && typeof parsed.readings === 'object' ? parsed.readings : {},
      cases: parsed.cases && typeof parsed.cases === 'object' ? parsed.cases : {},
      checks: Array.isArray(parsed.checks) ? parsed.checks : [],
      corrections: Array.isArray(parsed.corrections) ? parsed.corrections : [],
    }
  } catch {
    return emptyWorkflowState()
  }
}

export function saveWorkflowState(state: WorkflowState): void {
  if (typeof window === 'undefined' || !window.localStorage) return
  window.localStorage.setItem(FIELD_WORKFLOW_KEY, JSON.stringify(state))
  window.dispatchEvent(new CustomEvent('field-workflow:changed'))
}

function uid(prefix: string): string {
  const rand =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(16).slice(2, 10)
  return `${prefix}-${Date.now().toString(36)}-${rand}`
}

export function observationIdOf(obs: DeskObservation): string {
  return String(obs.id)
}

export function observationCodeOf(obs: DeskObservation): string {
  const direct = obs.code ?? obs['记录编号'] ?? obs['编号']
  return direct !== undefined && direct !== null && String(direct).trim() !== ''
    ? String(direct)
    : observationIdOf(obs)
}

/** 读取移动工作台写入的 IndexedDB 确认日志（与 /desk 同一库与 store）。 */
export function listDeskObservations(): Promise<DeskObservation[]> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      resolve([])
      return
    }
    const open = indexedDB.open(DESK_DB_NAME, DESK_DB_VERSION)
    open.onupgradeneeded = () => {
      const db = open.result
      if (!db.objectStoreNames.contains(DESK_OBSERVATIONS_STORE)) {
        db.createObjectStore(DESK_OBSERVATIONS_STORE, { keyPath: 'id' })
      }
    }
    open.onsuccess = () => {
      const db = open.result
      try {
        const request = db
          .transaction(DESK_OBSERVATIONS_STORE, 'readonly')
          .objectStore(DESK_OBSERVATIONS_STORE)
          .getAll()
        request.onsuccess = () => {
          const rows = Array.isArray(request.result) ? (request.result as DeskObservation[]) : []
          resolve(
            [...rows].sort((a, b) =>
              String(b.created ?? '').localeCompare(String(a.created ?? '')),
            ),
          )
        }
        request.onerror = () => reject(request.error || new Error('本机现场日志读取失败'))
      } catch (error) {
        reject(error instanceof Error ? error : new Error('本机现场日志读取失败'))
      }
    }
    open.onerror = () => reject(open.error || new Error('本机现场数据库打开失败'))
  })
}

/** 与 desk-model.isConfirmedRecord 同规则：旧记录无标记按已确认处理。 */
export function isConfirmedObservation(obs: DeskObservation): boolean {
  if (obs.confirmed === false) return false
  if (typeof obs.status === 'string' && ['草稿', '未确认', '待保存', 'draft', 'pending'].includes(obs.status)) {
    return false
  }
  return true
}

/**
 * 确保某观察有读数版本台账：首次打开复核时，用现场日志自带坐标播种 v1（初测读数）。
 * 已存在台账（含外部预置/更正）时原样保留，绝不覆盖。
 */
export function ensureReadings(state: WorkflowState, obs: DeskObservation): LocationReading[] {
  const id = observationIdOf(obs)
  const existing = state.readings[id]
  if (existing && existing.length > 0) return existing
  const point = obs.point
  const rawAccuracy = point?.accuracy ?? point?.precision ?? point?.accuracyMeters
  const accuracy = Number.isFinite(Number(rawAccuracy)) ? Number(rawAccuracy) : 0
  const reading: LocationReading = {
    version: 'v1',
    revisionLabel: '初测读数',
    lat: Number(point?.lat ?? 0),
    lon: Number(point?.lon ?? 0),
    accuracy,
    receivedAt: typeof obs.created === 'string' ? obs.created : new Date().toISOString(),
    source: '现场定位',
    note: '现场观察保存时的定位结果',
    valid: true,
  }
  state.readings[id] = [reading]
  return state.readings[id]
}

/**
 * 登记同一次采样的精度更正（设备补齐误差估计）。
 * 坐标默认沿用最近一个版本；只更新误差，产生新的读数版本，旧版本保留。
 */
export function addPrecisionCorrection(
  state: WorkflowState,
  obs: DeskObservation,
  input: { accuracy: number; lat?: number; lon?: number; note?: string; receivedAt?: string },
): LocationReading {
  const id = observationIdOf(obs)
  const readings = ensureReadings(state, obs)
  const latest = readings[readings.length - 1]
  const accuracy = Number(input.accuracy)
  if (!Number.isFinite(accuracy) || accuracy < 0) {
    throw new Error('更正误差必须是不小于 0 的米数')
  }
  const next: LocationReading = {
    version: `v${readings.length + 1}`,
    revisionLabel: '精度更正',
    lat: Number.isFinite(Number(input.lat)) ? Number(input.lat) : latest.lat,
    lon: Number.isFinite(Number(input.lon)) ? Number(input.lon) : latest.lon,
    accuracy,
    receivedAt: input.receivedAt ?? new Date().toISOString(),
    source: '定位设备误差补齐',
    note: input.note ?? '定位设备补齐误差估计后的更正读数',
    valid: true,
  }
  readings.push(next)
  return next
}

/** 精确确认门槛判定：依据仍有效且误差不超过 25 米。 */
export function preciseGate(receipt: ReviewReceipt): { ok: boolean; reason: string } {
  const reading = receipt.adoptedReading
  if (reading.valid === false) {
    return { ok: false, reason: '回执采用的读数依据已失效，不能办理精确位置确认' }
  }
  if (!Number.isFinite(reading.accuracy) || reading.accuracy > PRECISE_ACCURACY_LIMIT_METERS) {
    return {
      ok: false,
      reason: `回执采用${reading.revisionLabel}（版本 ${reading.version}），误差 ${Math.round(
        reading.accuracy,
      )} 米，超过 ${PRECISE_ACCURACY_LIMIT_METERS} 米门槛，只能办理大致位置核对；请回原日志复核采用符合门槛的读数`,
    }
  }
  return {
    ok: true,
    reason: `回执采用${reading.revisionLabel}（版本 ${reading.version}），误差 ${Math.round(
      reading.accuracy,
    )} 米且依据有效，可办理精确位置确认`,
  }
}

export function latestReceipt(caseItem: ReviewCase | undefined): ReviewReceipt | undefined {
  if (!caseItem || caseItem.receipts.length === 0) return undefined
  return caseItem.receipts[caseItem.receipts.length - 1]
}

/** 提交复核：生成留下「实际采用读数 + 误差 + 原观察编号」的回执。 */
export function submitReview(
  state: WorkflowState,
  obs: DeskObservation,
  input: { reviewer: string; note: string; adoptedVersion: string },
): ReviewReceipt {
  const id = observationIdOf(obs)
  const code = observationCodeOf(obs)
  const readings = ensureReadings(state, obs)
  const adopted = readings.find((r) => r.version === input.adoptedVersion) ?? readings[0]
  if (!adopted) throw new Error('没有可采用的定位读数')
  const reviewer = input.reviewer.trim() || '复核员'
  const previous = state.cases[id]
  const revision = (previous?.revision ?? 0) + 1
  const now = new Date().toISOString()
  const receipt: ReviewReceipt = {
    receiptId: uid('RCP'),
    observationId: id,
    observationCode: code,
    site: String(obs.site ?? code),
    reviewer,
    note: input.note.trim(),
    revision,
    adoptedVersion: adopted.version,
    adoptedReading: JSON.parse(JSON.stringify(adopted)) as LocationReading,
    readings: JSON.parse(JSON.stringify(readings)) as LocationReading[],
    submittedAt: now,
    status: '已确认',
  }
  const caseItem: ReviewCase = previous
    ? {
        ...previous,
        observationCode: code,
        site: String(obs.site ?? code),
        reviewer,
        note: input.note.trim(),
        adoptedVersion: adopted.version,
        status: '已确认',
        revision,
        receipts: [...previous.receipts, receipt],
        updatedAt: now,
      }
    : {
        observationId: id,
        observationCode: code,
        site: String(obs.site ?? code),
        reviewer,
        note: input.note.trim(),
        adoptedVersion: adopted.version,
        status: '已确认',
        revision,
        receipts: [receipt],
        correctionUsed: false,
        createdAt: now,
        updatedAt: now,
      }
  state.cases[id] = caseItem
  return receipt
}

/** 定位记录凭回执办理核定；precise 受 25 米门槛与依据有效性约束。 */
export function recordLocationCheck(
  state: WorkflowState,
  receipt: ReviewReceipt,
  kind: 'rough' | 'precise',
): LocationCheck {
  if (kind === 'precise') {
    const gate = preciseGate(receipt)
    if (!gate.ok) throw new Error(gate.reason)
  }
  const check: LocationCheck = {
    checkId: uid('CHK'),
    observationId: receipt.observationId,
    receiptId: receipt.receiptId,
    revision: receipt.revision,
    kind,
    adoptedVersion: receipt.adoptedVersion,
    accuracy: receipt.adoptedReading.accuracy,
    lat: receipt.adoptedReading.lat,
    lon: receipt.adoptedReading.lon,
    createdAt: new Date().toISOString(),
    resultLabel: kind === 'precise' ? '精确位置确认' : '大致位置核对',
  }
  state.checks.push(check)
  return check
}

/**
 * 复核员凭回执纠正一次「确实应用错的定位」。
 * 每个观察的复核案只允许一次；严格按 observationId 归属，绝不触碰其他观察
 * （例如北坡已经核对完的记录）。
 */
export function correctAppliedLocation(
  state: WorkflowState,
  obs: DeskObservation,
  receipt: ReviewReceipt,
  reviewer: string,
): LocationCorrection {
  const id = observationIdOf(obs)
  const caseItem = state.cases[id]
  if (!caseItem) throw new Error('该观察还没有已提交的复核回执，不能据此纠正定位')
  if (caseItem.correctionUsed) {
    throw new Error('这份复核已经纠正过一次定位，不能再次纠正')
  }
  const current = obs.point
  const correction: LocationCorrection = {
    correctionId: uid('COR'),
    observationId: id,
    receiptId: receipt.receiptId,
    reviewer: reviewer.trim() || caseItem.reviewer || '复核员',
    from: current
      ? {
          lat: Number(current.lat),
          lon: Number(current.lon),
          accuracy: Number.isFinite(Number(current.accuracy)) ? Number(current.accuracy) : null,
        }
      : null,
    to: JSON.parse(JSON.stringify(receipt.adoptedReading)) as LocationReading,
    at: new Date().toISOString(),
  }
  state.corrections.push(correction)
  caseItem.correctionUsed = true
  caseItem.updatedAt = correction.at
  return correction
}

// ---- 与共享工作台 review / location 模块行的同步（只按原编号归属 upsert） ----

function nextEntryId(rows: EntryRow[]): number {
  return Math.max(0, ...rows.map((row) => Number(row.id) || 0)) + 1
}

function findLinkedReviewRow(rows: EntryRow[], receipt: ReviewReceipt): EntryRow | undefined {
  return (
    rows.find((row) => String(row.fieldObservationId ?? '') === receipt.observationId) ??
    rows.find(
      (row) =>
        String(row['记录编号'] ?? '') === receipt.observationCode ||
        String(row['记录编号'] ?? '') === receipt.observationId,
    )
  )
}

/** 把复核回执同步成「日志复核」模块里的一条已确认记录（按原编号匹配，不串改其他行）。 */
export function syncReviewEntry(receipt: ReviewReceipt): EntryRow {
  const rows = listRows('review')
  const existing = findLinkedReviewRow(rows, receipt)
  const adopted = receipt.adoptedReading
  const base: EntryRow = {
    id: existing?.id ?? nextEntryId(rows),
    status: '已确认',
    pending: false,
    abnormal: false,
    记录编号: receipt.observationCode,
    复核人员: receipt.reviewer,
    修订说明: `采用${adopted.revisionLabel}（版本 ${receipt.adoptedVersion}），实际误差 ${Math.round(
      adopted.accuracy,
    )} 米；回执 ${receipt.receiptId}（第 ${receipt.revision} 版）`,
    登记编号: receipt.receiptId,
    负责人: receipt.reviewer,
    生效版本: receipt.adoptedVersion,
    附注: `原观察编号 ${receipt.observationId}；坐标 ${adopted.lat.toFixed(5)},${adopted.lon.toFixed(5)}；${
      receipt.note || '日志复核完成'
    }`,
    fieldObservationId: receipt.observationId,
    receiptId: receipt.receiptId,
    receiptRevision: receipt.revision,
    adoptedVersion: receipt.adoptedVersion,
    accuracyMeters: Math.round(adopted.accuracy),
  }
  const next = existing ? rows.map((row) => (Number(row.id) === Number(existing.id) ? { ...row, ...base } : row)) : [...rows, base]
  saveRows('review', next)
  return base
}

function findLinkedLocationRow(rows: EntryRow[], obs: DeskObservation): EntryRow | undefined {
  const id = observationIdOf(obs)
  const code = observationCodeOf(obs)
  const site = String(obs.site ?? '')
  return (
    rows.find((row) => String(row.fieldObservationId ?? '') === id) ??
    rows.find((row) => {
      const ref = String(row['登记编号'] ?? '')
      return ref === id || ref === code
    }) ??
    rows.find((row) => site !== '' && String(row['附注'] ?? '').includes(site)) ??
    rows.find((row) => String(row['附注'] ?? '').includes(id))
  )
}

/** 把定位核定结果同步成「定位记录」模块行；rough=待确认，precise=已确认。 */
export function syncLocationEntry(
  obs: DeskObservation,
  receipt: ReviewReceipt,
  check: LocationCheck,
): EntryRow {
  const rows = listRows('location')
  const existing = findLinkedLocationRow(rows, obs)
  const reading = receipt.adoptedReading
  const at = new Date(check.createdAt)
  const base: EntryRow = {
    id: existing?.id ?? nextEntryId(rows),
    status: check.kind === 'precise' ? '已确认' : '待确认',
    pending: check.kind !== 'precise',
    abnormal: false,
    定位时刻: at.toISOString(),
    经纬坐标: `${reading.lat.toFixed(5)}, ${reading.lon.toFixed(5)}`,
    定位精度: `${Math.round(reading.accuracy)} 米`,
    登记编号: observationCodeOf(obs),
    负责人: receipt.reviewer,
    生效版本: receipt.adoptedVersion,
    附注: `凭回执 ${receipt.receiptId}（第 ${receipt.revision} 版）办理${check.resultLabel}；原观察编号 ${observationIdOf(obs)}`,
    fieldObservationId: observationIdOf(obs),
    receiptId: receipt.receiptId,
    adoptedVersion: receipt.adoptedVersion,
    accuracyMeters: Math.round(reading.accuracy),
    checkKind: check.kind,
  }
  const next = existing
    ? rows.map((row) => (Number(row.id) === Number(existing.id) ? { ...row, ...base } : row))
    : [...rows, base]
  saveRows('location', next)
  return base
}

/** 纠正一次应用错的定位：只更新与该原观察编号匹配的定位记录行。 */
export function syncLocationCorrection(obs: DeskObservation, correction: LocationCorrection): EntryRow | null {
  const rows = listRows('location')
  const existing = findLinkedLocationRow(rows, obs)
  if (!existing) return null
  const reading = correction.to
  const updated: EntryRow = {
    ...existing,
    status: '已确认',
    pending: false,
    经纬坐标: `${reading.lat.toFixed(5)}, ${reading.lon.toFixed(5)}`,
    定位精度: `${Math.round(reading.accuracy)} 米`,
    生效版本: reading.version,
    附注: `${String(existing['附注'] ?? '')}；凭纠正单 ${correction.correctionId} 纠正为版本 ${reading.version}（${Math.round(
      reading.accuracy,
    )} 米），纠正人 ${correction.reviewer}`,
    fieldObservationId: observationIdOf(obs),
    correctionId: correction.correctionId,
    correctionCount: (Number(existing.correctionCount) || 0) + 1,
  }
  saveRows(
    'location',
    rows.map((row) => (Number(row.id) === Number(existing.id) ? updated : row)),
  )
  return updated
}
