import {
  calculateDepositSummary,
  getMonthlyInterestReport,
  getMultiMonthProjection,
  evaluateEarlyWithdrawal,
  findOptimalWithdrawals,
  resolveDepositDates,
  evaluatePromoDepositOpportunity,
  calculateMonthlyBudget,
} from './calculator.js';
import {
  encryptVaultData,
  decryptVaultData,
  exportSyncToken,
  importSyncToken,
} from './crypto-vault.js';
import {
  getMaturityReminders,
  generateMaturityICS,
} from './reminders.js';
import {
  TAIWAN_BANKS,
  filterBanks,
  findBankByCode,
} from './banks.js';
import {
  solveJointCashflowAndPromo,
  getRequiredTransferPairs,
  buildJointVerificationReport,
} from './planner.js';

const STORAGE_PLAIN_KEY = 'twd_fixed_deposits_v1';
const STORAGE_VAULT_KEY = 'twd_fixed_deposits_vault_v1';
const STORAGE_ALERT_DAYS_KEY = 'twd_alert_days_v1';
const STORAGE_SIDEBAR_KEY = 'twd_sidebar_collapsed_v1';

const TYPE_LABELS = {
  compound_maturity: '整存整付',
  monthly_interest: '存本取息',
  installment: '零存整付',
};

const SAMPLE_DEPOSITS = [
  { id: 's1', bankCode: '004', name: '台銀 1年期整存整付 #1', principal: 300000, annualRate: 1.70, termMonths: 12, type: 'compound_maturity', startDate: '2026-01-15' },
  { id: 's2', bankCode: '004', name: '台銀 1年期整存整付 #2', principal: 200000, annualRate: 1.70, termMonths: 12, type: 'compound_maturity', startDate: '2026-09-10' },
  { id: 's3', bankCode: '700', name: '郵局 6個月定期（快到期）', principal: 150000, annualRate: 1.415, termMonths: 6, type: 'compound_maturity', startDate: '2026-06-22' },
  { id: 's4', bankCode: '822', name: '中信 存本取息（月領息）', principal: 600000, annualRate: 1.65, termMonths: 12, type: 'monthly_interest', startDate: '2026-05-05' },
  { id: 's5', bankCode: '823', name: '將來銀行 優利定存', principal: 120000, annualRate: 1.85, termMonths: 12, type: 'compound_maturity', startDate: '2026-10-01' },
  { id: 's6', bankCode: '808', name: '玉山 零存整付儲蓄', principal: 15000, annualRate: 1.68, termMonths: 12, type: 'installment', startDate: '2026-03-01' },
];

let deposits = [];
let activeTab = 'manage';
let activePassphrase = null; // 若非 null，表示本機已啟用 AES-256-GCM 加密儲存
let alertDays = 14;

const fmtTWD = (n) => `NT$ ${Math.round(n).toLocaleString('zh-TW')}`;
const escapeHTML = (str) =>
  String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function getTodayStr() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

const DEFAULT_JOINT_NEEDS = [
  { id: 'n1', name: '年前資金需求', date: '2026-12-28', amount: 200000 },
  { id: 'n2', name: '春季繳款需求', date: '2027-02-01', amount: 250000 },
];

const DEFAULT_JOINT_PROMOS = [
  {
    id: 'p1',
    name: '將來新春優利 2.8%',
    bankCode: '823',
    requireNewFunds: true,
    startDate: '2026-12-18',
    deadline: '2027-01-10',
    rate: 2.8,
    termMonths: 6,
    minAmount: 100000,
    maxAmount: 500000,
    maxDeposits: 0,
  },
];

const DEFAULT_JOINT_CASH_BUCKETS = [
  { id: 'c1', bankCode: '004', amount: 0 },
];

const DEFAULT_JOINT_BROKERAGE = { enabled: false, bankCode: '808', dcaDay: 25 };
const DEFAULT_JOINT_TRANSIT = { enabled: false, bankCode: '812', freeTransfersPerMonth: 10 };

const DEFAULT_BUDGET_CONFIG = {
  fixedSalary: 60000,
  extraIncomes: [
    { id: 'inc_1', name: '接案 / 獎金 / 股息津貼', amount: 5000 },
  ],
  fixedExpenses: [
    { id: 'exp_1', name: '房租 / 房貸', amount: 15000 },
    { id: 'exp_2', name: '水電瓦斯網路電信', amount: 2500 },
    { id: 'exp_3', name: '日常餐飲交通', amount: 12000 },
  ],
};

let jointCashBuckets = DEFAULT_JOINT_CASH_BUCKETS.map((b) => ({ ...b }));
let jointBrokerage = { ...DEFAULT_JOINT_BROKERAGE };
let jointTransit = { ...DEFAULT_JOINT_TRANSIT };
let jointDesignatedPairs = {};
let jointReinvestRate = 1.6;
let jointRateRule = 'board_80';
let jointPreferZeroFee = true;
let jointNeeds = DEFAULT_JOINT_NEEDS.map((n) => ({ ...n }));
let jointPromos = DEFAULT_JOINT_PROMOS.map((p) => ({ ...p }));
let budgetConfig = {
  fixedSalary: DEFAULT_BUDGET_CONFIG.fixedSalary,
  extraIncomes: DEFAULT_BUDGET_CONFIG.extraIncomes.map((x) => ({ ...x })),
  fixedExpenses: DEFAULT_BUDGET_CONFIG.fixedExpenses.map((x) => ({ ...x })),
};

function syncJointInputsFromState() {
  const reinvEl = document.getElementById('inp-joint-reinvest');
  const ruleEl = document.getElementById('inp-joint-rule');
  const zeroFeeEl = document.getElementById('inp-joint-zero-fee');
  const dcaEnEl = document.getElementById('inp-dca-enabled');
  const dcaBankEl = document.getElementById('inp-dca-bank');
  const dcaDayEl = document.getElementById('inp-dca-day');
  const trEnEl = document.getElementById('inp-transit-enabled');
  const trBankEl = document.getElementById('inp-transit-bank');
  const trFreeEl = document.getElementById('inp-transit-free');
  const salaryEl = document.getElementById('inp-budget-salary');
  if (reinvEl) reinvEl.value = String(jointReinvestRate);
  if (ruleEl) ruleEl.value = jointRateRule;
  if (zeroFeeEl) zeroFeeEl.checked = Boolean(jointPreferZeroFee);
  if (dcaEnEl) dcaEnEl.checked = Boolean(jointBrokerage.enabled);
  if (dcaBankEl && jointBrokerage.bankCode) dcaBankEl.value = jointBrokerage.bankCode;
  if (dcaDayEl) dcaDayEl.value = String(jointBrokerage.dcaDay || 25);
  if (trEnEl) trEnEl.checked = Boolean(jointTransit.enabled);
  if (trBankEl && jointTransit.bankCode) trBankEl.value = jointTransit.bankCode;
  if (trFreeEl) trFreeEl.value = String(jointTransit.freeTransfersPerMonth || 10);
  if (salaryEl) salaryEl.value = String(budgetConfig.fixedSalary ?? 0);
}

function buildStatePayload() {
  return {
    version: 7,
    deposits,
    jointConfig: {
      cashBuckets: jointCashBuckets,
      brokerage: jointBrokerage,
      transit: jointTransit,
      designatedPairs: jointDesignatedPairs,
      reinvestRate: jointReinvestRate,
      rateRule: jointRateRule,
      preferZeroFee: jointPreferZeroFee,
      needs: jointNeeds,
      promos: jointPromos,
    },
    budgetConfig,
  };
}

function applyLoadedState(parsed) {
  if (Array.isArray(parsed)) {
    deposits = parsed;
    return true;
  }
  if (parsed && Array.isArray(parsed.deposits)) {
    deposits = parsed.deposits;
    if (parsed.jointConfig && typeof parsed.jointConfig === 'object') {
      const jc = parsed.jointConfig;
      if (Array.isArray(jc.cashBuckets)) {
        jointCashBuckets = jc.cashBuckets;
      } else if (Number(jc.initialCash) > 0) {
        jointCashBuckets = [{ id: 'c_legacy', bankCode: '004', amount: Number(jc.initialCash) }];
      }
      if (jc.brokerage && typeof jc.brokerage === 'object') {
        jointBrokerage = {
          enabled: Boolean(jc.brokerage.enabled),
          bankCode: jc.brokerage.bankCode || '808',
          dcaDay: Math.min(31, Math.max(1, Number(jc.brokerage.dcaDay) || 25)),
        };
      }
      if (jc.transit && typeof jc.transit === 'object') {
        jointTransit = {
          enabled: Boolean(jc.transit.enabled),
          bankCode: jc.transit.bankCode || '812',
          freeTransfersPerMonth: Math.max(1, Number(jc.transit.freeTransfersPerMonth) || 10),
        };
      }
      if (jc.designatedPairs && typeof jc.designatedPairs === 'object') {
        jointDesignatedPairs = { ...jc.designatedPairs };
      } else {
        jointDesignatedPairs = {};
      }
      jointReinvestRate = Number.isFinite(Number(jc.reinvestRate)) ? Number(jc.reinvestRate) : 1.6;
      jointRateRule = jc.rateRule === 'original_80' ? 'original_80' : 'board_80';
      jointPreferZeroFee = jc.preferZeroFee !== undefined ? Boolean(jc.preferZeroFee) : true;
      if (Array.isArray(jc.needs)) jointNeeds = jc.needs;
      if (Array.isArray(jc.promos)) {
        jointPromos = jc.promos.map((p) => ({
          ...p,
          bankCode: p.bankCode || '823',
          requireNewFunds: p.requireNewFunds !== undefined ? Boolean(p.requireNewFunds) : true,
          maxDeposits: Math.max(0, Math.floor(Number(p.maxDeposits) || 0)),
        }));
      }
    }
    if (parsed.budgetConfig && typeof parsed.budgetConfig === 'object') {
      const bc = parsed.budgetConfig;
      budgetConfig = {
        fixedSalary: Math.max(0, Number(bc.fixedSalary) || 0),
        extraIncomes: Array.isArray(bc.extraIncomes)
          ? bc.extraIncomes.map((x, idx) => ({
              id: x.id || `inc_${idx}`,
              name: String(x.name || ''),
              amount: Math.max(0, Number(x.amount) || 0),
            }))
          : [],
        fixedExpenses: Array.isArray(bc.fixedExpenses)
          ? bc.fixedExpenses.map((x, idx) => ({
              id: x.id || `exp_${idx}`,
              name: String(x.name || ''),
              amount: Math.max(0, Number(x.amount) || 0),
            }))
          : [],
      };
    }
    syncJointInputsFromState();
    return true;
  }
  return false;
}

async function saveDeposits() {
  if (saveDebounceTimer) {
    clearTimeout(saveDebounceTimer);
    saveDebounceTimer = null;
  }
  const payload = buildStatePayload();
  if (activePassphrase) {
    const vault = await encryptVaultData(payload, activePassphrase);
    localStorage.setItem(STORAGE_VAULT_KEY, JSON.stringify(vault));
    localStorage.removeItem(STORAGE_PLAIN_KEY);
  } else {
    localStorage.setItem(STORAGE_PLAIN_KEY, JSON.stringify(payload));
    localStorage.removeItem(STORAGE_VAULT_KEY);
  }
  updateVaultStatusUI();
}

let saveDebounceTimer = null;
function scheduleSaveDeposits(delay = 280) {
  if (saveDebounceTimer) clearTimeout(saveDebounceTimer);
  saveDebounceTimer = setTimeout(() => {
    saveDebounceTimer = null;
    saveDeposits();
  }, delay);
}

function loadInitialState() {
  const savedDays = Number(localStorage.getItem(STORAGE_ALERT_DAYS_KEY));
  if (savedDays > 0) {
    alertDays = savedDays;
    document.getElementById('inp-alert-days').value = String(savedDays);
  }

  const vaultRaw = localStorage.getItem(STORAGE_VAULT_KEY);
  if (vaultRaw) {
    // 已啟用加密鎖，顯示解鎖畫面
    document.getElementById('lock-overlay').classList.remove('hidden');
    document.getElementById('btn-lock-now').classList.remove('hidden');
    return;
  }

  const plainRaw = localStorage.getItem(STORAGE_PLAIN_KEY);
  if (plainRaw) {
    try {
      const parsed = JSON.parse(plainRaw);
      if (!applyLoadedState(parsed)) {
        deposits = [...SAMPLE_DEPOSITS];
      }
    } catch {
      deposits = [...SAMPLE_DEPOSITS];
    }
  } else {
    deposits = [...SAMPLE_DEPOSITS];
    localStorage.setItem(STORAGE_PLAIN_KEY, JSON.stringify(buildStatePayload()));
  }
}

function setSidebarCollapsed(collapsed) {
  const shell = document.getElementById('app-shell');
  const icon = document.getElementById('sidebar-toggle-icon');
  const btn = document.getElementById('btn-sidebar-toggle');
  if (!shell) return;
  shell.classList.toggle('sidebar-collapsed', Boolean(collapsed));
  if (icon) icon.textContent = collapsed ? '▶' : '◀';
  if (btn) btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  try {
    localStorage.setItem(STORAGE_SIDEBAR_KEY, collapsed ? '1' : '0');
  } catch {
    // ignore storage errors
  }
}

function setMobileSidebarOpen(open) {
  const sidebar = document.getElementById('app-sidebar');
  const backdrop = document.getElementById('sidebar-backdrop');
  if (!sidebar || !backdrop) return;
  sidebar.classList.toggle('mobile-open', Boolean(open));
  backdrop.classList.toggle('hidden', !open);
}

function switchTab(tabName) {
  activeTab = tabName;
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('hidden', panel.id !== `panel-${tabName}`);
  });
  setMobileSidebarOpen(false);
  if (tabName === 'monthly') renderMonthlyTab();
  if (tabName === 'withdraw') renderWithdrawTab();
  if (tabName === 'reminders') renderRemindersTab();
  if (tabName === 'promo') renderPromoTab();
  if (tabName === 'joint') renderJointTab();
  if (tabName === 'budget') renderBudgetTab();
}

function updateSinglePreview() {
  const principal = Number(document.getElementById('inp-principal').value) || 0;
  const annualRate = Number(document.getElementById('inp-rate').value) || 0;
  const termMonths = Math.max(1, Number(document.getElementById('inp-term').value) || 1);
  const type = document.getElementById('inp-type').value;
  const dateMode = document.getElementById('inp-date-mode').value || 'start';
  const dateVal = document.getElementById('inp-date').value;
  if (!dateVal) return;

  const summary = calculateDepositSummary({
    principal,
    annualRate,
    termMonths,
    type,
    dateMode,
    startDate: dateMode === 'start' ? dateVal : undefined,
    maturityDate: dateMode === 'maturity' ? dateVal : undefined,
  });
  document.getElementById('prev-start').textContent = summary.startDate;
  document.getElementById('prev-maturity').textContent = summary.maturityDate;
  document.getElementById('prev-interest').textContent = fmtTWD(summary.totalInterest);
  document.getElementById('prev-total').textContent = fmtTWD(summary.maturityTotal);
}

function renderKPIs() {
  const summaries = deposits.map(calculateDepositSummary);
  const totalPrincipal = summaries.reduce((s, d) => s + d.totalPrincipal, 0);
  const totalInterest = summaries.reduce((s, d) => s + d.totalInterest, 0);
  const weightedRateSum = summaries.reduce((s, d) => s + d.totalPrincipal * d.annualRate, 0);
  const avgRate = totalPrincipal > 0 ? weightedRateSum / totalPrincipal : 0;

  document.getElementById('kpi-count').textContent = `${summaries.length} 筆`;
  document.getElementById('kpi-principal').textContent = fmtTWD(totalPrincipal);
  document.getElementById('kpi-total-interest').textContent = fmtTWD(totalInterest);
  document.getElementById('kpi-avg-rate').textContent = `${avgRate.toFixed(2)}%`;
}

function renderMaturityBanner() {
  const banner = document.getElementById('maturity-banner');
  const textEl = document.getElementById('maturity-banner-text');
  const reminders = getMaturityReminders(deposits, getTodayStr(), alertDays);
  const attention = reminders.filter((r) => r.needsAttention);

  if (attention.length === 0) {
    banner.classList.add('hidden');
    return;
  }

  const urgentCount = attention.filter((r) => r.daysRemaining <= 3).length;
  const first = attention[0];
  const dayLabel =
    first.daysRemaining < 0
      ? `已到期 ${Math.abs(first.daysRemaining)} 天`
      : first.daysRemaining === 0
      ? '今日到期'
      : `還有 ${first.daysRemaining} 天到期`;

  textEl.innerHTML = `<strong>⏰ 到期提醒：</strong>共有 <strong>${attention.length}</strong> 筆定存於 ${alertDays} 天內到期${
    urgentCount > 0 ? `（含 ${urgentCount} 筆緊急）` : ''
  }，最近一筆為「<strong>${escapeHTML(first.deposit.name)}</strong>」（${dayLabel}，本利和 ${fmtTWD(first.deposit.maturityTotal)}）。`;
  banner.classList.remove('hidden');
}

function renderDepositList() {
  const tbody = document.getElementById('deposit-tbody');
  const emptyEl = document.getElementById('deposit-list-empty');
  const tableWrap = document.getElementById('deposit-table-wrap');

  if (deposits.length === 0) {
    emptyEl.classList.remove('hidden');
    tableWrap.classList.add('hidden');
    tbody.innerHTML = '';
    return;
  }
  emptyEl.classList.add('hidden');
  tableWrap.classList.remove('hidden');

  const summaries = deposits.map(calculateDepositSummary);
  tbody.innerHTML = summaries
    .map(
      (d) => `
      <tr>
        <td>
          <div style="font-weight: 600;">${escapeHTML(d.name)}</div>
          <div class="text-muted" style="font-size: 0.75rem;">${TYPE_LABELS[d.type]}</div>
        </td>
        <td class="text-right tabular-nums">
          <div>${fmtTWD(d.totalPrincipal)}</div>
          ${d.type === 'installment' ? `<div class="text-muted" style="font-size: 0.75rem;">月存 ${fmtTWD(d.principal)}</div>` : ''}
        </td>
        <td class="text-right tabular-nums" style="font-weight: 600;">${d.annualRate.toFixed(3).replace(/\.?0+$/, '')}%</td>
        <td class="tabular-nums">
          <div>${d.termMonths} 個月</div>
          <div class="text-muted" style="font-size: 0.75rem;">${d.startDate} ~ ${d.maturityDate}</div>
        </td>
        <td class="text-right tabular-nums text-success" style="font-weight: 700;">${fmtTWD(d.totalInterest)}</td>
        <td class="text-right" style="white-space: nowrap;">
          <button type="button" data-action="edit" data-id="${d.id}" class="btn-link">編輯</button>
          <button type="button" data-action="delete" data-id="${d.id}" class="btn-link btn-link-danger">刪除</button>
        </td>
      </tr>
    `
    )
    .join('');
}

function renderMonthlyTab() {
  const targetYm = document.getElementById('inp-query-month').value;
  if (!targetYm) return;

  const report = getMonthlyInterestReport(deposits, targetYm);
  document.getElementById('m-total-interest').textContent = fmtTWD(report.totalInterest);
  document.getElementById('m-total-principal').textContent = fmtTWD(report.totalPrincipalReturned);

  const nhiEl = document.getElementById('m-nhi-status');
  if (report.nhiWarningCount > 0) {
    const feeTotal = report.items.reduce((s, i) => s + i.estimatedNhiFee, 0);
    nhiEl.innerHTML = `<span class="text-warning" style="font-weight: 700;">${report.nhiWarningCount} 筆達門檻</span> <span class="text-muted" style="font-size: 0.78rem;">(預估 2.11% 約 ${fmtTWD(feeTotal)})</span>`;
  } else {
    nhiEl.innerHTML = `<span class="text-success">無單筆達 2 萬元，免扣補充保費</span>`;
  }

  const tbody = document.getElementById('monthly-tbody');
  const emptyEl = document.getElementById('monthly-empty');
  if (report.items.length === 0) {
    emptyEl.classList.remove('hidden');
    tbody.innerHTML = '';
  } else {
    emptyEl.classList.add('hidden');
    tbody.innerHTML = report.items
      .map(
        (item) => `
        <tr>
          <td class="tabular-nums">${item.payDate}</td>
          <td style="font-weight: 600;">${escapeHTML(item.name)}</td>
          <td class="text-muted" style="font-size: 0.78rem;">${TYPE_LABELS[item.type]} (第 ${item.period}/${item.termMonths} 期)</td>
          <td class="text-right tabular-nums text-success" style="font-weight: 700;">${fmtTWD(item.interest)}</td>
          <td class="text-right tabular-nums">${item.principalReturned > 0 ? fmtTWD(item.principalReturned) : '-'}</td>
          <td class="text-right">
            ${
              item.nhiThresholdHit
                ? `<span class="badge badge-warning">健保 ~${fmtTWD(item.estimatedNhiFee)}</span>`
                : `<span class="text-muted" style="font-size: 0.75rem;">免扣</span>`
            }
          </td>
        </tr>
      `
      )
      .join('');
  }

  const proj = getMultiMonthProjection(deposits, targetYm, 12);
  const maxVal = Math.max(100, ...proj.map((p) => p.totalInterest));
  const chartEl = document.getElementById('projection-chart');
  chartEl.innerHTML = `
    <div class="chart-bars">
      ${proj
        .map((p) => {
          const pct = Math.max(4, Math.round((p.totalInterest / maxVal) * 100));
          const isSelected = p.yearMonth === targetYm;
          const label =
            p.totalInterest > 0
              ? p.totalInterest >= 1000
                ? (p.totalInterest / 1000).toFixed(1) + 'k'
                : p.totalInterest
              : '0';
          return `
            <button type="button" data-month="${p.yearMonth}" class="chart-col ${isSelected ? 'active' : ''}">
              <span class="tabular-nums" style="font-size: 0.72rem;">${label}</span>
              <div class="chart-bar" style="height: ${p.totalInterest === 0 ? 4 : pct}%;"></div>
              <span class="tabular-nums" style="font-size: 0.72rem;">${p.yearMonth.slice(2)}</span>
            </button>
          `;
        })
        .join('')}
    </div>
  `;
}

function renderWithdrawTab() {
  const neededAmount = Number(document.getElementById('inp-need-amount').value) || 0;
  const withdrawDate = document.getElementById('inp-withdraw-date').value;
  const rateRule = document.getElementById('inp-rate-rule').value;
  if (!withdrawDate) return;

  const result = findOptimalWithdrawals(deposits, neededAmount, withdrawDate, { rateRule });
  const bannerEl = document.getElementById('withdraw-summary-banner');
  const recEl = document.getElementById('withdraw-recommendations');

  if (result.evaluations.length === 0) {
    bannerEl.className = 'alert-banner';
    bannerEl.textContent = '目前沒有在該解約日可提領的有效定存。請先新增定存或調整解約日期。';
    recEl.innerHTML = '';
  } else if (!result.feasible) {
    bannerEl.className = 'alert-banner error';
    bannerEl.innerHTML = `<div><strong>總定存可取回金額不足：</strong>目前全部可解約定存合計實得 <strong>${fmtTWD(result.totalAvailable)}</strong>，距離需求 <strong>${fmtTWD(result.targetAmount)}</strong> 尚缺 <strong>${fmtTWD(result.shortfall)}</strong>。</div>`;
  } else {
    bannerEl.className = 'alert-banner success';
    bannerEl.innerHTML = `<div>目前共有 <strong>${result.evaluations.length}</strong> 筆可解約定存（最高可籌措 <strong>${fmtTWD(result.totalAvailable)}</strong>），已為您找出符合 <strong>${fmtTWD(result.targetAmount)}</strong> 需求的最適配解約組合：</div>`;
  }

  recEl.innerHTML = result.recommendations
    .map(
      (rec, idx) => `
      <div class="rec-card ${idx === 0 ? 'best' : ''}">
        <div style="display: flex; justify-content: space-between; align-items: center; gap: 6px;">
          <span class="badge ${idx === 0 ? 'badge-primary' : ''}">${escapeHTML(rec.label)}</span>
          <span class="text-muted" style="font-size: 0.75rem;">解約 ${rec.count} 筆</span>
        </div>
        <div class="grid-2" style="gap: 8px;">
          <div>
            <div class="kpi-label">總計實得現金</div>
            <div class="tabular-nums" style="font-size: 1.1rem; font-weight: 700;">${fmtTWD(rec.totalCash)}</div>
          </div>
          <div>
            <div class="kpi-label">放棄到期利息損失</div>
            <div class="tabular-nums text-error" style="font-size: 1.1rem; font-weight: 700;">-${fmtTWD(rec.totalLoss)}</div>
          </div>
        </div>
        <div class="text-muted" style="font-size: 0.78rem;">
          超出需求餘額：<strong class="tabular-nums" style="color: var(--text);">${fmtTWD(rec.excessCash)}</strong>
        </div>
        <div style="border-top: 1px solid var(--border); padding-top: 8px;">
          <div class="text-muted" style="font-size: 0.75rem; margin-bottom: 4px;">建議解約明細：</div>
          ${rec.selected
            .map(
              (ev) => `
              <div style="display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 4px 0; font-size: 0.8rem;">
                <div>
                  <div style="font-weight: 600;">${escapeHTML(ev.deposit.name)}</div>
                  <div class="text-muted" style="font-size: 0.72rem;">
                    ${ev.isMatured ? '已到期無損失' : `存滿 ${ev.fullMonths} 月・損失 ${fmtTWD(ev.interestLossVsMaturity)}`}
                  </div>
                </div>
                <div class="tabular-nums" style="font-weight: 600; white-space: nowrap;">${fmtTWD(ev.netCashReceived)}</div>
              </div>
            `
            )
            .join('')}
        </div>
      </div>
    `
    )
    .join('');

  const evalTbody = document.getElementById('withdraw-eval-tbody');
  const allEvals = deposits.map((d) => evaluateEarlyWithdrawal(d, withdrawDate, { rateRule }));
  evalTbody.innerHTML = allEvals
    .map((ev) => {
      if (!ev.eligible) {
        return `
          <tr class="text-muted">
            <td>${escapeHTML(ev.deposit.name)}</td>
            <td colspan="6" style="font-size: 0.8rem;">${escapeHTML(ev.reason)}（起息日 ${ev.deposit.startDate}）</td>
          </tr>
        `;
      }
      return `
        <tr>
          <td>
            <div style="font-weight: 600;">${escapeHTML(ev.deposit.name)}</div>
            <div class="text-muted" style="font-size: 0.75rem;">${TYPE_LABELS[ev.deposit.type]}・原利率 ${ev.deposit.annualRate}%</div>
          </td>
          <td class="text-right tabular-nums">
            ${ev.isMatured ? '<span class="text-success" style="font-weight: 600;">已到期</span>' : `${ev.elapsedDays} 天 (${ev.fullMonths} 月)`}
          </td>
          <td class="text-right tabular-nums">${ev.appliedAnnualRate.toFixed(3).replace(/\.?0+$/, '')}%</td>
          <td class="text-right tabular-nums text-success">${fmtTWD(ev.earlyInterest)}</td>
          <td class="text-right tabular-nums ${ev.clawbackAmount > 0 ? 'text-error' : 'text-muted'}">
            ${ev.clawbackAmount > 0 ? `-${fmtTWD(ev.clawbackAmount)}` : '-'}
          </td>
          <td class="text-right tabular-nums" style="font-weight: 700;">${fmtTWD(ev.netCashReceived)}</td>
          <td class="text-right tabular-nums ${ev.interestLossVsMaturity > 0 ? 'text-error' : 'text-success'}">
            ${ev.interestLossVsMaturity > 0 ? `-${fmtTWD(ev.interestLossVsMaturity)}` : 'NT$ 0'}
          </td>
        </tr>
      `;
    })
    .join('');
}

function renderRemindersTab() {
  const reminders = getMaturityReminders(deposits, getTodayStr(), alertDays);
  const tbody = document.getElementById('reminders-tbody');

  const statusBadge = (r) => {
    if (r.status === 'expired') return `<span class="badge badge-error">已到期 ${Math.abs(r.daysRemaining)} 天</span>`;
    if (r.status === 'due_today') return `<span class="badge badge-error">今日到期</span>`;
    if (r.status === 'urgent') return `<span class="badge badge-warning">緊急 (${r.daysRemaining} 天)</span>`;
    if (r.status === 'upcoming') return `<span class="badge badge-warning">即將到期</span>`;
    return `<span class="badge badge-success">計息中</span>`;
  };

  tbody.innerHTML = reminders
    .map(
      (r) => `
      <tr>
        <td>${statusBadge(r)}</td>
        <td style="font-weight: 600;">${escapeHTML(r.deposit.name)}</td>
        <td class="tabular-nums">${r.deposit.maturityDate}</td>
        <td class="text-right tabular-nums">${r.daysRemaining >= 0 ? `${r.daysRemaining} 天` : `-${Math.abs(r.daysRemaining)} 天`}</td>
        <td class="text-right tabular-nums" style="font-weight: 700;">${fmtTWD(r.deposit.maturityTotal)}</td>
      </tr>
    `
    )
    .join('');

  updateVaultStatusUI();
}

function updateVaultStatusUI() {
  const box = document.getElementById('vault-status-box');
  const label = document.getElementById('storage-status-label');
  const disableBtn = document.getElementById('btn-disable-vault');
  const lockNowBtn = document.getElementById('btn-lock-now');

  if (activePassphrase) {
    box.innerHTML = `<span class="text-success" style="font-weight: 700;">✅ 已啟用 AES-256-GCM 本機加密儲存</span><br><span class="text-muted">瀏覽器 localStorage 僅存放密文，重新整理頁面需輸入主密碼解鎖。</span>`;
    label.textContent = '🔒 已加密儲存於本機';
    disableBtn.classList.remove('hidden');
    lockNowBtn.classList.remove('hidden');
  } else {
    box.innerHTML = `<span class="text-warning" style="font-weight: 600;">⚠️ 目前為未加密本機儲存</span><br><span class="text-muted">資料僅存在您的瀏覽器（不會外傳），建議設定主密碼以防他人共用裝置時檢視。</span>`;
    label.textContent = '資料僅存於本機瀏覽器';
    disableBtn.classList.add('hidden');
    lockNowBtn.classList.add('hidden');
  }
}

function downloadFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function triggerBrowserNotifications() {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const reminders = getMaturityReminders(deposits, getTodayStr(), alertDays).filter((r) => r.needsAttention);
  if (reminders.length === 0) return;
  const first = reminders[0];
  new Notification('台幣定存到期提醒', {
    body: `共有 ${reminders.length} 筆定存即將到期，最近一筆：${first.deposit.name}（${first.deposit.maturityDate}）`,
    icon: './icon.svg',
  });
}

function renderBankOptions(keyword = '', preferCode = '') {
  const select = document.getElementById('inp-bank');
  const countEl = document.getElementById('bank-filter-count');
  const currentVal = preferCode || select.value;
  const matched = filterBanks(keyword);

  countEl.textContent = `顯示 ${matched.length} / ${TAIWAN_BANKS.length} 家銀行`;

  if (matched.length === 0) {
    select.innerHTML = '<option value="">查無符合的銀行，請調整關鍵字</option>';
    return;
  }

  select.innerHTML = matched
    .map(
      (b) =>
        `<option value="${b.code}">${b.code} ${escapeHTML(b.name)}${
          b.shortName && b.shortName !== b.name ? ` (${escapeHTML(b.shortName)})` : ''
        }</option>`
    )
    .join('');

  if (currentVal && matched.some((b) => b.code === currentVal)) {
    select.value = currentVal;
  } else {
    select.value = matched[0].code;
  }
}

function setDateMode(mode, convertCurrent = true) {
  const prevMode = document.getElementById('inp-date-mode').value || 'start';
  const dateInput = document.getElementById('inp-date');
  const termMonths = Math.max(1, Number(document.getElementById('inp-term').value) || 1);

  if (convertCurrent && prevMode !== mode && dateInput.value) {
    const resolved = resolveDepositDates({
      dateMode: prevMode,
      startDate: prevMode === 'start' ? dateInput.value : undefined,
      maturityDate: prevMode === 'maturity' ? dateInput.value : undefined,
      termMonths,
    });
    dateInput.value = mode === 'maturity' ? resolved.maturityDateStr : resolved.startDateStr;
  }

  document.getElementById('inp-date-mode').value = mode;
  document.getElementById('lbl-date').textContent = mode === 'maturity' ? '到息日（到期日）' : '起息日';
  document.getElementById('btn-mode-start').classList.toggle('badge-primary', mode === 'start');
  document.getElementById('btn-mode-maturity').classList.toggle('badge-primary', mode === 'maturity');
  updateSinglePreview();
}

function resetForm() {
  document.getElementById('edit-id').value = '';
  document.getElementById('deposit-form').reset();
  document.getElementById('inp-bank-filter').value = '';
  renderBankOptions('', '004');
  document.getElementById('inp-principal').value = 100000;
  document.getElementById('inp-rate').value = 1.70;
  document.getElementById('inp-term').value = 12;
  setDateMode('start', false);
  document.getElementById('inp-date').value = getTodayStr();
  document.getElementById('form-title').textContent = '新增台幣定存';
  document.getElementById('btn-submit-deposit').textContent = '加入定存清單';
  document.getElementById('btn-cancel-edit').classList.add('hidden');
  updateSinglePreview();
}

function renderPromoTab() {
  const promoDeadline = document.getElementById('inp-promo-deadline').value;
  const switchDate = document.getElementById('inp-promo-switch-date').value;
  if (!promoDeadline || !switchDate) return;

  const res = evaluatePromoDepositOpportunity(deposits, {
    promoName: document.getElementById('inp-promo-name').value.trim() || '優利定存專案',
    promoDeadline,
    switchDate,
    promoRate: Number(document.getElementById('inp-promo-rate').value) || 0,
    promoTermMonths: Number(document.getElementById('inp-promo-term').value) || 1,
    reinvestRate: Number(document.getElementById('inp-promo-reinvest').value) || 0,
    minAmount: Number(document.getElementById('inp-promo-min').value) || 0,
    maxAmount: Number(document.getElementById('inp-promo-max').value) || 0,
    rateRule: document.getElementById('inp-promo-rule').value,
  });

  const banner = document.getElementById('promo-verdict-banner');
  const cardsEl = document.getElementById('promo-summary-cards');

  if (deposits.length === 0) {
    banner.className = 'alert-banner';
    banner.textContent = '目前尚無定存資料，請先於「1. 定存清單與新增」加入定存。';
    cardsEl.innerHTML = '';
  } else if (res.recommendationMode === 'natural_only') {
    banner.className = 'alert-banner success';
    banner.innerHTML = `<div><strong>✅ 結論：來得及承作且無須解約！</strong>您有 <strong>${res.bestOverall.natItems.length}</strong> 筆定存於截止日前自然到期，可零損失轉存 <strong>${fmtTWD(res.bestOverall.investedInPromo)}</strong>（預估優利總息 <strong>${fmtTWD(res.bestOverall.promoInterest)}</strong>，較基準利率淨多賺 <strong>+${fmtTWD(res.bestOverall.totalNetAdvantage)}</strong>）。</div>`;
  } else if (res.recommendationMode === 'partial_break') {
    banner.className = 'alert-banner success';
    const earlyNames = res.bestOverall.earlyItems.map((e) => escapeHTML(e.deposit.name)).join('、');
    banner.innerHTML = `<div><strong>💡 結論：部分解約轉存更划算！</strong>建議保留其餘定存，將「<strong>${earlyNames}</strong>」提前解約${
      res.bestOverall.natItems.length > 0 ? `並搭配 ${res.bestOverall.natItems.length} 筆自然到期定存` : ''
    }，合計轉存 <strong>${fmtTWD(res.bestOverall.investedInPromo)}</strong>，扣除解約損失後同期間仍淨多賺 <strong class="text-success">+${fmtTWD(res.bestOverall.totalNetAdvantage)}</strong>。</div>`;
  } else {
    banner.className = 'alert-banner warning';
    banner.innerHTML = `<div><strong>🛑 結論：不建議提前解約轉存！</strong>手上沒有足夠的截止日前自然到期定存，且提前解約的利息損失大於優利方案所能補回的利差（或未達最低門檻），建議維持原定存不動。</div>`;
  }

  if (deposits.length > 0) {
    const nat = res.bestNaturalOnly;
    const best = res.bestOverall;
    cardsEl.innerHTML = `
      <div class="rec-card">
        <div class="kpi-label">僅用自然到期定存（零解約）</div>
        <div class="tabular-nums" style="font-size: 1.15rem; font-weight: 700;">可轉存 ${fmtTWD(nat.investedInPromo)}</div>
        <div class="text-muted" style="font-size: 0.78rem;">
          符合門檻：${nat.meetsMin ? '<span class="text-success">是</span>' : '<span class="text-error">未達最低門檻</span>'}<br>
          優利總息：${fmtTWD(nat.promoInterest)}｜淨多賺：<strong class="${nat.totalNetAdvantage >= 0 ? 'text-success' : 'text-error'}">${nat.totalNetAdvantage >= 0 ? '+' : ''}${fmtTWD(nat.totalNetAdvantage)}</strong>
        </div>
      </div>
      <div class="rec-card ${res.recommendationMode !== 'hold_all' ? 'best' : ''}">
        <div class="kpi-label">最佳建議組合（${res.recommendationMode === 'partial_break' ? '含部分解約' : res.recommendationMode === 'natural_only' ? '自然到期' : '維持原狀'}）</div>
        <div class="tabular-nums" style="font-size: 1.15rem; font-weight: 700;">${
          res.recommendationMode === 'hold_all' ? '維持原定存不動' : `轉存 ${fmtTWD(best.investedInPromo)}`
        }</div>
        <div class="text-muted" style="font-size: 0.78rem;">
          解約筆數：${best.earlyItems.length} 筆（解約損失 ${fmtTWD(best.totalEarlyLoss)}）<br>
          同期間淨效益：<strong class="${best.totalNetAdvantage > 0 ? 'text-success' : 'text-muted'}">${best.totalNetAdvantage > 0 ? '+' : ''}${fmtTWD(best.totalNetAdvantage)}</strong>
        </div>
      </div>
      <div class="rec-card">
        <div class="kpi-label">方案條件摘要</div>
        <div class="tabular-nums" style="font-size: 1.05rem; font-weight: 700;">${res.promoRate}% / ${res.promoTermMonths} 個月</div>
        <div class="text-muted" style="font-size: 0.78rem;">
          截止日：${res.promoDeadline}<br>
          門檻 / 上限：${res.minAmount > 0 ? fmtTWD(res.minAmount) : '不限'} ～ ${res.maxAmount > 0 ? fmtTWD(res.maxAmount) : '不限'}
        </div>
      </div>
    `;
  }

  // Natural Matured Table
  const natEmpty = document.getElementById('promo-natural-empty');
  const natWrap = document.getElementById('promo-natural-wrap');
  const natTbody = document.getElementById('promo-natural-tbody');
  if (res.naturalMatured.length === 0) {
    natEmpty.classList.remove('hidden');
    natWrap.classList.add('hidden');
    natTbody.innerHTML = '';
  } else {
    natEmpty.classList.add('hidden');
    natWrap.classList.remove('hidden');
    natTbody.innerHTML = res.naturalMatured
      .map(
        (m) => `
        <tr>
          <td style="font-weight: 600;">${escapeHTML(m.deposit.name)}</td>
          <td class="tabular-nums">${m.deposit.maturityDate}</td>
          <td class="text-right tabular-nums"><span class="badge badge-success">提前 ${m.daysToDeadline} 天</span></td>
          <td class="text-right tabular-nums">${fmtTWD(m.availableCash)}</td>
          <td class="text-right tabular-nums text-success">${fmtTWD(m.promoInterest)}</td>
          <td class="text-right tabular-nums text-success" style="font-weight: 700;">+${fmtTWD(m.netAdvantage)}</td>
        </tr>
      `
      )
      .join('');
  }

  // Early Candidates Table
  const earlyEmpty = document.getElementById('promo-early-empty');
  const earlyWrap = document.getElementById('promo-early-wrap');
  const earlyTbody = document.getElementById('promo-early-tbody');
  if (res.earlyCandidates.length === 0) {
    earlyEmpty.classList.remove('hidden');
    earlyWrap.classList.add('hidden');
    earlyTbody.innerHTML = '';
  } else {
    earlyEmpty.classList.add('hidden');
    earlyWrap.classList.remove('hidden');
    const selectedEarlyIds = new Set(res.bestOverall.earlyItems.map((x) => x.deposit.id));
    earlyTbody.innerHTML = res.earlyCandidates
      .map((c) => {
        const isPicked = res.recommendationMode === 'partial_break' && selectedEarlyIds.has(c.deposit.id);
        return `
          <tr>
            <td>
              <div style="font-weight: 600;">${escapeHTML(c.deposit.name)}</div>
              <div class="text-muted" style="font-size: 0.75rem;">原利率 ${c.deposit.annualRate}%・存滿 ${c.evaluation.fullMonths} 月</div>
            </td>
            <td class="tabular-nums">
              <div>${c.deposit.maturityDate}</div>
              <div class="text-muted" style="font-size: 0.75rem;">晚截止日 ${c.daysAfterDeadline} 天</div>
            </td>
            <td class="text-right tabular-nums">${fmtTWD(c.availableCash)}</td>
            <td class="text-right tabular-nums text-error">-${fmtTWD(c.earlyLoss)}</td>
            <td class="text-right tabular-nums text-success">${fmtTWD(c.promoInterest)}</td>
            <td class="text-right tabular-nums ${c.netAdvantage > 0 ? 'text-success' : 'text-error'}" style="font-weight: 700;">
              ${c.netAdvantage > 0 ? '+' : ''}${fmtTWD(c.netAdvantage)}
            </td>
            <td class="text-right">
              ${
                isPicked
                  ? '<span class="badge badge-primary">推薦解約轉存</span>'
                  : c.worthBreaking
                  ? '<span class="badge badge-success">單筆划算（未選入/超額）</span>'
                  : '<span class="badge badge-error">解約不划算</span>'
              }
            </td>
          </tr>
        `;
      })
      .join('');
  }
}

const bankOptionsCache = new Map();
function bankSelectOptionsHTML(selectedCode = '') {
  const key = selectedCode || '';
  if (bankOptionsCache.has(key)) return bankOptionsCache.get(key);
  const html = TAIWAN_BANKS.map(
    (b) =>
      `<option value="${b.code}" ${b.code === key ? 'selected' : ''}>${b.code} ${escapeHTML(b.shortName)}</option>`
  ).join('');
  bankOptionsCache.set(key, html);
  return html;
}

function formatBankLabel(code) {
  if (!code || code === 'OTHER') return '他行 / 未指定銀行';
  const b = findBankByCode(code);
  return b ? `${b.code} ${b.shortName}` : code;
}

function renderJointCashBuckets() {
  const wrap = document.getElementById('joint-cash-list');
  if (jointCashBuckets.length === 0) {
    wrap.innerHTML = '<div class="text-muted" style="font-size: 0.78rem;">尚未設定活存資金，可點右上角「+ 新增活存」。</div>';
    return;
  }
  wrap.innerHTML = jointCashBuckets
    .map(
      (b, idx) => `
      <div style="display: grid; grid-template-columns: 1fr 140px auto; gap: 6px; align-items: center;">
        <select data-cash-idx="${idx}" data-field="bankCode" class="form-control" style="padding: 5px 8px; font-size: 0.8rem;">
          ${bankSelectOptionsHTML(b.bankCode || '004')}
        </select>
        <input type="number" data-cash-idx="${idx}" data-field="amount" class="form-control tabular-nums" style="padding: 5px 8px; font-size: 0.8rem;" min="0" step="10000" value="${b.amount}" placeholder="金額 (NT$)" />
        <button type="button" data-del-cash="${idx}" class="btn btn-sm btn-danger" title="移除">✕</button>
      </div>
    `
    )
    .join('');
}

function renderJointNeeds() {
  const wrap = document.getElementById('joint-needs-list');
  if (jointNeeds.length === 0) {
    wrap.innerHTML = '<div class="text-muted" style="font-size: 0.78rem;">尚無用錢需求（僅評估優利方案調度）。</div>';
    return;
  }
  wrap.innerHTML = jointNeeds
    .map(
      (n, idx) => `
      <div style="display: grid; grid-template-columns: 1fr 130px 110px auto; gap: 6px; align-items: center;">
        <input type="text" data-need-idx="${idx}" data-field="name" class="form-control" style="padding: 5px 8px; font-size: 0.8rem;" value="${escapeHTML(n.name)}" placeholder="用款名稱" />
        <input type="date" data-need-idx="${idx}" data-field="date" class="form-control tabular-nums" style="padding: 5px 6px; font-size: 0.8rem;" value="${n.date}" />
        <input type="number" data-need-idx="${idx}" data-field="amount" class="form-control tabular-nums" style="padding: 5px 6px; font-size: 0.8rem;" min="1000" step="10000" value="${n.amount}" />
        <button type="button" data-del-need="${idx}" class="btn btn-sm btn-danger" title="移除">✕</button>
      </div>
    `
    )
    .join('');
}

function renderJointPromos() {
  const wrap = document.getElementById('joint-promos-list');
  if (jointPromos.length === 0) {
    wrap.innerHTML = '<div class="text-muted" style="font-size: 0.78rem;">尚無優利方案（僅排程用錢需求）。</div>';
    return;
  }
  wrap.innerHTML = jointPromos
    .map(
      (p, idx) => `
      <div class="card" style="padding: 8px 10px; box-shadow: none;">
        <div style="display: flex; justify-content: space-between; align-items: center; gap: 6px; margin-bottom: 6px;">
          <input type="text" data-promo-idx="${idx}" data-field="name" class="form-control" style="padding: 4px 8px; font-size: 0.8rem; font-weight: 600;" value="${escapeHTML(p.name)}" placeholder="方案名稱" />
          <button type="button" data-del-promo="${idx}" class="btn btn-sm btn-danger" title="移除">✕</button>
        </div>
        <div style="display: grid; grid-template-columns: 1fr auto; gap: 8px; align-items: center; margin-bottom: 6px; font-size: 0.76rem;">
          <label>承作銀行
            <select data-promo-idx="${idx}" data-field="bankCode" class="form-control" style="padding: 4px 6px; font-size: 0.78rem;">
              ${bankSelectOptionsHTML(p.bankCode || '823')}
            </select>
          </label>
          <label style="display: inline-flex; align-items: center; gap: 5px; margin-top: 14px; cursor: pointer;">
            <input type="checkbox" data-promo-idx="${idx}" data-field="requireNewFunds" ${p.requireNewFunds !== false ? 'checked' : ''} />
            <span>限新資金</span>
          </label>
        </div>
        <div style="display: grid; grid-template-columns: repeat(2, 1fr); gap: 6px; font-size: 0.75rem;">
          <label>開放起日<input type="date" data-promo-idx="${idx}" data-field="startDate" class="form-control tabular-nums" style="padding: 4px 6px; font-size: 0.78rem;" value="${p.startDate}" /></label>
          <label>截止日<input type="date" data-promo-idx="${idx}" data-field="deadline" class="form-control tabular-nums" style="padding: 4px 6px; font-size: 0.78rem;" value="${p.deadline}" /></label>
          <label>年利率 (%)<input type="number" step="0.01" min="0.01" data-promo-idx="${idx}" data-field="rate" class="form-control tabular-nums" style="padding: 4px 6px; font-size: 0.78rem;" value="${p.rate}" /></label>
          <label>存期 (月)<input type="number" min="1" max="60" data-promo-idx="${idx}" data-field="termMonths" class="form-control tabular-nums" style="padding: 4px 6px; font-size: 0.78rem;" value="${p.termMonths}" /></label>
          <label>最低起存額度 (單筆門檻)<input type="number" min="0" step="10000" data-promo-idx="${idx}" data-field="minAmount" class="form-control tabular-nums" style="padding: 4px 6px; font-size: 0.78rem;" value="${p.minAmount}" /></label>
          <label>總金額上限 (0=不限)<input type="number" min="0" step="10000" data-promo-idx="${idx}" data-field="maxAmount" class="form-control tabular-nums" style="padding: 4px 6px; font-size: 0.78rem;" value="${p.maxAmount}" /></label>
          <label style="grid-column: span 2;">存入次數上限 (0=不限，1=限存1次)<input type="number" min="0" step="1" data-promo-idx="${idx}" data-field="maxDeposits" class="form-control tabular-nums" style="padding: 4px 6px; font-size: 0.78rem;" value="${p.maxDeposits ?? 0}" /></label>
        </div>
      </div>
    `
    )
    .join('');
}

function renderJointDesignatedPairs(best = null) {
  const wrap = document.getElementById('joint-designated-list');
  if (!wrap) return;
  const pairs = getRequiredTransferPairs(deposits, jointPromos, {
    cashBuckets: jointCashBuckets,
    brokerage: jointBrokerage,
    transit: jointTransit,
    actualTransfers: best ? best.transfers : [],
    actualDcaTransfers: best ? best.dcaTransfers : [],
  });
  if (pairs.length === 0) {
    wrap.innerHTML =
      '<div class="text-muted" style="font-size: 0.78rem;">目前尚無需跨行調度的銀行路徑（同銀行互轉免約定）。</div>';
    return;
  }
  const needBindingPairs = pairs.filter((p) => !p.interestOnlyPath);
  const usedPairs = pairs.filter((p) => p.usedCount > 0);
  const interestOnlyCount = usedPairs.filter((p) => p.interestOnlyPath).length;
  const usedNeedBinding = needBindingPairs.filter((p) => p.usedCount > 0);
  const unboundUsed = usedNeedBinding.filter((p) => !jointDesignatedPairs[p.key]);

  if (needBindingPairs.length === 0) {
    wrap.innerHTML = `<div class="text-success" style="font-size: 0.78rem;">本次排程跨行路徑皆為僅利息轉入（共 ${interestOnlyCount} 條免綁約定），無需設定約定轉帳帳戶。</div>`;
    return;
  }

  const summaryHtml = `<div style="width: 100%; font-size: 0.76rem; margin-bottom: 4px;" class="text-muted">
    需綁定約定路徑共 <strong>${needBindingPairs.length}</strong> 條（本次排程實際會用到 <strong>${usedNeedBinding.length}</strong> 條，尚未約定 <strong class="${
    unboundUsed.length > 0 ? 'text-error' : 'text-success'
  }">${unboundUsed.length}</strong> 條${
    interestOnlyCount > 0 ? `；另有 <strong class="text-success">${interestOnlyCount}</strong> 條僅利息轉入免綁約定已隱藏` : ''
  }）
  </div>`;

  wrap.innerHTML =
    summaryHtml +
    needBindingPairs
      .map((p) => {
        const checked = Boolean(jointDesignatedPairs[p.key]);
        return `
        <label style="display: inline-flex; align-items: center; gap: 6px; padding: 6px 10px; border: 1px solid ${
          checked
            ? 'var(--primary)'
            : p.usedCount > 0
            ? 'var(--warning, #d97706)'
            : 'var(--border)'
        }; border-radius: 8px; background: ${
          checked ? 'rgba(37, 99, 235, 0.06)' : 'var(--bg-card)'
        }; cursor: pointer; font-size: 0.8rem;" title="${escapeHTML(p.reason)}">
          <input type="checkbox" data-designated-key="${escapeHTML(p.key)}" ${checked ? 'checked' : ''} />
          <span><strong>${escapeHTML(formatBankLabel(p.fromBankCode))}</strong> → <strong>${escapeHTML(
          formatBankLabel(p.toBankCode)
        )}</strong></span>
          ${
            p.usedCount > 0
              ? `<span class="badge badge-primary" style="font-size: 0.68rem;">本次用到 ${p.usedCount} 次</span>`
              : ''
          }
          <span class="badge ${checked ? 'badge-success' : 'badge-warning'}" style="font-size: 0.7rem;">
            ${checked ? '已約定・當日' : '未約定・2營業日'}
          </span>
        </label>
      `;
      })
      .join('');
}

let lastJointRenderKey = '';
let jointRenderTimer = null;
function scheduleRenderJointTab(delay = 160) {
  if (jointRenderTimer) clearTimeout(jointRenderTimer);
  jointRenderTimer = setTimeout(() => {
    jointRenderTimer = null;
    renderJointTab();
  }, delay);
}

function renderJointTab(force = false) {
  if (jointRenderTimer) {
    clearTimeout(jointRenderTimer);
    jointRenderTimer = null;
  }

  const planStartDate = getTodayStr();
  jointReinvestRate = Number(document.getElementById('inp-joint-reinvest').value) || 0;
  jointRateRule = document.getElementById('inp-joint-rule').value;
  jointPreferZeroFee = document.getElementById('inp-joint-zero-fee').checked;
  jointBrokerage = {
    enabled: document.getElementById('inp-dca-enabled').checked,
    bankCode: document.getElementById('inp-dca-bank').value || '808',
    dcaDay: Math.min(31, Math.max(1, Number(document.getElementById('inp-dca-day').value) || 25)),
  };
  jointTransit = {
    enabled: document.getElementById('inp-transit-enabled').checked,
    bankCode: document.getElementById('inp-transit-bank').value || '812',
    freeTransfersPerMonth: Math.max(1, Number(document.getElementById('inp-transit-free').value) || 10),
  };

  const renderKey = JSON.stringify({
    planStartDate,
    deposits,
    jointCashBuckets,
    jointBrokerage,
    jointTransit,
    jointDesignatedPairs,
    jointReinvestRate,
    jointRateRule,
    jointPreferZeroFee,
    jointNeeds,
    jointPromos,
  });
  if (!force && renderKey === lastJointRenderKey) {
    return;
  }
  lastJointRenderKey = renderKey;

  const bucketsKey = JSON.stringify(jointCashBuckets);
  const needsKey = JSON.stringify(jointNeeds);
  const promosKey = JSON.stringify(jointPromos);
  if (force || bucketsKey !== window._lastBucketsKey) {
    window._lastBucketsKey = bucketsKey;
    renderJointCashBuckets();
  }
  if (force || needsKey !== window._lastNeedsKey) {
    window._lastNeedsKey = needsKey;
    renderJointNeeds();
  }
  if (force || promosKey !== window._lastPromosKey) {
    window._lastPromosKey = promosKey;
    renderJointPromos();
  }

  const dcaBadge = document.getElementById('badge-dca-status');
  const dcaFields = document.getElementById('dca-fields-wrap');
  if (dcaBadge) {
    dcaBadge.textContent = jointBrokerage.enabled ? '已啟用' : '未啟用（請勾選）';
    dcaBadge.className = `badge ${jointBrokerage.enabled ? 'badge-success' : 'badge-warning'}`;
  }
  if (dcaFields) dcaFields.style.opacity = jointBrokerage.enabled ? '1' : '0.55';

  const trBadge = document.getElementById('badge-transit-status');
  const trFields = document.getElementById('transit-fields-wrap');
  if (trBadge) {
    trBadge.textContent = jointTransit.enabled ? '已啟用' : '未啟用（請勾選）';
    trBadge.className = `badge ${jointTransit.enabled ? 'badge-success' : 'badge-warning'}`;
  }
  if (trFields) trFields.style.opacity = jointTransit.enabled ? '1' : '0.55';

  const totalLiquidCash = jointCashBuckets.reduce((s, b) => s + Math.max(0, Number(b.amount) || 0), 0);
  renderJointDesignatedPairs(window._lastJointBest || null);

  const jointOptions = {
    planStartDate,
    cashBuckets: jointCashBuckets,
    brokerage: jointBrokerage,
    transit: jointTransit,
    designatedPairs: jointDesignatedPairs,
    reinvestRate: jointReinvestRate,
    rateRule: jointRateRule,
    preferZeroFee: jointPreferZeroFee,
  };

  if (deposits.length === 0 && totalLiquidCash <= 0) {
    applyJointResult(
      {
        best: {
          feasible: true,
          breakMap: {},
          promoEntries: [],
          transfers: [],
          dcaTransfers: [],
          monthlyBankInterestSummary: [],
          finalBankBalances: [],
          timeline: [],
        },
        netGainVsBaseline: 0,
      },
      0
    );
    return;
  }

  const banner = document.getElementById('joint-verdict-banner');
  if (banner) {
    banner.className = 'alert-banner';
    banner.textContent = '⏳ 正在背景計算最佳資金與優利排程...';
  }

  const reqId = (window._jointReqSeq = (window._jointReqSeq || 0) + 1);
  runJointPlannerAsync(deposits, jointNeeds, jointPromos, jointOptions)
    .then((result) => {
      if (reqId !== window._jointReqSeq) return;
      applyJointResult(result, totalLiquidCash);
    })
    .catch(() => {
      if (reqId !== window._jointReqSeq) return;
      const result = solveJointCashflowAndPromo(deposits, jointNeeds, jointPromos, jointOptions);
      applyJointResult(result, totalLiquidCash);
    });
}

let _plannerWorker = null;
let _plannerWorkerDisabled = false;
const _workerPending = new Map();

function getPlannerWorker() {
  if (_plannerWorkerDisabled || typeof Worker === 'undefined') return null;
  if (_plannerWorker) return _plannerWorker;
  try {
    _plannerWorker = new Worker('./planner-worker.js', { type: 'module' });
    _plannerWorker.addEventListener('message', (e) => {
      const { id, ok, result, error } = e.data || {};
      const entry = _workerPending.get(id);
      if (!entry) return;
      _workerPending.delete(id);
      if (ok) entry.resolve(result);
      else entry.reject(new Error(error || 'Worker error'));
    });
    _plannerWorker.addEventListener('error', () => {
      _plannerWorkerDisabled = true;
      _plannerWorker = null;
      for (const [, entry] of _workerPending.entries()) {
        entry.reject(new Error('Worker failed'));
      }
      _workerPending.clear();
    });
    return _plannerWorker;
  } catch {
    _plannerWorkerDisabled = true;
    return null;
  }
}

function runJointPlannerAsync(deps, needs, promos, options) {
  const worker = getPlannerWorker();
  if (worker) {
    const id = (window._workerMsgId = (window._workerMsgId || 0) + 1);
    return new Promise((resolve, reject) => {
      _workerPending.set(id, { resolve, reject });
      worker.postMessage({
        id,
        deposits: deps,
        cashNeeds: needs,
        promoPlans: promos,
        options,
      });
    });
  }
  return new Promise((resolve) => {
    setTimeout(() => {
      resolve(solveJointCashflowAndPromo(deps, needs, promos, options));
    }, 0);
  });
}

function applyJointResult(result, totalLiquidCash) {
  const banner = document.getElementById('joint-verdict-banner');
  const transferBanner = document.getElementById('joint-transfers-summary');
  const cardsEl = document.getElementById('joint-summary-cards');
  const bankIntWrap = document.getElementById('joint-bank-interest-wrap');
  const bankIntTbody = document.getElementById('joint-bank-interest-tbody');
  const tbody = document.getElementById('joint-timeline-tbody');

  const best = result.best;
  window._lastJointResult = result;
  window._lastJointBest = best;
  renderJointDesignatedPairs(best);
  const breakEntries = Object.entries(best.breakMap);

  if (deposits.length === 0 && totalLiquidCash <= 0) {
    banner.className = 'alert-banner';
    banner.textContent = '目前尚無定存與可用活存資料，請先新增定存或加入可用活存資金。';
    transferBanner.classList.add('hidden');
    bankIntWrap.classList.add('hidden');
    cardsEl.innerHTML = '';
    tbody.innerHTML = '';
    return;
  }

  if (!best.feasible) {
    banner.className = 'alert-banner error';
    banner.innerHTML = `<div><strong>⚠️ 現有資金不足以支應所有用錢需求！</strong>即使納入活存與提前解約仍存在最大資金缺口 <strong>${fmtTWD(best.maxShortfall)}</strong>，請檢查用款日期或金額。</div>`;
  } else if (breakEntries.length === 0) {
    banner.className = 'alert-banner success';
    banner.innerHTML = `<div><strong>✅ 最佳策略：無須提前解約！</strong>現有活存（${fmtTWD(totalLiquidCash)}）與定存自然到期即可滿足全部用款需求，並可承作 <strong>${best.promoEntries.length}</strong> 次優利方案（較無優利方案期末多賺 <strong>+${fmtTWD(Math.max(0, result.netGainVsBaseline))}</strong>）。</div>`;
  } else {
    const breakText = breakEntries
      .map(([id, dt]) => {
        const dep = deposits.find((d) => d.id === id);
        return `<strong>${dt}</strong> 解約「${escapeHTML(dep ? dep.name : id)}」`;
      })
      .join('；');
    banner.className = 'alert-banner success';
    banner.innerHTML = `<div><strong>💡 最佳聯合排程：</strong>建議 ${breakText}，搭配可用活存 <strong>${fmtTWD(totalLiquidCash)}</strong>，即可滿足全部用款並把握優利方案（期末總資產 <strong>${fmtTWD(best.finalCashWealth)}</strong>，較不調度淨多賺 <strong class="text-success">+${fmtTWD(result.netGainVsBaseline)}</strong>）。</div>`;
  }

  // 跨行匯入動作彙整
  const transfers = best.transfers || [];
  const dcaList = best.dcaTransfers || [];
  if (best.promoEntries.length === 0 && dcaList.length === 0) {
    transferBanner.classList.add('hidden');
  } else if (transfers.length === 0 && dcaList.every((d) => d.isIntraBank)) {
    transferBanner.className = 'alert-banner success';
    transferBanner.classList.remove('hidden');
    transferBanner.innerHTML = `<div><strong>🔀 轉帳免手續費檢核：</strong>優利方案與證券戶皆為本行資金運作，<strong>無須跨行匯入與手續費</strong>！</div>`;
  } else if (transfers.length > 0) {
    transferBanner.className = 'alert-banner warning';
    transferBanner.classList.remove('hidden');
    transferBanner.innerHTML = `<div><strong>🔀 跨行調度／轉運匯款動作（共 ${transfers.length} 筆）：</strong><ul style="margin: 6px 0 0 18px; padding: 0;">${transfers
      .map(
        (t) =>
          `<li><span class="tabular-nums">${t.date}</span>：從 <strong>${escapeHTML(formatBankLabel(t.fromBankCode))}</strong> 匯入 <strong class="tabular-nums">${fmtTWD(t.amount)}</strong> 至 <strong>${escapeHTML(formatBankLabel(t.toBankCode))}</strong>（${t.note ? `${escapeHTML(t.note)}｜` : ''}${escapeHTML(t.promoName)}・${t.isFree ? '免手續費' : '⚠️ 超次手續費 NT$ 15'}・${t.noDesignatedNeeded ? '💚 免綁約定・僅利息轉入當日到帳' : t.isDesignated ? '✅ 已約定當日到帳' : `⏳ 未約定等 2 營業日，預計 <span class="tabular-nums">${t.arrivalDate}</span> 到帳`}${t.fromBankBalanceBefore !== undefined ? `｜該行匯出前餘額 <span class="tabular-nums">${fmtTWD(t.fromBankBalanceBefore)}</span> → 匯出後 <span class="tabular-nums">${fmtTWD(t.fromBankBalanceAfter)}</span>` : ''}）</li>`
      )
      .join('')}</ul></div>`;
  } else {
    transferBanner.classList.add('hidden');
  }

  const bankBalText =
    Array.isArray(best.finalBankBalances) && best.finalBankBalances.length > 0
      ? best.finalBankBalances
          .map((b) => `${escapeHTML(formatBankLabel(b.bankCode))} ${fmtTWD(b.amount)}`)
          .join('｜')
      : '無';

  cardsEl.innerHTML = `
    <div class="rec-card best">
      <div class="kpi-label">期末總資產（銀行現金＋證券投入，至 ${best.horizonDate}）</div>
      <div class="tabular-nums" style="font-size: 1.2rem; font-weight: 700;">${fmtTWD(best.finalCashWealth)}</div>
      <div class="text-muted" style="font-size: 0.78rem;">
        銀行現金 ${fmtTWD(best.finalBankCash)}・已轉證券戶 <strong class="text-success">${fmtTWD(best.totalBrokerageInvested || 0)}</strong>
      </div>
      <div class="text-muted" style="font-size: 0.72rem; margin-top: 4px;">
        各銀行餘額：${bankBalText}
      </div>
    </div>
    <div class="rec-card">
      <div class="kpi-label">提前解約與優利收益</div>
      <div class="tabular-nums" style="font-size: 1.2rem; font-weight: 700;">解約 ${breakEntries.length} 筆 / 優利 ${best.promoEntries.length} 筆</div>
      <div class="text-muted" style="font-size: 0.78rem;">
        優利總息 <strong class="text-success">+${fmtTWD(best.totalPromoInterest)}</strong>・解約損失 <strong class="text-error">-${fmtTWD(best.totalEarlyLoss)}</strong>
      </div>
    </div>
    <div class="rec-card">
      <div class="kpi-label">跨行轉帳與手續費統計</div>
      <div class="tabular-nums" style="font-size: 1.2rem; font-weight: 700;">手續費 ${fmtTWD(best.totalTransferFees || 0)}</div>
      <div class="text-muted" style="font-size: 0.78rem;">
        跨行調度 ${transfers.length} 筆・證券定期定額 ${dcaList.length} 筆
      </div>
    </div>
  `;

  // 各銀行每月累計總利息明細表
  const bankIntList = best.monthlyBankInterestSummary || [];
  if (bankIntList.length === 0) {
    bankIntWrap.classList.add('hidden');
    bankIntTbody.innerHTML = '';
  } else {
    bankIntWrap.classList.remove('hidden');
    bankIntTbody.innerHTML = bankIntList
      .map(
        (m) => `
        <tr>
          <td class="tabular-nums">${m.yearMonth}</td>
          <td style="font-weight: 600;">${escapeHTML(formatBankLabel(m.bankCode))}</td>
          <td class="text-right tabular-nums text-success" style="font-weight: 700;">${fmtTWD(m.totalInterest)}</td>
          <td class="text-right tabular-nums">${m.sweptAmount > 0 ? fmtTWD(m.sweptAmount) : '-'}</td>
          <td class="text-muted" style="font-size: 0.78rem;">
            ${m.sweptDate ? `<span class="tabular-nums">${m.sweptDate}</span>・` : ''}${escapeHTML(m.sweepMode)}
          </td>
        </tr>
      `
      )
      .join('');
  }

  if (best.timeline.length === 0) {
    tbody.innerHTML = '<tr><td colspan="5" class="text-muted" style="text-align:center;">尚無排程事件</td></tr>';
    return;
  }

  const typeBadge = (t) => {
    if (t === 'initial_cash') return '<span class="badge badge-success">可用活存</span>';
    if (t === 'early_break') return '<span class="badge badge-warning">提前解約</span>';
    if (t === 'maturity') return '<span class="badge badge-success">自然到期</span>';
    if (t === 'cash_need') return '<span class="badge badge-error">支付用款</span>';
    if (t === 'transit_sweep') return '<span class="badge badge-warning">匯集轉運</span>';
    if (t === 'promo_forward') return '<span class="badge badge-primary">轉運分撥</span>';
    if (t === 'dca_transfer') return '<span class="badge badge-primary">證券定期定額</span>';
    if (t === 'promo_invest') return '<span class="badge badge-primary">轉存優利</span>';
    if (t === 'promo_maturity') return '<span class="badge badge-success">優利到期</span>';
    return '<span class="badge">月配息</span>';
  };

  tbody.innerHTML = best.timeline
    .map(
      (ev) => `
      <tr>
        <td class="tabular-nums" style="white-space: nowrap;">${ev.date}</td>
        <td>
          <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
            ${typeBadge(ev.type)}
            <span style="font-weight: 600;">${escapeHTML(ev.title)}</span>
          </div>
        </td>
        <td class="text-right tabular-nums ${ev.delta >= 0 ? 'text-success' : 'text-error'}" style="font-weight: 700; white-space: nowrap;">
          ${ev.delta >= 0 ? '+' : ''}${fmtTWD(ev.delta)}
        </td>
        <td class="text-right tabular-nums" style="font-weight: 600; white-space: nowrap;">${fmtTWD(ev.cashAfter)}</td>
        <td class="text-muted" style="font-size: 0.78rem;">${escapeHTML(ev.detail || '')}</td>
      </tr>
    `
    )
    .join('');
}

function updateBudgetSummaryOnly() {
  const res = calculateMonthlyBudget(budgetConfig);
  const totalIncEl = document.getElementById('budget-total-income');
  const totalExpEl = document.getElementById('budget-total-expense');
  const dispEl = document.getElementById('budget-disposable');
  const annualEl = document.getElementById('budget-annual-info');
  const extraSubEl = document.getElementById('budget-extra-income-subtotal');
  const expSubEl = document.getElementById('budget-fixed-expense-subtotal');
  const statusBadge = document.getElementById('budget-status-badge');
  const ratioLabel = document.getElementById('budget-ratio-label');
  const expBar = document.getElementById('budget-expense-bar');
  const dispBar = document.getElementById('budget-disposable-bar');
  const hintEl = document.getElementById('budget-deposit-hint');

  if (totalIncEl) totalIncEl.textContent = fmtTWD(res.totalIncome);
  if (totalExpEl) totalExpEl.textContent = fmtTWD(res.totalExpense);
  if (extraSubEl) extraSubEl.textContent = fmtTWD(res.extraIncomeTotal);
  if (expSubEl) expSubEl.textContent = fmtTWD(res.totalExpense);

  if (dispEl) {
    dispEl.textContent = fmtTWD(res.disposableBalance);
    dispEl.className = `kpi-value tabular-nums ${res.disposableBalance >= 0 ? 'text-success' : 'text-error'}`;
  }
  if (annualEl) {
    annualEl.textContent = `${res.savingsRate}% / ${fmtTWD(res.annualDisposable)}`;
  }
  if (statusBadge) {
    if (res.disposableBalance > 0) {
      statusBadge.className = 'badge badge-success';
      statusBadge.textContent = '收支有餘裕';
    } else if (res.disposableBalance === 0) {
      statusBadge.className = 'badge badge-primary';
      statusBadge.textContent = '收支平衡';
    } else {
      statusBadge.className = 'badge badge-error';
      statusBadge.textContent = '⚠️ 固定支出大於收入';
    }
  }

  const clampedExpPct = res.totalIncome > 0 ? Math.min(100, Math.max(0, res.expenseRatio)) : 0;
  const clampedDispPct = res.totalIncome > 0 && res.disposableBalance > 0 ? Math.max(0, 100 - clampedExpPct) : 0;
  if (expBar) expBar.style.width = `${clampedExpPct}%`;
  if (dispBar) dispBar.style.width = `${clampedDispPct}%`;
  if (ratioLabel) {
    ratioLabel.textContent = `固定支出佔比 ${res.expenseRatio}%・可支配餘額佔比 ${Math.max(0, res.savingsRate)}%`;
  }
  if (hintEl) {
    if (res.disposableBalance > 0) {
      hintEl.innerHTML = `💡 若將每月剩餘可支配餘額 <strong class="text-success">${fmtTWD(
        res.disposableBalance
      )}</strong> 投入零存整付或定期儲蓄，一年可累積 <strong class="text-success">${fmtTWD(
        res.annualDisposable
      )}</strong> 本金。`;
    } else if (res.disposableBalance < 0) {
      hintEl.innerHTML = `<span class="text-error">⚠️ 本月固定支出超出收入 ${fmtTWD(
        Math.abs(res.disposableBalance)
      )}，建議檢視固定支出項目或補入額外收入來源。</span>`;
    } else {
      hintEl.textContent = '目前單月收支剛好打平，尚無額外可支配餘額。';
    }
  }
}

function renderBudgetItemRows() {
  const incWrap = document.getElementById('budget-extra-incomes-list');
  if (incWrap) {
    if (budgetConfig.extraIncomes.length === 0) {
      incWrap.innerHTML = '<div class="text-muted" style="font-size: 0.78rem;">尚無額外收入款項，可點擊右上方「+ 新增額外收入」。</div>';
    } else {
      incWrap.innerHTML = budgetConfig.extraIncomes
        .map(
          (item, idx) => `
          <div style="display: grid; grid-template-columns: 1fr 120px auto; gap: 6px; align-items: center;">
            <input type="text" data-budget-kind="income" data-idx="${idx}" data-field="name" class="form-control" style="padding: 5px 8px; font-size: 0.82rem;" placeholder="收入項目名稱" value="${escapeHTML(
              item.name || ''
            )}" />
            <input type="number" min="0" step="500" data-budget-kind="income" data-idx="${idx}" data-field="amount" class="form-control tabular-nums" style="padding: 5px 8px; font-size: 0.82rem;" placeholder="金額" value="${
              item.amount
            }" />
            <button type="button" data-del-budget-kind="income" data-idx="${idx}" class="btn btn-sm btn-danger" title="移除">✕</button>
          </div>`
        )
        .join('');
    }
  }

  const expWrap = document.getElementById('budget-fixed-expenses-list');
  if (expWrap) {
    if (budgetConfig.fixedExpenses.length === 0) {
      expWrap.innerHTML = '<div class="text-muted" style="font-size: 0.78rem;">尚無固定支出項目，可點擊右上方「+ 新增固定支出」。</div>';
    } else {
      expWrap.innerHTML = budgetConfig.fixedExpenses
        .map(
          (item, idx) => `
          <div style="display: grid; grid-template-columns: 1fr 120px auto; gap: 6px; align-items: center;">
            <input type="text" data-budget-kind="expense" data-idx="${idx}" data-field="name" class="form-control" style="padding: 5px 8px; font-size: 0.82rem;" placeholder="支出項目名稱" value="${escapeHTML(
              item.name || ''
            )}" />
            <input type="number" min="0" step="500" data-budget-kind="expense" data-idx="${idx}" data-field="amount" class="form-control tabular-nums" style="padding: 5px 8px; font-size: 0.82rem;" placeholder="金額" value="${
              item.amount
            }" />
            <button type="button" data-del-budget-kind="expense" data-idx="${idx}" class="btn btn-sm btn-danger" title="移除">✕</button>
          </div>`
        )
        .join('');
    }
  }
}

function renderBudgetTab() {
  const salaryEl = document.getElementById('inp-budget-salary');
  if (salaryEl && document.activeElement !== salaryEl) {
    salaryEl.value = String(budgetConfig.fixedSalary ?? 0);
  }
  renderBudgetItemRows();
  updateBudgetSummaryOnly();
}

function refreshAll() {
  renderKPIs();
  renderMaturityBanner();
  renderDepositList();
  updateVaultStatusUI();
  if (activeTab === 'monthly') renderMonthlyTab();
  if (activeTab === 'withdraw') renderWithdrawTab();
  if (activeTab === 'reminders') renderRemindersTab();
  if (activeTab === 'promo') renderPromoTab();
  if (activeTab === 'joint') renderJointTab();
  if (activeTab === 'budget') renderBudgetTab();
}

// Bootstrap
document.addEventListener('DOMContentLoaded', () => {
  const today = getTodayStr();
  const plus14 = new Date(Date.now() + 14 * 86400000);
  const deadlineDefault = `${plus14.getFullYear()}-${String(plus14.getMonth() + 1).padStart(2, '0')}-${String(plus14.getDate()).padStart(2, '0')}`;
  document.getElementById('inp-date').value = today;
  document.getElementById('inp-query-month').value = today.slice(0, 7);
  document.getElementById('inp-withdraw-date').value = today;
  document.getElementById('inp-promo-switch-date').value = today;
  document.getElementById('inp-promo-deadline').value = deadlineDefault;
  document.getElementById('inp-dca-bank').innerHTML = bankSelectOptionsHTML('808');
  document.getElementById('inp-transit-bank').innerHTML = bankSelectOptionsHTML('812');
  renderBankOptions('', '004');

  loadInitialState();
  syncJointInputsFromState();
  updateSinglePreview();
  refreshAll();
  triggerBrowserNotifications();

  window.addEventListener('beforeunload', () => {
    if (saveDebounceTimer && !activePassphrase) {
      clearTimeout(saveDebounceTimer);
      saveDebounceTimer = null;
      localStorage.setItem(STORAGE_PLAIN_KEY, JSON.stringify(buildStatePayload()));
    }
  });

  // Joint planner listeners (with auto-cache & auto-enable when editing bank/params)
  ['inp-dca-enabled', 'inp-dca-bank', 'inp-dca-day', 'inp-transit-enabled', 'inp-transit-bank', 'inp-transit-free'].forEach((id) => {
    document.getElementById(id).addEventListener('change', () => {
      if (id === 'inp-dca-bank' || id === 'inp-dca-day') {
        document.getElementById('inp-dca-enabled').checked = true;
      }
      if (id === 'inp-transit-bank' || id === 'inp-transit-free') {
        document.getElementById('inp-transit-enabled').checked = true;
      }
      renderJointTab();
      scheduleSaveDeposits();
    });
    if (id === 'inp-dca-day' || id === 'inp-transit-free') {
      document.getElementById(id).addEventListener('input', () => {
        if (id === 'inp-dca-day') document.getElementById('inp-dca-enabled').checked = true;
        if (id === 'inp-transit-free') document.getElementById('inp-transit-enabled').checked = true;
        scheduleRenderJointTab();
        scheduleSaveDeposits();
      });
    }
  });

  document.getElementById('btn-run-joint').addEventListener('click', () => {
    renderJointTab(true);
    saveDeposits();
  });
  document.getElementById('inp-joint-reinvest').addEventListener('input', () => {
    scheduleRenderJointTab();
    scheduleSaveDeposits();
  });
  document.getElementById('inp-joint-rule').addEventListener('change', () => {
    renderJointTab();
    scheduleSaveDeposits();
  });
  document.getElementById('inp-joint-zero-fee').addEventListener('change', () => {
    renderJointTab();
    scheduleSaveDeposits();
  });

  document.getElementById('joint-designated-list').addEventListener('change', (e) => {
    const key = e.target.dataset.designatedKey;
    if (!key) return;
    if (e.target.checked) {
      jointDesignatedPairs[key] = true;
    } else {
      delete jointDesignatedPairs[key];
    }
    renderJointTab();
    saveDeposits();
  });

  document.getElementById('btn-designated-all').addEventListener('click', () => {
    const pairs = getRequiredTransferPairs(deposits, jointPromos, {
      cashBuckets: jointCashBuckets,
      brokerage: jointBrokerage,
      transit: jointTransit,
    });
    for (const p of pairs) {
      jointDesignatedPairs[p.key] = true;
    }
    renderJointTab();
    saveDeposits();
  });

  document.getElementById('btn-designated-none').addEventListener('click', () => {
    jointDesignatedPairs = {};
    renderJointTab();
    saveDeposits();
  });

  document.getElementById('btn-add-cash-bucket').addEventListener('click', () => {
    jointCashBuckets.push({
      id: 'c_' + Date.now().toString(36),
      bankCode: '004',
      amount: 100000,
    });
    renderJointTab();
    saveDeposits();
  });

  document.getElementById('joint-cash-list').addEventListener('input', (e) => {
    const idx = e.target.dataset.cashIdx;
    const field = e.target.dataset.field;
    if (idx === undefined || !field) return;
    jointCashBuckets[Number(idx)][field] = field === 'amount' ? Number(e.target.value) : e.target.value;
    saveDeposits();
  });
  document.getElementById('joint-cash-list').addEventListener('change', (e) => {
    const idx = e.target.dataset.cashIdx;
    const field = e.target.dataset.field;
    if (idx === undefined || !field) return;
    jointCashBuckets[Number(idx)][field] = field === 'amount' ? Number(e.target.value) : e.target.value;
    renderJointTab();
    saveDeposits();
  });
  document.getElementById('joint-cash-list').addEventListener('click', (e) => {
    const del = e.target.closest('button[data-del-cash]');
    if (!del) return;
    jointCashBuckets.splice(Number(del.dataset.delCash), 1);
    renderJointTab();
    saveDeposits();
  });

  document.getElementById('btn-add-need').addEventListener('click', () => {
    jointNeeds.push({
      id: 'n_' + Date.now().toString(36),
      name: `用款 #${jointNeeds.length + 1}`,
      date: getTodayStr(),
      amount: 100000,
    });
    renderJointTab();
    saveDeposits();
  });

  document.getElementById('btn-add-promo-plan').addEventListener('click', () => {
    jointPromos.push({
      id: 'p_' + Date.now().toString(36),
      name: `優利方案 #${jointPromos.length + 1}`,
      bankCode: '823',
      requireNewFunds: true,
      startDate: getTodayStr(),
      deadline: deadlineDefault,
      rate: 2.5,
      termMonths: 6,
      minAmount: 100000,
      maxAmount: 500000,
      maxDeposits: 0,
    });
    renderJointTab();
    saveDeposits();
  });

  document.getElementById('joint-needs-list').addEventListener('input', (e) => {
    const idx = e.target.dataset.needIdx;
    const field = e.target.dataset.field;
    if (idx === undefined || !field) return;
    jointNeeds[Number(idx)][field] = field === 'amount' ? Number(e.target.value) : e.target.value;
    saveDeposits();
  });

  document.getElementById('joint-needs-list').addEventListener('click', (e) => {
    const del = e.target.closest('button[data-del-need]');
    if (!del) return;
    jointNeeds.splice(Number(del.dataset.delNeed), 1);
    renderJointTab();
    saveDeposits();
  });

  document.getElementById('joint-promos-list').addEventListener('input', (e) => {
    const idx = e.target.dataset.promoIdx;
    const field = e.target.dataset.field;
    if (idx === undefined || !field) return;
    const isNum = ['rate', 'termMonths', 'minAmount', 'maxAmount', 'maxDeposits'].includes(field);
    jointPromos[Number(idx)][field] =
      field === 'requireNewFunds' ? e.target.checked : isNum ? Number(e.target.value) : e.target.value;
    saveDeposits();
  });

  document.getElementById('joint-promos-list').addEventListener('change', (e) => {
    const idx = e.target.dataset.promoIdx;
    const field = e.target.dataset.field;
    if (idx === undefined || !field) return;
    if (field === 'bankCode' || field === 'requireNewFunds') {
      jointPromos[Number(idx)][field] = field === 'requireNewFunds' ? e.target.checked : e.target.value;
      renderJointTab();
      saveDeposits();
    }
  });

  document.getElementById('joint-promos-list').addEventListener('click', (e) => {
    const del = e.target.closest('button[data-del-promo]');
    if (!del) return;
    jointPromos.splice(Number(del.dataset.delPromo), 1);
    renderJointTab();
    saveDeposits();
  });

  document.getElementById('btn-download-joint-report')?.addEventListener('click', () => {
    const anonymous = Boolean(document.getElementById('chk-joint-export-anon')?.checked);
    const options = {
      cashBuckets: jointCashBuckets,
      brokerage: jointBrokerage,
      transit: jointTransit,
      designatedPairs: jointDesignatedPairs,
      reinvestRate: jointReinvestRate,
      rateRule: jointRateRule,
      preferZeroFee: jointPreferZeroFee,
    };
    const reportMd = buildJointVerificationReport({
      deposits,
      cashNeeds: jointNeeds,
      promoPlans: jointPromos,
      options,
      result: window._lastJointResult || null,
      anonymous,
    });
    const suffix = anonymous ? 'anon' : 'full';
    downloadFile(`joint-schedule-verify-${suffix}-${getTodayStr()}.md`, reportMd, 'text/markdown;charset=utf-8');
  });

  // Promo reactive inputs
  [
    'inp-promo-name',
    'inp-promo-deadline',
    'inp-promo-switch-date',
    'inp-promo-rate',
    'inp-promo-term',
    'inp-promo-reinvest',
    'inp-promo-min',
    'inp-promo-max',
    'inp-promo-rule',
  ].forEach((id) => {
    document.getElementById(id).addEventListener('input', renderPromoTab);
    document.getElementById(id).addEventListener('change', renderPromoTab);
  });

  // Register Service Worker for offline PWA
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  // Unlock Vault
  document.getElementById('unlock-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const pass = document.getElementById('inp-unlock-pass').value;
    const errEl = document.getElementById('unlock-error');
    try {
      const vaultObj = JSON.parse(localStorage.getItem(STORAGE_VAULT_KEY));
      const restored = await decryptVaultData(vaultObj, pass);
      if (!applyLoadedState(restored)) throw new Error('資料格式不符');
      activePassphrase = pass;
      errEl.classList.add('hidden');
      document.getElementById('inp-unlock-pass').value = '';
      document.getElementById('lock-overlay').classList.add('hidden');
      refreshAll();
      triggerBrowserNotifications();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });

  document.getElementById('btn-reset-vault').addEventListener('click', () => {
    localStorage.removeItem(STORAGE_VAULT_KEY);
    localStorage.removeItem(STORAGE_PLAIN_KEY);
    activePassphrase = null;
    deposits = [...SAMPLE_DEPOSITS];
    jointCashBuckets = DEFAULT_JOINT_CASH_BUCKETS.map((b) => ({ ...b }));
    jointBrokerage = { ...DEFAULT_JOINT_BROKERAGE };
    jointTransit = { ...DEFAULT_JOINT_TRANSIT };
    jointDesignatedPairs = {};
    jointNeeds = DEFAULT_JOINT_NEEDS.map((n) => ({ ...n }));
    jointPromos = DEFAULT_JOINT_PROMOS.map((p) => ({ ...p }));
    syncJointInputsFromState();
    document.getElementById('lock-overlay').classList.add('hidden');
    saveDeposits();
    refreshAll();
  });

  document.getElementById('btn-lock-now').addEventListener('click', () => {
    if (!activePassphrase) return;
    deposits = [];
    jointCashBuckets = [];
    jointBrokerage = { ...DEFAULT_JOINT_BROKERAGE };
    jointTransit = { ...DEFAULT_JOINT_TRANSIT };
    jointDesignatedPairs = {};
    jointNeeds = [];
    jointPromos = [];
    syncJointInputsFromState();
    activePassphrase = null;
    document.getElementById('lock-overlay').classList.remove('hidden');
    refreshAll();
  });

  // Tabs & Collapsible Sidebar
  try {
    if (localStorage.getItem(STORAGE_SIDEBAR_KEY) === '1') {
      setSidebarCollapsed(true);
    }
  } catch {
    // ignore storage errors
  }

  document.getElementById('btn-sidebar-toggle')?.addEventListener('click', () => {
    const shell = document.getElementById('app-shell');
    setSidebarCollapsed(!shell?.classList.contains('sidebar-collapsed'));
  });

  document.getElementById('btn-mobile-menu')?.addEventListener('click', () => {
    const sidebar = document.getElementById('app-sidebar');
    setMobileSidebarOpen(!sidebar?.classList.contains('mobile-open'));
  });

  document.getElementById('sidebar-backdrop')?.addEventListener('click', () => {
    setMobileSidebarOpen(false);
  });

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Tab 7: Fixed Income & Expense Budget
  document.getElementById('inp-budget-salary')?.addEventListener('input', (e) => {
    budgetConfig.fixedSalary = Math.max(0, Number(e.target.value) || 0);
    updateBudgetSummaryOnly();
    scheduleSaveDeposits();
  });

  document.getElementById('btn-add-extra-income')?.addEventListener('click', () => {
    budgetConfig.extraIncomes.push({
      id: 'inc_' + Date.now().toString(36),
      name: '額外收入',
      amount: 0,
    });
    renderBudgetTab();
    scheduleSaveDeposits();
  });

  document.getElementById('btn-add-fixed-expense')?.addEventListener('click', () => {
    budgetConfig.fixedExpenses.push({
      id: 'exp_' + Date.now().toString(36),
      name: '固定支出',
      amount: 0,
    });
    renderBudgetTab();
    scheduleSaveDeposits();
  });

  document.getElementById('panel-budget')?.addEventListener('input', (e) => {
    const kind = e.target.dataset.budgetKind;
    const idx = Number(e.target.dataset.idx);
    const field = e.target.dataset.field;
    if (!kind || !Number.isInteger(idx) || !field) return;
    const list = kind === 'income' ? budgetConfig.extraIncomes : budgetConfig.fixedExpenses;
    if (!list[idx]) return;
    list[idx][field] = field === 'amount' ? Math.max(0, Number(e.target.value) || 0) : e.target.value;
    updateBudgetSummaryOnly();
    scheduleSaveDeposits();
  });

  document.getElementById('panel-budget')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-del-budget-kind]');
    if (!btn) return;
    const kind = btn.dataset.delBudgetKind;
    const idx = Number(btn.dataset.idx);
    if (!Number.isInteger(idx)) return;
    if (kind === 'income') budgetConfig.extraIncomes.splice(idx, 1);
    if (kind === 'expense') budgetConfig.fixedExpenses.splice(idx, 1);
    renderBudgetTab();
    scheduleSaveDeposits();
  });

  // Date Mode toggle
  document.querySelectorAll('.date-mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => setDateMode(btn.dataset.mode, true));
  });

  // Bank keyword filter
  document.getElementById('inp-bank-filter').addEventListener('input', (e) => {
    renderBankOptions(e.target.value);
  });

  // Form events
  ['inp-principal', 'inp-rate', 'inp-type', 'inp-date', 'inp-term'].forEach((id) => {
    document.getElementById(id).addEventListener('input', updateSinglePreview);
  });

  document.querySelectorAll('.preset-term').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById('inp-term').value = btn.dataset.term;
      document.getElementById('inp-rate').value = btn.dataset.rate;
      updateSinglePreview();
    });
  });

  document.getElementById('btn-cancel-edit').addEventListener('click', resetForm);

  document.getElementById('deposit-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const editId = document.getElementById('edit-id').value;
    const bankCode = document.getElementById('inp-bank').value;
    const bank = findBankByCode(bankCode);
    const termMonths = Number(document.getElementById('inp-term').value);
    const type = document.getElementById('inp-type').value;
    const rawName = document.getElementById('inp-name').value.trim();
    const dateMode = document.getElementById('inp-date-mode').value || 'start';
    const dateVal = document.getElementById('inp-date').value;
    const resolved = resolveDepositDates({
      dateMode,
      startDate: dateMode === 'start' ? dateVal : undefined,
      maturityDate: dateMode === 'maturity' ? dateVal : undefined,
      termMonths,
    });

    let displayName = rawName;
    if (!displayName && bank) {
      displayName = `${bank.shortName} ${termMonths}個月${TYPE_LABELS[type]}`;
    } else if (bank && !displayName.includes(bank.shortName) && !displayName.includes(bank.name)) {
      displayName = `${bank.shortName} - ${displayName}`;
    }

    const item = {
      id: editId || 'dep_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      bankCode: bank ? bank.code : '',
      name: displayName || '未命名定存',
      principal: Number(document.getElementById('inp-principal').value),
      annualRate: Number(document.getElementById('inp-rate').value),
      type,
      dateMode,
      startDate: resolved.startDateStr,
      maturityDate: resolved.maturityDateStr,
      termMonths,
    };
    if (editId) {
      deposits = deposits.map((d) => (d.id === editId ? item : d));
    } else {
      deposits.push(item);
    }
    await saveDeposits();
    resetForm();
    refreshAll();
  });

  // Table row actions
  document.getElementById('deposit-tbody').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const id = btn.dataset.id;
    if (btn.dataset.action === 'edit') {
      const target = deposits.find((d) => d.id === id);
      if (!target) return;
      document.getElementById('edit-id').value = target.id;
      document.getElementById('inp-bank-filter').value = '';
      renderBankOptions('', target.bankCode || '004');
      document.getElementById('inp-name').value = target.name;
      document.getElementById('inp-principal').value = target.principal;
      document.getElementById('inp-rate').value = target.annualRate;
      document.getElementById('inp-type').value = target.type;
      document.getElementById('inp-term').value = target.termMonths;
      const mode = target.dateMode === 'maturity' ? 'maturity' : 'start';
      setDateMode(mode, false);
      const summary = calculateDepositSummary(target);
      document.getElementById('inp-date').value = mode === 'maturity' ? summary.maturityDate : summary.startDate;
      document.getElementById('form-title').textContent = '編輯定存';
      document.getElementById('btn-submit-deposit').textContent = '儲存變更';
      document.getElementById('btn-cancel-edit').classList.remove('hidden');
      updateSinglePreview();
      switchTab('manage');
    } else if (btn.dataset.action === 'delete') {
      deposits = deposits.filter((d) => d.id !== id);
      await saveDeposits();
      refreshAll();
    }
  });

  // Chart month click
  document.getElementById('projection-chart').addEventListener('click', (e) => {
    const col = e.target.closest('button[data-month]');
    if (!col) return;
    document.getElementById('inp-query-month').value = col.dataset.month;
    renderMonthlyTab();
  });

  // Sample & Clear
  document.getElementById('btn-load-sample').addEventListener('click', async () => {
    deposits = [...SAMPLE_DEPOSITS];
    await saveDeposits();
    refreshAll();
  });

  document.getElementById('btn-clear-all').addEventListener('click', async () => {
    deposits = [];
    await saveDeposits();
    refreshAll();
  });

  // Monthly & Withdraw reactive
  document.getElementById('inp-query-month').addEventListener('change', renderMonthlyTab);
  ['inp-need-amount', 'inp-withdraw-date', 'inp-rate-rule'].forEach((id) => {
    document.getElementById(id).addEventListener('input', renderWithdrawTab);
    document.getElementById(id).addEventListener('change', renderWithdrawTab);
  });

  // Reminders & Banner
  document.getElementById('btn-banner-goto-reminders').addEventListener('click', () => switchTab('reminders'));
  const exportIcsHandler = () => {
    const ics = generateMaturityICS(deposits);
    downloadFile(`twd-deposits-maturity-${getTodayStr()}.ics`, ics, 'text/calendar;charset=utf-8');
  };
  document.getElementById('btn-banner-export-ics').addEventListener('click', exportIcsHandler);
  document.getElementById('btn-export-ics').addEventListener('click', exportIcsHandler);

  document.getElementById('inp-alert-days').addEventListener('change', (e) => {
    alertDays = Number(e.target.value) || 14;
    localStorage.setItem(STORAGE_ALERT_DAYS_KEY, String(alertDays));
    renderMaturityBanner();
    renderRemindersTab();
  });

  document.getElementById('btn-enable-notify').addEventListener('click', async () => {
    if (!('Notification' in window)) {
      alert('此瀏覽器不支援桌面通知，建議使用「匯出 .ics 行事曆提醒」。');
      return;
    }
    const perm = await Notification.requestPermission();
    if (perm === 'granted') {
      triggerBrowserNotifications();
      alert('已啟用瀏覽器到期通知！');
    } else {
      alert('瀏覽器通知權限未開啟，您仍可使用「匯出 .ics 行事曆提醒」。');
    }
  });

  // Local Vault Lock Setup
  document.getElementById('vault-lock-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const pass = document.getElementById('inp-vault-pass').value;
    if (pass.length < 4) return;
    activePassphrase = pass;
    await saveDeposits();
    document.getElementById('inp-vault-pass').value = '';
    alert('已啟用 AES-256-GCM 本機加密儲存！');
  });

  document.getElementById('btn-disable-vault').addEventListener('click', async () => {
    activePassphrase = null;
    await saveDeposits();
    alert('已解除本機密碼鎖。');
  });

  // Cross-Device Encrypted Sync
  const syncFeedback = document.getElementById('sync-feedback');
  document.getElementById('btn-gen-sync').addEventListener('click', async () => {
    const pass = document.getElementById('inp-sync-pass').value;
    try {
      const token = await exportSyncToken(buildStatePayload(), pass);
      document.getElementById('txt-sync-token').value = token;
      if (navigator.clipboard) {
        await navigator.clipboard.writeText(token).catch(() => {});
      }
      syncFeedback.className = 'text-success';
      syncFeedback.textContent = '已產生並複製加密同步碼！';
    } catch (err) {
      syncFeedback.className = 'text-error';
      syncFeedback.textContent = err.message;
    }
  });

  document.getElementById('btn-import-sync').addEventListener('click', async () => {
    const pass = document.getElementById('inp-sync-pass').value;
    const token = document.getElementById('txt-sync-token').value;
    try {
      const restored = await importSyncToken(token, pass);
      if (!applyLoadedState(restored)) throw new Error('資料格式不符');
      await saveDeposits();
      refreshAll();
      syncFeedback.className = 'text-success';
      syncFeedback.textContent = `成功解密並匯入 ${deposits.length} 筆定存與排程設定！`;
    } catch (err) {
      syncFeedback.className = 'text-error';
      syncFeedback.textContent = err.message;
    }
  });

  document.getElementById('btn-download-vault').addEventListener('click', async () => {
    const pass = document.getElementById('inp-sync-pass').value;
    try {
      const vault = await encryptVaultData(buildStatePayload(), pass);
      downloadFile(`twd-vault-${getTodayStr()}.twdvault`, JSON.stringify(vault, null, 2), 'application/json');
      syncFeedback.className = 'text-success';
      syncFeedback.textContent = '已下載加密保險庫檔案！';
    } catch (err) {
      syncFeedback.className = 'text-error';
      syncFeedback.textContent = err.message;
    }
  });

  document.getElementById('inp-upload-vault').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const pass = document.getElementById('inp-sync-pass').value;
    try {
      const text = await file.text();
      const vaultObj = JSON.parse(text);
      const restored = await decryptVaultData(vaultObj, pass);
      if (!applyLoadedState(restored)) throw new Error('資料格式不符');
      await saveDeposits();
      refreshAll();
      syncFeedback.className = 'text-success';
      syncFeedback.textContent = `成功從檔案解密並匯入 ${deposits.length} 筆定存與排程設定！`;
    } catch (err) {
      syncFeedback.className = 'text-error';
      syncFeedback.textContent = err.message;
    } finally {
      e.target.value = '';
    }
  });
});
