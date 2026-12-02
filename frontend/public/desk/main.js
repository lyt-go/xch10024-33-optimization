// 移动工作台 · 现场观察
// 重构要点：
// 1. 每份草稿有稳定 id；每笔定位有独立令牌与纪元，结果只写回「发起时所属且仍当前」的草稿。
// 2. 定位按钮不使用元素级全局忙锁：北坡请求在途时，南坡仍可立即发起自己的定位。
// 3. 确认保存先落草稿再写 IndexedDB；写入失败不清空表单、不切换草稿，可直接重试。
// 4. 导出只读取 IndexedDB 中已确认的本机观察，保持旧 JSON 字段与 created 倒序。
// 5. 草稿持久化在 localStorage，退出/重开可续写；在途定位瞬态不跨会话恢复、不占入口。
import { $, notify, list } from "./client.js";
import {
  DRAFT_KEY,
  buildExportRows,
  buildObservationRow,
  createDraft,
  formatCoordinates,
  geolocationErrorMessage,
  isLocationResultCurrent,
  normalizeDraft,
  newRequestToken,
  sortByCreatedDesc,
} from "./desk-model.js";
import { getAllObservations, putObservation } from "./desk-db.js";

const els = {
  status: $("status"),
  banner: $("draft-banner"),
  form: $("form"),
  site: $("site"),
  note: $("note"),
  locate: $("locate"),
  undo: $("undo-location"),
  location: $("location"),
  hint: $("location-hint"),
  save: $("save"),
  saveHint: $("save-hint"),
  export: $("export"),
  items: $("items"),
};

/** @type {ReturnType<typeof createDraft>} */
let draft = loadDraft();
let saving = false;
let requestSequence = 0;
/** 在途定位请求台账：token -> 请求描述（仅本页面会话有效）。 */
const pendingRequests = new Map();

function loadDraft() {
  let raw = null;
  try {
    raw = JSON.parse(localStorage.getItem(DRAFT_KEY) || "null");
  } catch {
    notify("未能恢复上次草稿，已新建空白草稿", true);
    return createDraft();
  }
  const restored = normalizeDraft(raw);
  if (raw && (restored.site || restored.note || restored.point)) {
    const parts = [];
    if (restored.site) parts.push(`点位「${restored.site}」`);
    if (restored.note) parts.push("有未完成笔记");
    if (restored.point) parts.push("已带位置");
    els.banner.hidden = false;
    els.banner.textContent = `已恢复上次未提交的草稿（${parts.join("、") || "空白草稿"}），可继续填写。`;
  }
  return restored;
}

function persistDraft() {
  draft.updatedAt = new Date().toISOString();
  try {
    localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
    return true;
  } catch {
    notify("草稿写入失败，请检查本机可用空间", true);
    return false;
  }
}

function renderLocationReadout() {
  const loc = draft.location;
  if (draft.point && !("manual" in draft.point)) {
    els.location.textContent = formatCoordinates(draft.point);
  } else if (loc.state === "locating") {
    els.location.textContent = "定位中… 结果只会写回当前这份草稿";
  } else if (loc.state === "revoked") {
    els.location.textContent = "已撤销定位，可手工填写点位后保存";
  } else if (loc.state === "error" && loc.error) {
    els.location.textContent = `定位未成功：${loc.error}`;
  } else if (draft.point && "manual" in draft.point) {
    els.location.textContent = formatCoordinates(draft.point);
  } else {
    els.location.textContent = "尚未定位";
  }
  els.location.dataset.state = loc.state;
  els.locate.dataset.state = loc.state;
  els.locate.setAttribute("aria-busy", loc.state === "locating" ? "true" : "false");
  // 撤销可用于「已拿到的坐标」或「正在等待的定位请求」；纯手工/无状态时禁用。
  const canUndo =
    (Boolean(draft.point) && !("manual" in draft.point)) || loc.state === "locating";
  els.undo.disabled = !canUndo;
  els.undo.dataset.state = els.undo.disabled ? "disabled" : "ready";
}

// ---- 撤销本次定位：清坐标/取消在途请求并推进纪元，所有迟到结果失效 -----------
els.undo.addEventListener("click", () => {
  const hasCoordinate = Boolean(draft.point) && !("manual" in draft.point);
  if (!hasCoordinate && draft.location.state !== "locating") return;
  const removed = draft.point ?? null;
  draft.point = null;
  const epoch = (draft.location.epoch || 0) + 1;
  draft.location = {
    state: "revoked",
    token: null,
    epoch,
    startedAt: null,
    error: null,
    revokedAt: new Date().toISOString(),
  };
  renderLocationReadout();
  persistDraft();
  notify(
    hasCoordinate
      ? "已撤销定位；笔记仍可手工保存，迟到的定位不会再加坐标"
      : "已取消本次定位请求；迟到结果不会写入，可手工填写点位后保存",
  );
  window.fieldDesk?.emit?.("location-undo", { draftId: draft.id, removed });
});

function renderDraftInputs() {
  els.site.value = draft.site;
  els.note.value = draft.note;
  renderLocationReadout();
}

function showBanner(text) {
  els.banner.hidden = false;
  els.banner.textContent = text;
}

// ---- 输入即存：浏览器退出/崩溃后仍能续写 -------------------------------------
function syncInputsToDraft() {
  draft.site = els.site.value;
  draft.note = els.note.value;
}

els.form.addEventListener("input", () => {
  syncInputsToDraft();
  persistDraft();
});
els.form.addEventListener("change", () => {
  syncInputsToDraft();
  persistDraft();
});

function flushDraftOnHide() {
  syncInputsToDraft();
  persistDraft();
}
window.addEventListener("pagehide", flushDraftOnHide);
window.addEventListener("beforeunload", flushDraftOnHide);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") flushDraftOnHide();
});

// ---- 定位：按草稿 id + 请求令牌 + 纪元隔离 -----------------------------------
function requestGeolocation() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error("此设备无法定位，可以手工填写点位"));
      return;
    }
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      timeout: 15000,
      enableHighAccuracy: true,
      maximumAge: 0,
    });
  });
}

async function startLocation() {
  if (!navigator.geolocation) {
    draft.location.state = "error";
    draft.location.error = "此设备无法定位，可以手工填写点位";
    renderLocationReadout();
    persistDraft();
    notify(draft.location.error, true);
    return;
  }

  // 每次点击都为「当前草稿」发起一笔新请求；不设置元素级忙锁，
  // 所以上一笔草稿（北坡）的请求仍在途时，这里（南坡）照样可以发起。
  requestSequence += 1;
  const epoch = (draft.location.epoch || 0) + 1;
  const token = newRequestToken(draft.id, requestSequence);
  const request = {
    token,
    draftId: draft.id,
    epoch,
    startedAt: new Date().toISOString(),
    settled: false,
  };
  pendingRequests.set(token, request);
  draft.location = {
    state: "locating",
    token,
    epoch,
    startedAt: request.startedAt,
    error: null,
    revokedAt: draft.location.revokedAt ?? null,
  };
  renderLocationReadout();
  persistDraft();

  let position;
  try {
    position = await requestGeolocation();
  } catch (error) {
    request.settled = true;
    pendingRequests.delete(token);
    // 失败结果同样要核对归属：草稿已切换则不影响新草稿。
    if (isLocationResultCurrent(draft, request)) {
      draft.location.state = "error";
      draft.location.token = null;
      draft.location.error = geolocationErrorMessage(error);
      renderLocationReadout();
      persistDraft();
      notify(draft.location.error, true);
    }
    return;
  }

  request.settled = true;
  pendingRequests.delete(token);

  // 核心不变量：
  // - 请求属于已经保存的旧草稿（北坡）而当前是新草稿（南坡）→ 直接丢弃，绝不写入；
  // - 请求已被撤销/更新的纪元取代 → 迟到结果不再补坐标。
  if (!isLocationResultCurrent(draft, request)) {
    return;
  }

  draft.point = {
    lat: position.coords.latitude,
    lon: position.coords.longitude,
    accuracy: Number.isFinite(position.coords.accuracy) ? position.coords.accuracy : null,
    at: new Date().toISOString(),
    source: "gps",
  };
  draft.location = {
    state: "done",
    token: null,
    epoch,
    startedAt: request.startedAt,
    error: null,
    revokedAt: null,
  };
  renderLocationReadout();
  persistDraft();
  notify("定位已加入当前草稿");
  window.fieldDesk?.emit?.("location-applied", {
    draftId: draft.id,
    token,
    point: draft.point,
  });
}

els.locate.addEventListener("click", () => {
  void startLocation();
});

// ---- 确认保存：失败保留表单，成功才开下一稿 ----------------------------------
els.form.addEventListener("submit", (event) => {
  event.preventDefault();
  void submitObservation();
});

async function submitObservation() {
  if (saving) return;
  syncInputsToDraft();
  // 先把当前内容落进草稿存储：即便下面的确认日志写入失败，表单内容也不丢。
  persistDraft();

  if (!draft.site.trim() || !draft.note.trim()) {
    const message = "请填写点位名称和观察笔记";
    notify(message, true);
    if (!draft.site.trim()) els.site.focus();
    else els.note.focus();
    return;
  }

  saving = true;
  els.save.disabled = true;
  els.save.dataset.busy = "true";
  els.save.setAttribute("aria-busy", "true");
  els.saveHint.textContent = "正在写入本机日志…";

  const row = buildObservationRow(draft);
  try {
    await putObservation(row);
  } catch (error) {
    // 保存失败：不清空表单、不重置草稿、不切换下一稿；输入框仍是本次内容。
    const message = error instanceof Error ? error.message : "本机保存失败";
    notify(`保存失败：${message}。内容已保留，请重试`, true);
    els.saveHint.textContent = "保存失败，表单与草稿均已保留，可再次点击「保存到本机」重试";
    renderDraftInputs();
    saving = false;
    els.save.disabled = false;
    els.save.dataset.busy = "false";
    els.save.removeAttribute("aria-busy");
    window.fieldDesk?.emit?.("save-failed", { draftId: draft.id, id: row.id, message });
    return;
  }

  await refreshLogs().catch((error) => {
    notify(error instanceof Error ? error.message : "日志列表刷新失败", true);
  });

  // 成功后才开启下一稿：新 id、空表单、无坐标；旧草稿的在途定位由归属校验拦截。
  const savedId = row.id;
  draft = createDraft();
  els.form.reset();
  renderDraftInputs();
  persistDraft();
  els.banner.hidden = true;
  els.banner.textContent = "";
  els.saveHint.textContent = `已保存（编号 ${savedId}），可开始填写下一份观察`;
  saving = false;
  els.save.disabled = false;
  els.save.dataset.busy = "false";
  els.save.removeAttribute("aria-busy");
  notify("已保存在这台设备");
  window.fieldDesk?.emit?.("saved", { id: savedId });
}

// ---- 本机日志列表（已确认观察，保持 created 倒序） --------------------------
async function refreshLogs() {
  const rows = sortByCreatedDesc(await getAllObservations());
  list(
    rows,
    (article, row) => {
      article.dataset.observationId = String(row.id);
      article.dataset.testid = "log-item";

      const title = document.createElement("strong");
      title.className = "log-title";
      title.dataset.testid = "log-title";
      title.textContent = row.site || "（未命名点位）";

      const text = document.createElement("p");
      text.className = "log-note";
      text.dataset.testid = "log-note";
      text.textContent = row.note || "";

      const meta = document.createElement("small");
      meta.className = "log-meta";
      meta.dataset.testid = "log-meta";
      const when = row.created ? new Date(row.created).toLocaleString() : "时间未知";
      meta.textContent = `${when} · ${formatCoordinates(row.point)} · 原编号 ${row.id}`;

      const actions = document.createElement("div");
      actions.className = "log-item-actions";

      const handoff = document.createElement("button");
      handoff.type = "button";
      handoff.className = "link-btn";
      handoff.dataset.testid = `handoff-review-${row.id}`;
      handoff.textContent = row.reviewHandoff?.state === "sent" ? "已送日志复核（查看）" : "送日志复核";
      handoff.addEventListener("click", async () => {
        try {
          await putObservation({
            ...row,
            reviewHandoff: { state: "sent", at: new Date().toISOString() },
          });
          notify(`「${row.site || row.id}」已送到日志复核，可在「日志复核」中按原编号处理`);
          window.fieldDesk?.emit?.("handoff", { id: row.id });
          await refreshLogs();
        } catch (error) {
          notify(error instanceof Error ? error.message : "送复核失败", true);
        }
      });

      const reviewLink = document.createElement("a");
      reviewLink.className = "link-btn link-as-button";
      reviewLink.href = "/review";
      reviewLink.dataset.testid = `open-review-${row.id}`;
      reviewLink.textContent = "去日志复核";

      actions.append(handoff, reviewLink);
      article.append(title, text, meta, actions);
    },
    "本机尚无观察记录。",
  );
}

// ---- 导出：仅已确认观察，原字段、原排序，JSON 下载 ---------------------------
async function exportLogs() {
  try {
    const all = await getAllObservations();
    const rows = buildExportRows(all);
    const json = JSON.stringify(rows, null, 2);
    const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "field-notebook.json";
    anchor.dataset.testid = "export-download-link";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    notify(`已导出 ${rows.length} 条已确认本机观察`);
    window.fieldDesk?.emit?.("exported", { count: rows.length });
  } catch (error) {
    notify(error instanceof Error ? error.message : "导出失败", true);
  }
}

els.export.addEventListener("click", () => {
  void exportLogs();
});

// ---- 供自动化核对/自检使用的只读钩子（不改变任何业务行为） --------------------
window.fieldDesk = {
  version: 2,
  getDraft: () => JSON.parse(JSON.stringify(draft)),
  getPendingRequests: () => [...pendingRequests.values()].map((r) => ({ ...r })),
  getExportRows: async () => buildExportRows(await getAllObservations()),
  getExportJson: async () => JSON.stringify(buildExportRows(await getAllObservations()), null, 2),
  emit(type, payload) {
    window.dispatchEvent(new CustomEvent(`field-desk:${type}`, { detail: payload }));
  },
};

// ---- 启动 -------------------------------------------------------------------
renderDraftInputs();
refreshLogs().catch((error) => notify(error instanceof Error ? error.message : "本机日志读取失败", true));

if ("serviceWorker" in navigator) {
  navigator.serviceWorker
    .register("./sw.js")
    .catch(() => notify("离线启动未就绪，请联网重开一次", true));
}
