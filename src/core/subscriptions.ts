// ============================================
// Subscriptions Manager — Pure Logic
// ============================================
// Detects subscription-style charges from external transactions:
// same merchant, regular cadence, similar amounts. Distinguishes
// cadence (weekly / monthly / yearly), normalizes cost per month,
// and flags price hikes (latest charge above the prior baseline).

import { parseDateLocal, monthKeyOf, merchantKey, CATEGORY_META } from "./planner.js";
import type { ExternalTransaction, SpendingCategory } from "./types.js";

export type SubscriptionCadence = "weekly" | "biweekly" | "monthly" | "yearly";

export interface Subscription {
  /** Stable key: normalized merchant description */
  id: string;
  label: string;
  category: SpendingCategory;
  categoryLabel: string;
  cadence: SubscriptionCadence;
  /** Most recent charge amount */
  lastAmount: number;
  /** Cost normalized to a monthly figure */
  monthlyCost: number;
  /** Number of charges observed */
  occurrences: number;
  /** Date of the most recent charge (YYYY-MM-DD) */
  lastDate: string;
  /** Expected next charge (YYYY-MM-DD) */
  nextDate: string;
  daysUntilNext: number;
  /** Set when the latest charge is >2% above the prior baseline */
  priceHike?: {
    previousAmount: number;
    increase: number; // dollars
    increasePct: number; // 0..100+
  };
  /** Distinct raw descriptions in this group (for recategorizing) */
  descriptions: string[];
}

export interface SubscriptionTotals {
  monthly: number;
  annual: number;
  count: number;
  hikes: number;
}

const DAY_MS = 86_400_000;

/** Categories that are plausibly subscriptions when cadence is regular. */
const SUBSCRIPTION_FRIENDLY: SpendingCategory[] = [
  "subscriptions",
  "utilities",
  "entertainment",
  "health",
  "housing",
];

/** Never subscriptions, no matter how regular the pattern looks. */
const SUBSCRIPTION_EXCLUDED: SpendingCategory[] = [
  "income",
  "transfers",
  "groceries",
  "dining",
  "transport",
  "circles",
];

function median(nums: number[]): number {
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function toIso(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function daysUntil(dateStr: string): number {
  const now = new Date();
  now.setHours(0, 0, 0, 0);
  const due = parseDateLocal(dateStr);
  due.setHours(0, 0, 0, 0);
  return Math.round((due.getTime() - now.getTime()) / DAY_MS);
}

/** Days elapsed since a past date (negative if the date is in the future). */
function daysSince(dateStr: string): number {
  return -daysUntil(dateStr);
}

function cadenceFromGap(medianGapDays: number): SubscriptionCadence | null {
  if (medianGapDays >= 5 && medianGapDays <= 9) return "weekly";
  if (medianGapDays >= 12 && medianGapDays <= 17) return "biweekly";
  if (medianGapDays >= 25 && medianGapDays <= 36) return "monthly";
  if (medianGapDays >= 330 && medianGapDays <= 400) return "yearly";
  return null;
}

function gapDaysFor(cadence: SubscriptionCadence): number {
  switch (cadence) {
    case "weekly":
      return 7;
    case "biweekly":
      return 14;
    case "monthly":
      return 30;
    case "yearly":
      return 365;
  }
}

function monthlyFactor(cadence: SubscriptionCadence): number {
  switch (cadence) {
    case "weekly":
      return 4.33;
    case "biweekly":
      return 2.17;
    case "monthly":
      return 1;
    case "yearly":
      return 1 / 12;
  }
}

export function cadenceLabel(cadence: SubscriptionCadence): string {
  switch (cadence) {
    case "weekly":
      return "Weekly";
    case "biweekly":
      return "Every 2 weeks";
    case "monthly":
      return "Monthly";
    case "yearly":
      return "Yearly";
  }
}

/**
 * Detect subscriptions from external transactions.
 *
 * A merchant group qualifies when it has >= 2 outflow charges AND either:
 *  - a regular cadence (median gap ≈ weekly/biweekly/monthly/yearly) with
 *    amounts within ±35% of the median (room for one price hike), or
 *  - it's categorized "subscriptions" and recurs in >= 2 distinct months.
 *
 * Sorted by monthly cost, highest first.
 */
export function detectSubscriptions(
  externalTxs: ExternalTransaction[],
): Subscription[] {
  const groups = new Map<string, ExternalTransaction[]>();
  for (const tx of externalTxs) {
    if (tx.amount >= 0) continue;
    const key = merchantKey(tx.description);
    const list = groups.get(key) ?? [];
    list.push(tx);
    groups.set(key, list);
  }

  const subs: Subscription[] = [];

  for (const [key, txs] of groups) {
    if (txs.length < 2) continue;

    const sorted = [...txs].sort((a, b) =>
      a.txn_date.localeCompare(b.txn_date),
    );
    const amounts = sorted.map((t) => Math.abs(t.amount));
    const medAmount = median(amounts);
    if (medAmount <= 0) continue;

    // Gap regularity
    const gaps: number[] = [];
    for (let i = 1; i < sorted.length; i++) {
      const a = parseDateLocal(sorted[i - 1].txn_date).getTime();
      const b = parseDateLocal(sorted[i].txn_date).getTime();
      const gap = Math.round((b - a) / DAY_MS);
      if (gap > 0) gaps.push(gap);
    }
    const medGap = gaps.length ? median(gaps) : 0;
    const gapCadence = cadenceFromGap(medGap);
    const gapsRegular =
      gapCadence !== null &&
      gaps.every(
        (g) => Math.abs(g - medGap) <= Math.max(4, medGap * 0.25),
      );

    const amountsStable = amounts.every(
      (a) => Math.abs(a - medAmount) / medAmount <= 0.35,
    );

    const latest = sorted[sorted.length - 1];
    const category = latest.category;
    const distinctMonths = new Set(sorted.map((t) => monthKeyOf(t.txn_date)))
      .size;

    const categorySub =
      category === "subscriptions" && distinctMonths >= 2;
    const cadenceSub =
      gapsRegular &&
      amountsStable &&
      SUBSCRIPTION_FRIENDLY.includes(category);
    // Regular rhythm + near-identical amounts is the subscription
    // signature even when the categorizer said "other"/"shopping"
    // (ProtonVPN, Kindle, niche merchants the keyword list can't know).
    const amountsIdentical = amounts.every(
      (a) => Math.abs(a - medAmount) / medAmount <= 0.05,
    );
    const tightCadenceSub =
      gapsRegular &&
      amountsIdentical &&
      !SUBSCRIPTION_EXCLUDED.includes(category);

    if (!categorySub && !cadenceSub && !tightCadenceSub) continue;

    const cadence: SubscriptionCadence = gapCadence ?? "monthly";

    // Recency guard: a series that hasn't charged in ~2 full cycles is
    // cancelled/lapsed, not an active subscription. Without this, a
    // service last billed months ago keeps inflating the monthly total
    // (and gets projected into cash-flow forecasts forever).
    const staleAfterDays = gapDaysFor(cadence) * 2 + 5; // small grace for billing drift
    if (daysSince(latest.txn_date) > staleAfterDays) continue;

    // Price hike: latest charge vs the median of the charges before it
    const lastAmount = Math.abs(latest.amount);
    let priceHike: Subscription["priceHike"];
    if (sorted.length >= 2) {
      const baseline = median(amounts.slice(0, -1));
      const increase = lastAmount - baseline;
      if (baseline > 0 && increase / baseline > 0.02 && increase >= 0.5) {
        priceHike = {
          previousAmount: Math.round(baseline * 100) / 100,
          increase: Math.round(increase * 100) / 100,
          increasePct: Math.round((increase / baseline) * 100),
        };
      }
    }

    const next = parseDateLocal(latest.txn_date);
    next.setDate(next.getDate() + gapDaysFor(cadence));
    const nextIso = toIso(next);

    subs.push({
      id: `sub-${key}`,
      label: latest.description,
      category,
      categoryLabel: CATEGORY_META[category].label,
      cadence,
      lastAmount: Math.round(lastAmount * 100) / 100,
      monthlyCost:
        Math.round(lastAmount * monthlyFactor(cadence) * 100) / 100,
      occurrences: sorted.length,
      lastDate: latest.txn_date,
      nextDate: nextIso,
      daysUntilNext: daysUntil(nextIso),
      priceHike,
      descriptions: [...new Set(sorted.map((t) => t.description.trim()))],
    });
  }

  return subs.sort((a, b) => b.monthlyCost - a.monthlyCost);
}

export function subscriptionTotals(subs: Subscription[]): SubscriptionTotals {
  const monthly = subs.reduce((sum, s) => sum + s.monthlyCost, 0);
  return {
    monthly: Math.round(monthly * 100) / 100,
    annual: Math.round(monthly * 12 * 100) / 100,
    count: subs.length,
    hikes: subs.filter((s) => s.priceHike).length,
  };
}
