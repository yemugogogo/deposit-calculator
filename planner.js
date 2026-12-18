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

  const sortedNeeds = [...cashNeeds]
    .filter((n) => Number(n.amount) > 0 && n.date)
    .map((n) => ({ ...n, amount: Math.round(Number(n.amount)) }))
    .sort((a, b) => a.date.localeCompare(b.date));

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
      startDate: p.startDate || planStartStr,
      investedSoFar: 0,
    }))
    .sort((a, b) => a.deadline.localeCompare(b.deadline));

  const summaries = deposits.map(calculateDepositSummary);

  // 計算比較終點 horizonDate
  let horizonDate = planStart;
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
  const horizonDateStr = formatDateUTC(horizonDate);

  // 建立固定事件列表
  // Priority: 0 = initial_cash, 1 = inflow, 2 = cash_need, 3 = promo_window
  const events = [];
  let totalEarlyLoss = 0;

  for (const s of summaries) {
    const depBank = s.bankCode || 'OTHER';
    const breakDateStr = breakMap[s.id];
    if (breakDateStr) {
      const ev = evaluateEarlyWithdrawal(s, breakDateStr, { rateRule, boardRates });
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

  for (const p of sortedPromos) {
    const checkStart = p.startDate > planStartStr ? p.startDate : planStartStr;
    events.push({ date: checkStart, priority: 3, type: 'promo_check', promo: p });
    events.push({ date: p.deadline, priority: 3, type: 'promo_check', promo: p });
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

  events.sort((a, b) => a.date.localeCompare(b.date) || a.priority - b.priority);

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
      if (p.requireNewFunds && p.bankCode && p.deadline >= curDateStr) {
        set.add(p.bankCode);
      }
    }
    return set;
  };

  const deductForCashNeed = (amountNeeded, curDateStr) => {
    let rem = amountNeeded;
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
    }
    return amountNeeded - rem;
  };

  let lastCashDate = planStart;
  let idleReinvestInterest = 0;
  let totalPromoInterest = 0;
  let feasible = true;
  let maxShortfall = 0;
  let deficit = 0;
  const timeline = [];
  const promoEntries = [];
  const transfers = [];

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    const evDate = parseDateUTC(ev.date);
    const curTotalBefore = getTotalCash();

    // 計算閒置現金池在 [lastCashDate, evDate] 期間的基準利息
    if (evDate > lastCashDate && curTotalBefore > 0 && deficit === 0) {
      const days = diffDaysUTC(lastCashDate, evDate);
      const idleInt = Math.round(curTotalBefore * (reinvestRate / 100) * (days / 365));
      applyIdleInterest(idleInt);
      idleReinvestInterest += idleInt;
    }
    lastCashDate = evDate;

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
      if (shortfall > 0) {
        feasible = false;
        maxShortfall = Math.max(maxShortfall, shortfall);
        deductForCashNeed(availTotal, ev.date);
        deficit += shortfall;
      } else {
        deductForCashNeed(ev.amount, ev.date);
      }
      timeline.push({
        date: ev.date,
        type: 'cash_need',
        title: `支付用錢需求「${ev.need.name || '用款'}」`,
        delta: -ev.amount,
        cashAfter: getTotalCash() - deficit,
        detail: shortfall > 0 ? `資金不足，缺口 NT$ ${shortfall.toLocaleString()}` : '資金充足（已優先保留新資金來源）',
      });
    } else if (ev.type === 'promo_maturity') {
      addBankCash(ev.promo.bankCode || 'OTHER', ev.amount);
      timeline.push({
        date: ev.date,
        type: 'promo_maturity',
        bankCode: ev.promo.bankCode || 'OTHER',
        title: `優利方案「${ev.promo.name}」到期領回本息`,
        delta: ev.amount,
        cashAfter: getTotalCash() - deficit,
        detail: `含優利利息 NT$ ${ev.interest.toLocaleString()}`,
      });
    }

    // 在任何現金流入或 promo_check 後，檢查是否有開放中且划算的優利方案可投入
    const totalNow = getTotalCash();
    if (
      totalNow > 0 &&
      deficit === 0 &&
      (ev.type === 'initial_cash' ||
        ev.type === 'early_break' ||
        ev.type === 'maturity' ||
        ev.type === 'monthly_interest' ||
        ev.type === 'promo_check' ||
        ev.type === 'promo_maturity')
    ) {
      const openPromos = sortedPromos
        .filter((p) => {
          if (ev.date < p.startDate || ev.date > p.deadline) return false;
          if (p.rate <= reinvestRate) return false;
          if (p.maxAmount > 0 && p.investedSoFar >= p.maxAmount) return false;
          return true;
        })
        .sort((a, b) => b.rate - a.rate || a.deadline.localeCompare(b.deadline));

      for (const p of openPromos) {
        const curPoolSum = getTotalCash();
        if (curPoolSum <= 0) break;
        const promoEnd = addMonthsUTC(evDate, p.termMonths);
        const promoEndStr = formatDateUTC(promoEnd);
        const safeCash = calcSafeInvestable(ev.date, promoEndStr, curPoolSum, i);

        // 依「是否限新資金」篩選可用銀行池
        const targetBank = p.bankCode || '';
        const otherTargetBanks = getNewFundsTargetBanks(ev.date);
        const eligibleKeys = Array.from(bankPools.keys())
          .filter((k) => {
            if ((bankPools.get(k) || 0) <= 0) return false;
            if (p.requireNewFunds && targetBank && k === targetBank) return false;
            return true;
          })
          .sort((a, b) => {
            // 若不限新資金，優先用本行資金（免跨行匯入）
            if (!p.requireNewFunds && targetBank) {
              if (a === targetBank && b !== targetBank) return -1;
              if (b === targetBank && a !== targetBank) return 1;
            }
            // 否則優先用「不是其他限新資金方案目標行」的資金
            const aOtherTarget = otherTargetBanks.has(a) ? 1 : 0;
            const bOtherTarget = otherTargetBanks.has(b) ? 1 : 0;
            return aOtherTarget - bOtherTarget;
          });

        let eligibleSum = 0;
        for (const k of eligibleKeys) eligibleSum += bankPools.get(k) || 0;

        const remainingCap = p.maxAmount > 0 ? Math.max(0, p.maxAmount - p.investedSoFar) : safeCash;
        const toInvest = Math.min(safeCash, eligibleSum, remainingCap);

        if (toInvest > 0 && toInvest >= p.minAmount) {
          let remToTake = toInvest;
          const stepTransfers = [];
          let ownBankUsed = 0;

          for (const k of eligibleKeys) {
            if (remToTake <= 0) break;
            const avail = bankPools.get(k) || 0;
            if (avail <= 0) continue;
            const take = Math.min(avail, remToTake);
            bankPools.set(k, avail - take);
            remToTake -= take;

            if (targetBank && k !== targetBank) {
              const tObj = {
                date: ev.date,
                fromBankCode: k,
                toBankCode: targetBank,
                amount: take,
                promoName: p.name,
              };
              stepTransfers.push(tObj);
              transfers.push(tObj);
            } else {
              ownBankUsed += take;
            }
          }

          const pInt = Math.round(toInvest * (Math.pow(1 + p.rate / 100 / 12, p.termMonths) - 1));
          p.investedSoFar += toInvest;
          totalPromoInterest += pInt;

          const entry = {
            date: ev.date,
            promoName: p.name,
            bankCode: targetBank,
            requireNewFunds: p.requireNewFunds,
            amount: toInvest,
            rate: p.rate,
            termMonths: p.termMonths,
            interest: pInt,
            maturityDate: promoEndStr,
            transfers: stepTransfers,
            ownBankUsed,
          };
          promoEntries.push(entry);

          const transferSummary =
            stepTransfers.length > 0
              ? `需匯入：${stepTransfers
                  .map((t) => `從 ${t.fromBankCode === 'OTHER' ? '他行' : t.fromBankCode} 匯 ${t.amount.toLocaleString()} 至 ${t.toBankCode}`)
                  .join('、')}`
              : targetBank
              ? '使用本行既有資金，無須匯入'
              : '';

          timeline.push({
            date: ev.date,
            type: 'promo_invest',
            title: `轉存優利方案「${p.name}」(${p.rate}% / ${p.termMonths}M)`,
            delta: -toInvest,
            cashAfter: getTotalCash(),
            transfers: stepTransfers,
            detail: `${transferSummary ? transferSummary + '｜' : ''}預計 ${promoEndStr} 到期領息 NT$ ${pInt.toLocaleString()}`,
          });

          const matEvent = {
            date: promoEndStr,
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
    }
  }

  // 結算至 horizonDate 的剩餘閒置利息
  const finalBeforeHorizon = getTotalCash();
  if (horizonDate > lastCashDate && finalBeforeHorizon > 0 && deficit === 0) {
    const days = diffDaysUTC(lastCashDate, horizonDate);
    const idleInt = Math.round(finalBeforeHorizon * (reinvestRate / 100) * (days / 365));
    applyIdleInterest(idleInt);
    idleReinvestInterest += idleInt;
  }

  return {
    feasible,
    maxShortfall,
    horizonDate: horizonDateStr,
    finalCashWealth: getTotalCash() - deficit,
    totalEarlyLoss,
    totalPromoInterest,
    idleReinvestInterest,
    breakMap: { ...breakMap },
    promoEntries,
    transfers,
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
  const eventDates = [
    ...cashNeeds.map((n) => n.date).filter(Boolean),
    ...promoPlans.map((p) => p.deadline).filter(Boolean),
  ];

  // 基準線：完全不提前解約（若連用錢需求都無法滿足，則 baseline.feasible = false）
  const baselineNoPromo = simulateJointSchedule(deposits, cashNeeds, [], {}, options);
  const baselineNaturalWithPromo = simulateJointSchedule(
    deposits,
    cashNeeds,
    promoPlans,
    {},
    options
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
    if (a.finalCashWealth !== b.finalCashWealth) {
      return a.finalCashWealth > b.finalCashWealth;
    }
    return Object.keys(a.breakMap).length < Object.keys(b.breakMap).length;
  };

  // 階段 1：貪婪修復所有不滿足的用錢需求（挑損失最小／帶來最多期末財富的單筆解約，逐筆加入直到 feasible）
  let currentMap = {};
  let currentSim = baselineNaturalWithPromo;
  const maxSteps = deposits.length;

  for (let step = 0; step < maxSteps; step++) {
    let improved = false;
    let stepBest = currentSim;
    let stepBestMap = currentMap;

    for (const item of depCandidates) {
      if (currentMap[item.deposit.id]) continue;
      for (const dt of item.dates) {
        const nextMap = { ...currentMap, [item.deposit.id]: dt };
        const sim = simulateJointSchedule(deposits, cashNeeds, promoPlans, nextMap, options);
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
  let refined = true;
  let guard = 0;
  while (refined && guard < 3) {
    refined = false;
    guard++;
    const map = { ...best.breakMap };
    for (const item of depCandidates) {
      const id = item.deposit.id;
      const origDate = map[id];
      const trialDates = [null, ...item.dates];
      for (const dt of trialDates) {
        if ((dt || undefined) === origDate) continue;
        const nextMap = { ...map };
        if (dt === null) delete nextMap[id];
        else nextMap[id] = dt;
        const sim = simulateJointSchedule(deposits, cashNeeds, promoPlans, nextMap, options);
        if (isBetter(sim, best)) {
          best = sim;
          refined = true;
          break;
        }
      }
      if (refined) break;
    }
  }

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
