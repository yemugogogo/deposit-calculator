import {
  calculateDepositSummary,
  parseDateUTC,
  diffDaysUTC,
} from './calculator.js';

/**
 * 掃描定存到期狀態與即將到期提醒清單
 * @param {Array} deposits
 * @param {string} todayStr YYYY-MM-DD
 * @param {number} alertDays 提前幾天開始提醒（預設 14 天）
 */
export function getMaturityReminders(deposits, todayStr, alertDays = 14) {
  const today = parseDateUTC(todayStr);
  const reminders = [];

  for (const dep of deposits) {
    const summary = calculateDepositSummary(dep);
    const maturity = parseDateUTC(summary.maturityDate);
    const daysRemaining = diffDaysUTC(today, maturity);

    let status = 'normal'; // 'expired' | 'due_today' | 'urgent' | 'upcoming' | 'normal'
    if (daysRemaining < 0) {
      status = 'expired';
    } else if (daysRemaining === 0) {
      status = 'due_today';
    } else if (daysRemaining <= 3) {
      status = 'urgent';
    } else if (daysRemaining <= alertDays) {
      status = 'upcoming';
    }

    reminders.push({
      deposit: summary,
      daysRemaining,
      status,
      needsAttention: daysRemaining <= alertDays && daysRemaining >= -7,
    });
  }

  reminders.sort((a, b) => a.daysRemaining - b.daysRemaining);
  return reminders;
}

function escapeIcsText(str) {
  return String(str || '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n');
}

function toIcsDate(dateStr) {
  return dateStr.replace(/-/g, '');
}

/**
 * 產生標準 iCalendar (.ics) 檔案內容，支援 Apple 行事曆 / Google 日曆 / Outlook
 * 含到期當日事件與提前 7 天、1 天提醒鬧鐘 (VALARM)
 */
export function generateMaturityICS(deposits) {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//TWD Deposit Calculator//Maturity Reminder//ZH-TW',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-WR-CALNAME:台幣定存到期提醒',
  ];

  const nowStamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');

  for (const dep of deposits) {
    const s = calculateDepositSummary(dep);
    const dtStart = toIcsDate(s.maturityDate);
    // 全天事件 DTEND 為隔天
    const mDate = parseDateUTC(s.maturityDate);
    mDate.setUTCDate(mDate.getUTCDate() + 1);
    const dtEnd = toIcsDate(mDate.toISOString().slice(0, 10));

    const summaryText = `【定存到期】${s.name}（本利和 NT$ ${s.maturityTotal.toLocaleString('zh-TW')}）`;
    const descText = [
      `定存名稱：${s.name}`,
      `投入本金：NT$ ${s.totalPrincipal.toLocaleString('zh-TW')}`,
      `預估總利息：NT$ ${s.totalInterest.toLocaleString('zh-TW')}`,
      `到期本利和：NT$ ${s.maturityTotal.toLocaleString('zh-TW')}`,
      `年利率：${s.annualRate}%（存期 ${s.termMonths} 個月）`,
      `起息日：${s.startDate}`,
      `到期日：${s.maturityDate}`,
    ].join('\n');

    lines.push(
      'BEGIN:VEVENT',
      `UID:twd-dep-${s.id}-${dtStart}@local-vault`,
      `DTSTAMP:${nowStamp}`,
      `DTSTART;VALUE=DATE:${dtStart}`,
      `DTEND;VALUE=DATE:${dtEnd}`,
      `SUMMARY:${escapeIcsText(summaryText)}`,
      `DESCRIPTION:${escapeIcsText(descText)}`,
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      `DESCRIPTION:${escapeIcsText('定存將於 7 天後到期：' + s.name)}`,
      'TRIGGER:-P7D',
      'END:VALARM',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      `DESCRIPTION:${escapeIcsText('定存將於明天到期：' + s.name)}`,
      'TRIGGER:-P1D',
      'END:VALARM',
      'END:VEVENT'
    );
  }

  lines.push('END:VCALENDAR');
  return lines.join('\r\n');
}
