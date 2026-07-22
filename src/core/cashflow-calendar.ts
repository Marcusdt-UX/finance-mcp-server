// ============================================
// Cash-Flow Calendar — Pure Logic
// ============================================
// Projects known money movements onto upcoming days: detected
// recurring bills/subscriptions (outflows), recurring income like
// payroll (inflows), anke loan payments and circle contributions —
// then runs a balance projection so the user can see the low point
// before it happens.

import {
  parseDateLocal,
  monthKeyOf,
  merchantKey,
  frequencyFromGapDays,
} from "./planner.js";
import type { ExternalTransaction, RecurringItem } from "./types.js";

export interface CalendarEvent {
  id: string;
  date: string; // YYYY-MM-DD
  label: string;
  /** Signed: inflows positive, outflows negative */
  amount: number;
  source: "income" | "bill" | "anke";
}

export interface CalendarDay {
  date: string; // YYYY-MM-DD
  events: CalendarEvent[];
  netChange: number;
  runningBalance: number;
}

export interface CashFlowProjection {
  days: CalendarDay[];
  /** Every day in the window, including quiet ones (for the grid) */
  startingBalance: number;
  endingBalance: number;
  totalIn: number;
  totalOut: number;
  /** The projected lowest balance and when it happens */
  lowestBalance: number;
  lowestBalanceDate: string;
}

function toIso(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function addDays(d: Date, days: number): Date {
  const out = new Date(d);
  out.setDate(out.getDate() + days);
  return out;
}

function addMonths(d: Date, months: number): Date {
  const out = new Date(d);
  out.setMonth(out.getMonth() + months);
  return out;
}

export interface IncomeStream {
  label: string;
  amount: number;
  nextDate: string;
  frequency: RecurringItem["frequency"];
}

/**
 * Detect recurring INCOME (payroll etc.): same description, inflow,
 * repeating on a weekly/biweekly/monthly rhythm with amounts within
 * ±25% of the median (overtime/withholding wiggle). Frequency and the
 * next date come from the observed gap — a biweekly paycheck projects
 * every 14 days, not once a month.
 */
export function detectRecurringIncome(
  externalTxs: ExternalTransaction[],
): IncomeStream[] {
  const groups = new Map<string, ExternalTransaction[]>();
  for (const tx of externalTxs) {
    if (tx.amount <= 0) continue;
    const key = merchantKey(tx.description);
    const list = groups.get(key) ?? [];
    list.push(tx);
    groups.set(key, list);
  }

  const items: IncomeStream[] = [];
  for (const [, txs] of groups) {
    if (txs.length < 2) continue;
    const sorted = [...txs].sort((a, b) =>
      a.txn_date.localeCompare(b.txn_date),
    );

    const gaps: number[] = [];
    for (let i = 1; i < sorted.length; i++) {
      const gap = Math.round(
        (parseDateLocal(sorted[i].txn_date).getTime() -
          parseDateLocal(sorted[i - 1].txn_date).getTime()) /
          86_400_000,
      );
      if (gap > 0) gaps.push(gap);
    }
    const sortedGaps = [...gaps].sort((a, b) => a - b);
    const medGap = sortedGaps.length
      ? sortedGaps[Math.floor(sortedGaps.length / 2)]
      : 0;
    const gapFrequency = frequencyFromGapDays(medGap);
    const gapsRegular =
      gapFrequency !== null &&
      gaps.every((g) => Math.abs(g - medGap) <= Math.max(4, medGap * 0.25));

    const months = new Set(sorted.map((t) => monthKeyOf(t.txn_date)));
    // Regular sub-monthly rhythm qualifies on its own; otherwise require
    // 2+ distinct months (classic monthly paycheck).
    if (!gapsRegular && months.size < 2) continue;

    // Judge stability on the RECENT run, not all history, and tolerate a
    // minority of odd amounts. A single outlier paycheck (bonus, partial
    // period, a raise two years ago) must not disqualify a live income
    // stream — requiring EVERY historical amount within 25% silently
    // dropped real paychecks from the forecast.
    const recent = sorted.slice(-6);
    const recentAmounts = recent.map((t) => t.amount).sort((a, b) => a - b);
    const medAmount = recentAmounts[Math.floor(recentAmounts.length / 2)];
    if (medAmount <= 0) continue;
    const withinTolerance = recent.filter(
      (t) => Math.abs(t.amount - medAmount) / medAmount <= 0.25,
    ).length;
    if (withinTolerance < Math.ceil(recent.length * 0.7)) continue;

    const frequency = (gapsRegular && gapFrequency) || "monthly";
    const latest = sorted[sorted.length - 1];
    const last = parseDateLocal(latest.txn_date);
    const next =
      frequency === "monthly"
        ? addMonths(last, 1)
        : addDays(last, frequency === "weekly" ? 7 : 14);

    // Recency guard: an income stream that stopped months ago (a former
    // job, a one-off pair of advances) must not be projected forward as
    // if it were still arriving.
    const periodDays = frequency === "weekly" ? 7 : frequency === "biweekly" ? 14 : 30;
    const daysSinceLast = Math.round(
      (Date.now() - last.getTime()) / 86_400_000,
    );
    if (daysSinceLast > periodDays * 2 + 5) continue;

    items.push({
      label: latest.description,
      amount: Math.round(medAmount * 100) / 100,
      nextDate: toIso(next),
      frequency,
    });
  }
  return items;
}

/**
 * Expand one recurring stream into every occurrence inside the window.
 * Monthly streams step by calendar month; weekly/biweekly by days.
 * Occurrences already past (dueDate < today) roll forward.
 */
function expandOccurrences(
  firstDue: string,
  frequency: RecurringItem["frequency"],
  windowStart: Date,
  windowEnd: Date,
): string[] {
  const out: string[] = [];
  let cursor = parseDateLocal(firstDue);
  const advance = (d: Date) =>
    frequency === "monthly"
      ? addMonths(d, 1)
      : addDays(d, frequency === "weekly" ? 7 : 14);

  // Roll forward past occurrences into the window
  let guard = 0;
  while (cursor < windowStart && guard < 60) {
    cursor = advance(cursor);
    guard += 1;
  }

  guard = 0;
  while (cursor <= windowEnd && guard < 60) {
    if (cursor >= windowStart) out.push(toIso(cursor));
    cursor = advance(cursor);
    guard += 1;
  }
  return out;
}

/**
 * Build the projection for the next `windowDays` days.
 *
 * - `upcoming` — bills/loans/contributions from buildUpcoming()
 *   (items without a dueDate are skipped: no date, no calendar slot).
 * - `externalTxs` — used to detect recurring income streams.
 * - `startingBalance` — liquid cash today (wallet + checking + savings).
 * - `today` — injectable for tests.
 */
export function buildCashFlowProjection(params: {
  upcoming: RecurringItem[];
  externalTxs: ExternalTransaction[];
  startingBalance: number;
  windowDays?: number;
  today?: Date;
}): CashFlowProjection {
  const windowDays = params.windowDays ?? 30;
  const today = new Date(params.today ?? new Date());
  today.setHours(0, 0, 0, 0);
  const windowEnd = addDays(today, windowDays);

  const events: CalendarEvent[] = [];

  // Outflows: dated recurring items
  for (const item of params.upcoming) {
    if (!item.dueDate) continue;
    const dates = expandOccurrences(
      item.dueDate,
      item.frequency,
      today,
      windowEnd,
    );
    for (const date of dates) {
      events.push({
        id: `${item.id}@${date}`,
        date,
        label: item.label,
        amount: -Math.abs(item.amount),
        source: item.source === "external" ? "bill" : "anke",
      });
    }
  }

  // Inflows: recurring income (frequency-aware — biweekly pay lands
  // every 14 days, not once a month)
  for (const inc of detectRecurringIncome(params.externalTxs)) {
    const dates = expandOccurrences(inc.nextDate, inc.frequency, today, windowEnd);
    for (const date of dates) {
      events.push({
        id: `income-${inc.label.toLowerCase()}@${date}`,
        date,
        label: inc.label,
        amount: inc.amount,
        source: "income",
      });
    }
  }

  // Group by day, run the balance
  const byDate = new Map<string, CalendarEvent[]>();
  for (const ev of events) {
    const list = byDate.get(ev.date) ?? [];
    list.push(ev);
    byDate.set(ev.date, list);
  }

  const days: CalendarDay[] = [];
  let balance = params.startingBalance;
  let totalIn = 0;
  let totalOut = 0;
  let lowestBalance = balance;
  let lowestBalanceDate = toIso(today);

  for (let i = 0; i <= windowDays; i++) {
    const date = toIso(addDays(today, i));
    const dayEvents = (byDate.get(date) ?? []).sort(
      (a, b) => a.amount - b.amount,
    );
    const netChange = dayEvents.reduce((sum, e) => sum + e.amount, 0);
    balance = Math.round((balance + netChange) * 100) / 100;
    for (const e of dayEvents) {
      if (e.amount >= 0) totalIn += e.amount;
      else totalOut += Math.abs(e.amount);
    }
    if (balance < lowestBalance) {
      lowestBalance = balance;
      lowestBalanceDate = date;
    }
    days.push({
      date,
      events: dayEvents,
      netChange: Math.round(netChange * 100) / 100,
      runningBalance: balance,
    });
  }

  return {
    days,
    startingBalance: Math.round(params.startingBalance * 100) / 100,
    endingBalance: balance,
    totalIn: Math.round(totalIn * 100) / 100,
    totalOut: Math.round(totalOut * 100) / 100,
    lowestBalance: Math.round(lowestBalance * 100) / 100,
    lowestBalanceDate,
  };
}
