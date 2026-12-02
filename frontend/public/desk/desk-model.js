// 移动工作台的纯业务模型：草稿身份、定位请求归属、坐标格式化、导出筛选与排序。
// 不依赖 DOM / IndexedDB，方便在任意运行时复用与核对。

export const DRAFT_KEY = "field-notebook-draft";
export const DB_NAME = "field-notebook-v1";
export const DB_VERSION = 1;
export const OBSERVATIONS_STORE = "observations";

// 精确位置确认的误差门槛（米）：实际采纳依据的误差必须 <= 25。
export const PRECISE_ACCURACY_LIMIT_METERS = 25;

export function newDraftId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `draft-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

export function newRequestToken(draftId, sequence) {
  return `loc:${draftId}:${Date.now()}:${sequence}`;
}

/** 一份新草稿：id 是它在本机的唯一身份，定位请求一律绑定这个 id。 */
export function createDraft(now = new Date()) {
  return {
    id: newDraftId(),
    site: "",
    note: "",
    // 已采纳的坐标点；null 表示没有坐标（含仅手工填写点位名称的情况）。
    point: null,
    // 定位瞬态：state 只描述当前页面会话内的请求，重开后不会恢复“等待中”的锁。
    location: {
      state: "idle", // idle | locating | done | error | revoked
      token: null,
      epoch: 0,
      startedAt: null,
      error: null,
      revokedAt: null,
    },
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };
}

function normalizePoint(raw) {
  if (!raw || typeof raw !== "object") return null;
  const p = raw;
  const lat = Number(p.lat);
  const lon = Number(p.lon);
  if (Number.isFinite(lat) && Number.isFinite(lon)) {
    const accuracy = Number(p.accuracy);
    return {
      lat,
      lon,
      accuracy: Number.isFinite(accuracy) ? accuracy : null,
      at: typeof p.at === "string" ? p.at : null,
      source: typeof p.source === "string" ? p.source : "gps",
    };
  }
  // 升级前/外部写入的“手工点位但无坐标”：保留说明，绝不伪造坐标。
  if (p.manual === true || p.kind === "manual") {
    return { manual: true, label: String(p.label ?? p.name ?? p.site ?? "手工点位") };
  }
  return null;
}

/**
 * 恢复 localStorage 里的草稿。
 * 关键：上一会话在途的定位请求已经随页面销毁，这里把瞬态重置为 idle，
 * 只保留已经拿到的坐标；旧请求不可能占住重开后的定位入口。
 */
export function normalizeDraft(raw) {
  const base = createDraft();
  if (!raw || typeof raw !== "object") return base;
  const r = raw;
  const locationRaw =
    r.location && typeof r.location === "object" ? r.location : {};
  const restoredPoint = normalizePoint(r.point);
  return {
    id: typeof r.id === "string" && r.id ? r.id : base.id,
    site: typeof r.site === "string" ? r.site : "",
    note: typeof r.note === "string" ? r.note : "",
    point: restoredPoint,
    location: {
      // 重开后没有仍在等待的请求：有坐标即 done，否则 idle。
      state: restoredPoint && !("manual" in restoredPoint) ? "done" : "idle",
      token: null,
      epoch: Number.isFinite(Number(locationRaw.epoch)) ? Number(locationRaw.epoch) : 0,
      startedAt: null,
      error: typeof locationRaw.error === "string" ? locationRaw.error : null,
      revokedAt: typeof locationRaw.revokedAt === "string" ? locationRaw.revokedAt : null,
    },
    createdAt: typeof r.createdAt === "string" ? r.createdAt : base.createdAt,
    updatedAt: typeof r.updatedAt === "string" ? r.updatedAt : base.updatedAt,
  };
}

/** 与旧版完全一致的坐标展示格式。 */
export function formatCoordinates(point) {
  if (!point) return "尚未定位";
  if ("manual" in point) return `手工点位：${point.label}（无坐标）`;
  if (point.accuracy === null || !Number.isFinite(point.accuracy)) {
    return `${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}`;
  }
  return `${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}（±${Math.round(point.accuracy)} 米）`;
}

/** 定位结果是否允许写回：请求必须仍属于当前草稿，且是该草稿当前纪元的最新请求。 */
export function isLocationResultCurrent(draft, request) {
  return (
    draft.id === request.draftId &&
    draft.location.token === request.token &&
    draft.location.epoch === request.epoch
  );
}

/**
 * 已确认本机观察的判定。
 * IndexedDB 的 observations 库存的都是“保存到本机”的确认日志；
 * 升级前写入的旧记录没有任何标记，按已确认处理（向后兼容）。
 * 显式标记为未确认/草稿的记录不进入导出。
 */
export function isConfirmedRecord(row) {
  if (!row || typeof row !== "object") return false;
  const r = row;
  if (r.confirmed === false) return false;
  if (
    typeof r.status === "string" &&
    ["草稿", "未确认", "待保存", "draft", "pending"].includes(r.status)
  ) {
    return false;
  }
  return true;
}

/** 原有排序：created 倒序（新的在前），与旧版 records() 一致。 */
export function sortByCreatedDesc(rows) {
  return [...rows].sort((a, b) =>
    String(b.created ?? "").localeCompare(String(a.created ?? "")),
  );
}

/** 导出数据集：仅已确认记录 + 原排序，字段保持记录原样。 */
export function buildExportRows(rows) {
  return sortByCreatedDesc(rows.filter((row) => isConfirmedRecord(row)));
}

/** 组装写入 IndexedDB 的观察行：保持旧版五个 JSON 字段与点结构。 */
export function buildObservationRow(draft, now = new Date()) {
  const point = draft.point;
  const coordinate =
    point && !("manual" in point)
      ? { lat: point.lat, lon: point.lon, accuracy: point.accuracy ?? null }
      : null;
  return {
    id: draft.id,
    site: draft.site.trim(),
    note: draft.note.trim(),
    point: coordinate,
    created: now.toISOString(),
  };
}

export function geolocationErrorMessage(error) {
  if (error && typeof error === "object" && "message" in error) {
    const message = String(error.message ?? "");
    if (message) return message;
  }
  if (error && typeof error === "object" && "code" in error) {
    const code = Number(error.code);
    if (code === 1) return "定位权限被拒绝，可以手工填写点位";
    if (code === 2) return "暂时获取不到位置，可以手工填写点位";
    if (code === 3) return "定位超时，可以重试或手工填写点位";
  }
  return "定位失败，可以手工填写点位";
}
