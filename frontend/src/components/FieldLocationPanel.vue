<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import {
  listDeskObservations,
  loadWorkflowState,
  latestReceipt,
  observationCodeOf,
  observationIdOf,
  preciseGate,
  recordLocationCheck,
  saveWorkflowState,
  syncLocationEntry,
  type DeskObservation,
  type LocationCheck,
  type ReviewReceipt,
  type WorkflowState,
} from '@/data/field-workflow'

const loading = ref(true)
const loadError = ref('')
const observations = ref<DeskObservation[]>([])
const state = ref<WorkflowState>(loadWorkflowState())
const message = ref('')
const messageError = ref(false)
const busyKey = ref('')

function showMessage(text: string, error = false) {
  message.value = text
  messageError.value = error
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
    observations.value = await listDeskObservations()
    state.value = loadWorkflowState()
  } catch (error) {
    loadError.value = error instanceof Error ? error.message : '定位记录读取失败'
  } finally {
    loading.value = false
  }
}

type LocationRow = {
  obs: DeskObservation
  id: string
  code: string
  caseItem?: WorkflowState['cases'][string]
  currentReceipt?: ReviewReceipt
  checks: LocationCheck[]
  corrections: WorkflowState['corrections']
}

const rows = computed<LocationRow[]>(() =>
  observations.value.map((obs) => {
    const id = observationIdOf(obs)
    const caseItem = state.value.cases[id]
    return {
      obs,
      id,
      code: observationCodeOf(obs),
      caseItem,
      currentReceipt: latestReceipt(caseItem),
      checks: state.value.checks.filter((check) => check.observationId === id),
      corrections: state.value.corrections.filter((item) => item.observationId === id),
    }
  }),
)

const receiptCards = computed(() =>
  rows.value
    .filter((row) => row.currentReceipt)
    .map((row) => ({ ...row, receipt: row.currentReceipt as ReviewReceipt })),
)

function checksForReceipt(receipt: ReviewReceipt): LocationCheck[] {
  return state.value.checks.filter((check) => check.receiptId === receipt.receiptId)
}

async function runCheck(row: LocationRow, receipt: ReviewReceipt, kind: 'rough' | 'precise') {
  busyKey.value = `${kind}-${receipt.receiptId}`
  try {
    const check = recordLocationCheck(state.value, receipt, kind)
    saveWorkflowState(state.value)
    try {
      syncLocationEntry(row.obs, receipt, check)
    } catch {
      // 同步共享定位模块行失败不影响核定结果。
    }
    if (kind === 'precise') {
      showMessage(
        `已凭回执 ${receipt.receiptId}（采用 ${receipt.adoptedVersion}，误差 ${Math.round(
          receipt.adoptedReading.accuracy,
        )} 米）办理南坡/${row.code} 精确位置确认`,
      )
    } else {
      showMessage(
        `已凭回执 ${receipt.receiptId}（采用 ${receipt.adoptedVersion}，误差 ${Math.round(
          receipt.adoptedReading.accuracy,
        )} 米）办理大致位置核对；误差超过 25 米时不能精确确认`,
      )
    }
    await reload()
  } catch (error) {
    showMessage(error instanceof Error ? error.message : '位置核定失败', true)
    await reload()
  } finally {
    busyKey.value = ''
  }
}

onMounted(reload)
</script>

<template>
  <section class="field-flow-panel" data-testid="field-location-panel" aria-labelledby="field-location-title">
    <div class="field-flow-head">
      <div>
        <h3 id="field-location-title">定位记录 · 凭日志复核回执核定位置</h3>
        <p class="field-flow-desc">
          定位记录只在<b>回执实际采纳的依据仍有效且误差不超过 25 米</b>时办理「精确位置确认」；
          采用 32 米粗查依据的回执只能办理「大致位置核对」，需回原日志复核改用 18 米更正读数后再精确确认。
          所有核定都按原观察编号归属，不会串改北坡等其他观察的记录。
        </p>
      </div>
      <button class="btn" type="button" data-testid="field-location-reload" @click="reload">刷新定位记录</button>
    </div>

    <p v-if="message" class="field-flow-message" :class="{ error: messageError }" data-testid="location-flow-message" role="status">
      {{ message }}
    </p>
    <p v-if="loadError" class="field-flow-message error" data-testid="location-flow-error">{{ loadError }}</p>
    <p v-if="loading" class="field-flow-hint">正在读取本机定位记录…</p>

    <!-- 当前回执核定卡（每个观察一张，按钮稳定按原观察编号定位） -->
    <div v-if="!loading && receiptCards.length === 0" class="field-flow-hint" data-testid="location-empty">
      还没有已提交的复核回执。请先到
      <RouterLink to="/review">日志复核</RouterLink>
      对现场观察提交复核（选择采用的读数版本），回执会出现在这里。
    </div>

    <article
      v-for="card in receiptCards"
      :key="card.receipt.receiptId"
      class="location-receipt-card"
      :data-testid="`location-card-${card.id}`"
      :data-observation-id="card.id"
      :data-current-revision="card.receipt.revision"
    >
      <header class="location-card-head">
        <strong data-testid="location-card-site">{{ card.obs.site || card.code }}</strong>
        <span class="review-meta-line">原观察编号：<code data-testid="location-card-obs-id">{{ card.id }}</code>（{{ card.code }}）</span>
        <span class="review-meta-line">当前回执：<code>{{ card.receipt.receiptId }}</code> · 第 {{ card.receipt.revision }} 版</span>
      </header>

      <dl class="receipt-dl">
        <dt>实际采用读数</dt>
        <dd data-testid="location-receipt-reading">
          {{ card.receipt.adoptedReading.revisionLabel }}（版本 {{ card.receipt.adoptedVersion }}）：
          {{ card.receipt.adoptedReading.lat.toFixed(5) }}, {{ card.receipt.adoptedReading.lon.toFixed(5) }}
        </dd>
        <dt>实际误差</dt>
        <dd data-testid="location-receipt-accuracy">{{ Math.round(card.receipt.adoptedReading.accuracy) }} 米</dd>
        <dt>门槛判定</dt>
        <dd
          :class="preciseGate(card.receipt).ok ? 'gate-ok' : 'gate-warn'"
          data-testid="precise-gate"
          :data-precise-allowed="preciseGate(card.receipt).ok ? 'true' : 'false'"
        >
          {{ preciseGate(card.receipt).reason }}
        </dd>
      </dl>

      <div class="location-actions">
        <button
          class="btn"
          type="button"
          :disabled="busyKey === `rough-${card.receipt.receiptId}`"
          :data-testid="`rough-check-${card.id}`"
          @click="runCheck(card,card.receipt, 'rough')"
        >
          大致位置核对
        </button>
        <button
          class="btn primary"
          type="button"
          :disabled="!preciseGate(card.receipt).ok || busyKey === `precise-${card.receipt.receiptId}`"
          :aria-disabled="!preciseGate(card.receipt).ok"
          :data-testid="`precise-check-${card.id}`"
          @click="runCheck(card,card.receipt, 'precise')"
        >
          精确位置确认
        </button>
        <RouterLink class="btn ghost router-btn" to="/review" :data-testid="`back-to-review-${card.id}`">
          回原日志复核改采用读数
        </RouterLink>
      </div>

      <div v-if="card.checks.length" class="check-history" :data-testid="`check-history-${card.id}`">
        <h4>本观察的核定记录</h4>
        <ul>
          <li
            v-for="check in card.checks"
            :key="check.checkId"
            :data-testid="`check-record-${card.id}-${check.checkId}`"
            :data-kind="check.kind"
          >
            <span class="flow-tag" :class="check.kind === 'precise' ? 'ok' : 'rough'">{{ check.resultLabel }}</span>
            采用版本 {{ check.adoptedVersion }} · 误差 {{ Math.round(check.accuracy) }} 米 ·
            {{ check.lat.toFixed(5) }}, {{ check.lon.toFixed(5) }} · 回执第 {{ check.revision }} 版 · {{ formatTime(check.createdAt) }}
          </li>
        </ul>
      </div>

      <div v-if="card.corrections.length" class="correction-history" data-testid="correction-history">
        <h4>定位纠正记录（每观察仅一次）</h4>
        <p v-for="corr in card.corrections" :key="corr.correctionId" data-testid="correction-record">
          纠正单 <code>{{ corr.correctionId }}</code>：→ {{ corr.to.revisionLabel }}（{{ corr.to.version }}，{{ Math.round(corr.to.accuracy) }} 米）·
          纠正人 {{ corr.reviewer }} · {{ formatTime(corr.at) }}
        </p>
      </div>

      <!-- 历史回执逐版核定（按 观察编号-版本 稳定定位） -->
      <details v-if="card.caseItem && card.caseItem.receipts.length > 1" class="receipt-history-details" data-testid="receipt-history-details">
        <summary>查看全部 {{ card.caseItem.receipts.length }} 版回执及逐版核定</summary>
        <div
          v-for="old in card.caseItem.receipts"
          :key="old.receiptId"
          class="old-receipt"
          :data-testid="`location-receipt-r${card.id}-r${old.revision}`"
        >
          <strong>第 {{ old.revision }} 版 · 采用 {{ old.adoptedVersion }} · 误差 {{ Math.round(old.adoptedReading.accuracy) }} 米</strong>
          <span :class="preciseGate(old).ok ? 'gate-ok' : 'gate-warn'">
            {{ preciseGate(old).ok ? '可精确确认' : '仅可大致核对' }}
          </span>
          <span class="old-actions">
            <button
              class="btn"
              type="button"
              :data-testid="`rough-check-${card.id}-r${old.revision}`"
              @click="runCheck(card,old, 'rough')"
            >
              用此回执大致核对
            </button>
            <button
              class="btn primary"
              type="button"
              :disabled="!preciseGate(old).ok"
              :data-testid="`precise-check-${card.id}-r${old.revision}`"
              @click="runCheck(card,old, 'precise')"
            >
              用此回执精确确认
            </button>
          </span>
          <span class="old-checks">
            已核定：
            <template v-if="checksForReceipt(old).length">
              <span v-for="c in checksForReceipt(old)" :key="c.checkId" class="inline-check">{{ c.resultLabel }}（{{ c.adoptedVersion }}）</span>
            </template>
            <span v-else>无</span>
          </span>
        </div>
      </details>
    </article>

    <!-- 本机定位记录清单（来自移动工作台已确认现场日志） -->
    <section class="location-records-table" data-testid="location-records-table">
      <h3>本机定位记录（现场观察）</h3>
      <div class="table-scroll">
        <table class="data-table">
          <thead>
            <tr>
              <th>原观察编号</th>
              <th>点位</th>
              <th>坐标 / 精度</th>
              <th>保存时间</th>
              <th>复核回执</th>
              <th>核定状态</th>
              <th>纠正</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in rows" :key="row.id" :data-testid="`location-record-row-${row.id}`">
              <td><code>{{ row.id }}</code><br /><span class="muted">{{ row.code }}</span></td>
              <td>{{ row.obs.site || '—' }}</td>
              <td>{{ formatPoint(row.obs) }}</td>
              <td>{{ formatTime(row.obs.created) }}</td>
              <td>
                <template v-if="row.currentReceipt">
                  {{ row.currentReceipt.receiptId }}（第 {{ row.currentReceipt.revision }} 版 / 采用 {{ row.currentReceipt.adoptedVersion }}）
                </template>
                <RouterLink v-else to="/review">待复核</RouterLink>
              </td>
              <td>
                <span v-if="row.checks.some((c) => c.kind === 'precise')" class="flow-tag ok" data-testid="row-status-precise">精确已确认</span>
                <span v-else-if="row.checks.some((c) => c.kind === 'rough')" class="flow-tag rough" data-testid="row-status-rough">大致已核对</span>
                <span v-else class="muted" data-testid="row-status-none">未核定</span>
              </td>
              <td>
                <span v-if="row.corrections.length" class="flow-tag warn" data-testid="row-corrected">已纠正 {{ row.corrections.length }} 次</span>
                <span v-else class="muted">—</span>
              </td>
            </tr>
            <tr v-if="!rows.length">
              <td colspan="7" class="empty-state">本机暂无现场定位记录</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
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
  max-width: 900px;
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
.location-receipt-card {
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 14px 16px;
  margin: 16px 0;
  background: #fbfdfb;
}
.location-card-head {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 16px;
  align-items: center;
  border-bottom: 1px solid var(--border);
  padding-bottom: 10px;
  margin-bottom: 10px;
}
.review-meta-line {
  font-size: 12.5px;
  color: var(--muted);
}
.review-meta-line code,
.receipt-dl code,
.correction-history code {
  background: #eef2f0;
  border-radius: 4px;
  padding: 1px 5px;
  font-size: 12px;
}
.receipt-dl {
  display: grid;
  grid-template-columns: 130px 1fr;
  gap: 6px 12px;
  margin: 0;
  font-size: 13px;
}
.receipt-dl dt {
  color: var(--muted);
}
.receipt-dl dd {
  margin: 0;
}
.gate-ok {
  color: #1d5c3f;
  font-weight: 600;
}
.gate-warn {
  color: #8a5a17;
  font-weight: 600;
}
.location-actions {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  margin: 14px 0 4px;
}
.router-btn {
  text-decoration: none;
  display: inline-flex;
  align-items: center;
}
.btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.check-history,
.correction-history {
  margin-top: 12px;
  border-top: 1px dashed var(--border);
  padding-top: 10px;
}
.check-history h4,
.correction-history h4,
.receipt-history-details summary {
  font-size: 14px;
  margin: 0 0 8px;
  cursor: pointer;
}
.check-history ul {
  margin: 0;
  padding-left: 0;
  list-style: none;
  display: grid;
  gap: 6px;
  font-size: 13px;
}
.flow-tag {
  display: inline-block;
  font-size: 12px;
  border-radius: 999px;
  padding: 2px 10px;
  margin-right: 6px;
}
.flow-tag.ok {
  background: #dcefe2;
  color: #1d5c3f;
}
.flow-tag.rough {
  background: #e7eef7;
  color: #234a7c;
}
.flow-tag.warn {
  background: #fbe9d7;
  color: #8a5a17;
}
.correction-history p {
  font-size: 13px;
  margin: 4px 0;
  color: #8a3b2e;
}
.receipt-history-details {
  margin-top: 12px;
  border-top: 1px dashed var(--border);
  padding-top: 10px;
}
.old-receipt {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 14px;
  align-items: center;
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 8px 10px;
  margin: 8px 0;
  font-size: 13px;
  background: #fff;
}
.old-actions {
  display: inline-flex;
  gap: 8px;
}
.old-actions .btn {
  padding: 4px 10px;
  font-size: 12.5px;
  min-height: auto;
}
.old-checks {
  color: var(--muted);
  font-size: 12px;
}
.inline-check {
  margin-right: 8px;
}
.location-records-table {
  margin-top: 26px;
}
.location-records-table h3 {
  font-size: 17px;
  margin: 0 0 10px;
}
.muted {
  color: var(--muted);
  font-size: 12px;
}
</style>
