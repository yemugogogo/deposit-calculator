/**
 * 台幣定存利率計算與最適解約組合模組 (TWD Fixed Deposit Calculator & Optimizer)
 *
 * 支援：
 * 1. 整存整付（按月複利，到期一次領取本息）
 * 2. 存本取息（單利，按月領息，到期領回本金）
 * 3. 零存整付（每月定額存入，按月複利，到期一次領取本息）
 * 4. 查詢指定月份 (YYYY-MM) 的實際領息總額與明細（含二代健保補充保費門檻提醒）
 * 5. 當月解定存需求：依台灣銀行業實務（未滿1月不計息、滿1月以上依對應期別牌告利率8折、存本取息扣回溢領利息）
 *    計算各筆定存解約實得金額與利息損失，並求出最適配解約組合。
 */

// 預設台灣銀行業參考牌告年利率 (%) — 用於中途解約依實際存期對應期別打 8 折
export const DEFAULT_BOARD_RATES = {
  m1: 1.225, // 1 個月以上未滿 3 個月
  m3: 1.285, // 3 個月以上未滿 6 個月
  m6: 1.415, // 6 個月以上未滿 9 個月
  m9: 1.525, // 9 個月以上未滿 1 年
  y1: 1.700, // 1 年以上未滿 2 年
  y2: 1.715, // 2 年以上未滿 3 年
  y3: 1.725, // 3 年以上
};

export const DEPOSIT_TYPES = {
  COMPOUND_MATURITY: 'compound_maturity', // 整存整付
  MONTHLY_INTEREST: 'monthly_interest',   // 存本取息
  INSTALLMENT: 'installment',             // 零存整付
};

/**
 * 解析 YYYY-MM-DD 為 UTC Date 物件（避免時區偏移）
 */
export function parseDateUTC(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

/**
 * 格式化 UTC Date 為 YYYY-MM-DD
 */
export function formatDateUTC(date) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * 取得 YYYY-MM 字串
 */
export function toYearMonth(date) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

/**
 * 日期加上 N 個月（處理月底如 1/31 + 1月 -> 2/28 或 2/29）
 */
export function addMonthsUTC(date, months) {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth();
  const d = date.getUTCDate();
  const targetMonthIndex = m + months;
  const targetYear = y + Math.floor(targetMonthIndex / 12);
  const normalizedMonth = ((targetMonthIndex % 12) + 12) % 12;
  const lastDayOfTargetMonth = new Date(Date.UTC(targetYear, normalizedMonth + 1, 0)).getUTCDate();
  return new Date(Date.UTC(targetYear, normalizedMonth, Math.min(d, lastDayOfTargetMonth)));
}

/**
 * 計算兩個 UTC 日期之間的天數差 (end - start)
 */
export function diffDaysUTC(start, end) {
  return Math.round((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24));
}

/**
 * 計算兩個日期之間的完整足月數
 */
export function diffFullMonthsUTC(start, end) {
  if (end <= start) return 0;
  let months =
    (end.getUTCFullYear() - start.getUTCFullYear()) * 12 +
    (end.getUTCMonth() - start.getUTCMonth());
  const anchor = addMonthsUTC(start, months);
  if (end < anchor) {
    months -= 1;
  }
  return Math.max(0, months);
}

/**
 * 依輸入模式（起息日或到息日）雙向推算起息日與到息日（到期日）
 */
export function resolveDepositDates({ dateMode = 'start', startDate, maturityDate, termMonths }) {
  const months = Math.max(1, Math.floor(Number(termMonths) || 1));
  if ((dateMode === 'maturity' || (!startDate && maturityDate)) && maturityDate) {
    const mDate = parseDateUTC(maturityDate);
    const sDate = addMonthsUTC(mDate, -months);
    return {
      dateMode: 'maturity',
      startDate: sDate,
      maturityDate: mDate,
      startDateStr: formatDateUTC(sDate),
      maturityDateStr: formatDateUTC(mDate),
    };
  }
  const sDate = parseDateUTC(startDate);
  const mDate = addMonthsUTC(sDate, months);
  return {
    dateMode: 'start',
    startDate: sDate,
    maturityDate: mDate,
    startDateStr: formatDateUTC(sDate),
    maturityDateStr: formatDateUTC(mDate),
  };
}

/**
 * 計算單筆定存的到期資訊與每月入帳現金流
 */
export function calculateDepositSummary(deposit) {
  const principal = Number(deposit.principal) || 0;
  const annualRate = Number(deposit.annualRate) || 0;
  const termMonths = Math.max(1, Math.floor(Number(deposit.termMonths) || 1));
  const type = deposit.type || DEPOSIT_TYPES.COMPOUND_MATURITY;
  const { startDate, maturityDate } = resolveDepositDates({
    dateMode: deposit.dateMode,
    startDate: deposit.startDate,
    maturityDate: deposit.maturityDate,
    termMonths,
  });

  const monthlyRate = annualRate / 100 / 12;
  const schedule = []; // { period, payDate, yearMonth, interest, principalReturned, totalPayout }

  let totalInterest = 0;
  let totalPrincipal = principal;

  if (type === DEPOSIT_TYPES.COMPOUND_MATURITY) {
    // 整存整付：按月複利，到期一次領取本利和
    const maturityAmount = Math.round(principal * Math.pow(1 + monthlyRate, termMonths));
    totalInterest = Math.max(0, maturityAmount - principal);
    schedule.push({
      period: termMonths,
      payDate: formatDateUTC(maturityDate),
      yearMonth: toYearMonth(maturityDate),
      interest: totalInterest,
      principalReturned: principal,
      totalPayout: principal + totalInterest,
    });
  } else if (type === DEPOSIT_TYPES.MONTHLY_INTEREST) {
    // 存本取息：單利，每滿一個月領取利息，到期領回本金
    const monthlyInterest = Math.round(principal * monthlyRate);
    totalInterest = monthlyInterest * termMonths;
    for (let k = 1; k <= termMonths; k++) {
      const payDate = addMonthsUTC(startDate, k);
      const isLast = k === termMonths;
      schedule.push({
        period: k,
        payDate: formatDateUTC(payDate),
        yearMonth: toYearMonth(payDate),
        interest: monthlyInterest,
        principalReturned: isLast ? principal : 0,
        totalPayout: monthlyInterest + (isLast ? principal : 0),
      });
    }
  } else if (type === DEPOSIT_TYPES.INSTALLMENT) {
    // 零存整付：每月固定存入 principal，按月複利至到期一次領回
    totalPrincipal = principal * termMonths;
    let accumulated = 0;
    for (let k = 1; k <= termMonths; k++) {
      const monthsCompounded = termMonths - k + 1;
      accumulated += principal * Math.pow(1 + monthlyRate, monthsCompounded);
    }
    const maturityAmount = Math.round(accumulated);
    totalInterest = Math.max(0, maturityAmount - totalPrincipal);
    schedule.push({
      period: termMonths,
      payDate: formatDateUTC(maturityDate),
      yearMonth: toYearMonth(maturityDate),
      interest: totalInterest,
      principalReturned: totalPrincipal,
      totalPayout: totalPrincipal + totalInterest,
    });
  }

  return {
    ...deposit,
    principal,
    annualRate,
    termMonths,
    type,
    startDate: formatDateUTC(startDate),
    maturityDate: formatDateUTC(maturityDate),
    totalPrincipal,
    totalInterest,
    maturityTotal: totalPrincipal + totalInterest,
    schedule,
  };
}

/**
 * 查詢指定月份 (YYYY-MM) 所有定存的實際領息總額與明細
 */
export function getMonthlyInterestReport(deposits, targetYearMonth) {
  const items = [];
  let totalInterest = 0;
  let totalPrincipalReturned = 0;
  let nhiWarningCount = 0; // 單筆 >= 20,000 元二代健保門檻

  for (const dep of deposits) {
    const summary = calculateDepositSummary(dep);
    const matches = summary.schedule.filter((s) => s.yearMonth === targetYearMonth);
    for (const m of matches) {
      const nhiThresholdHit = m.interest >= 20000;
      const estimatedNhiFee = nhiThresholdHit ? Math.round(m.interest * 0.0211) : 0;
      if (nhiThresholdHit) nhiWarningCount++;
      totalInterest += m.interest;
      totalPrincipalReturned += m.principalReturned;
      items.push({
        depositId: summary.id,
        name: summary.name || '未命名定存',
        type: summary.type,
        principal: summary.principal,
        annualRate: summary.annualRate,
        termMonths: summary.termMonths,
        period: m.period,
        payDate: m.payDate,
        interest: m.interest,
        principalReturned: m.principalReturned,
        totalPayout: m.totalPayout,
        nhiThresholdHit,
        estimatedNhiFee,
      });
    }
  }

  items.sort((a, b) => a.payDate.localeCompare(b.payDate));

  return {
    targetYearMonth,
    totalInterest,
    totalPrincipalReturned,
    totalPayout: totalInterest + totalPrincipalReturned,
    nhiWarningCount,
    items,
  };
}

/**
 * 產生從 startYearMonth 起的連續 N 個月現金流預測
 */
export function getMultiMonthProjection(deposits, startYearMonth, monthsCount = 12) {
  const [y, m] = startYearMonth.split('-').map(Number);
  const start = new Date(Date.UTC(y, m - 1, 1));
  const result = [];
  for (let i = 0; i < monthsCount; i++) {
    const ym = toYearMonth(addMonthsUTC(start, i));
    const report = getMonthlyInterestReport(deposits, ym);
    result.push({
      yearMonth: ym,
      totalInterest: report.totalInterest,
      totalPrincipalReturned: report.totalPrincipalReturned,
      count: report.items.length,
    });
  }
  return result;
}

/**
 * 依實際已存月數決定解約適用牌告年利率（未打折前）
 */
export function getTieredBoardRate(fullMonths, boardRates = DEFAULT_BOARD_RATES) {
  if (fullMonths < 1) return 0;
  if (fullMonths < 3) return boardRates.m1;
  if (fullMonths < 6) return boardRates.m3;
  if (fullMonths < 9) return boardRates.m6;
  if (fullMonths < 12) return boardRates.m9;
  if (fullMonths < 24) return boardRates.y1;
  if (fullMonths < 36) return boardRates.y2;
  return boardRates.y3;
}

/**
 * 計算單筆定存於指定日期解約的實得金額與利息損失
 * @param {object} deposit 定存資料
 * @param {string} withdrawDateStr 解約日期 YYYY-MM-DD
 * @param {object} options { rateRule: 'board_80' | 'original_80', boardRates }
 */
export function evaluateEarlyWithdrawal(deposit, withdrawDateStr, options = {}) {
  const summary = calculateDepositSummary(deposit);
  const startDate = parseDateUTC(summary.startDate);
  const maturityDate = parseDateUTC(summary.maturityDate);
  const withdrawDate = parseDateUTC(withdrawDateStr);

  // 尚未起息
  if (withdrawDate <= startDate) {
    return {
      eligible: false,
      reason: '解約日早於或等於起息日',
      deposit: summary,
    };
  }

  // 已到期（含當日）：不屬於中途解約，可直接領取到期本息
  if (withdrawDate >= maturityDate) {
    return {
      eligible: true,
      isMatured: true,
      deposit: summary,
      elapsedDays: diffDaysUTC(startDate, maturityDate),
      fullMonths: summary.termMonths,
      appliedAnnualRate: summary.annualRate,
      paidInterestSoFar:
        summary.type === DEPOSIT_TYPES.MONTHLY_INTEREST
          ? summary.totalInterest
          : 0,
      earlyInterest: summary.totalInterest,
      clawbackAmount: 0,
      netCashReceived: summary.maturityTotal,
      interestLossVsMaturity: 0,
    };
  }

  const elapsedDays = diffDaysUTC(startDate, withdrawDate);
  const fullMonths = diffFullMonthsUTC(startDate, withdrawDate);
  const rateRule = options.rateRule || 'board_80';
  const boardRates = options.boardRates || DEFAULT_BOARD_RATES;

  // 決定打折後適用年利率 (%)
  let appliedAnnualRate = 0;
  if (fullMonths < 1) {
    appliedAnnualRate = 0; // 未滿 1 個月不計息
  } else if (rateRule === 'original_80') {
    appliedAnnualRate = summary.annualRate * 0.8;
  } else {
    const tierRate = Math.min(summary.annualRate, getTieredBoardRate(fullMonths, boardRates));
    appliedAnnualRate = tierRate * 0.8;
  }

  let investedPrincipal = summary.principal;
  let earlyInterest = 0;
  let paidInterestSoFar = 0;
  let clawbackAmount = 0;

  if (summary.type === DEPOSIT_TYPES.COMPOUND_MATURITY) {
    earlyInterest = Math.round(
      summary.principal * (appliedAnnualRate / 100) * (elapsedDays / 365)
    );
  } else if (summary.type === DEPOSIT_TYPES.MONTHLY_INTEREST) {
    // 計算截至解約日已領取幾期月息
    const paidPeriods = summary.schedule.filter(
      (s) => parseDateUTC(s.payDate) <= withdrawDate
    );
    paidInterestSoFar = paidPeriods.reduce((acc, s) => acc + s.interest, 0);
    earlyInterest = Math.round(
      summary.principal * (appliedAnnualRate / 100) * (elapsedDays / 365)
    );
    // 若已領利息 > 重算實得利息，需從本金扣回溢領差額
    clawbackAmount = Math.max(0, paidInterestSoFar - earlyInterest);
  } else if (summary.type === DEPOSIT_TYPES.INSTALLMENT) {
    // 零存整付：截至解約日已存入幾期
    const paidInstallments = Math.min(summary.termMonths, fullMonths + 1);
    investedPrincipal = summary.principal * paidInstallments;
    let interestAcc = 0;
    for (let k = 0; k < paidInstallments; k++) {
      const depDate = addMonthsUTC(startDate, k);
      const days = Math.max(0, diffDaysUTC(depDate, withdrawDate));
      interestAcc += summary.principal * (appliedAnnualRate / 100) * (days / 365);
    }
    earlyInterest = Math.round(interestAcc);
  }

  const netCashReceived =
    summary.type === DEPOSIT_TYPES.MONTHLY_INTEREST
      ? investedPrincipal + earlyInterest - paidInterestSoFar
      : investedPrincipal + earlyInterest;

  // 與持有至到期相比的總利息損失
  // 對於零存整付，比較基準為已投入期數對應或全期到期；以「到期總利息 - 解約實得利息」反映放棄的總利息收益
  const interestLossVsMaturity = Math.max(0, summary.totalInterest - earlyInterest);

  return {
    eligible: true,
    isMatured: false,
    deposit: summary,
    elapsedDays,
    fullMonths,
    appliedAnnualRate: Number(appliedAnnualRate.toFixed(4)),
    investedPrincipal,
    paidInterestSoFar,
    earlyInterest,
    clawbackAmount,
    netCashReceived,
    interestLossVsMaturity,
  };
}

/**
 * 根據需求金額，從目前有效定存中尋找最適配的解約組合
 *
 * 支援策略：
 * - 'min_loss': 總利息損失最小（相同損失下，優先選超額現金最少、筆數最少）
 * - 'min_count': 解約筆數最少（相同筆數下，優先選利息損失最小、超額現金最少）
 * - 'min_excess': 超額取出金額最少（相同超額下，優先選利息損失最小）
 */
export function findOptimalWithdrawals(
  deposits,
  neededAmount,
  withdrawDateStr,
  options = {}
) {
  const target = Math.max(0, Math.round(Number(neededAmount) || 0));
  const evaluations = deposits
    .map((d) => evaluateEarlyWithdrawal(d, withdrawDateStr, options))
    .filter((ev) => ev.eligible && ev.netCashReceived > 0);

  const totalAvailable = evaluations.reduce((sum, ev) => sum + ev.netCashReceived, 0);

  if (target === 0) {
    return {
      feasible: true,
      targetAmount: 0,
      totalAvailable,
      shortfall: 0,
      evaluations,
      recommendations: [],
    };
  }

  if (totalAvailable < target) {
    return {
      feasible: false,
      targetAmount: target,
      totalAvailable,
      shortfall: target - totalAvailable,
      evaluations,
      recommendations: [
        {
          strategy: 'all',
          label: '全部解約（仍不足需求金額）',
          selected: evaluations,
          totalCash: totalAvailable,
          excessCash: 0,
          totalLoss: evaluations.reduce((s, e) => s + e.interestLossVsMaturity, 0),
          count: evaluations.length,
        },
      ],
    };
  }

  const n = evaluations.length;
  let candidates = [];

  if (n <= 20) {
    // 精確枚舉（含分支限界剪枝）
    // 預先計算後綴最大可取得現金，用於快速剪枝
    const suffixSum = new Array(n + 1).fill(0);
    for (let i = n - 1; i >= 0; i--) {
      suffixSum[i] = suffixSum[i + 1] + evaluations[i].netCashReceived;
    }

    const current = [];
    function dfs(idx, cashSum, lossSum) {
      if (cashSum >= target) {
        candidates.push({
          selected: [...current],
          totalCash: cashSum,
          excessCash: cashSum - target,
          totalLoss: lossSum,
          count: current.length,
        });
        // 已經滿足 target，再多選只會增加損失與超額，直接返回
        return;
      }
      if (idx >= n || cashSum + suffixSum[idx] < target) {
        return;
      }
      // 選 idx
      current.push(evaluations[idx]);
      dfs(
        idx + 1,
        cashSum + evaluations[idx].netCashReceived,
        lossSum + evaluations[idx].interestLossVsMaturity
      );
      current.pop();

      // 不選 idx
      dfs(idx + 1, cashSum, lossSum);
    }

    dfs(0, 0, 0);
  } else {
    // 大筆數 (>20) 啟發式多策略求解：依損失率、金額、筆數排序貪婪 + 局部縮減
    const sorters = [
      (a, b) =>
        a.interestLossVsMaturity / a.netCashReceived -
        b.interestLossVsMaturity / b.netCashReceived,
      (a, b) => a.interestLossVsMaturity - b.interestLossVsMaturity,
      (a, b) => b.netCashReceived - a.netCashReceived,
    ];
    for (const sortFn of sorters) {
      const sorted = [...evaluations].sort(sortFn);
      const selected = [];
      let cashSum = 0;
      for (const item of sorted) {
        if (cashSum >= target) break;
        selected.push(item);
        cashSum += item.netCashReceived;
      }
      // 嘗試移除多餘項目以減少超額
      for (let i = selected.length - 1; i >= 0; i--) {
        if (cashSum - selected[i].netCashReceived >= target) {
          cashSum -= selected[i].netCashReceived;
          selected.splice(i, 1);
        }
      }
      candidates.push({
        selected,
        totalCash: cashSum,
        excessCash: cashSum - target,
        totalLoss: selected.reduce((s, e) => s + e.interestLossVsMaturity, 0),
        count: selected.length,
      });
    }
  }

  const pickBest = (comparator) => {
    const sorted = [...candidates].sort(comparator);
    return sorted[0];
  };

  const minLoss = pickBest(
    (a, b) =>
      a.totalLoss - b.totalLoss ||
      a.excessCash - b.excessCash ||
      a.count - b.count
  );
  const minCount = pickBest(
    (a, b) =>
      a.count - b.count ||
      a.totalLoss - b.totalLoss ||
      a.excessCash - b.excessCash
  );
  const minExcess = pickBest(
    (a, b) =>
      a.excessCash - b.excessCash ||
      a.totalLoss - b.totalLoss ||
      a.count - b.count
  );

  // 去重（用選取的 deposit id 集合當 key）
  const signature = (rec) =>
    rec.selected
      .map((s) => s.deposit.id)
      .sort()
      .join('|');

  const recommendations = [];
  const seen = new Set();

  const tryAdd = (strategy, label, rec) => {
    if (!rec) return;
    const sig = signature(rec);
    if (!seen.has(sig)) {
      seen.add(sig);
      recommendations.push({ strategy, label, ...rec });
    } else {
      // 若與已加入方案相同，補充標籤說明兼顧多種優勢
      const existing = recommendations.find((r) => signature(r) === sig);
      if (existing && !existing.label.includes(label)) {
        existing.label = `${existing.label} / ${label}`;
      }
    }
  };

  tryAdd('min_loss', '利息損失最小（推薦）', minLoss);
  tryAdd('min_count', '解約筆數最少', minCount);
  tryAdd('min_excess', '超額現金最少', minExcess);

  return {
    feasible: true,
    targetAmount: target,
    totalAvailable,
    shortfall: 0,
    evaluations,
    recommendations,
  };
}

/**
 * 評估「限時優利定存方案」：
 * 1. 檢查現有定存是否來得及在方案截止日前自然到期（零解約損失）
 * 2. 針對來不及自然到期的定存，計算提前解約轉存優利方案的「同期間淨損益 (netAdvantage)」
 * 3. 綜合找出最划算的承作組合（只用自然到期 / 部分解約轉存 / 維持原定存不動）
 */
export function evaluatePromoDepositOpportunity(deposits, promoConfig) {
  const {
    promoName = '優利定存專案',
    promoDeadline,
    switchDate,
    promoRate = 2.0,
    promoTermMonths = 6,
    minAmount = 0,
    maxAmount = 0,
    reinvestRate = 1.6,
    rateRule = 'board_80',
    boardRates = DEFAULT_BOARD_RATES,
  } = promoConfig;

  const deadlineDate = parseDateUTC(promoDeadline);
  const opDate = parseDateUTC(switchDate);
  const months = Math.max(1, Math.floor(Number(promoTermMonths) || 1));
  const pRate = Number(promoRate) || 0;
  const rRate = Number(reinvestRate) || 0;
  const minTarget = Math.max(0, Math.round(Number(minAmount) || 0));
  const maxCap = Math.max(0, Math.round(Number(maxAmount) || 0));

  const naturalMatured = [];
  const earlyCandidates = [];
  const ineligible = [];

  for (const dep of deposits) {
    const summary = calculateDepositSummary(dep);
    const matDate = parseDateUTC(summary.maturityDate);
    const daysToDeadline = diffDaysUTC(matDate, deadlineDate); // >= 0 表示截止日前（含當日）到期

    if (matDate <= deadlineDate) {
      // 來得及自然到期
      const effectiveStart = matDate > opDate ? matDate : opDate;
      const availableCash =
        summary.type === DEPOSIT_TYPES.MONTHLY_INTEREST
          ? summary.principal +
            (matDate > opDate ? summary.schedule[summary.schedule.length - 1].interest : 0)
          : summary.maturityTotal;

      const promoInterest = Math.round(
        availableCash * (Math.pow(1 + pRate / 100 / 12, months) - 1)
      );
      const promoEnd = addMonthsUTC(effectiveStart, months);
      const promoDays = Math.max(1, diffDaysUTC(effectiveStart, promoEnd));
      const baselineInterest = Math.round(
        availableCash * (rRate / 100) * (promoDays / 365)
      );
      const netAdvantage = promoInterest - baselineInterest;

      naturalMatured.push({
        deposit: summary,
        daysToDeadline,
        availableCash,
        promoInterest,
        baselineInterest,
        netAdvantage,
        earlyLoss: 0,
      });
    } else {
      // 來不及自然到期，評估提前解約轉存
      const ev = evaluateEarlyWithdrawal(dep, switchDate, { rateRule, boardRates });
      if (!ev.eligible) {
        ineligible.push({
          deposit: summary,
          daysAfterDeadline: diffDaysUTC(deadlineDate, matDate),
          reason: ev.reason,
        });
        continue;
      }

      const cashOut = ev.netCashReceived;
      const promoEnd = addMonthsUTC(opDate, months);
      const origEnd = matDate;
      const horizonEnd = promoEnd > origEnd ? promoEnd : origEnd;

      // 路線 A：維持原定存不動至 horizonEnd
      const origBasePrincipal =
        summary.type === DEPOSIT_TYPES.INSTALLMENT ? ev.investedPrincipal : summary.principal;
      const origKeepInterest =
        summary.type === DEPOSIT_TYPES.INSTALLMENT
          ? Math.round(
              origBasePrincipal *
                (summary.annualRate / 100) *
                (diffDaysUTC(parseDateUTC(summary.startDate), origEnd) / 365)
            )
          : summary.totalInterest;
      const origMaturityTotal = origBasePrincipal + origKeepInterest;
      const daysAfterOrig = Math.max(0, diffDaysUTC(origEnd, horizonEnd));
      const origReinvest = Math.round(
        origMaturityTotal * (rRate / 100) * (daysAfterOrig / 365)
      );
      const keepFinalValue = origMaturityTotal + origReinvest;

      // 路線 B：於 switchDate 解約並將實得現金轉存優利方案至 horizonEnd
      const promoInterest = Math.round(
        cashOut * (Math.pow(1 + pRate / 100 / 12, months) - 1)
      );
      const promoEndTotal = cashOut + promoInterest;
      const daysAfterPromo = Math.max(0, diffDaysUTC(promoEnd, horizonEnd));
      const promoReinvest = Math.round(
        promoEndTotal * (rRate / 100) * (daysAfterPromo / 365)
      );
      const switchFinalValue = ev.paidInterestSoFar + promoEndTotal + promoReinvest;

      const netAdvantage = switchFinalValue - keepFinalValue;

      earlyCandidates.push({
        deposit: summary,
        daysAfterDeadline: diffDaysUTC(deadlineDate, matDate),
        evaluation: ev,
        availableCash: cashOut,
        earlyLoss: ev.interestLossVsMaturity,
        promoInterest,
        keepFinalValue,
        switchFinalValue,
        netAdvantage,
        worthBreaking: netAdvantage > 0,
      });
    }
  }

  naturalMatured.sort((a, b) => a.deposit.maturityDate.localeCompare(b.deposit.maturityDate));
  earlyCandidates.sort((a, b) => b.netAdvantage - a.netAdvantage);

  const naturalTotalCash = naturalMatured.reduce((s, item) => s + item.availableCash, 0);

  // 評估單純使用自然到期定存 vs 搭配部分解約的整體最佳策略
  const evalCombo = (natItems, earlyItems) => {
    const rawCash =
      natItems.reduce((s, i) => s + i.availableCash, 0) +
      earlyItems.reduce((s, i) => s + i.availableCash, 0);
    if (rawCash === 0) {
      return {
        natItems,
        earlyItems,
        rawCash: 0,
        investedInPromo: 0,
        totalEarlyLoss: 0,
        promoInterest: 0,
        totalNetAdvantage: 0,
        meetsMin: minTarget === 0,
      };
    }

    const investedInPromo = maxCap > 0 ? Math.min(rawCash, maxCap) : rawCash;
    const scale = rawCash > 0 ? investedInPromo / rawCash : 0;

    // 若超過上限，超額部分僅能以基準利率計算，先扣除超額部分的利差損失
    const natAdv = natItems.reduce((s, i) => s + i.netAdvantage * scale, 0);
    const earlyAdv = earlyItems.reduce((s, i) => {
      // 超額未投入優利的部分，僅獲得基準利率而非優利利率
      const unusedCash = i.availableCash * (1 - scale);
      const promoDays = Math.max(1, diffDaysUTC(opDate, addMonthsUTC(opDate, months)));
      const lostPromoSpread =
        unusedCash > 0
          ? i.promoInterest * (1 - scale) -
            Math.round(unusedCash * (rRate / 100) * (promoDays / 365))
          : 0;
      return s + (i.netAdvantage - lostPromoSpread);
    }, 0);

    const promoInterest = Math.round(
      investedInPromo * (Math.pow(1 + pRate / 100 / 12, months) - 1)
    );
    const totalEarlyLoss = earlyItems.reduce((s, i) => s + i.earlyLoss, 0);

    return {
      natItems,
      earlyItems,
      rawCash,
      investedInPromo,
      totalEarlyLoss,
      promoInterest,
      totalNetAdvantage: Math.round(natAdv + earlyAdv),
      meetsMin: investedInPromo >= minTarget,
    };
  };

  // 1) 僅用自然到期（盡量貼近上限）
  let bestNaturalOnly = evalCombo([], []);
  if (naturalMatured.length > 0) {
    if (maxCap > 0 && naturalTotalCash > maxCap && naturalMatured.length <= 16) {
      let best = null;
      const n = naturalMatured.length;
      for (let mask = 1; mask < 1 << n; mask++) {
        const picked = [];
        for (let i = 0; i < n; i++) {
          if (mask & (1 << i)) picked.push(naturalMatured[i]);
        }
        const res = evalCombo(picked, []);
        if (
          !best ||
          (res.meetsMin && !best.meetsMin) ||
          (res.meetsMin === best.meetsMin && res.totalNetAdvantage > best.totalNetAdvantage)
        ) {
          best = res;
        }
      }
      bestNaturalOnly = best;
    } else {
      bestNaturalOnly = evalCombo(naturalMatured, []);
    }
  }

  // 2) 允許自然到期 + 部分提前解約
  let bestOverall = bestNaturalOnly;
  const allCombined = [
    ...naturalMatured.map((x) => ({ kind: 'nat', item: x })),
    ...earlyCandidates.map((x) => ({ kind: 'early', item: x })),
  ];

  if (allCombined.length > 0 && allCombined.length <= 16) {
    const n = allCombined.length;
    for (let mask = 1; mask < 1 << n; mask++) {
      const natPicked = [];
      const earlyPicked = [];
      for (let i = 0; i < n; i++) {
        if (mask & (1 << i)) {
          if (allCombined[i].kind === 'nat') natPicked.push(allCombined[i].item);
          else earlyPicked.push(allCombined[i].item);
        }
      }
      const res = evalCombo(natPicked, earlyPicked);
      if (
        (res.meetsMin && !bestOverall.meetsMin) ||
        (res.meetsMin === bestOverall.meetsMin &&
          (res.totalNetAdvantage > bestOverall.totalNetAdvantage ||
            (res.totalNetAdvantage === bestOverall.totalNetAdvantage &&
              res.earlyItems.length < bestOverall.earlyItems.length)))
      ) {
        bestOverall = res;
      }
    }
  } else if (earlyCandidates.length > 0) {
    // 大筆數啟發式：先全拿自然到期，再依序加入正淨效益的提前解約筆數
    const natPicked = [...naturalMatured];
    const earlyPicked = [];
    let currentCash = naturalTotalCash;
    for (const cand of earlyCandidates) {
      if (maxCap > 0 && currentCash >= maxCap) break;
      if (cand.netAdvantage > 0 || (minTarget > 0 && currentCash < minTarget)) {
        earlyPicked.push(cand);
        currentCash += cand.availableCash;
      }
    }
    const heuristicRes = evalCombo(natPicked, earlyPicked);
    if (
      (heuristicRes.meetsMin && !bestOverall.meetsMin) ||
      (heuristicRes.meetsMin === bestOverall.meetsMin &&
        heuristicRes.totalNetAdvantage > bestOverall.totalNetAdvantage)
    ) {
      bestOverall = heuristicRes;
    }
  }

  let recommendationMode = 'hold_all';
  if (bestOverall.meetsMin && bestOverall.totalNetAdvantage > 0) {
    recommendationMode =
      bestOverall.earlyItems.length > 0 ? 'partial_break' : 'natural_only';
  } else if (bestNaturalOnly.meetsMin && bestNaturalOnly.totalNetAdvantage >= 0 && bestNaturalOnly.investedInPromo > 0) {
    recommendationMode = 'natural_only';
    bestOverall = bestNaturalOnly;
  }

  return {
    promoName,
    promoDeadline,
    switchDate,
    promoRate: pRate,
    promoTermMonths: months,
    minAmount: minTarget,
    maxAmount: maxCap,
    reinvestRate: rRate,
    naturalMatured,
    earlyCandidates,
    ineligible,
    naturalTotalCash,
    bestNaturalOnly,
    bestOverall,
    recommendationMode, // 'natural_only' | 'partial_break' | 'hold_all'
  };
}

/**
 * 計算單月固定收支與剩餘可支配餘額
 * @param {object} params
 * @param {number} params.fixedSalary 固定每月實拿薪資
 * @param {Array<{id?: string, name?: string, amount: number}>} params.extraIncomes 額外收入款項清單
 * @param {Array<{id?: string, name?: string, amount: number}>} params.fixedExpenses 固定支出項目清單
 */
export function calculateMonthlyBudget({
  fixedSalary = 0,
  extraIncomes = [],
  fixedExpenses = [],
} = {}) {
  const sanitizeAmount = (val) => {
    const num = Number(val);
    if (!Number.isFinite(num) || num < 0) return 0;
    return Math.round(num);
  };

  const salary = sanitizeAmount(fixedSalary);
  const normalizedExtraIncomes = (Array.isArray(extraIncomes) ? extraIncomes : []).map((item, idx) => ({
    id: item?.id || `inc_${idx}`,
    name: String(item?.name || '').trim() || `額外收入 #${idx + 1}`,
    amount: sanitizeAmount(item?.amount),
  }));
  const normalizedFixedExpenses = (Array.isArray(fixedExpenses) ? fixedExpenses : []).map((item, idx) => ({
    id: item?.id || `exp_${idx}`,
    name: String(item?.name || '').trim() || `固定支出 #${idx + 1}`,
    amount: sanitizeAmount(item?.amount),
  }));

  const extraIncomeTotal = normalizedExtraIncomes.reduce((sum, item) => sum + item.amount, 0);
  const totalIncome = salary + extraIncomeTotal;
  const totalExpense = normalizedFixedExpenses.reduce((sum, item) => sum + item.amount, 0);
  const disposableBalance = totalIncome - totalExpense;
  const savingsRate = totalIncome > 0 ? Math.round((disposableBalance / totalIncome) * 1000) / 10 : 0;
  const expenseRatio = totalIncome > 0 ? Math.round((totalExpense / totalIncome) * 1000) / 10 : 0;

  return {
    fixedSalary: salary,
    extraIncomes: normalizedExtraIncomes,
    fixedExpenses: normalizedFixedExpenses,
    extraIncomeTotal,
    totalIncome,
    totalExpense,
    disposableBalance,
    annualDisposable: disposableBalance * 12,
    savingsRate,
    expenseRatio,
  };
}

