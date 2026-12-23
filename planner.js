import {
  DEFAULT_BOARD_RATES,
  DEPOSIT_TYPES,
  parseDateUTC,
  formatDateUTC,
  addMonthsUTC,
  diffDaysUTC,
  calculateDepositSummary,
  evaluateEarlyWithdrawal,
} from './calculator.js';
import { TAIWAN_BANKS, findBankByCode } from './banks.js';

/**
 * 台灣銀行業國定假日／連假補假清單（2025–2028 年，不含一般週六日）
 * 用於計算未綁定約定轉帳時「2 個營業日」之精確順延／前置日
 */
export const TW_BANK_HOLIDAYS = new Set([
  // 2025
  '2025-01-01',
  '2025-01-27', '2025-01-28', '2025-01-29', '2025-01-30', '2025-01-31',
  '2025-02-28',
  '2025-04-03', '2025-04-04',
  '2025-05-01', '2025-05-30',
  '2025-09-29', '2025-10-06', '2025-10-10', '2025-10-24', '2025-12-25',
  // 2026
  '2026-01-01',
  '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20',
  '2026-02-27',
  '2026-04-03', '2026-04-06',
  '2026-05-01',
  '2026-06-19',
  '2026-09-25', '2026-09-28',
  '2026-10-09', '2026-10-26',
  '2026-12-25',
  // 2027
  '2027-01-01',
  '2027-02-04', '2027-02-05', '2027-02-08', '2027-02-09', '2027-02-10',
  '2027-03-01',
  '2027-04-05',
  '2027-04-30',
  '2027-06-09',
  '2027-09-15', '2027-09-28',
  '2027-10-11', '2027-10-25',
  '2027-12-24',
  // 2028
  '2028-01-03',
  '2028-01-25', '2028-01-26', '2028-01-27', '2028-01-28', '2028-01-31',
  '2028-02-28',
  '2028-04-04',
  '2028-05-01',
  '2028-05-29',
  '2028-09-28', '2028-10-02', '2028-10-10', '2028-10-25', '2028-12-25',
]);

export function isTaiwanBusinessDay(dateOrStr) {
  const d = typeof dateOrStr === 'string' ? parseDateUTC(dateOrStr) : dateOrStr;
  const dow = d.getUTCDay();
  if (dow === 0 || dow === 6) return false;
  return !TW_BANK_HOLIDAYS.has(formatDateUTC(d));
}

/**
 * 以台灣銀行營業日計算加減 N 個營業日（N > 0 往後順延，N < 0 往前推算）
 */
const businessDayCache = new Map();

export function addBusinessDaysTW(dateStr, businessDays) {
  if (!businessDays) return dateStr;
  const cacheKey = `${dateStr}|${businessDays}`;
  const cached = businessDayCache.get(cacheKey);
  if (cached) return cached;
  const d = parseDateUTC(dateStr);
  const step = businessDays > 0 ? 1 : -1;
  let remaining = Math.abs(businessDays);
  let guard = 0;
  while (remaining > 0 && guard < 120) {
    d.setUTCDate(d.getUTCDate() + step);
    if (isTaiwanBusinessDay(d)) {
      remaining--;
    }
    guard++;
  }
  const res = formatDateUTC(d);
  businessDayCache.set(cacheKey, res);
  return res;
}

const tsCache = new Map();
function getTs(dateStr) {
  let v = tsCache.get(dateStr);
  if (v === undefined) {
    v = parseDateUTC(dateStr).getTime();
    tsCache.set(dateStr, v);
  }
  return v;
}

const addMonthsCache = new Map();
function getAddMonthsStr(dateStr, months) {
  const k = `${dateStr}|${months}`;
  let v = addMonthsCache.get(k);
  if (v === undefined) {
    v = formatDateUTC(addMonthsUTC(parseDateUTC(dateStr), months));
    addMonthsCache.set(k, v);
  }
  return v;
}

/**
 * 根據目前的定存、活存、優利方案、轉運銀行與證券戶設定，
 * 自動列出所有可能用到的「單向跨行轉帳路徑 (轉出銀行 -> 轉入銀行)」供使用者勾選是否已綁定約定轉帳
 */
export function getRequiredTransferPairs(deposits = [], promoPlans = [], options = {}) {
  const transit =
    options.transit && options.transit.enabled && options.transit.bankCode
      ? options.transit.bankCode
      : '';
  const brokerage =
    options.brokerage && options.brokerage.enabled && options.brokerage.bankCode
      ? options.brokerage.bankCode
      : '';

  const sourceBanks = new Set();
  for (const d of deposits) {
    if (d.bankCode && d.bankCode !== 'OTHER') sourceBanks.add(d.bankCode);
  }
  for (const b of options.cashBuckets || []) {
    if (b.bankCode && b.bankCode !== 'OTHER' && Number(b.amount) > 0) {
      sourceBanks.add(b.bankCode);
    }
  }

  const promoBanks = new Set();
  for (const p of promoPlans) {
    if (p.bankCode && p.bankCode !== 'OTHER') promoBanks.add(p.bankCode);
  }

  const pairMap = new Map();
  const addPair = (fromBankCode, toBankCode, reason) => {
    if (!fromBankCode || !toBankCode || fromBankCode === toBankCode) return;
    if (fromBankCode === 'OTHER' || toBankCode === 'OTHER') return;
    const key = `${fromBankCode}|${toBankCode}`;
    if (!pairMap.has(key)) {
      pairMap.set(key, { key, fromBankCode, toBankCode, reasons: new Set([reason]) });
    } else {
      pairMap.get(key).reasons.add(reason);
    }
  };

  if (transit) {
    for (const src of sourceBanks) {
      addPair(src, transit, '匯入轉運銀行');
    }
    for (const pb of promoBanks) {
      addPair(pb, transit, '優利到期／月息匯入轉運銀行');
      addPair(transit, pb, '轉運銀行分撥至優利銀行');
    }
    if (brokerage) {
      addPair(transit, brokerage, '轉運銀行定期定額轉入證券戶');
    }
  } else {
    for (const src of sourceBanks) {
      for (const pb of promoBanks) {
        addPair(src, pb, '直接跨行轉存優利');
      }
      if (brokerage) {
        addPair(src, brokerage, '定期定額轉入證券戶');
      }
    }
    if (brokerage) {
      for (const pb of promoBanks) {
        addPair(pb, brokerage, '優利利息定期定額轉入證券戶');
      }
    }
  }

  const usedCountMap = new Map();
  const principalCountMap = new Map();
  const interestCountMap = new Map();
  for (const t of options.actualTransfers || []) {
    if (!t.fromBankCode || !t.toBankCode || t.fromBankCode === t.toBankCode) continue;
    if (t.fromBankCode === 'OTHER' || t.toBankCode === 'OTHER') continue;
    addPair(t.fromBankCode, t.toBankCode, t.promoName || '跨行排程匯款');
    const k = `${t.fromBankCode}|${t.toBankCode}`;
    usedCountMap.set(k, (usedCountMap.get(k) || 0) + 1);
    if (t.isInterestOnly || t.promoName === '月利息匯集至轉運銀行') {
      interestCountMap.set(k, (interestCountMap.get(k) || 0) + 1);
    } else {
      principalCountMap.set(k, (principalCountMap.get(k) || 0) + 1);
    }
  }
  for (const d of options.actualDcaTransfers || []) {
    if (!d.fromBankCode || !d.toBankCode || d.fromBankCode === d.toBankCode) continue;
    if (d.fromBankCode === 'OTHER' || d.toBankCode === 'OTHER' || d.toBankCode === 'BROKERAGE') continue;
    addPair(d.fromBankCode, d.toBankCode, '定期定額轉入證券戶');
    const k = `${d.fromBankCode}|${d.toBankCode}`;
    usedCountMap.set(k, (usedCountMap.get(k) || 0) + 1);
    interestCountMap.set(k, (interestCountMap.get(k) || 0) + 1);
  }

  return Array.from(pairMap.values())
    .map((item) => {
      const usedCount = usedCountMap.get(item.key) || 0;
      const principalCount = principalCountMap.get(item.key) || 0;
      const interestCount = interestCountMap.get(item.key) || 0;
      return {
        key: item.key,
        fromBankCode: item.fromBankCode,
        toBankCode: item.toBankCode,
        reason: Array.from(item.reasons).join('、'),
        usedCount,
        principalCount,
        interestCount,
        interestOnlyPath: usedCount > 0 && principalCount === 0 && interestCount > 0,
      };
    })
    .sort((a, b) => b.usedCount - a.usedCount || a.key.localeCompare(b.key));
}

/**
 * 產生單筆定存在 [minDateStr, maxDateStr] 區間內的關鍵候選解約日：
 * 包含區間起點、各重要事件日、以及滿 1/3/6/9/12/24/36 個月的階梯利率門檻日
 */
export function getCandidateBreakDates(deposit, minDateStr, eventDates = []) {
  const summary = calculateDepositSummary(deposit);
  const minDate = parseDateUTC(minDateStr);
  const startDate = parseDateUTC(summary.startDate);
  const matDate = parseDateUTC(summary.maturityDate);

  const dateSet = new Set();
  const tryAdd = (d) => {
    if (d >= minDate && d < matDate && d > startDate) {
      dateSet.add(formatDateUTC(d));
    }
  };

  tryAdd(minDate);
  for (const ed of eventDates) {
    tryAdd(parseDateUTC(ed));
  }

  // 階梯利率門檻月數（滿該月當天即可適用更高一級的 8 折牌告利率）
  for (const m of [1, 3, 6, 9, 12, 24, 36]) {
    if (m < summary.termMonths) {
      tryAdd(addMonthsUTC(startDate, m));
    }
  }

  return Array.from(dateSet).sort();
}

/**
 * 依指定的解約計畫 (breakMap: depositId -> breakDateStr) 模擬整體時間軸現金流與優利承作
 */
export function simulateJointSchedule(
  deposits,
  cashNeeds,
  promoPlans,
  breakMap = {},
  options = {}
) {
  const planStartStr = options.planStartDate || formatDateUTC(new Date());
  const planStart = parseDateUTC(planStartStr);
  const reinvestRate = Number(options.reinvestRate ?? 1.6);
  const rateRule = options.rateRule || 'board_80';
  const boardRates = options.boardRates || DEFAULT_BOARD_RATES;

  const pre = options._precomputed;
  const summaries = pre && pre.summaries ? pre.summaries : deposits.map(calculateDepositSummary);
  const earlyCache = pre && pre.earlyCache ? pre.earlyCache : null;

  const sortedNeeds =
    pre && pre.sortedNeeds
      ? pre.sortedNeeds
      : [...cashNeeds]
          .filter((n) => Number(n.amount) > 0 && n.date)
          .map((n) => ({ ...n, amount: Math.round(Number(n.amount)) }))
          .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  const sortedPromos = [...promoPlans]
    .filter((p) => Number(p.rate) > 0 && p.deadline)
    .map((p) => ({
      ...p,
      bankCode: p.bankCode || '',
      requireNewFunds: p.requireNewFunds !== undefined ? Boolean(p.requireNewFunds) : Boolean(p.bankCode),
      rate: Number(p.rate),
      termMonths: Math.max(1, Math.floor(Number(p.termMonths) || 1)),
      minAmount: Math.max(0, Math.round(Number(p.minAmount) || 0)),
      maxAmount: Math.max(0, Math.round(Number(p.maxAmount) || 0)),
      maxDeposits: Math.max(0, Math.floor(Number(p.maxDeposits) || 0)),
      startDate: p.startDate || planStartStr,
      investedSoFar: 0,
      depositCount: 0,
    }))
    .sort((a, b) => (a.deadline < b.deadline ? -1 : a.deadline > b.deadline ? 1 : 0));

  // 計算比較終點 horizonDate
  let horizonDate = planStart;
  if (pre && pre.horizonDate && promoPlans.length > 0) {
    horizonDate = pre.horizonDate;
  } else {
    for (const s of summaries) {
      const m = parseDateUTC(s.maturityDate);
      if (m > horizonDate) horizonDate = m;
    }
    for (const n of sortedNeeds) {
      const d = parseDateUTC(n.date);
      if (d > horizonDate) horizonDate = d;
    }
    for (const p of sortedPromos) {
      const pe = addMonthsUTC(parseDateUTC(p.deadline), p.termMonths);
      if (pe > horizonDate) horizonDate = pe;
    }
  }
  const horizonDateStr = pre && pre.horizonDateStr && promoPlans.length > 0 ? pre.horizonDateStr : formatDateUTC(horizonDate);

  // 建立固定事件列表
  // Priority: 0 = initial_cash, 1 = inflow, 2 = cash_need, 3 = promo_window
  const events = [];
  let totalEarlyLoss = 0;

  for (const s of summaries) {
    const depBank = s.bankCode || 'OTHER';
    const breakDateStr = breakMap[s.id];
    if (breakDateStr) {
      const cacheKey = earlyCache ? `${s.id}|${breakDateStr}` : '';
      let ev = earlyCache ? earlyCache.get(cacheKey) : null;
      if (!ev) {
        ev = evaluateEarlyWithdrawal(s, breakDateStr, { rateRule, boardRates });
        if (earlyCache) earlyCache.set(cacheKey, ev);
      }
      if (!ev.eligible) {
        return { feasible: false, reason: `${s.name} 於 ${breakDateStr} 無法解約`, timeline: [], transfers: [] };
      }
      totalEarlyLoss += ev.interestLossVsMaturity;
      events.push({
        date: breakDateStr,
        priority: 1,
        type: 'early_break',
        deposit: s,
        bankCode: depBank,
        amount: ev.netCashReceived,
        earlyInterest: ev.earlyInterest,
        interestAmount: Math.max(0, ev.earlyInterest - (ev.clawbackAmount || 0)),
        earlyLoss: ev.interestLossVsMaturity,
        fullMonths: ev.fullMonths,
      });

      // 若是存本取息，解約前已發放的月息仍計入現金流
      if (s.type === DEPOSIT_TYPES.MONTHLY_INTEREST) {
        for (const sch of s.schedule) {
          if (sch.payDate >= planStartStr && sch.payDate <= breakDateStr) {
            events.push({
              date: sch.payDate,
              priority: 1,
              type: 'monthly_interest',
              deposit: s,
              bankCode: depBank,
              amount: sch.interest,
              interestAmount: sch.interest,
            });
          }
        }
      }
    } else {
      // 自然到期
      if (s.type === DEPOSIT_TYPES.MONTHLY_INTEREST) {
        for (const sch of s.schedule) {
          if (sch.payDate >= planStartStr) {
            if (sch.interest > 0) {
              events.push({
                date: sch.payDate,
                priority: 1,
                type: sch.principalReturned > 0 ? 'maturity' : 'monthly_interest',
                deposit: s,
                bankCode: depBank,
                amount: sch.totalPayout,
                interestAmount: sch.interest,
              });
            }
          }
        }
      } else if (s.maturityDate >= planStartStr) {
        events.push({
          date: s.maturityDate,
          priority: 1,
          type: 'maturity',
          deposit: s,
          bankCode: depBank,
          amount: s.maturityTotal,
          interestAmount: s.totalInterest,
        });
      }
    }
  }

  for (const n of sortedNeeds) {
    events.push({
      date: n.date,
      priority: 2,
      type: 'cash_need',
      need: n,
      amount: n.amount,
    });
  }

  // 每月證券戶定期定額扣款日事件（priority 2.5：同日先支付用款，再集中轉出當月累積利息）
  const brokerage = options.brokerage && options.brokerage.enabled ? options.brokerage : null;
  const brokerageBank = brokerage?.bankCode || '';
  const dcaDay = brokerage ? Math.min(31, Math.max(1, Math.floor(Number(brokerage.dcaDay) || 25))) : 25;

  if (brokerage) {
    let curY = planStart.getUTCFullYear();
    let curM = planStart.getUTCMonth();
    const endY = horizonDate.getUTCFullYear();
    const endM = horizonDate.getUTCMonth();
    while (curY < endY || (curY === endY && curM <= endM)) {
      const lastDay = new Date(Date.UTC(curY, curM + 1, 0)).getUTCDate();
      const dcaDate = new Date(Date.UTC(curY, curM, Math.min(dcaDay, lastDay)));
      const dcaDateStr = formatDateUTC(dcaDate);
      if (dcaDateStr >= planStartStr && dcaDateStr <= horizonDateStr) {
        events.push({
          date: dcaDateStr,
          priority: 2.5,
          type: 'dca_transfer',
        });
      }
      curM += 1;
      if (curM >= 12) {
        curM = 0;
        curY += 1;
      }
    }
  }

  for (const p of sortedPromos) {
    const checkStart = p.startDate > planStartStr ? p.startDate : planStartStr;
    events.push({ date: checkStart, priority: 3, type: 'promo_check', promo: p });
    events.push({ date: p.deadline, priority: 3, type: 'promo_check', promo: p });
    // 若優利方案跨月開放，加入每月 1 日檢查點以便使用次月新的免手續費額度
    let mCursor = addMonthsUTC(parseDateUTC(checkStart.slice(0, 7) + '-01'), 1);
    const dEnd = parseDateUTC(p.deadline);
    while (mCursor <= dEnd) {
      events.push({ date: formatDateUTC(mCursor), priority: 3, type: 'promo_check', promo: p });
      mCursor = addMonthsUTC(mCursor, 1);
    }
  }

  // 初始可用活存明細（支援多筆分銀行 cashBuckets，或向下相容單一 initialCash）
  const rawBuckets = Array.isArray(options.cashBuckets)
    ? options.cashBuckets
    : options.initialCash > 0
    ? [{ id: 'legacy_cash', bankCode: 'OTHER', amount: options.initialCash }]
    : [];

  for (const b of rawBuckets) {
    const amt = Math.max(0, Math.round(Number(b.amount) || 0));
    if (amt > 0) {
      events.push({
        date: planStartStr,
        priority: 0,
        type: 'initial_cash',
        bankCode: b.bankCode || 'OTHER',
        amount: amt,
      });
    }
  }

  events.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.priority - b.priority));

  // 計算「若在 curDate 把錢鎖進 promoEndDate，到 promoEndDate 前是否會導致未來用錢缺口」
  const calcSafeInvestable = (curDateStr, promoEndStr, currentCashPool, currentIdx) => {
    let minRemaining = currentCashPool;
    let runningCash = currentCashPool;
    for (let j = currentIdx + 1; j < events.length; j++) {
      const ev = events[j];
      if (ev.date > promoEndStr) break;
      if (
        ev.type === 'early_break' ||
        ev.type === 'maturity' ||
        ev.type === 'monthly_interest' ||
        ev.type === 'promo_maturity'
      ) {
        runningCash += ev.amount;
      } else if (ev.type === 'cash_need') {
        runningCash -= ev.amount;
        if (runningCash < minRemaining) {
          minRemaining = runningCash;
        }
      }
    }
    return Math.max(0, minRemaining);
  };

  // 多銀行現金池操作工具
  const bankPools = new Map();
  const addBankCash = (code, amt) => {
    if (amt <= 0) return;
    const key = code || 'OTHER';
    bankPools.set(key, (bankPools.get(key) || 0) + amt);
  };
  const getTotalCash = () => {
    let sum = 0;
    for (const v of bankPools.values()) sum += v;
    return sum;
  };
  const applyIdleInterest = (idleInt) => {
    const total = getTotalCash();
    if (total <= 0 || idleInt <= 0) return;
    let remaining = idleInt;
    let maxKey = null;
    let maxVal = -1;
    const entries = Array.from(bankPools.entries()).filter(([, v]) => v > 0);
    for (const [k, v] of entries) {
      if (v > maxVal) {
        maxVal = v;
        maxKey = k;
      }
    }
    for (let idx = 0; idx < entries.length; idx++) {
      const [k, v] = entries[idx];
      const share = idx === entries.length - 1 ? remaining : Math.round((idleInt * v) / total);
      bankPools.set(k, v + share);
      remaining -= share;
    }
    if (remaining !== 0 && maxKey) {
      bankPools.set(maxKey, (bankPools.get(maxKey) || 0) + remaining);
    }
  };

  const getNewFundsTargetBanks = (curDateStr) => {
    const set = new Set();
    for (const p of sortedPromos) {
      if (p.maxAmount > 0 && p.investedSoFar >= p.maxAmount) continue;
      if (p.maxDeposits > 0 && p.depositCount >= p.maxDeposits) continue;
      if (p.requireNewFunds && p.bankCode && p.deadline >= curDateStr) {
        set.add(p.bankCode);
      }
    }
    return set;
  };

  const deductForCashNeed = (amountNeeded, curDateStr) => {
    let rem = amountNeeded;
    const breakdown = [];
    const targetBanks = getNewFundsTargetBanks(curDateStr);
    // 優先扣除「限新資金優利方案的目標銀行」既有舊資金，保留他行新資金資格
    const orderedKeys = Array.from(bankPools.keys()).sort((a, b) => {
      const aTrap = targetBanks.has(a) ? 0 : 1;
      const bTrap = targetBanks.has(b) ? 0 : 1;
      return aTrap - bTrap;
    });
    for (const k of orderedKeys) {
      if (rem <= 0) break;
      const avail = bankPools.get(k) || 0;
      if (avail <= 0) continue;
      const take = Math.min(avail, rem);
      bankPools.set(k, avail - take);
      rem -= take;
      breakdown.push({ bankCode: k, amount: take });
    }
    return { totalDeducted: amountNeeded - rem, breakdown };
  };

  const preferZeroFee = options.preferZeroFee !== false;
  const transit =
    options.transit && options.transit.enabled && options.transit.bankCode
      ? options.transit
      : null;
  const transitBank = transit ? transit.bankCode : '';
  const transitFreeLimit = transit
    ? Math.max(1, Math.floor(Number(transit.freeTransfersPerMonth) || 10))
    : 1;

  let lastCashTs = planStart.getTime();
  let idleReinvestInterest = 0;
  let totalPromoInterest = 0;
  let totalBrokerageInvested = 0;
  let totalTransferFees = 0;
  let feasible = true;
  let maxShortfall = 0;
  let deficit = 0;
  const isLite = Boolean(options._lite);
  const timeline = isLite ? { push() {} } : [];
  const promoEntries = [];
  const transfers = [];
  const dcaTransfers = [];
  const monthlyBankInterestMap = new Map();

  // 追蹤各銀行累積的待轉證券戶利息，以及每家銀行每月 (bankCode|YYYY-MM) 已用免手續費跨行轉帳次數
  const accruedInterestByBank = new Map();
  const freeTransferUsed = new Map();
  const pendingTransitInterest = [];
  const getUnarrivedTransitInterest = (curDateStr) => {
    let sum = 0;
    for (const item of pendingTransitInterest) {
      if (item.arrivalDate > curDateStr) sum += item.amount;
    }
    return sum;
  };

  const getFreeLimit = (bankCode) => (transit && bankCode === transitBank ? transitFreeLimit : 1);

  const designatedRaw = options.designatedPairs || {};
  const isPairDesignated = (fromCode, toCode) => {
    if (!fromCode || !toCode || fromCode === toCode) return true;
    if (fromCode === 'OTHER' || toCode === 'OTHER') return true;
    const key = `${fromCode}|${toCode}`;
    if (designatedRaw instanceof Set) return designatedRaw.has(key);
    if (Array.isArray(designatedRaw)) return designatedRaw.includes(key);
    return Boolean(designatedRaw[key]);
  };
  const calcTransferTiming = (fromCode, toCode, dateStr) => {
    const designated = isPairDesignated(fromCode, toCode);
    const waitBusinessDays = designated ? 0 : 2;
    const arrivalDate = designated ? dateStr : addBusinessDaysTW(dateStr, 2);
    return { isDesignated: designated, waitBusinessDays, arrivalDate };
  };
  const hasTransitQuota = (dateStr) => {
    if (!transit || !transitBank) return false;
    const ym = dateStr.slice(0, 7);
    const used = freeTransferUsed.get(`${transitBank}|${ym}`) || 0;
    return used < transitFreeLimit;
  };
  const getPromoArrivalDate = (fromCode, targetBank, dateStr) => {
    if (!targetBank || fromCode === targetBank) return dateStr;
    if (transit && fromCode !== transitBank && targetBank !== transitBank) {
      const hop1 = calcTransferTiming(fromCode, transitBank, dateStr);
      if (hasTransitQuota(hop1.arrivalDate)) {
        const hop2 = calcTransferTiming(transitBank, targetBank, hop1.arrivalDate);
        return hop2.arrivalDate;
      }
    }
    return calcTransferTiming(fromCode, targetBank, dateStr).arrivalDate;
  };

  const recordMonthlyInterest = (bankCode, dateStr, intAmt) => {
    if (isLite || !intAmt || intAmt <= 0) return;
    const ym = dateStr.slice(0, 7);
    const key = `${ym}|${bankCode}`;
    const existing = monthlyBankInterestMap.get(key) || {
      yearMonth: ym,
      bankCode,
      totalInterest: 0,
      sweptAmount: 0,
      sweptDate: '',
      sweepMode: '留存銀行 / 尚未轉出',
    };
    existing.totalInterest += intAmt;
    monthlyBankInterestMap.set(key, existing);
  };

  const markInterestSwept = (bankCode, dateStr, amt, mode) => {
    if (isLite || !amt || amt <= 0) return;
    const ym = dateStr.slice(0, 7);
    const key = `${ym}|${bankCode}`;
    const existing = monthlyBankInterestMap.get(key);
    if (existing) {
      existing.sweptAmount += amt;
      existing.sweptDate = dateStr;
      existing.sweepMode = mode;
    }
  };

  const recordTransferFee = (fromBank, toBank, dateStr) => {
    if (!fromBank || !toBank || fromBank === toBank) {
      return { isIntraBank: true, isFree: true, fee: 0 };
    }
    const key = `${fromBank}|${dateStr.slice(0, 7)}`;
    const used = freeTransferUsed.get(key) || 0;
    const limit = getFreeLimit(fromBank);
    freeTransferUsed.set(key, used + 1);
    const isFree = used < limit;
    const fee = isFree ? 0 : 15;
    return { isIntraBank: false, isFree, fee };
  };

  const clampAccruedInterest = () => {
    for (const [bCode, acc] of accruedInterestByBank.entries()) {
      const avail = bankPools.get(bCode) || 0;
      if (acc > avail) accruedInterestByBank.set(bCode, avail);
    }
  };

  // 計算每個 (bankCode, YYYY-MM) 的利息匯集日：優先選當月扣款日 (dcaDay) 前的最後領息日；若當月領息皆在扣款日後，則選當月最後領息日先轉至轉運銀行
  const lastInterestDateMap = new Map();
  if (brokerage) {
    const afterDcaMap = new Map();
    for (const ev of events) {
      if (
        (ev.type === 'early_break' || ev.type === 'maturity' || ev.type === 'monthly_interest') &&
        ev.interestAmount > 0
      ) {
        const ym = ev.date.slice(0, 7);
        const [yy, mm] = ym.split('-').map(Number);
        const lastDayOfMonth = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
        const dcaCutoffDay = Math.min(dcaDay, lastDayOfMonth);
        const evDay = Number(ev.date.slice(8, 10));
        const k = `${ym}|${ev.bankCode}`;
        if (evDay <= dcaCutoffDay) {
          const prev = lastInterestDateMap.get(k);
          if (!prev || ev.date > prev) {
            lastInterestDateMap.set(k, ev.date);
          }
        } else {
          const prevAfter = afterDcaMap.get(k);
          if (!prevAfter || ev.date > prevAfter) {
            afterDcaMap.set(k, ev.date);
          }
        }
      }
    }
    for (const [k, dt] of afterDcaMap.entries()) {
      if (!lastInterestDateMap.has(k)) {
        lastInterestDateMap.set(k, dt);
      }
    }
  }

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    const evTs = getTs(ev.date);
    const curTotalBefore = getTotalCash();

    // 計算閒置現金池在 [lastCashTs, evTs] 期間的基準利息
    if (evTs > lastCashTs && curTotalBefore > 0 && deficit === 0) {
      const days = Math.round((evTs - lastCashTs) / 86400000);
      const idleInt = Math.round(curTotalBefore * (reinvestRate / 100) * (days / 365));
      applyIdleInterest(idleInt);
      idleReinvestInterest += idleInt;
    }
    lastCashTs = evTs;

    if (ev.type === 'initial_cash') {
      addBankCash(ev.bankCode, ev.amount);
      timeline.push({
        date: ev.date,
        type: 'initial_cash',
        bankCode: ev.bankCode,
        title: `納入可用活存資金（${ev.bankCode === 'OTHER' ? '未指定銀行' : ev.bankCode}）`,
        delta: ev.amount,
        cashAfter: getTotalCash() - deficit,
        detail: '排程起點可用現金（未鎖定前按基準利率計息）',
      });
    } else if (ev.type === 'early_break' || ev.type === 'maturity' || ev.type === 'monthly_interest') {
      let inflow = ev.amount;
      if (deficit > 0) {
        const cover = Math.min(deficit, inflow);
        deficit -= cover;
        inflow -= cover;
      }
      addBankCash(ev.bankCode, inflow);
      if (ev.interestAmount > 0 && inflow > 0) {
        const intAdd = Math.min(inflow, ev.interestAmount);
        recordMonthlyInterest(ev.bankCode, ev.date, intAdd);
        if (brokerage) {
          accruedInterestByBank.set(
            ev.bankCode,
            (accruedInterestByBank.get(ev.bankCode) || 0) + intAdd
          );
        }
      }
      timeline.push({
        date: ev.date,
        type: ev.type,
        bankCode: ev.bankCode,
        title:
          ev.type === 'early_break'
            ? `提前解約「${ev.deposit.name}」（存滿 ${ev.fullMonths} 月）`
            : ev.type === 'maturity'
            ? `「${ev.deposit.name}」自然到期入帳`
            : `「${ev.deposit.name}」月領息入帳`,
        delta: ev.amount,
        cashAfter: getTotalCash() - deficit,
        detail:
          ev.type === 'early_break'
            ? `實得 ${ev.amount.toLocaleString()}（放棄原到期息 ${ev.earlyLoss.toLocaleString()}）`
            : '',
      });
    } else if (ev.type === 'cash_need') {
      const availTotal = getTotalCash();
      const shortfall = Math.max(0, ev.amount - availTotal);
      let deductRes;
      if (shortfall > 0) {
        feasible = false;
        maxShortfall = Math.max(maxShortfall, shortfall);
        deductRes = deductForCashNeed(availTotal, ev.date);
        deficit += shortfall;
      } else {
        deductRes = deductForCashNeed(ev.amount, ev.date);
      }
      clampAccruedInterest();
      const dedText =
        deductRes.breakdown.length > 0
          ? `由 ${deductRes.breakdown
              .map((b) => `${b.bankCode === 'OTHER' ? '他行' : b.bankCode} 扣 ${b.amount.toLocaleString()}`)
              .join('、')}`
          : '';
      timeline.push({
        date: ev.date,
        type: 'cash_need',
        title: `支付用錢需求「${ev.need.name || '用款'}」`,
        delta: -ev.amount,
        cashAfter: getTotalCash() - deficit,
        detail:
          shortfall > 0
            ? `資金不足，缺口 NT$ ${shortfall.toLocaleString()}${dedText ? `（${dedText}）` : ''}`
            : `資金充足（已優先保留新資金來源${dedText ? `｜${dedText}` : ''}）`,
      });
    } else if (ev.type === 'dca_transfer' && brokerage && deficit === 0) {
      // 於每月定期定額扣款日，將累積利息（轉運銀行內已匯集之各行利息、或本行直接轉）統一轉入證券戶
      const safeRemainingAll = calcSafeInvestable(ev.date, horizonDateStr, getTotalCash(), i);
      let safeBudget = safeRemainingAll;

      // 若啟用轉運銀行且尚有免費額度，先將其他銀行尚未轉運的待轉利息匯集至轉運銀行，再由轉運銀行統一轉入證券戶
      if (transit && (!preferZeroFee || hasTransitQuota(ev.date))) {
        const curYm = ev.date.slice(0, 7);
        let preSweepBudget = safeBudget;
        for (const [bCode, acc] of Array.from(accruedInterestByBank.entries())) {
          if (acc <= 0 || preSweepBudget <= 0) continue;
          if (bCode === transitBank || (brokerageBank && bCode === brokerageBank)) continue;
          const availInBank = bankPools.get(bCode) || 0;
          const sweepAmt = Math.min(acc, availInBank, preSweepBudget);
          if (sweepAmt <= 0) continue;

          const used = freeTransferUsed.get(`${bCode}|${curYm}`) || 0;
          if (used >= getFreeLimit(bCode) && (preferZeroFee || sweepAmt <= 15)) continue;

          const feeInfo = recordTransferFee(bCode, transitBank, ev.date);
          totalTransferFees += feeInfo.fee;
          bankPools.set(bCode, Math.max(0, availInBank - sweepAmt - feeInfo.fee));
          accruedInterestByBank.set(bCode, Math.max(0, acc - sweepAmt));
          preSweepBudget -= sweepAmt;

          addBankCash(transitBank, sweepAmt);
          accruedInterestByBank.set(
            transitBank,
            (accruedInterestByBank.get(transitBank) || 0) + sweepAmt
          );
          markInterestSwept(bCode, ev.date, sweepAmt, '扣款日匯集至轉運銀行轉入證券戶');

          const hasPrincipalInMonth = transfers.some(
            (t) =>
              !t.isInterestOnly &&
              t.fromBankCode === bCode &&
              t.toBankCode === transitBank &&
              t.date.slice(0, 7) === curYm
          );
          const sweepTiming = hasPrincipalInMonth
            ? calcTransferTiming(bCode, transitBank, ev.date)
            : { isDesignated: true, waitBusinessDays: 0, arrivalDate: ev.date, noDesignatedNeeded: true };

          transfers.push({
            date: ev.date,
            fromBankCode: bCode,
            toBankCode: transitBank,
            amount: sweepAmt,
            fromBankBalanceBefore: availInBank,
            fromBankBalanceAfter: bankPools.get(bCode) || 0,
            promoName: '月利息匯集至轉運銀行',
            isInterestOnly: true,
            noDesignatedNeeded: Boolean(sweepTiming.noDesignatedNeeded),
            isFree: feeInfo.isFree,
            fee: feeInfo.fee,
            isDesignated: sweepTiming.isDesignated,
            waitBusinessDays: sweepTiming.waitBusinessDays,
            arrivalDate: sweepTiming.arrivalDate,
          });
          timeline.push({
            date: ev.date,
            type: 'transit_sweep',
            bankCode: bCode,
            title: `匯集月領息至轉運銀行（從 ${bCode} 轉出累計總息至 ${transitBank}）`,
            delta: 0,
            cashAfter: getTotalCash() - deficit,
            detail: `金額 NT$ ${sweepAmt.toLocaleString()}｜${
              feeInfo.isFree ? '使用本月 1 次免手續費額度' : '⚠️ 手續費 NT$ 15'
            }｜${
              sweepTiming.noDesignatedNeeded
                ? '免綁約定・僅利息轉入（當日到帳）'
                : sweepTiming.isDesignated
                ? '已約定・當日到帳'
                : `未約定・需等 2 營業日（預計 ${sweepTiming.arrivalDate} 到帳）`
            }（併入轉運銀行轉入證券戶）`,
          });
        }
      }

      for (const [bCode, acc] of Array.from(accruedInterestByBank.entries())) {
        if (acc <= 0 || safeBudget <= 0) continue;
        const availInBank = bankPools.get(bCode) || 0;
        const unarrived = transit && bCode === transitBank ? getUnarrivedTransitInterest(ev.date) : 0;
        const readyAcc = Math.max(0, acc - unarrived);
        const want = Math.min(readyAcc, availInBank, safeBudget);
        if (want <= 0) continue;

        const isIntra = Boolean(brokerageBank && bCode === brokerageBank);
        const quotaKey = `${bCode}|${ev.date.slice(0, 7)}`;
        const usedThisMonth = freeTransferUsed.get(quotaKey) || 0;
        const limitThisBank = getFreeLimit(bCode);

        // 若啟用轉運銀行，且此筆不在轉運銀行也不在證券行，先不直接從一般行跨轉（除非轉運額度已滿且有免費額度）
        if (!isIntra && usedThisMonth >= limitThisBank && (preferZeroFee || want <= 15)) {
          continue;
        }

        const feeInfo = recordTransferFee(bCode, brokerageBank || 'BROKERAGE', ev.date);
        const feeDeduct = Math.min(feeInfo.fee, Math.max(0, (bankPools.get(bCode) || 0) - want));
        bankPools.set(bCode, Math.max(0, availInBank - want - feeDeduct));
        accruedInterestByBank.set(bCode, Math.max(0, acc - want));
        safeBudget -= want;
        totalBrokerageInvested += want;
        totalTransferFees += feeInfo.fee;

        if (!transit || bCode !== transitBank) {
          markInterestSwept(
            bCode,
            ev.date,
            want,
            isIntra ? '證券同銀行直接轉入' : '扣款日直接轉入證券戶'
          );
        }

        const dcaYm = ev.date.slice(0, 7);
        const hasPrincipalInMonthForDca = transfers.some(
          (t) =>
            !t.isInterestOnly &&
            t.fromBankCode === bCode &&
            t.toBankCode === (brokerageBank || 'BROKERAGE') &&
            t.date.slice(0, 7) === dcaYm
        );
        const dcaTiming = hasPrincipalInMonthForDca
          ? calcTransferTiming(bCode, brokerageBank || 'BROKERAGE', ev.date)
          : { isDesignated: true, waitBusinessDays: 0, arrivalDate: ev.date, noDesignatedNeeded: true };
        const dcaObj = {
          date: ev.date,
          fromBankCode: bCode,
          toBankCode: brokerageBank || 'BROKERAGE',
          amount: want,
          isInterestOnly: true,
          noDesignatedNeeded: Boolean(dcaTiming.noDesignatedNeeded),
          isIntraBank: feeInfo.isIntraBank,
          isFree: feeInfo.isFree,
          fee: feeInfo.fee,
          isDesignated: dcaTiming.isDesignated,
          waitBusinessDays: dcaTiming.waitBusinessDays,
          arrivalDate: dcaTiming.arrivalDate,
        };
        dcaTransfers.push(dcaObj);

        const baseFeeText = feeInfo.isIntraBank
          ? '同行轉帳免手續費'
          : transit && bCode === transitBank
          ? `由轉運銀行統一轉入證券戶（使用轉運銀行免費額度）`
          : feeInfo.isFree
          ? '使用本月 1 次免手續費額度'
          : '⚠️ 已超過本月免手續費次數，手續費 NT$ 15';
        const designatedText = feeInfo.isIntraBank
          ? ''
          : dcaTiming.noDesignatedNeeded
          ? '｜免綁約定・僅利息轉入（當日到帳）'
          : dcaTiming.isDesignated
          ? '｜已約定・當日到帳'
          : `｜未約定・需等 2 營業日（預計 ${dcaTiming.arrivalDate} 到帳）`;
        const feeText = `${baseFeeText}${designatedText}`;

        timeline.push({
          date: ev.date,
          type: 'dca_transfer',
          bankCode: bCode,
          title: `轉入證券戶定期定額（從 ${bCode === 'OTHER' ? '他行' : bCode}${transit && bCode === transitBank ? ' 轉運銀行' : ''} 轉出）`,
          delta: -want,
          cashAfter: getTotalCash() - deficit,
          dcaTransfer: dcaObj,
          detail: feeText,
        });
      }
    } else if (ev.type === 'promo_maturity') {
      const pBank = ev.promo.bankCode || 'OTHER';
      addBankCash(pBank, ev.amount);
      if (ev.interest > 0) {
        recordMonthlyInterest(pBank, ev.date, ev.interest);
        if (brokerage) {
          accruedInterestByBank.set(pBank, (accruedInterestByBank.get(pBank) || 0) + ev.interest);
          const ym = ev.date.slice(0, 7);
          const [yy, mm] = ym.split('-').map(Number);
          const lastDayOfMonth = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
          const dcaCutoffDay = Math.min(dcaDay, lastDayOfMonth);
          if (Number(ev.date.slice(8, 10)) <= dcaCutoffDay) {
            const k = `${ym}|${pBank}`;
            const prev = lastInterestDateMap.get(k);
            if (!prev || ev.date > prev) {
              lastInterestDateMap.set(k, ev.date);
            }
          }
        }
      }
      timeline.push({
        date: ev.date,
        type: 'promo_maturity',
        bankCode: pBank,
        title: `優利方案「${ev.promo.name}」到期領回本息`,
        delta: ev.amount,
        cashAfter: getTotalCash() - deficit,
        detail: `含優利利息 NT$ ${ev.interest.toLocaleString()}`,
      });
    } else if (ev.type === 'promo_forward') {
      const t = ev.transfer;
      timeline.push({
        date: ev.date,
        type: 'promo_forward',
        bankCode: t.fromBankCode,
        title: `轉運銀行分撥至優利銀行（${t.fromBankCode} → ${t.toBankCode}）`,
        delta: 0,
        cashAfter: getTotalCash() - deficit,
        detail: `匯出本金 NT$ ${t.amount.toLocaleString()} 至「${ev.promoName}」｜${
          t.isFree ? '免手續費' : '⚠️ 超次手續費 NT$ 15'
        }｜${
          t.isDesignated
            ? '已約定・當日到帳'
            : `未約定・需等 2 營業日（預計 ${t.arrivalDate} 到帳）`
        }`,
      });
    }

    // 同日資金全部入帳／用款後再統一執行優利轉存與轉運銀行匯集，避免同一天同銀行被拆成多筆跨行轉帳
    const isEndOfSameDayInflows =
      i === events.length - 1 ||
      events[i + 1].date > ev.date ||
      events[i + 1].priority >= 3;

    const totalNow = getTotalCash();
    if (
      totalNow > 0 &&
      deficit === 0 &&
      isEndOfSameDayInflows &&
      (ev.type === 'initial_cash' ||
        ev.type === 'early_break' ||
        ev.type === 'maturity' ||
        ev.type === 'monthly_interest' ||
        ev.type === 'promo_check' ||
        ev.type === 'promo_maturity' ||
        ev.type === 'cash_need' ||
        ev.type === 'dca_transfer')
    ) {
      const openPromos = sortedPromos
        .filter((p) => {
          if (ev.date < p.startDate || ev.date > p.deadline) return false;
          if (p.rate <= reinvestRate) return false;
          if (p.maxAmount > 0 && p.investedSoFar >= p.maxAmount) return false;
          if (p.maxAmount > 0 && p.maxAmount - p.investedSoFar < p.minAmount) return false;
          if (p.maxDeposits > 0 && p.depositCount >= p.maxDeposits) return false;
          return true;
        })
        .sort((a, b) => b.rate - a.rate || a.deadline.localeCompare(b.deadline));

      for (const p of openPromos) {
        const curPoolSum = getTotalCash();
        if (curPoolSum <= 0) break;
        const promoEndStr = getAddMonthsStr(ev.date, p.termMonths);
        const safeCash = calcSafeInvestable(ev.date, promoEndStr, curPoolSum, i);

        // 依「是否限新資金」與「優先 0 手續費」篩選可用銀行池
        const targetBank = p.bankCode || '';
        const otherTargetBanks = getNewFundsTargetBanks(ev.date);
        const curYm = ev.date.slice(0, 7);
        const getPromoAvail = (k) => {
          const raw = bankPools.get(k) || 0;
          const reservedInt = brokerage ? accruedInterestByBank.get(k) || 0 : 0;
          return Math.max(0, raw - reservedInt);
        };

        const eligibleKeys = Array.from(bankPools.keys())
          .filter((k) => {
            if ((bankPools.get(k) || 0) <= 0) return false;
            if (p.requireNewFunds && targetBank && k === targetBank) return false;
            if (targetBank && k !== targetBank) {
              const arrDt = getPromoArrivalDate(k, targetBank, ev.date);
              if (arrDt > p.deadline) return false;
            }
            if (preferZeroFee && targetBank && k !== targetBank) {
              const used = freeTransferUsed.get(`${k}|${curYm}`) || 0;
              if (used >= getFreeLimit(k)) return false;
            }
            return true;
          })
          .sort((a, b) => {
            if (!p.requireNewFunds && targetBank) {
              if (a === targetBank && b !== targetBank) return -1;
              if (b === targetBank && a !== targetBank) return 1;
            }
            const aOtherTarget = otherTargetBanks.has(a) ? 1 : 0;
            const bOtherTarget = otherTargetBanks.has(b) ? 1 : 0;
            if (aOtherTarget !== bOtherTarget) return aOtherTarget - bOtherTarget;
            return getPromoAvail(b) - getPromoAvail(a);
          });

        let eligibleSum = 0;
        for (const k of eligibleKeys) eligibleSum += getPromoAvail(k);

        const remainingCap = p.maxAmount > 0 ? Math.max(0, p.maxAmount - p.investedSoFar) : safeCash;
        const toInvest = Math.min(safeCash, eligibleSum, remainingCap);

        // 若剩餘最後 1 次存入機會 (例如限存 1 次的活動)，且截止日前還有已知入帳能湊出更高金額並帶來更多淨利息，則等待該筆入帳後再一次存入
        const remDepositSlots = p.maxDeposits > 0 ? p.maxDeposits - p.depositCount : Infinity;
        if (
          remDepositSlots === 1 &&
          toInvest > 0 &&
          toInvest >= p.minAmount &&
          (p.maxAmount === 0 || toInvest < remainingCap) &&
          ev.date < p.deadline
        ) {
          const promoGainRate = Math.pow(1 + p.rate / 100 / 12, p.termMonths) - 1;
          const reinvestGainRate = Math.pow(1 + reinvestRate / 100 / 12, p.termMonths) - 1;
          const spread = promoGainRate - reinvestGainRate;
          let extraPool = 0;
          let shouldWaitForLargerDeposit = false;
          for (let j = i + 1; j < events.length; j++) {
            const fEv = events[j];
            if (fEv.date > p.deadline) break;
            if (
              fEv.type === 'inflow' ||
              fEv.type === 'maturity' ||
              fEv.type === 'early_break' ||
              fEv.type === 'monthly_interest' ||
              fEv.type === 'promo_maturity'
            ) {
              const fBank = fEv.bankCode || 'OTHER';
              if (p.requireNewFunds && targetBank && fBank === targetBank) continue;
              if (targetBank && fBank !== targetBank && getPromoArrivalDate(fBank, targetBank, fEv.date) > p.deadline) {
                continue;
              }
              extraPool += fEv.amount || 0;
              const fEndStr = getAddMonthsStr(fEv.date, p.termMonths);
              const fSafeCash = calcSafeInvestable(fEv.date, fEndStr, curPoolSum + extraPool, j);
              const fCap = p.maxAmount > 0 ? Math.max(0, p.maxAmount - p.investedSoFar) : fSafeCash;
              const futureToInvest = Math.min(fSafeCash, eligibleSum + extraPool, fCap);
              if (futureToInvest > toInvest && futureToInvest >= p.minAmount) {
                const waitDays = Math.max(
                  0,
                  Math.round((parseDateUTC(fEv.date) - parseDateUTC(ev.date)) / 86400000)
                );
                const waitCost = toInvest * ((p.rate - reinvestRate) / 100) * (waitDays / 365);
                const extraGain = (futureToInvest - toInvest) * spread;
                if (extraGain > waitCost) {
                  shouldWaitForLargerDeposit = true;
                  break;
                }
              }
            } else if (fEv.type === 'cash_need') {
              extraPool -= fEv.amount || 0;
            }
          }
          if (shouldWaitForLargerDeposit) continue;
        }

        // 若有即將開放的高利方案 (hp.startDate > ev.date 且 hp.rate > p.rate) 能承作此筆資金且總報酬更高，避免先被低利率方案鎖死
        if (toInvest > 0 && toInvest >= p.minAmount) {
          let shouldWaitForHigherPromo = false;
          for (const hp of sortedPromos) {
            if (hp === p) continue;
            if (hp.startDate <= ev.date || hp.rate <= p.rate) continue;
            if (hp.maxAmount > 0 && hp.investedSoFar >= hp.maxAmount) continue;
            if (hp.maxAmount > 0 && hp.maxAmount - hp.investedSoFar < hp.minAmount) continue;
            if (hp.maxDeposits > 0 && hp.depositCount >= hp.maxDeposits) continue;

            const hpTarget = hp.bankCode || '';
            const hpEndStr = getAddMonthsStr(hp.startDate, hp.termMonths);
            const hpSafeCash = calcSafeInvestable(ev.date, hpEndStr, curPoolSum, i);
            let hpEligibleSum = 0;
            for (const k of eligibleKeys) {
              if (hp.requireNewFunds && hpTarget && k === hpTarget) continue;
              if (hpTarget && k !== hpTarget && getPromoArrivalDate(k, hpTarget, hp.startDate) > hp.deadline) {
                continue;
              }
              hpEligibleSum += getPromoAvail(k);
            }
            const hpRemCap = hp.maxAmount > 0 ? Math.max(0, hp.maxAmount - hp.investedSoFar) : hpSafeCash;
            const hpToInvest = Math.min(hpSafeCash, hpEligibleSum, hpRemCap);
            if (hpToInvest > 0 && hpToInvest >= hp.minAmount) {
              const maxTerm = Math.max(p.termMonths, hp.termMonths);
              const waitDays = Math.max(
                0,
                Math.round((parseDateUTC(hp.startDate) - parseDateUTC(ev.date)) / 86400000)
              );
              const pReturn =
                hpToInvest *
                (Math.pow(1 + p.rate / 100 / 12, p.termMonths) -
                  1 +
                  (maxTerm > p.termMonths
                    ? Math.pow(1 + reinvestRate / 100 / 12, maxTerm - p.termMonths) - 1
                    : 0));
              const hpReturn =
                hpToInvest * (reinvestRate / 100) * (waitDays / 365) +
                hpToInvest *
                  (Math.pow(1 + hp.rate / 100 / 12, hp.termMonths) -
                    1 +
                    (maxTerm > hp.termMonths
                      ? Math.pow(1 + reinvestRate / 100 / 12, maxTerm - hp.termMonths) - 1
                      : 0));
              if (hpReturn > pReturn) {
                shouldWaitForHigherPromo = true;
                break;
              }
            }
          }
          if (shouldWaitForHigherPromo) continue;
        }

        if (toInvest > 0 && toInvest >= p.minAmount) {
          let remToTake = toInvest;
          const stepTransfers = [];
          let ownBankUsed = 0;
          const safeBudgetForInterestSweep = Math.max(0, safeCash - toInvest);
          let remSweepBudget = safeBudgetForInterestSweep;
          let latestArrivalDate = ev.date;

          for (const k of eligibleKeys) {
            if (remToTake <= 0) break;
            const bankBalBefore = bankPools.get(k) || 0;
            const avail = getPromoAvail(k);
            if (avail <= 0) continue;
            const take = Math.min(avail, remToTake);
            bankPools.set(k, bankBalBefore - take);
            remToTake -= take;

            if (targetBank && k !== targetBank) {
              const hop1CheckTiming = transit && k !== transitBank && targetBank !== transitBank
                ? calcTransferTiming(k, transitBank, ev.date)
                : null;
              const canUseTransitForK = Boolean(
                hop1CheckTiming && hasTransitQuota(hop1CheckTiming.arrivalDate)
              );
              if (canUseTransitForK) {
                // 轉運銀行模式：若該行同時有當月待轉證券利息，連同本金一起先轉至轉運銀行（僅用 k 的 1 次免費額度）
                const accK = brokerage ? accruedInterestByBank.get(k) || 0 : 0;
                const availAfterTake = bankPools.get(k) || 0;
                const sweepInt = Math.min(accK, availAfterTake, remSweepBudget);
                if (sweepInt > 0) {
                  bankPools.set(k, availAfterTake - sweepInt);
                  accruedInterestByBank.set(k, accK - sweepInt);
                  remSweepBudget -= sweepInt;
                  addBankCash(transitBank, sweepInt);
                  accruedInterestByBank.set(
                    transitBank,
                    (accruedInterestByBank.get(transitBank) || 0) + sweepInt
                  );
                  markInterestSwept(k, ev.date, sweepInt, '併同優利本金轉至轉運銀行');
                }

                const hop1Timing = calcTransferTiming(k, transitBank, ev.date);
                const hop2Date = hop1Timing.arrivalDate;
                const hop2Timing = calcTransferTiming(transitBank, targetBank, hop2Date);
                if (hop2Timing.arrivalDate > latestArrivalDate) {
                  latestArrivalDate = hop2Timing.arrivalDate;
                }

                if (sweepInt > 0 && hop1Timing.arrivalDate > ev.date) {
                  pendingTransitInterest.push({
                    arrivalDate: hop1Timing.arrivalDate,
                    amount: sweepInt,
                  });
                }

                const hop1Fee = recordTransferFee(k, transitBank, ev.date);
                const hop2Fee = recordTransferFee(transitBank, targetBank, hop2Date);
                totalTransferFees += hop1Fee.fee + hop2Fee.fee;
                if (hop1Fee.fee > 0) {
                  const remK = bankPools.get(k) || 0;
                  bankPools.set(k, Math.max(0, remK - hop1Fee.fee));
                }
                if (hop2Fee.fee > 0) {
                  const remTr = bankPools.get(transitBank) || 0;
                  bankPools.set(transitBank, Math.max(0, remTr - hop2Fee.fee));
                }

                const hop1Obj = {
                  date: ev.date,
                  fromBankCode: k,
                  toBankCode: transitBank,
                  amount: take + sweepInt,
                  fromBankBalanceBefore: bankBalBefore,
                  fromBankBalanceAfter: bankPools.get(k) || 0,
                  promoName: p.name,
                  isFree: hop1Fee.isFree,
                  fee: hop1Fee.fee,
                  isDesignated: hop1Timing.isDesignated,
                  waitBusinessDays: hop1Timing.waitBusinessDays,
                  arrivalDate: hop1Timing.arrivalDate,
                  note: sweepInt > 0 ? `本金 ${take.toLocaleString()}＋當月累計利息 ${sweepInt.toLocaleString()}` : '轉運中轉',
                };
                const hop2Obj = {
                  date: hop2Date,
                  fromBankCode: transitBank,
                  toBankCode: targetBank,
                  amount: take,
                  promoName: p.name,
                  isFree: hop2Fee.isFree,
                  fee: hop2Fee.fee,
                  isDesignated: hop2Timing.isDesignated,
                  waitBusinessDays: hop2Timing.waitBusinessDays,
                  arrivalDate: hop2Timing.arrivalDate,
                  note: '由轉運銀行分撥至優利銀行',
                };
                stepTransfers.push(hop1Obj, hop2Obj);
                transfers.push(hop1Obj, hop2Obj);

                if (hop2Date > ev.date) {
                  const fwdEvent = {
                    date: hop2Date,
                    priority: 2,
                    type: 'promo_forward',
                    promoName: p.name,
                    transfer: hop2Obj,
                  };
                  let insIdx = events.length;
                  for (let idx = i + 1; idx < events.length; idx++) {
                    if (
                      events[idx].date > fwdEvent.date ||
                      (events[idx].date === fwdEvent.date && events[idx].priority > fwdEvent.priority)
                    ) {
                      insIdx = idx;
                      break;
                    }
                  }
                  events.splice(insIdx, 0, fwdEvent);
                }
              } else {
                // 直接跨行匯入目標行（或轉運銀行本身直接轉出）
                const tTiming = calcTransferTiming(k, targetBank, ev.date);
                if (tTiming.arrivalDate > latestArrivalDate) {
                  latestArrivalDate = tTiming.arrivalDate;
                }
                const feeInfo = recordTransferFee(k, targetBank, ev.date);
                totalTransferFees += feeInfo.fee;
                if (feeInfo.fee > 0) {
                  const remInBank = bankPools.get(k) || 0;
                  if (remInBank >= feeInfo.fee) {
                    bankPools.set(k, remInBank - feeInfo.fee);
                  }
                }
                const tObj = {
                  date: ev.date,
                  fromBankCode: k,
                  toBankCode: targetBank,
                  amount: take,
                  fromBankBalanceBefore: bankBalBefore,
                  fromBankBalanceAfter: bankPools.get(k) || 0,
                  promoName: p.name,
                  isFree: feeInfo.isFree,
                  fee: feeInfo.fee,
                  isDesignated: tTiming.isDesignated,
                  waitBusinessDays: tTiming.waitBusinessDays,
                  arrivalDate: tTiming.arrivalDate,
                };
                stepTransfers.push(tObj);
                transfers.push(tObj);
              }
            } else {
              ownBankUsed += take;
            }
          }
          clampAccruedInterest();

          const actualPromoEndStr =
            latestArrivalDate > ev.date
              ? formatDateUTC(addMonthsUTC(parseDateUTC(latestArrivalDate), p.termMonths))
              : promoEndStr;
          const pInt = Math.round(toInvest * (Math.pow(1 + p.rate / 100 / 12, p.termMonths) - 1));
          p.investedSoFar += toInvest;
          p.depositCount += 1;
          totalPromoInterest += pInt;

          const entry = {
            date: ev.date,
            effectiveStartDate: latestArrivalDate,
            promoName: p.name,
            bankCode: targetBank,
            requireNewFunds: p.requireNewFunds,
            amount: toInvest,
            rate: p.rate,
            termMonths: p.termMonths,
            interest: pInt,
            maturityDate: actualPromoEndStr,
            transfers: stepTransfers,
            ownBankUsed,
            depositOrder: p.depositCount,
            maxDeposits: p.maxDeposits,
          };
          promoEntries.push(entry);

          const transferSummary =
            stepTransfers.length > 0
              ? `需匯入：${stepTransfers
                  .map(
                    (t) =>
                      `從 ${t.fromBankCode === 'OTHER' ? '他行' : t.fromBankCode} 匯 ${t.amount.toLocaleString()} 至 ${t.toBankCode}${
                        t.note ? `（${t.note}）` : ''
                      }${t.isFree ? '（免手續費' : '（⚠️ 超次手續費 NT$ 15'}${
                        t.isDesignated ? '・已約定當日到帳）' : `・未約定等 2 營業日 ${t.arrivalDate} 到帳）`
                      }`
                  )
                  .join(' → ')}`
              : targetBank
              ? '使用本行既有資金，無須匯入'
              : '';

          const countTag = p.maxDeposits > 0 ? `（第 ${p.depositCount}/${p.maxDeposits} 次）` : '';
          timeline.push({
            date: ev.date,
            type: 'promo_invest',
            title: `轉存優利方案「${p.name}」(${p.rate}% / ${p.termMonths}M)${countTag}`,
            delta: -toInvest,
            cashAfter: getTotalCash(),
            transfers: stepTransfers,
            detail: `${transferSummary ? transferSummary + '｜' : ''}預計 ${actualPromoEndStr} 到期領息 NT$ ${pInt.toLocaleString()}`,
          });

          const matEvent = {
            date: actualPromoEndStr,
            priority: 1,
            type: 'promo_maturity',
            promo: p,
            amount: toInvest + pInt,
            interest: pInt,
          };
          let insertIdx = events.length;
          for (let k = i + 1; k < events.length; k++) {
            if (
              events[k].date > matEvent.date ||
              (events[k].date === matEvent.date && events[k].priority > matEvent.priority)
            ) {
              insertIdx = k;
              break;
            }
          }
          events.splice(insertIdx, 0, matEvent);
        }
      }

      // 若啟用轉運銀行與證券戶：當某銀行來到本月最後一筆利息入帳日（<= dcaDay）且尚有未轉利息，集中轉入轉運銀行
      if (transit && brokerage && (!preferZeroFee || hasTransitQuota(ev.date))) {
        const curYm = ev.date.slice(0, 7);
        const safeAll = calcSafeInvestable(ev.date, horizonDateStr, getTotalCash(), i);
        let remSafeSweep = safeAll;

        for (const [bCode, acc] of Array.from(accruedInterestByBank.entries())) {
          if (acc <= 0 || remSafeSweep <= 0) continue;
          if (bCode === transitBank || (brokerageBank && bCode === brokerageBank)) continue;
          const lastIntDt = lastInterestDateMap.get(`${curYm}|${bCode}`);
          if (!lastIntDt || ev.date !== lastIntDt) continue;

          const availInBank = bankPools.get(bCode) || 0;
          const hasLaterPromoOrBreakInMonth =
            availInBank > acc &&
            events.some(
              (futureEv, idx) =>
                idx > i &&
                futureEv.date.slice(0, 7) === curYm &&
                (futureEv.type === 'promo_check' ||
                  (futureEv.type === 'early_break' && futureEv.bankCode === bCode))
            );
          if (hasLaterPromoOrBreakInMonth) continue;

          const sweepAmt = Math.min(acc, availInBank, remSafeSweep);
          if (sweepAmt <= 0) continue;

          const used = freeTransferUsed.get(`${bCode}|${curYm}`) || 0;
          if (used >= getFreeLimit(bCode) && (preferZeroFee || sweepAmt <= 15)) continue;

          const feeInfo = recordTransferFee(bCode, transitBank, ev.date);
          totalTransferFees += feeInfo.fee;
          bankPools.set(bCode, Math.max(0, availInBank - sweepAmt - feeInfo.fee));
          accruedInterestByBank.set(bCode, Math.max(0, acc - sweepAmt));
          remSafeSweep -= sweepAmt;

          addBankCash(transitBank, sweepAmt);
          accruedInterestByBank.set(
            transitBank,
            (accruedInterestByBank.get(transitBank) || 0) + sweepAmt
          );
          markInterestSwept(bCode, ev.date, sweepAmt, '當月最後領息日集中轉至轉運銀行');

          const hasPrincipalInMonthForSweep = transfers.some(
            (t) =>
              !t.isInterestOnly &&
              t.fromBankCode === bCode &&
              t.toBankCode === transitBank &&
              t.date.slice(0, 7) === curYm
          );
          const sweepTiming = hasPrincipalInMonthForSweep
            ? calcTransferTiming(bCode, transitBank, ev.date)
            : { isDesignated: true, waitBusinessDays: 0, arrivalDate: ev.date, noDesignatedNeeded: true };
          if (sweepTiming.arrivalDate > ev.date) {
            pendingTransitInterest.push({
              arrivalDate: sweepTiming.arrivalDate,
              amount: sweepAmt,
            });
          }
          const sweepObj = {
            date: ev.date,
            fromBankCode: bCode,
            toBankCode: transitBank,
            amount: sweepAmt,
            fromBankBalanceBefore: availInBank,
            fromBankBalanceAfter: bankPools.get(bCode) || 0,
            promoName: '月利息匯集至轉運銀行',
            isInterestOnly: true,
            noDesignatedNeeded: Boolean(sweepTiming.noDesignatedNeeded),
            isFree: feeInfo.isFree,
            fee: feeInfo.fee,
            isDesignated: sweepTiming.isDesignated,
            waitBusinessDays: sweepTiming.waitBusinessDays,
            arrivalDate: sweepTiming.arrivalDate,
          };
          transfers.push(sweepObj);

          timeline.push({
            date: ev.date,
            type: 'transit_sweep',
            bankCode: bCode,
            title: `匯集月領息至轉運銀行（從 ${bCode} 轉出累計總息至 ${transitBank}）`,
            delta: 0,
            cashAfter: getTotalCash() - deficit,
            detail: `金額 NT$ ${sweepAmt.toLocaleString()}｜${
              feeInfo.isFree ? '使用本月 1 次免手續費額度' : '⚠️ 手續費 NT$ 15'
            }｜${
              sweepTiming.noDesignatedNeeded
                ? '免綁約定・僅利息轉入（當日到帳）'
                : sweepTiming.isDesignated
                ? '已約定・當日到帳'
                : `未約定・需等 2 營業日（預計 ${sweepTiming.arrivalDate} 到帳）`
            }（待扣款日統一轉入證券戶）`,
          });
        }
      }
    }
  }

  // 結算至 horizonDate 的剩餘閒置利息
  const finalBeforeHorizon = getTotalCash();
  const horizonTs = horizonDate.getTime();
  if (horizonTs > lastCashTs && finalBeforeHorizon > 0 && deficit === 0) {
    const days = Math.round((horizonTs - lastCashTs) / 86400000);
    const idleInt = Math.round(finalBeforeHorizon * (reinvestRate / 100) * (days / 365));
    applyIdleInterest(idleInt);
    idleReinvestInterest += idleInt;
  }

  const finalBankCash = getTotalCash() - deficit;
  const finalBankBalances = isLite
    ? []
    : Array.from(bankPools.entries())
        .filter(([, amount]) => amount > 0)
        .map(([bankCode, amount]) => ({ bankCode, amount }))
        .sort((a, b) => b.amount - a.amount);
  const monthlyBankInterestSummary = isLite
    ? []
    : Array.from(monthlyBankInterestMap.values()).sort(
        (a, b) => (a.yearMonth < b.yearMonth ? -1 : a.yearMonth > b.yearMonth ? 1 : a.bankCode < b.bankCode ? -1 : 1)
      );

  return {
    feasible,
    maxShortfall,
    horizonDate: horizonDateStr,
    finalBankCash,
    finalBankBalances,
    totalBrokerageInvested,
    totalTransferFees,
    finalCashWealth: finalBankCash + totalBrokerageInvested,
    totalEarlyLoss,
    totalPromoInterest,
    idleReinvestInterest,
    breakMap: { ...breakMap },
    promoEntries,
    transfers,
    dcaTransfers,
    monthlyBankInterestSummary,
    timeline,
  };
}

/**
 * 聯合最佳化求解：找出「何時解約哪幾筆定存、何時承作優利方案」，
 * 在滿足所有期間用錢需求的前提下，讓期末總資產最大化！
 */
export function solveJointCashflowAndPromo(
  deposits,
  cashNeeds,
  promoPlans,
  options = {}
) {
  const planStartStr = options.planStartDate || formatDateUTC(new Date());
  const preferZeroFee = options.preferZeroFee !== false;
  const eventDates = [
    ...cashNeeds.map((n) => n.date).filter(Boolean),
    ...promoPlans.flatMap((p) =>
      p.deadline
        ? [p.deadline, addBusinessDaysTW(p.deadline, -2), addBusinessDaysTW(p.deadline, -4)]
        : []
    ),
  ];

  const preSummaries = deposits.map(calculateDepositSummary);
  const preSortedNeeds = [...cashNeeds]
    .filter((n) => Number(n.amount) > 0 && n.date)
    .map((n) => ({ ...n, amount: Math.round(Number(n.amount)) }))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  let preHorizon = parseDateUTC(planStartStr);
  for (const s of preSummaries) {
    const m = parseDateUTC(s.maturityDate);
    if (m > preHorizon) preHorizon = m;
  }
  for (const n of preSortedNeeds) {
    const d = parseDateUTC(n.date);
    if (d > preHorizon) preHorizon = d;
  }
  for (const p of promoPlans) {
    if (Number(p.rate) > 0 && p.deadline) {
      const pe = addMonthsUTC(parseDateUTC(p.deadline), Math.max(1, Math.floor(Number(p.termMonths) || 1)));
      if (pe > preHorizon) preHorizon = pe;
    }
  }

  const simOptions = {
    ...options,
    _lite: true,
    _precomputed: {
      summaries: preSummaries,
      sortedNeeds: preSortedNeeds,
      horizonDate: preHorizon,
      horizonDateStr: formatDateUTC(preHorizon),
      earlyCache: new Map(),
    },
  };

  // 基準線：完全不提前解約（若連用錢需求都無法滿足，則 baseline.feasible = false）
  const baselineNoPromo = simulateJointSchedule(deposits, cashNeeds, [], {}, simOptions);
  const baselineNaturalWithPromo = simulateJointSchedule(
    deposits,
    cashNeeds,
    promoPlans,
    {},
    simOptions
  );

  // 為每筆定存建立候選解約日清單
  const depCandidates = deposits.map((d) => ({
    deposit: d,
    dates: getCandidateBreakDates(d, planStartStr, eventDates),
  }));

  let best = baselineNaturalWithPromo;

  const isBetter = (a, b) => {
    if (a.feasible !== b.feasible) return a.feasible;
    if (!a.feasible && !b.feasible) return a.maxShortfall < b.maxShortfall;
    if (preferZeroFee && a.totalTransferFees !== b.totalTransferFees) {
      return a.totalTransferFees < b.totalTransferFees;
    }
    if (a.finalCashWealth !== b.finalCashWealth) {
      return a.finalCashWealth > b.finalCashWealth;
    }
    return Object.keys(a.breakMap).length < Object.keys(b.breakMap).length;
  };

  const maxPromoRate = promoPlans.reduce(
    (mx, p) => (Number(p.rate) > mx ? Number(p.rate) : mx),
    0
  );
  const maxPromoDeadline = promoPlans.reduce(
    (mx, p) => (p.deadline && p.deadline > mx ? p.deadline : mx),
    ''
  );
  const hasPromos = promoPlans.some((p) => Number(p.rate) > 0 && p.deadline);

  // 階段 1：貪婪修復所有不滿足的用錢需求（挑損失最小／帶來最多期末財富的單筆解約，逐筆加入直到 feasible）
  let currentMap = {};
  let currentSim = baselineNaturalWithPromo;
  const maxSteps = deposits.length;

  for (let step = 0; step < maxSteps; step++) {
    if (currentSim.feasible && !hasPromos) break;
    let improved = false;
    let stepBest = currentSim;
    let stepBestMap = currentMap;

    for (const item of depCandidates) {
      if (currentMap[item.deposit.id]) continue;
      if (currentSim.feasible && item.deposit.annualRate >= maxPromoRate) continue;
      for (const dt of item.dates) {
        if (currentSim.feasible && maxPromoDeadline && dt > maxPromoDeadline) continue;
        const nextMap = { ...currentMap, [item.deposit.id]: dt };
        const sim = simulateJointSchedule(deposits, cashNeeds, promoPlans, nextMap, simOptions);
        if (isBetter(sim, stepBest)) {
          stepBest = sim;
          stepBestMap = nextMap;
          improved = true;
        }
      }
    }

    if (!improved) break;
    currentSim = stepBest;
    currentMap = stepBestMap;
    if (isBetter(currentSim, best)) {
      best = currentSim;
    }
  }

  // 階段 2：針對已找到的解約組合，嘗試微調解約日或移除多餘解約（Coordinate Descent）
  let refined = !(best.feasible && !hasPromos && Object.keys(best.breakMap).length === 0);
  let guard = 0;
  const lowestRateUnbrokenIds = new Set(
    depCandidates
      .slice()
      .sort((a, b) => a.deposit.annualRate - b.deposit.annualRate)
      .slice(0, 3)
      .map((x) => x.deposit.id)
  );
  while (refined && guard < 2) {
    refined = false;
    guard++;
    const map = { ...best.breakMap };
    for (const item of depCandidates) {
      const id = item.deposit.id;
      const origDate = map[id];
      if (
        !origDate &&
        best.feasible &&
        (!hasPromos || item.deposit.annualRate >= maxPromoRate || !lowestRateUnbrokenIds.has(id))
      ) {
        continue;
      }
      const trialDates = [null, ...item.dates];
      for (const dt of trialDates) {
        if ((dt || undefined) === origDate) continue;
        const nextMap = { ...map };
        if (dt === null) delete nextMap[id];
        else nextMap[id] = dt;
        const sim = simulateJointSchedule(deposits, cashNeeds, promoPlans, nextMap, simOptions);
        if (isBetter(sim, best)) {
          best = sim;
          refined = true;
          break;
        }
      }
      if (refined) break;
    }
  }

  best = simulateJointSchedule(deposits, cashNeeds, promoPlans, best.breakMap, {
    ...simOptions,
    _lite: false,
  });

  const netGainVsBaseline =
    best.feasible && baselineNoPromo.feasible
      ? best.finalCashWealth - baselineNoPromo.finalCashWealth
      : best.finalCashWealth - baselineNaturalWithPromo.finalCashWealth;

  return {
    planStartDate: planStartStr,
    baselineNoPromo,
    baselineNaturalWithPromo,
    best,
    netGainVsBaseline,
  };
}

/**
 * 匯出「資金與優利聯合排程」完整輸入與計算結果報告（Markdown），供使用者留存或交由其他 AI 驗證演算法正確性。
 * @param {object} params
 * @param {boolean} [params.anonymous=true] 是否啟用匿名模式（隱藏真實銀行代碼與名稱，改以 銀行 A / 銀行 B ... 呈現）
 */
export function buildJointVerificationReport({
  deposits = [],
  cashNeeds = [],
  promoPlans = [],
  options = {},
  result = null,
  anonymous = true,
} = {}) {
  const res = result || solveJointCashflowAndPromo(deposits, cashNeeds, promoPlans, options);
  const best = res.best;

  // 建立 1-to-1 銀行代碼匿名對照表
  const bankAliasMap = new Map();
  let aliasSeq = 0;
  const nextAlias = () => {
    let n = aliasSeq++;
    let label = '';
    do {
      label = String.fromCharCode(65 + (n % 26)) + label;
      n = Math.floor(n / 26) - 1;
    } while (n >= 0);
    return `銀行 ${label}`;
  };
  const registerBankCode = (code) => {
    const c = String(code || '').trim();
    if (!c || c === 'OTHER') return;
    if (!bankAliasMap.has(c)) {
      bankAliasMap.set(c, nextAlias());
    }
  };

  for (const d of deposits) registerBankCode(d.bankCode);
  for (const b of options.cashBuckets || []) registerBankCode(b.bankCode);
  for (const p of promoPlans) registerBankCode(p.bankCode);
  if (options.transit?.enabled) registerBankCode(options.transit.bankCode);
  if (options.brokerage?.enabled) registerBankCode(options.brokerage.bankCode);
  for (const key of Object.keys(options.designatedPairs || {})) {
    const [f, t] = key.split('|');
    registerBankCode(f);
    registerBankCode(t);
  }
  for (const t of best.transfers || []) {
    registerBankCode(t.fromBankCode);
    registerBankCode(t.toBankCode);
  }
  for (const t of best.dcaTransfers || []) {
    registerBankCode(t.fromBankCode);
    registerBankCode(t.toBankCode);
  }
  for (const b of best.finalBankBalances || []) registerBankCode(b.bankCode);
  for (const row of best.monthlyBankInterestSummary || []) registerBankCode(row.bankCode);

  const fmtBank = (code) => {
    const c = String(code || '').trim();
    if (!c || c === 'OTHER') return '他行';
    if (anonymous) {
      registerBankCode(c);
      return bankAliasMap.get(c);
    }
    const found = findBankByCode(c);
    return found ? `${found.code} ${found.shortName}` : c;
  };

  // 建立文字匿名替換規則（將自由文字中的真實銀行代碼、全名、簡稱、特定別名取代為對應匿名標籤）
  const genericAliases = new Set(['純網銀']);
  const maskRules = [];
  if (anonymous) {
    for (const bank of TAIWAN_BANKS) {
      const alias = () => {
        registerBankCode(bank.code);
        return bankAliasMap.get(bank.code);
      };
      const terms = [bank.name, bank.shortName, ...(bank.aliases || [])].filter(
        (t) => t && !genericAliases.has(t)
      );
      for (const term of terms) {
        maskRules.push({ term, getAlias: alias, isCode: false });
      }
      maskRules.push({ term: bank.code, getAlias: alias, isCode: true });
    }
    maskRules.sort((a, b) => b.term.length - a.term.length);
  }

  const maskText = (text) => {
    let out = String(text ?? '');
    if (!anonymous || !out) return out;
    for (const rule of maskRules) {
      const escaped = rule.term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = rule.isCode ? new RegExp(`(?<![\\d,])${escaped}(?![\\d,])`, 'g') : new RegExp(escaped, 'gi');
      if (re.test(out)) {
        const rep = rule.getAlias();
        out = out.replace(re, rep);
      }
    }
    // 消除「銀行 A 銀行 A」重複相鄰標籤
    for (const alias of bankAliasMap.values()) {
      const esc = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(`${esc}\\s+${esc}`, 'g'), alias);
    }
    return out;
  };

  const fmtNum = (n) => Math.round(Number(n) || 0).toLocaleString('zh-TW');
  const fmtTWD = (n) => `NT$ ${fmtNum(n)}`;
  const typeLabels = {
    [DEPOSIT_TYPES.COMPOUND_MATURITY]: '整存整付（月複利到期領息）',
    [DEPOSIT_TYPES.MONTHLY_INTEREST]: '存本取息（單利按月領息）',
    [DEPOSIT_TYPES.INSTALLMENT]: '零存整付',
  };

  const lines = [];
  lines.push('# 資金與優利聯合排程 — AI 演算法驗證報告');
  lines.push('');
  lines.push(`- 匯出模式：${anonymous ? '匿名模式（已將所有真實銀行代碼與名稱替換為「銀行 A / 銀行 B…」）' : '完整模式（含真實銀行代碼與名稱）'}`);
  lines.push(`- 排程基準日：\`${res.planStartDate}\``);
  lines.push(`- 計算比較終點 (Horizon Date)：\`${best.horizonDate}\``);
  lines.push('');

  lines.push('## 一、使用者原始輸入資料（Input）');
  lines.push('');
  lines.push('### 1. 全域排程參數');
  lines.push(`- 到期後 / 閒置資金再投資基準年率：\`${Number(options.reinvestRate ?? 1.6)}%\``);
  lines.push(
    `- 提前解約計息規則：\`${options.rateRule === 'original_80' ? 'original_80 (原約定利率 8 折)' : 'board_80 (實際存期牌告利率 8 折)'}\``
  );
  lines.push(`- 優先 0 手續費模式：\`${options.preferZeroFee !== false ? '啟用' : '關閉'}\``);
  if (options.transit?.enabled) {
    lines.push(
      `- 轉運銀行（中轉行）：\`${fmtBank(options.transit.bankCode)}\`，每月免跨行手續費上限 \`${options.transit.freeTransfersPerMonth || 10}\` 次`
    );
  } else {
    lines.push('- 轉運銀行（中轉行）：未啟用');
  }
  if (options.brokerage?.enabled) {
    lines.push(
      `- 證券戶定期定額：\`${fmtBank(options.brokerage.bankCode)}\`，每月扣款日 \`${options.brokerage.dcaDay || 25}\` 號`
    );
  } else {
    lines.push('- 證券戶定期定額：未啟用');
  }

  const designatedKeys = Object.keys(options.designatedPairs || {}).filter((k) => options.designatedPairs[k]);
  lines.push(
    `- 已綁定約定轉帳路徑（單向）：${
      designatedKeys.length > 0
        ? designatedKeys
            .map((k) => {
              const [f, t] = k.split('|');
              return `${fmtBank(f)} → ${fmtBank(t)}`;
            })
            .join('、')
        : '無'
    }`
  );
  lines.push('');

  lines.push('### 2. 既有台幣定存清單');
  if (deposits.length === 0) {
    lines.push('（無既有定存）');
  } else {
    lines.push('| # | 名稱 | 銀行 | 本金 | 年利率 | 存期(月) | 計息方式 | 起息日 | 到期日 | 到期預估總利息 |');
    lines.push('|---:|---|---|---:|---:|---:|---|---|---|---:|');
    deposits.forEach((d, idx) => {
      const s = calculateDepositSummary(d);
      lines.push(
        `| ${idx + 1} | ${maskText(d.name || d.id)} | ${fmtBank(d.bankCode)} | ${fmtTWD(s.principal)} | ${s.annualRate}% | ${s.termMonths} | ${typeLabels[s.type] || s.type} | ${s.startDate} | ${s.maturityDate} | ${fmtTWD(s.totalInterest)} |`
      );
    });
  }
  lines.push('');

  lines.push('### 3. 初始可用活存資金');
  const buckets = (options.cashBuckets || []).filter((b) => Number(b.amount) > 0);
  if (buckets.length === 0) {
    lines.push('（無初始活存）');
  } else {
    lines.push('| 銀行 | 可用活存金額 |');
    lines.push('|---|---:|');
    for (const b of buckets) {
      lines.push(`| ${fmtBank(b.bankCode)} | ${fmtTWD(b.amount)} |`);
    }
  }
  lines.push('');

  lines.push('### 4. 已知未來用款需求');
  if (cashNeeds.length === 0) {
    lines.push('（無未來用款需求）');
  } else {
    lines.push('| 項目名稱 | 用款日期 | 金額 |');
    lines.push('|---|---|---:|');
    for (const n of cashNeeds) {
      lines.push(`| ${maskText(n.name || '用款需求')} | ${n.date} | ${fmtTWD(n.amount)} |`);
    }
  }
  lines.push('');

  lines.push('### 5. 優利定存方案清單');
  if (promoPlans.length === 0) {
    lines.push('（無優利定存方案）');
  } else {
    lines.push('| 方案名稱 | 承作銀行 | 限新資金 | 開放起日 | 截止日 | 年利率 | 存期(月) | 最低起存額度 | 總金額上限 | 存入次數上限 |');
    lines.push('|---|---|---:|---|---|---:|---:|---:|---:|---:|');
    for (const p of promoPlans) {
      lines.push(
        `| ${maskText(p.name)} | ${fmtBank(p.bankCode)} | ${p.requireNewFunds !== false ? '是' : '否'} | ${p.startDate || res.planStartDate} | ${p.deadline} | ${p.rate}% | ${p.termMonths} | ${Number(p.minAmount) > 0 ? fmtTWD(p.minAmount) : '不限'} | ${Number(p.maxAmount) > 0 ? fmtTWD(p.maxAmount) : '不限'} | ${Number(p.maxDeposits) > 0 ? `${p.maxDeposits} 次` : '不限'} |`
      );
    }
  }
  lines.push('');

  lines.push('## 二、演算法計算規則摘要（供驗證對照）');
  lines.push('1. **定存計息**：整存整付採月複利 `Math.round(P * ((1 + r/12)^m - 1))`；存本取息採單利按月領息 `Math.round(P * r / 12)`。');
  lines.push('2. **提前解約**：未滿 1 個月不計息；滿 1 個月以上依實際存期對應牌告利率（或原利率）8 折計息，存本取息扣回溢領利息。');
  lines.push('3. **優利門檻與次數限制**：單次投入金額必須 `>= 最低起存額度 (minAmount)`，累計投入不可超過 `總金額上限 (maxAmount)`，投入次數不可超過 `存入次數上限 (maxDeposits)`；若僅剩最後 1 次存入機會且截止日前有已知入帳可湊足更大額度並帶來較高淨利，演算法會等待後一次存入。');
  lines.push('4. **跨行手續費與營業日**：一般銀行每月享 1 次免手續費（超次 NT$ 15）；未約定轉帳須等 2 個台灣銀行營業日（跳過週六日與國定假日）；單月份僅純利息轉入時免綁約定且當日到帳。');
  lines.push('');

  lines.push('## 三、排程計算結果（Output）');
  lines.push('');
  const breakIds = Object.keys(best.breakMap || {});
  lines.push('### 1. 總結指標');
  lines.push(`- 現金流是否全部滿足（無資金缺口）：\`${best.feasible ? '是 (feasible)' : `否（最大缺口 ${fmtTWD(best.maxShortfall)}）`}\``);
  lines.push(`- 建議提前解約定存筆數：\`${breakIds.length}\` 筆`);
  lines.push(`- 優利方案投入筆數：\`${(best.promoEntries || []).length}\` 筆（總優利利息 \`${fmtTWD(best.totalPromoInterest)}\`）`);
  lines.push(`- 跨行轉帳手續費總計：\`${fmtTWD(best.totalTransferFees)}\``);
  lines.push(`- 期末銀行活存現金：\`${fmtTWD(best.finalBankCash)}\``);
  lines.push(`- 累計轉入證券戶金額：\`${fmtTWD(best.totalBrokerageInvested)}\``);
  lines.push(`- **期末總資產（活存 + 證券戶）**：\`${fmtTWD(best.finalCashWealth)}\``);
  lines.push(`- 較基準方案淨多賺：\`${res.netGainVsBaseline >= 0 ? '+' : ''}${fmtTWD(res.netGainVsBaseline)}\``);
  lines.push(
    `- 對照基準：無優利不主動解約期末 \`${fmtTWD(res.baselineNoPromo.finalCashWealth)}\`（可行：${res.baselineNoPromo.feasible ? '是' : '否'}）／僅自然到期＋優利期末 \`${fmtTWD(res.baselineNaturalWithPromo.finalCashWealth)}\`（可行：${res.baselineNaturalWithPromo.feasible ? '是' : '否'}）`
  );
  lines.push('');

  if (breakIds.length > 0) {
    lines.push('### 2. 建議提前解約定存明細');
    lines.push('| 定存名稱 | 銀行 | 建議解約日 | 本金 | 解約實領 | 利息損失 |');
    lines.push('|---|---|---|---:|---:|---:|');
    for (const id of breakIds) {
      const dep = deposits.find((d) => d.id === id);
      if (!dep) continue;
      const bd = best.breakMap[id];
      const ev = evaluateEarlyWithdrawal(dep, bd, { rateRule: options.rateRule || 'board_80' });
      lines.push(
        `| ${maskText(dep.name || dep.id)} | ${fmtBank(dep.bankCode)} | ${bd} | ${fmtTWD(dep.principal)} | ${fmtTWD(ev.totalPayout)} | ${fmtTWD(ev.interestLoss)} |`
      );
    }
    lines.push('');
  }

  if ((best.promoEntries || []).length > 0) {
    lines.push('### 3. 建議優利轉存明細');
    lines.push('| 轉存發起日 | 實際起息日 | 方案名稱 | 承作銀行 | 投入金額 | 年利率 | 存期(月) | 預估利息 | 到期日 |');
    lines.push('|---|---|---|---|---:|---:|---:|---:|---|');
    for (const pe of best.promoEntries) {
      lines.push(
        `| ${pe.date} | ${pe.effectiveStartDate} | ${maskText(pe.promoName)} | ${fmtBank(pe.bankCode)} | ${fmtTWD(pe.amount)} | ${pe.rate}% | ${pe.termMonths} | ${fmtTWD(pe.interest)} | ${pe.maturityDate} |`
      );
    }
    lines.push('');
  }

  if ((best.transfers || []).length > 0) {
    lines.push('### 4. 跨行調度／轉運匯款動作');
    lines.push('| 日期 | 轉出行 | 轉入行 | 金額 | 手續費 | 約定 / 到帳日 | 備註 |');
    lines.push('|---|---|---|---:|---:|---|---|');
    for (const t of best.transfers) {
      const feeStr = t.isFree ? 'NT$ 0（免）' : 'NT$ 15';
      const arrStr = t.noDesignatedNeeded
        ? `免綁約定・當日(${t.arrivalDate})`
        : t.isDesignated
        ? `已約定・當日(${t.arrivalDate})`
        : `未約定・2營業日(${t.arrivalDate})`;
      lines.push(
        `| ${t.date} | ${fmtBank(t.fromBankCode)} | ${fmtBank(t.toBankCode)} | ${fmtTWD(t.amount)} | ${feeStr} | ${arrStr} | ${maskText(t.note || t.promoName || '')} |`
      );
    }
    lines.push('');
  }

  if ((best.finalBankBalances || []).length > 0) {
    lines.push('### 5. 期末各銀行活存餘額分佈');
    lines.push('| 銀行 | 期末活存餘額 |');
    lines.push('|---|---:|');
    for (const b of best.finalBankBalances) {
      lines.push(`| ${fmtBank(b.bankCode)} | ${fmtTWD(b.amount)} |`);
    }
    lines.push('');
  }

  lines.push('### 6. 完整資金水位時間軸');
  lines.push('| 日期 | 行動 / 事件 | 現金流變動 | 操作後現金池 | 說明 |');
  lines.push('|---|---|---:|---:|---|');
  for (const row of best.timeline || []) {
    const deltaStr = row.delta > 0 ? `+${fmtTWD(row.delta)}` : row.delta < 0 ? `-${fmtTWD(Math.abs(row.delta))}` : 'NT$ 0';
    lines.push(
      `| ${row.date} | ${maskText(row.title)} | ${deltaStr} | ${fmtTWD(row.cashAfter)} | ${maskText(row.detail || '')} |`
    );
  }
  lines.push('');

  return lines.join('\n');
}

