<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import {
  addPrecisionCorrection,
  ensureReadings,
  loadWorkflowState,
  listDeskObservations,
  latestReceipt,
  observationCodeOf,
  observationIdOf,
  preciseGate,
  saveWorkflowState,
  submitReview,
  syncReviewEntry,
  syncLocationCorrection,
  correctAppliedLocation,
  type DeskObservation,
  type LocationReading,
  type ReviewCase,
  type ReviewReceipt,
  type WorkflowState,
} from '@/data/field-workflow'

const loading = ref(true)
const loadError = ref('')
const observations = ref<DeskObservation[]>([])
const state = ref<WorkflowState>(loadWorkflowState())
const message = ref('')
const messageError = ref(false)
const busyId = ref('')

// 每个观察的表单本地状态。
const adoption = reactive<Record<string, string>>({})
const reviewerInput = reactive<Record<string, string>>({})
const noteInput = reactive<Record<string, string>>({})
const correctionAccuracy = reactive<Record<string, number | string>>({})

function showMessage(text: string, error = false) {
  message.value = text
  messageError.value = error
}

function caseFor(obs: DeskObservation): ReviewCase | undefined {
  return state.value.cases[observationIdOf(obs)]
}

function readingsFor(obs: DeskObservation): LocationReading[] {
  return state.value.readings[observationIdOf(obs)] ?? []
}

function receiptsFor(obs: DeskObservation): ReviewReceipt[] {
  return caseFor(obs)?.receipts ?? []
}

function correctionFor(obs: DeskObservation) {
  const id = observationIdOf(obs)
  return state.value.corrections.find((item) => item.observationId === id)
}

function formatTime(value?: string | null): string {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString()
}

function formatPoint(obs: DeskObservation): string {
  const p = obs.point
  if (!p || !Number.isFinite(Number(p.lat)) || !Number.isFinite(Number(p.lon))) {
    return '无坐标（手工点位）'
  }
  const acc = Number.isFinite(Number(p.accuracy)) ? `（±${Math.round(Number(p.accuracy))} 米）` : ''
  return `${Number(p.lat).toFixed(5)}, ${Number(p.lon).toFixed(5)}${acc}`
}

async function reload() {
  loading.value = true
  loadError.value = ''
  try {
    const rows = await listDeskObservations()
    observations.value = rows
    const next = loadWorkflowState()
    state.value = next
    for (const obs of rows) {
      const id = observationIdOf(obs)
      const readings = ensureReadings(next, obs)
      const currentCase = next.cases[id]
      if (adoption[id] === undefined) {
        adoption[id] = currentCase?.adoptedVersion ?? readings[0]?.version ?? 'v1'
      }
      if (reviewerInput[id] === undefined) reviewerInput[id] = currentCase?.reviewer ?? ''
      if (noteInput[id] === undefined) noteInput[id] = currentCase?.note ?? ''
      if (correctionAccuracy[id] === undefined) correctionAccuracy[id] = 18
    }
    saveWorkflowState(next)
  } catch (error) {
    loadError.value = error instanceof Error ? error.message : '本机现场观察读取失败'
  } finally {
    loading.value = false
  }
}

function persist() {
  saveWorkflowState(state.value)
}

function addCorrection(obs: DeskObservation, canonical = false) {
  const id = observationIdOf(obs)
  try {
    const accuracy = canonical ? 18 : Number(correctionAccuracy[id])
    const reading = addPrecisionCorrection(state.value, obs, { accuracy })
    persist()
    adoption[id] = reading.version
    showMessage(`已登记同一次采样的精度更正：版本 ${reading.version}，误差 ${reading.accuracy} 米，坐标沿用原读数`)
  } catch (error) {
    showMessage(error instanceof Error ? error.message : '精度更正登记失败', true)
  }
}

function receiveCanonical(obs: DeskObservation) {
  addCorrection(obs, true)
}

async function submit(obs: DeskObservation) {
  const id = observationIdOf(obs)
  busyId.value = id
  try {
    const receipt = submitReview(state.value, obs, {
      reviewer: reviewerInput[id] ?? '',
      note: noteInput[id] ?? '',
      adoptedVersion: adoption[id] ?? 'v1',
    })
    persist()
    try {
      syncReviewEntry(receipt)
    } catch {
      // 共享工作台行同步失败不影响回执本身。
    }
    showMessage(
      `复核已提交：回执 ${receipt.receiptId} 留下采用版本 ${receipt.adoptedVersion}、误差 ${Math.round(
        receipt.adoptedReading.accuracy,
      )} 米与原观察编号 ${receipt.observationId}`,
    )
    await reload()
    adoption[id] = receipt.adoptedVersion
  } catch (error) {
    showMessage(error instanceof Error ? error.message : '复核提交失败', true)
  } finally {
    busyId.value = ''
  }
}

function correctLocation(obs: DeskObservation, receipt: ReviewReceipt) {
  const id = observationIdOf(obs)
  busyId.value = `correct-${id}`
  try {
    const correction = correctAppliedLocation(state.value, obs, receipt, reviewerInput[id] ?? receipt.reviewer)
    persist()
    try {
      syncLocationCorrection(obs, correction)
    } catch {
      // 同步到定位记录模块行失败不影响纠正单。
    }
    showMessage(`已凭回执 ${receipt.receiptId} 纠正该观察应用错误的定位（纠正单 ${correction.correctionId}）；每份复核仅可纠正一次`)
    void reload()
  } catch (error) {
    showMessage(error instanceof Error ? error.message : '定位纠正失败', true)
  } finally {
    busyId.value = ''
  }
}

const confirmedCount = computed(() => observations.value.length)

function correctLatest(obs: DeskObservation) {
  const receipt = latestReceipt(caseFor(obs))
  if (!receipt) {
    showMessage('该观察还没有已提交的复核回执，不能据此纠正定位', true)
    return
  }
  correctLocation(obs, receipt)
}

onMounted(reload)
</script>

<template>
  <section class="field-flow-panel" data-testid="field-review-panel" aria-labelledby="field-review-title">
    <div class="field-flow-head">
      <div>
        <h3 id="field-review-title">现场观察 · 日志复核（读数版本与回执）</h3>
        <p class="field-flow-desc">
          读取移动工作台保存在本机的已确认现场日志，按<b>原观察编号</b>建立复核案；尚未保存的草稿不会出现在这里。
          同一次采样可保留初测读数（如误差 32 米，用于粗查），也可登记设备补齐的精度更正（如 18 米）并采用；
          每次提交的回执都会留下实际采用的读数、误差与原观察编号。
        </p>
      </div>
      <button class="btn" type="button" data-testid="field-review-reload" @click="reload">刷新本机观察</button>
    </div>

    <p v-if="message" class="field-flow-message" :class="{ error: messageError }" data-testid="field-flow-message" role="status">
      {{ message }}
    </p>
    <p v-if="loadError" class="field-flow-message error" data-testid="field-review-error">{{ loadError }}</p>

    <p v-if="loading" class="field-flow-hint">正在读取本机 IndexedDB 现场日志…</p>
    <template v-else>
    <p v-if="!observations.length" class="field-flow-hint" data-testid="review-empty">
      本机还没有已保存的现场观察。请先打开
      <a href="/desk/index.html">移动工作台 /desk</a>
      保存一份观察（例如北坡或南坡笔记），再回到这里发起复核。
    </p>

    <article
      v-for="obs in observations"
      :key="String(obs.id)"
      class="review-case-card"
      :data-testid="`review-case-${observationIdOf(obs)}`"
      :data-observation-id="observationIdOf(obs)"
    >
      <header class="review-case-head">
        <strong class="review-site" data-testid="review-obs-site">{{ obs.site || observationCodeOf(obs) }}</strong>
        <span class="review-meta-line">原观察编号：<code data-testid="review-obs-code">{{ observationCodeOf(obs) }}</code>（存储 id：{{ observationIdOf(obs) }}）</span>
        <span class="review-meta-line">保存时间：{{ formatTime(obs.created) }}</span>
        <span class="review-meta-line" data-testid="review-obs-point">现场坐标：{{ formatPoint(obs) }}</span>
        <span
          v-if="caseFor(obs)?.status === '已确认'"
          class="flow-tag ok"
          data-testid="review-case-confirmed"
        >
          复核已确认 · 最新回执 {{ caseFor(obs)!.receipts[caseFor(obs)!.receipts.length - 1]?.receiptId }}（第 {{ caseFor(obs)!.revision }} 版）
        </span>
      </header>

      <div class="reading-block">
        <h4>同一次采样的定位读数版本</h4>
        <div
          v-for="reading in readingsFor(obs)"
          :key="reading.version"
          class="reading-row"
          :class="{ adopted: adoption[observationIdOf(obs)] === reading.version }"
          :data-testid="`reading-${observationIdOf(obs)}-${reading.version}`"
          :data-accuracy="reading.accuracy"
        >
          <label class="reading-label">
            <input
              type="radio"
              :name="`adopt-${observationIdOf(obs)}`"
              :value="reading.version"
              v-model="adoption[observationIdOf(obs)]"
              :data-testid="`adopt-${observationIdOf(obs)}-${reading.version}`"
            />
            <span class="version-badge">{{ reading.revisionLabel }} · 版本 {{ reading.version }}</span>
            <span class="reading-coords" data-testid="reading-coords">{{ reading.lat.toFixed(5) }}, {{ reading.lon.toFixed(5) }}</span>
            <span class="reading-accuracy" data-testid="reading-accuracy">误差 {{ Math.round(reading.accuracy) }} 米</span>
            <span class="gate-badge" :class="reading.accuracy <= 25 ? 'ok' : 'warn'">
              {{ reading.accuracy <= 25 ? '符合精确确认门槛（≤25 米）' : '超过 25 米：仅可作粗查依据' }}
            </span>
            <span class="reading-time">{{ formatTime(reading.receivedAt) }} · {{ reading.source }}</span>
          </label>
        </div>
      </div>

      <div class="correction-block">
        <h4>接收同一次采样的精度更正</h4>
        <div class="correction-controls">
          <label class="correction-input">
            更正后误差（米）
            <input
              v-model="correctionAccuracy[observationIdOf(obs)]"
              type="number"
              min="0"
              step="1"
              :data-testid="`correction-accuracy-${observationIdOf(obs)}`"
            />
          </label>
          <button
            class="btn"
            type="button"
            :data-testid="`add-correction-${observationIdOf(obs)}`"
            @click="addCorrection(obs)"
          >
            登记精度更正
          </button>
          <button
            class="btn ghost"
            type="button"
            :data-testid="`receive-canonical-correction-${observationIdOf(obs)}`"
            @click="receiveCanonical(obs)"
          >
            接收设备更正（32 米 → 18 米）
          </button>
        </div>
        <p class="field-flow-hint">
          更正由定位设备补齐误差估计：坐标沿用原读数（原坐标仍可核对大致位置），误差更新为 18 米；原 32 米读数保留，可继续作为粗查依据。
        </p>
      </div>

      <div class="review-form">
        <label class="flow-field">
          <span>复核人员</span>
          <input
            v-model="reviewerInput[observationIdOf(obs)]"
            type="text"
            autocomplete="off"
            :data-testid="`reviewer-${observationIdOf(obs)}`"
            placeholder="例如：复核员"
          />
        </label>
        <label class="flow-field grow">
          <span>修订说明</span>
          <input
            v-model="noteInput[observationIdOf(obs)]"
            type="text"
            autocomplete="off"
            :data-testid="`review-note-${observationIdOf(obs)}`"
            placeholder="例如：核对读数版本与误差后提交"
          />
        </label>
        <button
          class="btn primary"
          type="button"
          :disabled="busyId === observationIdOf(obs)"
          :data-testid="`submit-review-${observationIdOf(obs)}`"
          @click="submit(obs)"
        >
          {{ busyId === observationIdOf(obs) ? '提交中…' : '提交复核并生成回执' }}
        </button>
      </div>

      <div
        v-for="receipt in receiptsFor(obs)"
        :key="receipt.receiptId"
        class="receipt-card"
        :data-testid="`receipt-${observationIdOf(obs)}-r${receipt.revision}`"
        :data-receipt-id="receipt.receiptId"
      >
        <h4>复核回执 · 第 {{ receipt.revision }} 版 · <code>{{ receipt.receiptId }}</code></h4>
        <dl class="receipt-dl">
          <dt>原观察编号</dt>
          <dd data-testid="receipt-observation-id">{{ receipt.observationId }}（{{ receipt.observationCode }}）</dd>
          <dt>实际采用读数</dt>
          <dd data-testid="receipt-adopted-reading">
            {{ receipt.adoptedReading.revisionLabel }}（版本 {{ receipt.adoptedVersion }}）：
            {{ receipt.adoptedReading.lat.toFixed(5) }}, {{ receipt.adoptedReading.lon.toFixed(5) }}
          </dd>
          <dt>实际误差</dt>
          <dd data-testid="receipt-accuracy">{{ Math.round(receipt.adoptedReading.accuracy) }} 米</dd>
          <dt>采用版本</dt>
          <dd data-testid="receipt-version">{{ receipt.adoptedVersion }}</dd>
          <dt>复核人员 / 时间</dt>
          <dd>{{ receipt.reviewer }} · {{ formatTime(receipt.submittedAt) }}</dd>
          <dt>精确门槛判定</dt>
          <dd :class="preciseGate(receipt).ok ? 'gate-ok' : 'gate-warn'" :data-testid="`receipt-gate-${receipt.revision}`">
            {{ preciseGate(receipt).reason }}
          </dd>
        </dl>
      </div>

      <div v-if="receiptsFor(obs).length" class="case-correction-block">
        <div class="receipt-actions">
          <button
            class="btn"
            type="button"
            :disabled="caseFor(obs)?.correctionUsed || busyId === `correct-${observationIdOf(obs)}`"
            :data-testid="`correct-location-${observationIdOf(obs)}`"
            @click="correctLatest(obs)"
          >
            {{ caseFor(obs)?.correctionUsed ? '该定位已纠正过一次（不可再次纠正）' : '凭最新回执纠正一次应用错误的定位' }}
          </button>
          <RouterLink class="btn ghost router-btn" to="/location" :data-testid="`goto-location-${observationIdOf(obs)}`">
            去定位记录用回执核定
          </RouterLink>
        </div>
        <p v-if="correctionFor(obs)" class="correction-done" data-testid="correction-applied">
          纠正单 {{ correctionFor(obs)!.correctionId }} 已应用：
          {{ correctionFor(obs)!.from ? `原应用误差 ${correctionFor(obs)!.from?.accuracy ?? '—'} 米 → ` : '' }}
          采用 {{ correctionFor(obs)!.to.revisionLabel }}（{{ correctionFor(obs)!.to.version }}，{{ Math.round(correctionFor(obs)!.to.accuracy) }} 米）
          · 纠正人 {{ correctionFor(obs)!.reviewer }} · {{ formatTime(correctionFor(obs)!.at) }}
        </p>
      </div>
    </article>

    <p v-if="observations.length" class="field-flow-hint" data-testid="review-count">
      共 {{ confirmedCount }} 份本机现场观察可发起复核；北坡等此前已核对完的记录按各自原编号独立保留。
    </p>
    </template>
  </section>
</template>

<style scoped>
.field-flow-panel {
  margin: 22px 0 8px;
  background: #fff;
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 18px;
}
.field-flow-head {
  display: flex;
  gap: 16px;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
}
.field-flow-head h3 {
  margin: 0 0 6px;
  font-size: 19px;
}
.field-flow-desc {
  margin: 0;
  color: var(--muted);
  font-size: 13px;
  line-height: 1.7;
  max-width: 880px;
}
.field-flow-message {
  margin: 12px 0 0;
  padding: 9px 12px;
  border-radius: 8px;
  background: #e8f3ec;
  color: #1d5c3f;
  font-size: 13px;
}
.field-flow-message.error {
  background: #fdeceb;
  color: #a22b28;
}
.field-flow-hint {
  color: var(--muted);
  font-size: 13px;
}
.review-case-card {
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 14px 16px;
  margin: 16px 0;
  background: #fbfdfb;
}
.review-case-head {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 16px;
  align-items: center;
  border-bottom: 1px solid var(--border);
  padding-bottom: 10px;
}
.review-site {
  font-size: 16px;
}
.review-meta-line {
  font-size: 12.5px;
  color: var(--muted);
}
.review-meta-line code,
.receipt-card code {
  background: #eef2f0;
  border-radius: 4px;
  padding: 1px 5px;
  font-size: 12px;
}
.flow-tag {
  font-size: 12px;
  border-radius: 999px;
  padding: 2px 10px;
}
.flow-tag.ok {
  background: #dcefe2;
  color: #1d5c3f;
}
.reading-block h4,
.correction-block h4,
.receipt-card h4 {
  margin: 14px 0 8px;
  font-size: 14px;
}
.reading-row {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 8px 10px;
  margin: 8px 0;
  background: #fff;
}
.reading-row.adopted {
  border-color: #1f6f4f;
  box-shadow: inset 0 0 0 1px #1f6f4f;
  background: #f3faf5;
}
.reading-label {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 12px;
  align-items: center;
  font-size: 13px;
  cursor: pointer;
}
.version-badge {
  font-weight: 700;
  color: #173c32;
}
.reading-coords,
.reading-accuracy {
  font-variant-numeric: tabular-nums;
}
.gate-badge {
  font-size: 12px;
  border-radius: 999px;
  padding: 1px 9px;
}
.gate-badge.ok,
.gate-ok {
  background: #dcefe2;
  color: #1d5c3f;
}
.gate-badge.warn,
.gate-warn {
  background: #fbe9d7;
  color: #8a5a17;
}
.reading-time {
  color: var(--muted);
  font-size: 12px;
}
.correction-block {
  border-top: 1px dashed var(--border);
  margin-top: 12px;
}
.correction-controls {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  align-items: flex-end;
}
.correction-input {
  display: grid;
  gap: 4px;
  font-size: 12px;
  color: var(--muted);
}
.correction-input input {
  width: 130px;
  padding: 7px 9px;
  border: 1px solid #9eafa4;
  border-radius: 6px;
  font: inherit;
}
.review-form {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  align-items: flex-end;
  margin-top: 14px;
}
.flow-field {
  display: grid;
  gap: 4px;
  font-size: 12px;
  color: var(--muted);
}
.flow-field.grow {
  flex: 1 1 220px;
}
.flow-field input {
  padding: 8px 10px;
  border: 1px solid #9eafa4;
  border-radius: 6px;
  font: inherit;
  min-width: 160px;
}
.receipt-card {
  margin-top: 14px;
  border: 1px solid #b9d4c4;
  border-radius: 10px;
  padding: 12px 14px;
  background: #f6faf7;
}
.receipt-dl {
  display: grid;
  grid-template-columns: 130px 1fr;
  gap: 4px 12px;
  margin: 0;
  font-size: 13px;
}
.receipt-dl dt {
  color: var(--muted);
}
.receipt-dl dd {
  margin: 0;
}
.receipt-actions {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  margin-top: 10px;
}
.router-btn {
  text-decoration: none;
  display: inline-flex;
  align-items: center;
}
.correction-done {
  margin: 10px 0 0;
  font-size: 13px;
  color: #8a3b2e;
  background: #fdf1ee;
  border-radius: 8px;
  padding: 8px 10px;
}
</style>
