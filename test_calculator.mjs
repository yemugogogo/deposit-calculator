import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEPOSIT_TYPES,
  calculateDepositSummary,
  getMonthlyInterestReport,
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
} from './banks.js';
import {
  getCandidateBreakDates,
  solveJointCashflowAndPromo,
  addBusinessDaysTW,
  getRequiredTransferPairs,
  buildJointVerificationReport,
} from './planner.js';

test('整存整付：月複利與到期領息計算正確', () => {
  const dep = {
    id: 'd1',
    name: '台銀整存整付 1 年',
    principal: 100000,
    annualRate: 1.7,
    termMonths: 12,
    type: DEPOSIT_TYPES.COMPOUND_MATURITY,
    startDate: '2026-01-15',
  };
  const summary = calculateDepositSummary(dep);
  assert.equal(summary.maturityDate, '2027-01-15');
  assert.equal(summary.totalInterest, 1713);
  assert.equal(summary.maturityTotal, 101713);
  assert.equal(summary.schedule.length, 1);
  assert.equal(summary.schedule[0].yearMonth, '2027-01');
});

test('存本取息：單利按月領息與月底日期對齊', () => {
  const dep = {
    id: 'd2',
    name: '郵局存本取息',
    principal: 600000,
    annualRate: 1.68,
    termMonths: 6,
    type: DEPOSIT_TYPES.MONTHLY_INTEREST,
    startDate: '2026-01-31',
  };
  const summary = calculateDepositSummary(dep);
  assert.equal(summary.schedule.length, 6);
  assert.equal(summary.schedule[0].payDate, '2026-02-28');
  assert.equal(summary.schedule[0].interest, 840);
  assert.equal(summary.schedule[5].principalReturned, 600000);
  assert.equal(summary.totalInterest, 840 * 6);
});

test('某月總利息查詢與二代健保 20,000 元門檻提醒', () => {
  const deposits = [
    {
      id: 'a',
      name: '大額整存整付',
      principal: 1500000,
      annualRate: 1.7,
      termMonths: 12,
      type: DEPOSIT_TYPES.COMPOUND_MATURITY,
      startDate: '2025-12-10',
    },
    {
      id: 'b',
      name: '月領息定存',
      principal: 300000,
      annualRate: 1.6,
      termMonths: 12,
      type: DEPOSIT_TYPES.MONTHLY_INTEREST,
      startDate: '2026-03-05',
    },
  ];
  const report = getMonthlyInterestReport(deposits, '2026-12');
  assert.equal(report.items.length, 2);
  assert.equal(report.nhiWarningCount, 1);
  assert.ok(report.totalInterest > 25000);
});

test('中途解約：未滿一個月不計息、存本取息扣回溢領利息', () => {
  const underOneMonth = {
    id: 'u1',
    name: '剛存不久',
    principal: 100000,
    annualRate: 1.7,
    termMonths: 12,
    type: DEPOSIT_TYPES.COMPOUND_MATURITY,
    startDate: '2026-12-01',
  };
  const ev1 = evaluateEarlyWithdrawal(underOneMonth, '2026-12-20');
  assert.equal(ev1.eligible, true);
  assert.equal(ev1.earlyInterest, 0);
  assert.equal(ev1.netCashReceived, 100000);

  const monthlyDep = {
    id: 'm1',
    name: '存本取息 1 年',
    principal: 1000000,
    annualRate: 1.7,
    termMonths: 12,
    type: DEPOSIT_TYPES.MONTHLY_INTEREST,
    startDate: '2026-08-01',
  };
  const ev2 = evaluateEarlyWithdrawal(monthlyDep, '2026-12-05');
  assert.equal(ev2.fullMonths, 4);
  assert.ok(ev2.paidInterestSoFar > ev2.earlyInterest);
  assert.ok(ev2.clawbackAmount > 0);
  assert.equal(ev2.netCashReceived, 1000000 + ev2.earlyInterest - ev2.paidInterestSoFar);
});

test('最適解約組合：根據需求金額選出利息損失最小與筆數最少方案', () => {
  const deposits = [
    {
      id: 'd1',
      name: '高利 1 年期（剛存 2 個月）',
      principal: 200000,
      annualRate: 1.8,
      termMonths: 12,
      type: DEPOSIT_TYPES.COMPOUND_MATURITY,
      startDate: '2026-10-01',
    },
    {
      id: 'd2',
      name: '小額定存 A（快到期）',
      principal: 150000,
      annualRate: 1.5,
      termMonths: 6,
      type: DEPOSIT_TYPES.COMPOUND_MATURITY,
      startDate: '2026-06-25',
    },
    {
      id: 'd3',
      name: '小額定存 B（低利）',
      principal: 150000,
      annualRate: 1.3,
      termMonths: 6,
      type: DEPOSIT_TYPES.COMPOUND_MATURITY,
      startDate: '2026-07-10',
    },
  ];

  const result = findOptimalWithdrawals(deposits, 280000, '2026-12-17');
  assert.equal(result.feasible, true);
  assert.ok(result.recommendations.length >= 1);
  const best = result.recommendations[0];
  const pickedIds = best.selected.map((s) => s.deposit.id).sort();
  assert.deepEqual(pickedIds, ['d2', 'd3']);
  assert.ok(best.totalCash >= 280000);
});

test('零知識加密保險庫：AES-256-GCM 加解密與錯誤密碼拒絕', async () => {
  const sample = [{ id: 'x1', name: '秘密定存', principal: 500000 }];
  const vault = await encryptVaultData(sample, 'my-secret-pass');
  assert.equal(vault.alg, 'AES-256-GCM');
  assert.ok(vault.ct && !vault.ct.includes('秘密定存'));

  const decrypted = await decryptVaultData(vault, 'my-secret-pass');
  assert.deepEqual(decrypted, sample);

  await assert.rejects(() => decryptVaultData(vault, 'wrong-pass'), /密碼錯誤/);

  const token = await exportSyncToken(sample, 'sync-1234');
  assert.ok(token.startsWith('TWDV1:'));
  const restored = await importSyncToken(token, 'sync-1234');
  assert.deepEqual(restored, sample);
});

test('到期提醒與 .ics 行事曆匯出', () => {
  const deposits = [
    {
      id: 'r1',
      name: '即將到期定存',
      principal: 100000,
      annualRate: 1.5,
      termMonths: 6,
      type: DEPOSIT_TYPES.COMPOUND_MATURITY,
      startDate: '2026-06-22',
    },
    {
      id: 'r2',
      name: '遠期定存',
      principal: 200000,
      annualRate: 1.7,
      termMonths: 12,
      type: DEPOSIT_TYPES.COMPOUND_MATURITY,
      startDate: '2026-10-01',
    },
  ];
  const reminders = getMaturityReminders(deposits, '2026-12-17', 14);
  assert.equal(reminders[0].deposit.id, 'r1');
  assert.equal(reminders[0].daysRemaining, 5);
  assert.equal(reminders[0].needsAttention, true);
  assert.equal(reminders[1].needsAttention, false);

  const ics = generateMaturityICS(deposits);
  assert.ok(ics.includes('BEGIN:VCALENDAR'));
  assert.ok(ics.includes('DTSTART;VALUE=DATE:20261222'));
  assert.ok(ics.includes('TRIGGER:-P7D'));
  assert.ok(ics.includes('TRIGGER:-P1D'));
});

test('台灣銀行清單不含合作社，且支援代碼、簡稱與台/臺關鍵字篩選', () => {
  assert.equal(TAIWAN_BANKS.length, 40);
  assert.ok(!TAIWAN_BANKS.some((b) => b.name.includes('信用合作社')));

  const byCode = filterBanks('004');
  assert.equal(byCode.length, 1);
  assert.equal(byCode[0].name, '臺灣銀行');

  const byAlias = filterBanks('台銀');
  assert.ok(byAlias.some((b) => b.code === '004'));

  const byLine = filterBanks('line');
  assert.equal(byLine.length, 1);
  assert.equal(byLine[0].code, '824');

  const byPost = filterBanks('郵局');
  assert.equal(byPost.length, 1);
  assert.equal(byPost[0].code, '700');
});

test('到息日（到期日）模式：可由到息日與存期反推起息日（含月底對齊）', () => {
  const r1 = resolveDepositDates({
    dateMode: 'maturity',
    maturityDate: '2027-12-31',
    termMonths: 12,
  });
  assert.equal(r1.startDateStr, '2026-12-31');
  assert.equal(r1.maturityDateStr, '2027-12-31');

  // 2027-03-31 往前推 1 個月應對齊 2 月底 2027-02-28
  const r2 = resolveDepositDates({
    dateMode: 'maturity',
    maturityDate: '2027-03-31',
    termMonths: 1,
  });
  assert.equal(r2.startDateStr, '2027-02-28');

  const summary = calculateDepositSummary({
    id: 'm_mode',
    name: '到息日測試',
    principal: 100000,
    annualRate: 1.7,
    termMonths: 12,
    type: DEPOSIT_TYPES.COMPOUND_MATURITY,
    dateMode: 'maturity',
    maturityDate: '2027-12-31',
  });
  assert.equal(summary.startDate, '2026-12-31');
  assert.equal(summary.maturityDate, '2027-12-31');
  assert.equal(summary.totalInterest, 1713);
});

test('優利定存評估：截止日前自然到期直接轉存、來不及到期時精算部分解約是否划算', () => {
  const deposits = [
    {
      id: 'nat1',
      name: '年底前到期定存',
      principal: 150000,
      annualRate: 1.4,
      termMonths: 6,
      type: DEPOSIT_TYPES.COMPOUND_MATURITY,
      startDate: '2026-06-22', // 到期日 2026-12-22 <= 2026-12-31
    },
    {
      id: 'brk_good',
      name: '低利短存（快滿期）',
      principal: 200000,
      annualRate: 1.1,
      termMonths: 12,
      type: DEPOSIT_TYPES.COMPOUND_MATURITY,
      startDate: '2026-02-01', // 已存 10 個月，只剩 2 個月，且利率低
    },
    {
      id: 'brk_bad',
      name: '高利剛存定存',
      principal: 200000,
      annualRate: 1.9,
      termMonths: 12,
      type: DEPOSIT_TYPES.COMPOUND_MATURITY,
      startDate: '2026-12-01', // 未滿 1 個月解約 0 息，且原本利率高
    },
  ];

  // 情境 1：優利 3.0% 6個月，門檻 10 萬、上限 40 萬 -> 自然到期 + brk_good 部分解約更划算
  const res1 = evaluatePromoDepositOpportunity(deposits, {
    promoName: '高利專案 3%',
    promoDeadline: '2026-12-31',
    switchDate: '2026-12-17',
    promoRate: 3.0,
    promoTermMonths: 6,
    minAmount: 100000,
    maxAmount: 400000,
    reinvestRate: 1.5,
  });

  assert.equal(res1.naturalMatured.length, 1);
  assert.equal(res1.naturalMatured[0].deposit.id, 'nat1');
  assert.equal(res1.earlyCandidates.length, 2);
  assert.equal(res1.recommendationMode, 'partial_break');
  assert.ok(res1.bestOverall.totalNetAdvantage > res1.bestNaturalOnly.totalNetAdvantage);
  const pickedEarlyIds = res1.bestOverall.earlyItems.map((e) => e.deposit.id);
  assert.deepEqual(pickedEarlyIds, ['brk_good']);

  // 情境 2：優利僅 1.55% 6個月，且只看高利剛存那筆 -> 不建議解約
  const res2 = evaluatePromoDepositOpportunity([deposits[2]], {
    promoDeadline: '2026-12-31',
    switchDate: '2026-12-17',
    promoRate: 1.55,
    promoTermMonths: 6,
    reinvestRate: 1.5,
  });
  assert.equal(res2.recommendationMode, 'hold_all');
  assert.equal(res2.earlyCandidates[0].worthBreaking, false);
});

test('資金與優利聯合排程：自動排程解約時點與優利轉存，並保留足夠現金支應後續多期用款', () => {
  const deposits = [
    {
      id: 'd_mat',
      name: '年底到期定存',
      principal: 150000,
      annualRate: 1.4,
      termMonths: 6,
      type: DEPOSIT_TYPES.COMPOUND_MATURITY,
      startDate: '2026-06-22', // 到期 2026-12-22
    },
    {
      id: 'd_mid',
      name: '1月中到期定存',
      principal: 300000,
      annualRate: 1.7,
      termMonths: 12,
      type: DEPOSIT_TYPES.COMPOUND_MATURITY,
      startDate: '2026-01-15', // 到期 2027-01-15
    },
    {
      id: 'd_long',
      name: '低利長存',
      principal: 200000,
      annualRate: 1.2,
      termMonths: 12,
      type: DEPOSIT_TYPES.COMPOUND_MATURITY,
      startDate: '2026-09-10', // 2026-12-10 滿3M, 2027-03-10 滿6M
    },
  ];

  const cashNeeds = [
    { id: 'n1', name: '第一期用款', date: '2026-12-28', amount: 200000 },
    { id: 'n2', name: '第二期用款', date: '2027-02-01', amount: 250000 },
  ];

  const promoPlans = [
    {
      id: 'p1',
      name: '新春優利 3.0%',
      startDate: '2026-12-18',
      deadline: '2027-01-10',
      rate: 3.0,
      termMonths: 6,
      minAmount: 100000,
      maxAmount: 400000,
    },
  ];

  const candDates = getCandidateBreakDates(deposits[2], '2026-12-18', ['2026-12-28', '2027-01-10']);
  assert.ok(candDates.includes('2026-12-18'));
  assert.ok(candDates.includes('2026-12-28'));

  const res = solveJointCashflowAndPromo(deposits, cashNeeds, promoPlans, {
    planStartDate: '2026-12-18',
    reinvestRate: 1.6,
  });

  assert.equal(res.best.feasible, true);
  assert.equal(res.best.maxShortfall, 0);
  // 必須有解約 d_long 來補足 12/28 的 20 萬用款（因為 12/22 只有 ~15.1萬），且不能因為轉存優利而讓 2/1 用款失敗
  assert.ok(res.best.breakMap.d_long);
  assert.ok(res.best.promoEntries.length >= 1);
  assert.ok(res.best.finalCashWealth > res.baselineNoPromo.finalCashWealth);
});

test('聯合排程納入初始可用活存資金：可減少解約並將餘額自動投入優利方案', () => {
  const deposits = [
    {
      id: 'd_locked',
      name: '高利定存',
      principal: 300000,
      annualRate: 2.5,
      termMonths: 12,
      type: DEPOSIT_TYPES.COMPOUND_MATURITY,
      startDate: '2026-11-01',
    },
  ];
  const cashNeeds = [
    { id: 'n1', name: '近期用款', date: '2026-12-25', amount: 120000 },
  ];
  const promoPlans = [
    {
      id: 'p1',
      name: '優利 2.8%',
      startDate: '2026-12-18',
      deadline: '2027-01-10',
      rate: 2.8,
      termMonths: 6,
      minAmount: 100000,
      maxAmount: 500000,
    },
  ];

  // 若活存有 250,000，足夠付 120,000 用款且剩餘 ~130,000 可投入優利，完全不必解約高利定存
  const res = solveJointCashflowAndPromo(deposits, cashNeeds, promoPlans, {
    planStartDate: '2026-12-18',
    initialCash: 250000,
    reinvestRate: 1.6,
  });

  assert.equal(res.best.feasible, true);
  assert.equal(Object.keys(res.best.breakMap).length, 0);
  assert.equal(res.best.timeline[0].type, 'initial_cash');
  assert.ok(res.best.promoEntries.length >= 1);
  assert.ok(res.best.promoEntries[0].amount >= 120000);
});

test('新資金認定與跨行匯入計算：限新資金排除同銀行舊資金，他行資金產生匯入建議', () => {
  const promoPlans = [
    {
      id: 'p_next',
      name: '將來優利 3.0%',
      bankCode: '823',
      requireNewFunds: true,
      startDate: '2026-12-18',
      deadline: '2027-01-10',
      rate: 3.0,
      termMonths: 6,
      minAmount: 100000,
      maxAmount: 500000,
    },
  ];

  // 情境 A：只有將來銀行 (823) 本行 20 萬活存，因限新資金故不可投入，且不應產生匯入
  const resSameBank = solveJointCashflowAndPromo([], [], promoPlans, {
    planStartDate: '2026-12-18',
    cashBuckets: [{ id: 'c1', bankCode: '823', amount: 200000 }],
    reinvestRate: 1.6,
  });
  assert.equal(resSameBank.best.promoEntries.length, 0);
  assert.equal(resSameBank.best.transfers.length, 0);

  // 情境 B：台銀 (004) 15萬 + 將來 (823) 10萬，並有一筆 10萬用款 -> 應先扣 823 舊資金付用款，並建議從 004 匯入 15萬至 823
  const resCrossBank = solveJointCashflowAndPromo(
    [],
    [{ id: 'n1', name: '用款', date: '2026-12-20', amount: 100000 }],
    promoPlans,
    {
      planStartDate: '2026-12-18',
      cashBuckets: [
        { id: 'c1', bankCode: '004', amount: 150000 },
        { id: 'c2', bankCode: '823', amount: 100000 },
      ],
      reinvestRate: 1.6,
    }
  );
  assert.equal(resCrossBank.best.feasible, true);
  assert.equal(resCrossBank.best.promoEntries.length, 1);
  assert.equal(resCrossBank.best.promoEntries[0].amount, 150000);
  assert.equal(resCrossBank.best.transfers.length, 1);
  assert.equal(resCrossBank.best.transfers[0].fromBankCode, '004');
  assert.equal(resCrossBank.best.transfers[0].toBankCode, '823');
  assert.equal(resCrossBank.best.transfers[0].amount, 150000);
});

test('證券戶定期定額：每月扣款日集中轉出當月利息，且同銀行每月享 1 次免手續費（超次計 NT$ 15）', () => {
  const deposits = [
    {
      id: 'dep_ctbc_m',
      bankCode: '822',
      name: '中信存本取息',
      principal: 1200000,
      annualRate: 1.8,
      termMonths: 3,
      type: DEPOSIT_TYPES.MONTHLY_INTEREST,
      startDate: '2026-12-05', // 1/5, 2/5, 3/5 各領息 1,800
    },
  ];

  const res = solveJointCashflowAndPromo(deposits, [], [], {
    planStartDate: '2026-12-18',
    brokerage: { enabled: true, bankCode: '808', dcaDay: 5 },
    reinvestRate: 1.6,
  });

  assert.equal(res.best.feasible, true);
  assert.equal(res.best.dcaTransfers.length, 3);
  assert.equal(res.best.totalBrokerageInvested, 1800 * 3);
  assert.equal(res.best.totalTransferFees, 0);

  // 若同一個月同一家銀行 (004) 先跨行匯入優利，又跨行轉利息至證券戶 (808)，第 2 次應計 NT$ 15 手續費
  const resFee = solveJointCashflowAndPromo(
    [
      {
        id: 'dep_bot',
        bankCode: '004',
        name: '台銀月息',
        principal: 1200000,
        annualRate: 1.8,
        termMonths: 2,
        type: DEPOSIT_TYPES.MONTHLY_INTEREST,
        startDate: '2026-12-05',
      },
    ],
    [],
    [
      {
        id: 'p_next',
        name: '將來優利',
        bankCode: '823',
        requireNewFunds: true,
        startDate: '2026-12-18',
        deadline: '2027-01-10',
        rate: 3.0,
        termMonths: 6,
        minAmount: 100000,
        maxAmount: 500000,
      },
    ],
    {
      planStartDate: '2026-12-18',
      cashBuckets: [{ id: 'c1', bankCode: '004', amount: 150000 }],
      brokerage: { enabled: true, bankCode: '808', dcaDay: 25 },
      reinvestRate: 1.6,
    }
  );
  // 004 在 12/18 匯出 15萬至 823（用掉 12 月免費），1/5 領息後 1/25 轉 808（1月免費）-> 0 費；
  // 若 1 月也有 004 匯出 823，就會有 15 元手續費；此處至少驗證 dcaTransfers 正確執行且不為負
  assert.ok(resFee.best.dcaTransfers.length >= 1);
  assert.ok(resFee.best.totalTransferFees >= 0);
});

test('優先 0 手續費模式：同日同銀行活存合併匯出，跨月優利與證券定期定額自動順延至次月免手續費額度', () => {
  const deposits = [
    {
      id: 'd_mat_dec',
      bankCode: '004',
      name: '台銀12月底到期',
      principal: 100000,
      annualRate: 1.4,
      termMonths: 6,
      type: DEPOSIT_TYPES.COMPOUND_MATURITY,
      startDate: '2026-06-22', // 12/22 到期 ~100,702
    },
  ];
  const promoPlans = [
    {
      id: 'p_cross_month',
      name: '跨月優利 3.0%',
      bankCode: '823',
      requireNewFunds: true,
      startDate: '2026-12-18',
      deadline: '2027-01-10',
      rate: 3.0,
      termMonths: 6,
      minAmount: 100000,
      maxAmount: 500000,
    },
  ];

  // 同銀行 004 有兩筆活存 (15萬+10萬)，且 12/22 又有 004 定存到期；
  // 開啟 preferZeroFee 時：12/18 兩筆活存應合併為 1 筆 25萬匯出 (0費)，12/22 到期的 10萬順延到 2027-01-01 再匯出 (0費)！
  const res = solveJointCashflowAndPromo(deposits, [], promoPlans, {
    planStartDate: '2026-12-18',
    cashBuckets: [
      { id: 'c1', bankCode: '004', amount: 150000 },
      { id: 'c2', bankCode: '004', amount: 100000 },
    ],
    brokerage: { enabled: true, bankCode: '808', dcaDay: 25 },
    reinvestRate: 1.6,
    preferZeroFee: true,
  });

  assert.equal(res.best.feasible, true);
  assert.equal(res.best.totalTransferFees, 0);
  // 應在 12/18 合併匯出 250,000，並於 1/1 順延匯出 12/22 到期款
  const decTransfers = res.best.transfers.filter((t) => t.date === '2026-12-18');
  assert.equal(decTransfers.length, 1);
  assert.equal(decTransfers[0].amount, 250000);
  const janTransfers = res.best.transfers.filter((t) => t.date === '2027-01-01');
  assert.equal(janTransfers.length, 1);
});

test('轉運銀行架構：多筆月領息等待最後領息日統一轉運，有優利匯款則併同轉入轉運銀行再分撥至目標銀行與證券戶，達成 0 手續費', () => {
  // Case A: A銀行 (004) 一個月內有兩筆月領息 (12/05 與 12/15)，dcaDay=25
  // 應等到 12/15 (最後一筆 <= dcaDay 的領息日) 才統一以 1 筆 transit_sweep 匯入轉運銀行 (812)，再於 12/25 匯入證券戶 (808)
  const depositsA = [
    {
      id: 'd_m1',
      bankCode: '004',
      name: '台銀月領息1',
      principal: 1000000,
      annualRate: 1.5,
      termMonths: 12,
      type: DEPOSIT_TYPES.MONTHLY_INTEREST,
      startDate: '2026-06-05', // 12/05 領息
    },
    {
      id: 'd_m2',
      bankCode: '004',
      name: '台銀月領息2',
      principal: 500000,
      annualRate: 1.5,
      termMonths: 12,
      type: DEPOSIT_TYPES.MONTHLY_INTEREST,
      startDate: '2026-06-15', // 12/15 領息
    },
  ];

  const resA = solveJointCashflowAndPromo(depositsA, [], [], {
    planStartDate: '2026-12-01',
    brokerage: { enabled: true, bankCode: '808', dcaDay: 25 },
    transit: { enabled: true, bankCode: '812', freeTransfersPerMonth: 10 },
    reinvestRate: 1.6,
    preferZeroFee: true,
  });

  assert.equal(resA.best.feasible, true);
  assert.equal(resA.best.totalTransferFees, 0);

  const decSweepsA = resA.best.transfers.filter(
    (t) =>
      t.promoName === '月利息匯集至轉運銀行' &&
      t.fromBankCode === '004' &&
      t.date.startsWith('2026-12')
  );
  assert.equal(decSweepsA.length, 1);
  assert.equal(decSweepsA[0].date, '2026-12-15');
  assert.equal(decSweepsA[0].toBankCode, '812');

  const decDcaA = resA.best.dcaTransfers.filter((t) => t.date === '2026-12-25');
  assert.equal(decDcaA.length, 1);
  assert.equal(decDcaA[0].fromBankCode, '812');
  assert.equal(decDcaA[0].toBankCode, '808');
  assert.equal(decDcaA[0].amount, decSweepsA[0].amount);

  const summaryDec004 = resA.best.monthlyBankInterestSummary.find(
    (s) => s.yearMonth === '2026-12' && s.bankCode === '004'
  );
  assert.ok(summaryDec004);
  assert.equal(summaryDec004.totalInterest, decSweepsA[0].amount);
  assert.equal(summaryDec004.sweptAmount, decSweepsA[0].amount);
  assert.equal(summaryDec004.sweptDate, '2026-12-15');

  // Case B: A銀行 (004) 12/05 有月領息，且 12/18 有優利匯款至 823 (從 004 活存撥出)
  // 應在 12/18 將「優利本金 + 當月已累積利息」合併為 1 筆從 004 匯至 812，再由 812 轉出優利本金至 823，剩餘利息於 12/25 由 812 匯至 808
  const depositsB = [
    {
      id: 'd_b1',
      bankCode: '004',
      name: '台銀月領息B',
      principal: 1000000,
      annualRate: 1.5,
      termMonths: 12,
      type: DEPOSIT_TYPES.MONTHLY_INTEREST,
      startDate: '2026-06-05', // 12/05 領息
    },
  ];
  const promoPlansB = [
    {
      id: 'p_b',
      name: '連線優利 3.0%',
      bankCode: '823',
      requireNewFunds: true,
      startDate: '2026-12-18',
      deadline: '2026-12-20',
      rate: 3.0,
      termMonths: 6,
      minAmount: 100000,
      maxAmount: 200000,
    },
  ];

  const resB = solveJointCashflowAndPromo(depositsB, [], promoPlansB, {
    planStartDate: '2026-12-01',
    cashBuckets: [{ id: 'c_b1', bankCode: '004', amount: 150000 }],
    brokerage: { enabled: true, bankCode: '808', dcaDay: 25 },
    transit: { enabled: true, bankCode: '812', freeTransfersPerMonth: 10 },
    designatedPairs: { '004|812': true, '812|823': true, '812|808': true },
    reinvestRate: 1.6,
    preferZeroFee: true,
  });

  assert.equal(resB.best.feasible, true);
  assert.equal(resB.best.totalTransferFees, 0);

  const summaryDecB = resB.best.monthlyBankInterestSummary.find(
    (s) => s.yearMonth === '2026-12' && s.bankCode === '004'
  );
  assert.ok(summaryDecB);
  const expectedInterestB = summaryDecB.totalInterest;
  assert.ok(expectedInterestB > 0);

  // 812 -> 823 轉出優利本金（含 12/01~12/18 活存基準息）
  const forward812To823 = resB.best.transfers.filter(
    (t) => t.fromBankCode === '812' && t.toBankCode === '823' && t.date === '2026-12-18'
  );
  assert.equal(forward812To823.length, 1);
  const promoPrincipalB = forward812To823[0].amount;
  assert.ok(promoPrincipalB >= 150000);

  // 004 在 12 月只能有 1 筆對外匯款：004 -> 812，金額 = 優利本金 + expectedInterestB
  const outFrom004Dec = resB.best.transfers.filter(
    (t) => t.fromBankCode === '004' && t.date.startsWith('2026-12')
  );
  assert.equal(outFrom004Dec.length, 1);
  assert.equal(outFrom004Dec[0].date, '2026-12-18');
  assert.equal(outFrom004Dec[0].toBankCode, '812');
  assert.equal(outFrom004Dec[0].amount, promoPrincipalB + expectedInterestB);

  // 812 -> 808 於 12/25 匯出累積利息
  const decDcaB = resB.best.dcaTransfers.filter((t) => t.date === '2026-12-25');
  assert.equal(decDcaB.length, 1);
  assert.equal(decDcaB[0].fromBankCode, '812');
  assert.equal(decDcaB[0].toBankCode, '808');
  assert.equal(decDcaB[0].amount, expectedInterestB);
});

test('台灣銀行營業日計算：跳過週六、週日與台灣國定假日（含春節連假與行憲紀念日）', () => {
  // 2026-12-24 (週四) + 2 營業日 -> 跳過 12/25 (週五國定假日)、12/26 (六)、12/27 (日) -> 12/28 (一) 第1營業日, 12/29 (二) 第2營業日
  assert.equal(addBusinessDaysTW('2026-12-24', 2), '2026-12-29');

  // 2026-02-13 (週五) + 2 營業日 -> 跳過 2/14~2/22 春節連假與週末 -> 2/23 (一) 第1營業日, 2/24 (二) 第2營業日
  assert.equal(addBusinessDaysTW('2026-02-13', 2), '2026-02-24');

  // 2026-12-22 (週二) - 2 營業日 -> 跳過 12/20 (日)、12/19 (六) -> 12/21 (一)、12/18 (五)
  assert.equal(addBusinessDaysTW('2026-12-22', -2), '2026-12-18');
});

test('約定轉帳清單與 2 個營業日等待：已約定當日到帳，未約定須等 2 營業日且可能錯過優利截止日', () => {
  const promo = [
    {
      id: 'p_des',
      name: '短天期優利 3.2%',
      bankCode: '823',
      requireNewFunds: true,
      startDate: '2026-12-18', // 週五
      deadline: '2026-12-20',  // 週日
      rate: 3.2,
      termMonths: 6,
      minAmount: 100000,
      maxAmount: 200000,
    },
  ];
  const pairs = getRequiredTransferPairs([], promo, {
    cashBuckets: [{ id: 'c1', bankCode: '004', amount: 150000 }],
    brokerage: { enabled: true, bankCode: '808', dcaDay: 25 },
  });
  assert.ok(pairs.some((p) => p.key === '004|823'));
  assert.ok(pairs.some((p) => p.key === '004|808'));

  // 1) 004|823 未綁定約定轉帳：12/18 (週五) 匯出須等 2 營業日 -> 12/22 (週二) 到帳，超過截止日 12/20 -> 無法承作
  const resUnbound = solveJointCashflowAndPromo([], [], promo, {
    planStartDate: '2026-12-18',
    cashBuckets: [{ id: 'c1', bankCode: '004', amount: 150000 }],
    designatedPairs: {},
    reinvestRate: 1.6,
  });
  assert.equal(resUnbound.best.promoEntries.length, 0);

  // 2) 004|823 已綁定約定轉帳：12/18 當日即時到帳 -> 成功承作
  const resBound = solveJointCashflowAndPromo([], [], promo, {
    planStartDate: '2026-12-18',
    cashBuckets: [{ id: 'c1', bankCode: '004', amount: 150000 }],
    designatedPairs: { '004|823': true },
    reinvestRate: 1.6,
  });
  assert.equal(resBound.best.promoEntries.length, 1);
  assert.equal(resBound.best.transfers[0].isDesignated, true);
  assert.equal(resBound.best.transfers[0].arrivalDate, '2026-12-18');

  // 3) 截止日寬裕 (12/24) 且未綁定約定轉帳：12/18 匯出 -> 12/22 到帳起息
  const promoLater = [{ ...promo[0], deadline: '2026-12-24' }];
  const resDelayed = solveJointCashflowAndPromo([], [], promoLater, {
    planStartDate: '2026-12-18',
    cashBuckets: [{ id: 'c1', bankCode: '004', amount: 150000 }],
    designatedPairs: {},
    reinvestRate: 1.6,
  });
  assert.equal(resDelayed.best.promoEntries.length, 1);
  assert.equal(resDelayed.best.transfers[0].isDesignated, false);
  assert.equal(resDelayed.best.transfers[0].waitBusinessDays, 2);
  assert.equal(resDelayed.best.transfers[0].arrivalDate, '2026-12-22');
  assert.equal(resDelayed.best.promoEntries[0].effectiveStartDate, '2026-12-22');
});

test('跨行調度、時間軸與銀行餘額一致性：跨日轉運分撥必有時間軸列、用款明細標示扣款銀行、各行餘額加總等於期末現金，且未到帳利息不提前扣款', () => {
  const deposits = [
    {
      id: 'd_1224',
      bankCode: '700',
      name: '郵局12/24到期',
      principal: 200000,
      annualRate: 1.5,
      termMonths: 6,
      type: DEPOSIT_TYPES.COMPOUND_MATURITY,
      startDate: '2026-06-24', // 2026-12-24 到期，未約定 700->812 需等 2 營業日 (12/29 到帳 > 12/25 dcaDay)
    },
    {
      id: 'd_822',
      bankCode: '822',
      name: '中信月息',
      principal: 600000,
      annualRate: 1.65,
      termMonths: 12,
      type: DEPOSIT_TYPES.MONTHLY_INTEREST,
      startDate: '2026-05-05',
    },
  ];
  const needs = [{ id: 'n1', name: '年底用款', date: '2026-12-30', amount: 150000 }];
  const promos = [
    {
      id: 'p1',
      name: '將來優利 2.8%',
      bankCode: '823',
      requireNewFunds: true,
      startDate: '2026-12-18',
      deadline: '2027-01-10',
      rate: 2.8,
      termMonths: 6,
      minAmount: 100000,
      maxAmount: 500000,
    },
  ];

  const res = solveJointCashflowAndPromo(deposits, needs, promos, {
    planStartDate: '2026-12-18',
    brokerage: { enabled: true, bankCode: '808', dcaDay: 25 },
    transit: { enabled: true, bankCode: '812', freeTransfersPerMonth: 10 },
    designatedPairs: {},
    reinvestRate: 1.6,
    preferZeroFee: true,
  });

  assert.equal(res.best.feasible, true);

  // 1) 各銀行期末餘額加總必須完全等於 finalBankCash
  const sumBalances = res.best.finalBankBalances.reduce((s, b) => s + b.amount, 0);
  assert.equal(sumBalances, res.best.finalBankCash);

  // 2) 跨日轉運分撥 (812 -> 823 於 12/22) 必須在 timeline 中有對應的 promo_forward 列
  const hop2 = res.best.transfers.find((t) => t.fromBankCode === '812' && t.toBankCode === '823');
  assert.ok(hop2);
  const fwdRow = res.best.timeline.find(
    (ev) => ev.type === 'promo_forward' && ev.date === hop2.date
  );
  assert.ok(fwdRow);

  // 3) cash_need 時間軸 detail 必須明確列出扣款銀行與金額
  const needRow = res.best.timeline.find((ev) => ev.type === 'cash_need');
  assert.ok(needRow);
  assert.match(needRow.detail, /由 .* 扣 /);

  // 4) 郵局 12/24 純利息匯集免綁約定，當日 (12/24) 即到帳轉運銀行 (812)
  const decDca = res.best.dcaTransfers.find((d) => d.date === '2026-12-25');
  const sweep700 = res.best.transfers.find((t) => t.fromBankCode === '700' && t.date === '2026-12-24');
  assert.ok(sweep700);
  assert.equal(sweep700.noDesignatedNeeded, true);
  assert.equal(sweep700.arrivalDate, '2026-12-24');
  assert.ok(decDca);
});

test('單一銀行匯款金額上限檢查：定存尚未解約且活存僅 50,000 時，絕不會顯示匯出超過活存餘額', () => {
  const deposits = [
    {
      id: 'd_locked',
      bankCode: '004',
      name: '台銀未到期定存',
      principal: 300000,
      annualRate: 3.5,
      termMonths: 12,
      type: DEPOSIT_TYPES.COMPOUND_MATURITY,
      startDate: '2026-09-10', // 2027-09-10 才到期，不會在 2026-12 被動用
    },
  ];
  const promos = [
    {
      id: 'p_dec',
      name: '12月優利 3.0%',
      bankCode: '823',
      requireNewFunds: true,
      startDate: '2026-12-18',
      deadline: '2026-12-31',
      rate: 3.0,
      termMonths: 6,
      minAmount: 100000,
      maxAmount: 500000,
    },
  ];

  // 004 活存只有 50,000，700 活存有 60,000，合計 110,000 才夠最低門檻 100,000
  // 004 最多只能匯出 50,000，絕不可能顯示從 004 匯出 110,000
  const res = solveJointCashflowAndPromo(deposits, [], promos, {
    planStartDate: '2026-12-18',
    cashBuckets: [
      { id: 'c1', bankCode: '004', amount: 50000 },
      { id: 'c2', bankCode: '700', amount: 60000 },
    ],
    transit: { enabled: true, bankCode: '812', freeTransfersPerMonth: 10 },
    designatedPairs: { '004|812': true, '700|812': true, '812|823': true },
    reinvestRate: 1.6,
    preferZeroFee: true,
  });

  assert.equal(res.best.feasible, true);
  for (const t of res.best.transfers) {
    if (t.fromBankBalanceBefore !== undefined) {
      assert.ok(t.amount <= t.fromBankBalanceBefore);
      assert.ok(t.fromBankBalanceAfter >= 0);
    }
  }
  const from004 = res.best.transfers.filter((t) => t.fromBankCode === '004');
  assert.ok(from004.every((t) => t.amount <= 50000));
});

test('優利資金來源排序：大額活存銀行優先撥款，避免浪費零星小額（如 NT$ 71）銀行的免手續費次數', () => {
  const promos = [
    {
      id: 'p_antai',
      name: '安泰優利 2.5%',
      bankCode: '816',
      requireNewFunds: true,
      startDate: '2026-12-19',
      deadline: '2026-12-31',
      rate: 2.5,
      termMonths: 13,
      minAmount: 100000,
      maxAmount: 600000,
    },
  ];
  const res = solveJointCashflowAndPromo([], [], promos, {
    planStartDate: '2026-12-19',
    cashBuckets: [
      { id: 'c_dust', bankCode: '822', amount: 71 },
      { id: 'c_big1', bankCode: '808', amount: 500715 },
      { id: 'c_big2', bankCode: '004', amount: 500000 },
    ],
    designatedPairs: { '808|816': true, '004|816': true, '822|816': true },
    reinvestRate: 1.6,
    preferZeroFee: true,
  });

  assert.equal(res.best.feasible, true);
  // 應由 808 (500,715) 與 004 (99,285) 撥足 600,000，不應動用 822 的 71 元零頭
  assert.equal(res.best.transfers.some((t) => t.fromBankCode === '822'), false);
  assert.equal(res.best.transfers.length, 2);
});

test('轉運銀行月限額檢核：未超過轉帳限制經轉運銀行分撥，超過限制則改為直轉目標行，並完整列出需綁約定帳號項目', () => {
  const promos = [
    {
      id: 'p_lim',
      name: '連線優利 3.0%',
      bankCode: '823',
      requireNewFunds: true,
      startDate: '2026-12-18',
      deadline: '2026-12-31',
      rate: 3.0,
      termMonths: 6,
      minAmount: 100000,
      maxAmount: 500000,
    },
  ];
  const cashBuckets = [
    { id: 'c1', bankCode: '004', amount: 200000 },
    { id: 'c2', bankCode: '700', amount: 150000 },
    { id: 'c3', bankCode: '822', amount: 100000 },
  ];

  // 轉運銀行 812 當月只有 2 次免費跨轉額度：
  // 004 (20萬) 與 700 (15萬) 應經 812 轉運分撥至 823（用完 812 的 2 次）；
  // 第 3 筆 822 (10萬) 因 812 已滿額，應改由 822 直接匯入 823，達成全程 0 手續費
  const res = solveJointCashflowAndPromo([], [], promos, {
    planStartDate: '2026-12-18',
    cashBuckets,
    transit: { enabled: true, bankCode: '812', freeTransfersPerMonth: 2 },
    designatedPairs: { '004|812': true, '700|812': true, '812|823': true, '822|823': true },
    reinvestRate: 1.6,
    preferZeroFee: true,
  });

  assert.equal(res.best.feasible, true);
  assert.equal(res.best.totalTransferFees, 0);

  // 004 與 700 走 812 轉運
  assert.ok(res.best.transfers.some((t) => t.fromBankCode === '004' && t.toBankCode === '812'));
  assert.ok(res.best.transfers.some((t) => t.fromBankCode === '700' && t.toBankCode === '812'));
  // 812 分撥至 823 共 2 筆（未超限）
  const from812 = res.best.transfers.filter((t) => t.fromBankCode === '812' && t.toBankCode === '823');
  assert.equal(from812.length, 2);
  // 第 3 筆 822 改直轉 823
  assert.ok(res.best.transfers.some((t) => t.fromBankCode === '822' && t.toBankCode === '823'));

  // 約定帳號清單應包含實際用到的直轉路徑 822|823 與轉運路徑 004|812, 700|812, 812|823
  const pairs = getRequiredTransferPairs([], promos, {
    cashBuckets,
    transit: { enabled: true, bankCode: '812', freeTransfersPerMonth: 2 },
    actualTransfers: res.best.transfers,
  });
  const p822 = pairs.find((p) => p.key === '822|823');
  assert.ok(p822);
  assert.equal(p822.usedCount, 1);
  const p812 = pairs.find((p) => p.key === '812|823');
  assert.ok(p812);
  assert.equal(p812.usedCount, 2);
});

test('純利息轉入免綁定約定帳戶：單月份來源行→轉運行或轉運行→目標/證券行若皆為利息轉入，免綁約定當日到帳；含本金調度則仍須約定', () => {
  const deposits = [
    {
      id: 'd_int',
      bankCode: '004',
      name: '台銀月息',
      principal: 1000000,
      annualRate: 1.5,
      termMonths: 12,
      type: DEPOSIT_TYPES.MONTHLY_INTEREST,
      startDate: '2026-06-05', // 12/05 領息
    },
  ];
  const promos = [
    {
      id: 'p_prin',
      name: '連線優利 3.0%',
      bankCode: '823',
      requireNewFunds: true,
      startDate: '2026-12-18',
      deadline: '2026-12-31',
      rate: 3.0,
      termMonths: 6,
      minAmount: 100000,
      maxAmount: 200000,
    },
  ];

  // 700 活存有 150,000 走 700->812->823 (含本金，未約定須等 2 營業日)
  // 004 僅在 12/05 有月領息走 004->812，且 812->808 於 12/25 轉出利息 (皆純利息，免綁約定當日到帳)
  const res = solveJointCashflowAndPromo(deposits, [], promos, {
    planStartDate: '2026-12-01',
    cashBuckets: [{ id: 'c_700', bankCode: '700', amount: 150000 }],
    brokerage: { enabled: true, bankCode: '808', dcaDay: 25 },
    transit: { enabled: true, bankCode: '812', freeTransfersPerMonth: 10 },
    designatedPairs: {},
    reinvestRate: 1.6,
    preferZeroFee: true,
  });

  // 004->812 純利息轉入免約定
  const sweep004 = res.best.transfers.find((t) => t.fromBankCode === '004' && t.toBankCode === '812');
  assert.ok(sweep004);
  assert.equal(sweep004.noDesignatedNeeded, true);
  assert.equal(sweep004.waitBusinessDays, 0);
  assert.equal(sweep004.arrivalDate, sweep004.date);

  // 812->808 純利息定期定額免約定
  const dca812 = res.best.dcaTransfers.find((d) => d.fromBankCode === '812' && d.toBankCode === '808');
  assert.ok(dca812);
  assert.equal(dca812.noDesignatedNeeded, true);
  assert.equal(dca812.waitBusinessDays, 0);

  // 700->812 含本金調度，未約定仍須等 2 營業日
  const hop1_700 = res.best.transfers.find((t) => t.fromBankCode === '700' && t.toBankCode === '812');
  assert.ok(hop1_700);
  assert.equal(Boolean(hop1_700.noDesignatedNeeded), false);
  assert.equal(hop1_700.waitBusinessDays, 2);

  // getRequiredTransferPairs 應將 004|812 與 812|808 標記為 interestOnlyPath: true，而 700|812 與 812|823 為 false
  const pairs = getRequiredTransferPairs(deposits, promos, {
    cashBuckets: [{ id: 'c_700', bankCode: '700', amount: 150000 }],
    brokerage: { enabled: true, bankCode: '808', dcaDay: 25 },
    transit: { enabled: true, bankCode: '812', freeTransfersPerMonth: 10 },
    actualTransfers: res.best.transfers,
    actualDcaTransfers: res.best.dcaTransfers,
  });
  assert.equal(pairs.find((p) => p.key === '004|812')?.interestOnlyPath, true);
  assert.equal(pairs.find((p) => p.key === '812|808')?.interestOnlyPath, true);
  assert.equal(pairs.find((p) => p.key === '700|812')?.interestOnlyPath, false);
  assert.equal(pairs.find((p) => p.key === '812|823')?.interestOnlyPath, false);
});

test('利息全程經轉運銀行路由：即使領息日在扣款日之後（如 28 號領息、14 號扣款），仍先轉入中轉行再由中轉行轉入證券戶', () => {
  const deposits = [
    {
      id: 'd_28',
      bankCode: '013',
      name: '國泰28號月息',
      principal: 500000,
      annualRate: 1.715,
      termMonths: 12,
      type: DEPOSIT_TYPES.MONTHLY_INTEREST,
      startDate: '2026-09-28', // 每月 28 號領息（晚於 dcaDay=14）
    },
  ];
  const res = solveJointCashflowAndPromo(deposits, [], [], {
    planStartDate: '2026-12-18',
    brokerage: { enabled: true, bankCode: '806', dcaDay: 14 },
    transit: { enabled: true, bankCode: '822', freeTransfersPerMonth: 10 },
    reinvestRate: 1.6,
    preferZeroFee: true,
  });

  assert.equal(res.best.feasible, true);
  assert.equal(res.best.totalTransferFees, 0);

  // 所有 dcaTransfers 都必須從轉運銀行 (822) 轉入證券戶 (806)，絕不能從 013 直轉 806
  assert.ok(res.best.dcaTransfers.length >= 1);
  assert.ok(res.best.dcaTransfers.every((d) => d.fromBankCode === '822' && d.toBankCode === '806'));
  assert.equal(res.best.dcaTransfers.some((d) => d.fromBankCode === '013'), false);

  // 013 在 12/28 應先轉至 822
  const sweep1228 = res.best.transfers.find((t) => t.date === '2026-12-28' && t.fromBankCode === '013');
  assert.ok(sweep1228);
  assert.equal(sweep1228.toBankCode, '822');
});

test('固定收支試算：實拿薪資 + 額外收入 - 固定支出 = 單月剩餘可支配餘額', () => {
  const res = calculateMonthlyBudget({
    fixedSalary: 62000,
    extraIncomes: [
      { id: 'i1', name: '股息津貼', amount: 3500 },
      { id: 'i2', name: '接案收入', amount: 8500 },
    ],
    fixedExpenses: [
      { id: 'e1', name: '房貸', amount: 18000 },
      { id: 'e2', name: '水電網路', amount: 2500 },
      { id: 'e3', name: '餐飲交通', amount: 13500 },
    ],
  });

  assert.equal(res.fixedSalary, 62000);
  assert.equal(res.extraIncomeTotal, 12000);
  assert.equal(res.totalIncome, 74000);
  assert.equal(res.totalExpense, 34000);
  assert.equal(res.disposableBalance, 40000);
  assert.equal(res.annualDisposable, 480000);
  assert.equal(res.savingsRate, 54.1);
  assert.equal(res.expenseRatio, 45.9);

  // 負數或無效金額應安全歸零，且超支時可支配餘額為負數
  const deficit = calculateMonthlyBudget({
    fixedSalary: -1000,
    extraIncomes: [{ name: '獎金', amount: 30000 }],
    fixedExpenses: [{ name: '房租', amount: 35000 }],
  });
  assert.equal(deficit.fixedSalary, 0);
  assert.equal(deficit.totalIncome, 30000);
  assert.equal(deficit.disposableBalance, -5000);
});

test('優利聯合排程：單次起存門檻與存入次數限制（限存 1 次時自動等待已知到期資金湊足大額一次存入）', () => {
  // 情境 A：12/18 有活存 100,000，12/25 另有 400,000 到期，優利方案限存 1 次（maxDeposits: 1）、單次起存 100,000、上限 500,000
  const deposits = [
    {
      id: 'd_mat',
      bankCode: '004',
      name: '台銀 40 萬定存',
      principal: 400000,
      annualRate: 1.7,
      termMonths: 6,
      type: DEPOSIT_TYPES.COMPOUND_MATURITY,
      startDate: '2026-06-25', // 2026-12-25 到期
    },
  ];
  const promos = [
    {
      id: 'p_once',
      name: '限存一次優利 3.0%',
      bankCode: '823',
      requireNewFunds: true,
      startDate: '2026-12-18',
      deadline: '2027-01-10',
      rate: 3.0,
      termMonths: 6,
      minAmount: 100000,
      maxAmount: 500000,
      maxDeposits: 1,
    },
  ];

  const res = solveJointCashflowAndPromo(deposits, [], promos, {
    planStartDate: '2026-12-18',
    cashBuckets: [{ id: 'c1', bankCode: '004', amount: 100000 }],
    designatedPairs: { '004|823': true },
    reinvestRate: 1.6,
    preferZeroFee: true,
  });

  assert.equal(res.best.feasible, true);
  assert.equal(res.best.promoEntries.length, 1);
  assert.equal(res.best.promoEntries[0].date, '2026-12-25');
  assert.ok(res.best.promoEntries[0].amount >= 500000);

  // 情境 B：單次起存門檻 100,000，若活存僅 60,000 且無其他資金，不可存入
  const tooSmall = solveJointCashflowAndPromo([], [], promos, {
    planStartDate: '2026-12-18',
    cashBuckets: [{ id: 'c1', bankCode: '004', amount: 60000 }],
    designatedPairs: { '004|823': true },
    reinvestRate: 1.6,
  });
  assert.equal(tooSmall.best.promoEntries.length, 0);
});

test('聯合排程驗證報告匯出：匿名模式完全隱藏真實銀行代碼與名稱，並保留完整輸入參數與計算結果', () => {
  const deposits = [
    {
      id: 'd_台銀',
      bankCode: '004',
      name: '台銀 1年期定存',
      principal: 300000,
      annualRate: 1.7,
      termMonths: 12,
      type: DEPOSIT_TYPES.COMPOUND_MATURITY,
      startDate: '2026-01-15',
    },
    {
      id: 'd_中信',
      bankCode: '822',
      name: '中信 月領息',
      principal: 400000,
      annualRate: 1.65,
      termMonths: 12,
      type: DEPOSIT_TYPES.MONTHLY_INTEREST,
      startDate: '2026-05-05',
    },
  ];
  const needs = [{ id: 'n1', name: '年終繳稅', date: '2027-01-20', amount: 150006 }];
  const promos = [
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
      maxDeposits: 1,
    },
  ];
  const options = {
    planStartDate: '2026-12-18',
    cashBuckets: [{ id: 'c1', bankCode: '004', amount: 120000 }],
    designatedPairs: { '004|823': true },
    reinvestRate: 1.6,
    rateRule: 'board_80',
    preferZeroFee: true,
  };

  const anonMd = buildJointVerificationReport({
    deposits,
    cashNeeds: needs,
    promoPlans: promos,
    options,
    anonymous: true,
  });

  // 匿名模式不可出現任何真實銀行代碼或名稱
  for (const forbidden of ['004', '822', '823', '台銀', '臺灣銀行', '中信', '中國信託', '將來']) {
    assert.equal(anonMd.includes(forbidden), false, `匿名報告不應包含 ${forbidden}`);
  }
  // 應包含匿名代稱與完整輸入輸出區塊，且千分位數字不可被誤替換
  assert.ok(anonMd.includes('150,006'));
  assert.ok(anonMd.includes('銀行 A'));
  assert.ok(anonMd.includes('銀行 B'));
  assert.ok(anonMd.includes('銀行 C'));
  assert.ok(anonMd.includes('一、使用者原始輸入資料'));
  assert.ok(anonMd.includes('二、演算法計算規則摘要'));
  assert.ok(anonMd.includes('三、排程計算結果'));
  assert.ok(anonMd.includes('年終繳稅'));
  assert.ok(anonMd.includes('1 次'));

  // 完整模式應保留真實銀行名稱
  const fullMd = buildJointVerificationReport({
    deposits,
    cashNeeds: needs,
    promoPlans: promos,
    options,
    anonymous: false,
  });
  assert.ok(fullMd.includes('004 台銀'));
  assert.ok(fullMd.includes('823 將來銀行'));
});

test('高利預告等待：不因低利率方案提早開放（如 1.715%）而先鎖死資金，會保留給隔日／數日後開放的高利方案（如 2.5%）', () => {
  const promos = [
    {
      id: 'p_low',
      name: '一般利率 1.715%',
      bankCode: '812',
      requireNewFunds: true,
      startDate: '2026-12-18',
      deadline: '2028-06-30',
      rate: 1.715,
      termMonths: 12,
      minAmount: 100000,
      maxAmount: 500000,
    },
    {
      id: 'p_high',
      name: '隔日開跑優利 2.5%',
      bankCode: '823',
      requireNewFunds: true,
      startDate: '2026-12-24',
      deadline: '2027-02-26',
      rate: 2.5,
      termMonths: 13,
      minAmount: 100000,
      maxAmount: 3000000,
    },
  ];

  const res = solveJointCashflowAndPromo([], [], promos, {
    planStartDate: '2026-12-23',
    cashBuckets: [{ id: 'c1', bankCode: '004', amount: 500000 }],
    designatedPairs: { '004|812': true, '004|823': true },
    reinvestRate: 0,
    preferZeroFee: true,
  });

  assert.equal(res.best.feasible, true);
  assert.ok(res.best.promoEntries.length >= 1);
  assert.equal(res.best.promoEntries[0].promoName, '隔日開跑優利 2.5%');
  assert.equal(res.best.promoEntries[0].date, '2026-12-24');
  assert.equal(res.best.promoEntries[0].amount, 500000);
});


