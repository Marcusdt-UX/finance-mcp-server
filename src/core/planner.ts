// ============================================
// Financial Planner — Pure Logic
// ============================================
// Rocket Money-style computations: net worth, monthly cash flow,
// recurring obligation detection, budget progress, goal projections,
// and a simulated bank-link data generator (stand-in for Plaid).

import type {
  Budget,
  CashFlowSummary,
  ExternalAccount,
  ExternalAccountType,
  ExternalTransaction,
  Loan,
  NetWorthBreakdown,
  RecurringItem,
  SavingsGoal,
  SpendingCategory,
  TransactionType,
  WalletTransaction,
} from "./types.js";

// ---- Category Metadata ----

export interface CategoryMeta {
  label: string;
  icon: string; // Ionicons name
  color: string; // hex — stable across light/dark for chart legibility
}

export const CATEGORY_META: Record<SpendingCategory, CategoryMeta> = {
  income: { label: "Income", icon: "cash", color: "#10b981" },
  housing: { label: "Housing", icon: "home", color: "#6366f1" },
  utilities: { label: "Utilities", icon: "flash", color: "#f59e0b" },
  groceries: { label: "Groceries", icon: "cart", color: "#22c55e" },
  dining: { label: "Dining", icon: "restaurant", color: "#ef4444" },
  transport: { label: "Transport", icon: "car", color: "#3b82f6" },
  entertainment: { label: "Entertainment", icon: "film", color: "#a855f7" },
  subscriptions: { label: "Subscriptions", icon: "repeat", color: "#ec4899" },
  health: { label: "Health", icon: "fitness", color: "#14b8a6" },
  shopping: { label: "Shopping", icon: "bag", color: "#f97316" },
  pets: { label: "Pets", icon: "paw", color: "#8b5cf6" },
  cannabis: { label: "Cannabis", icon: "leaf", color: "#4d7c0f" },
  circles: { label: "Circles", icon: "people", color: "#e5a63d" },
  transfers: { label: "Transfers", icon: "swap-horizontal", color: "#64748b" },
  other: { label: "Other", icon: "ellipsis-horizontal", color: "#9ca3af" },
};

/** Categories that make sense to budget against (outflow categories). */
export const BUDGETABLE_CATEGORIES: SpendingCategory[] = [
  "housing",
  "utilities",
  "groceries",
  "dining",
  "transport",
  "entertainment",
  "subscriptions",
  "health",
  "shopping",
  "pets",
  "cannabis",
  "circles",
  "other",
];

/** Map an anke wallet transaction type to a spending category + direction. */
export function walletTxToCategory(type: TransactionType): {
  category: SpendingCategory;
  isInflow: boolean;
} {
  switch (type) {
    case "deposit":
      return { category: "transfers", isInflow: true };
    case "withdrawal":
      return { category: "transfers", isInflow: false };
    case "contribution":
      return { category: "circles", isInflow: false };
    case "loan_disbursement":
      return { category: "income", isInflow: true };
    case "loan_repayment":
      return { category: "circles", isInflow: false };
    case "interest":
    case "investment_return":
      return { category: "income", isInflow: true };
    case "penalty":
      return { category: "circles", isInflow: false };
    case "investment":
      return { category: "transfers", isInflow: false };
    case "refund":
      return { category: "transfers", isInflow: true };
    default:
      return { category: "other", isInflow: false };
  }
}

// ---- Net Worth ----

/** Remaining amount owed on a loan (principal + interest − repaid). */
export function loanRemainingOwed(loan: Loan): number {
  const totalOwed = loan.monthly_payment * loan.total_payments;
  return Math.max(0, Math.round((totalOwed - loan.total_repaid) * 100) / 100);
}

export function computeNetWorth(params: {
  walletBalance: number;
  myTotalContributed: number;
  myActiveLoans: Loan[];
  externalAccounts: ExternalAccount[];
}): NetWorthBreakdown {
  const { walletBalance, myTotalContributed, myActiveLoans, externalAccounts } =
    params;

  let externalCash = 0;
  let externalInvestments = 0;
  let externalCredit = 0;
  let externalLoans = 0;

  for (const acct of externalAccounts) {
    switch (acct.type) {
      case "checking":
      case "savings":
        externalCash += acct.balance;
        break;
      case "investment":
        externalInvestments += acct.balance;
        break;
      case "credit":
        externalCredit += acct.balance;
        break;
      case "loan":
        externalLoans += acct.balance;
        break;
    }
  }

  const ankeLoanDebt = myActiveLoans.reduce(
    (sum, l) => sum + loanRemainingOwed(l),
    0,
  );

  const totalAssets =
    walletBalance + myTotalContributed + externalCash + externalInvestments;
  const totalLiabilities = ankeLoanDebt + externalCredit + externalLoans;

  return {
    assets: {
      wallet: walletBalance,
      circleEquity: myTotalContributed,
      externalCash,
      externalInvestments,
    },
    liabilities: { ankeLoanDebt, externalCredit, externalLoans },
    totalAssets: Math.round(totalAssets * 100) / 100,
    totalLiabilities: Math.round(totalLiabilities * 100) / 100,
    netWorth: Math.round((totalAssets - totalLiabilities) * 100) / 100,
  };
}

// ---- Cash Flow ----

const MONTH_NAMES = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

/**
 * Parse a date string without timezone drift: date-only strings
 * (YYYY-MM-DD, e.g. bank txn_date) are treated as LOCAL dates —
 * `new Date("2026-07-01")` would parse as UTC midnight and shift
 * into the previous month/day for negative UTC offsets.
 */
export function parseDateLocal(dateStr: string): Date {
  const m = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return new Date(dateStr);
}

export function monthKeyOf(dateStr: string): string {
  const d = parseDateLocal(dateStr);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

export function monthLabelOf(monthKey: string): string {
  const [y, m] = monthKey.split("-").map(Number);
  return `${MONTH_NAMES[m - 1]} ${y}`;
}

/**
 * Build per-month cash-flow summaries from anke wallet transactions and
 * external transactions combined. Returns most recent month first.
 */
export function buildCashFlow(
  walletTxs: WalletTransaction[],
  externalTxs: ExternalTransaction[],
  monthsBack: number = 6,
): CashFlowSummary[] {
  const byMonth = new Map<
    string,
    { totalIn: number; totalOut: number; cat: Map<SpendingCategory, number> }
  >();

  const ensure = (key: string) => {
    let entry = byMonth.get(key);
    if (!entry) {
      entry = { totalIn: 0, totalOut: 0, cat: new Map() };
      byMonth.set(key, entry);
    }
    return entry;
  };

  for (const tx of walletTxs) {
    const key = monthKeyOf(tx.created_at);
    const { category, isInflow } = walletTxToCategory(tx.type);
    const entry = ensure(key);
    const amt = Math.abs(tx.amount);
    if (isInflow) {
      entry.totalIn += amt;
    } else {
      entry.totalOut += amt;
      entry.cat.set(category, (entry.cat.get(category) ?? 0) + amt);
    }
  }

  for (const tx of externalTxs) {
    const key = monthKeyOf(tx.txn_date);
    const entry = ensure(key);
    if (tx.amount >= 0) {
      entry.totalIn += tx.amount;
    } else {
      const amt = Math.abs(tx.amount);
      entry.totalOut += amt;
      entry.cat.set(tx.category, (entry.cat.get(tx.category) ?? 0) + amt);
    }
  }

  const keys = [...byMonth.keys()].sort().reverse().slice(0, monthsBack);
  return keys.map((key) => {
    const entry = byMonth.get(key)!;
    const byCategory = [...entry.cat.entries()]
      .map(([category, spent]) => ({
        category,
        spent: Math.round(spent * 100) / 100,
      }))
      .sort((a, b) => b.spent - a.spent);
    return {
      monthKey: key,
      monthLabel: monthLabelOf(key),
      totalIn: Math.round(entry.totalIn * 100) / 100,
      totalOut: Math.round(entry.totalOut * 100) / 100,
      byCategory,
    };
  });
}

// ---- Recurring & Upcoming ----

function daysUntil(dateStr: string): number {
  const now = new Date();
  now.setHours(0, 0, 0, 0);
  const due = parseDateLocal(dateStr);
  due.setHours(0, 0, 0, 0);
  return Math.round((due.getTime() - now.getTime()) / 86_400_000);
}

/**
 * Normalize a bank descriptor to a stable merchant key. Real charges
 * carry per-transaction junk — "AMZN Digital*2K3JD8", "AFFIRM PAY
 * 025KDJ3", "… WEB ID: 9409348088" — so exact-description grouping
 * never sees a repeat. Strategy: uppercase, drop processor ID tails
 * (WEB/PPD/CCD/ARC ID), drop *#-codes, drop any token containing a
 * digit, keep the first 4 remaining tokens.
 */
export function merchantKey(description: string): string {
  let s = description.toUpperCase();
  s = s.replace(/\b(WEB|PPD|CCD|ARC|TEL)\s+ID:?\s*\S+/g, " ");
  s = s.replace(/[*#]\s?[A-Z0-9.-]+/g, " ");
  s = s.replace(/[^A-Z0-9 ]/g, " ");
  const tokens = s
    .split(/\s+/)
    .filter((t) => t.length > 0 && !/\d/.test(t));
  const key = tokens.slice(0, 4).join(" ");
  return key || description.trim().toUpperCase();
}

function medianOf(nums: number[]): number {
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Classify the typical gap between charges into a repeat frequency. */
export function frequencyFromGapDays(
  gapDays: number,
): RecurringItem["frequency"] | null {
  if (gapDays >= 5 && gapDays <= 9) return "weekly";
  if (gapDays >= 12 && gapDays <= 17) return "biweekly";
  if (gapDays >= 25 && gapDays <= 36) return "monthly";
  return null;
}

/**
 * Detect recurring external transactions: same description with
 * outflows that repeat. Qualifies when EITHER
 *  - charges land in >= 2 distinct months, or
 *  - >= 3 charges with a regular weekly/biweekly gap (catches
 *    biweekly bills that stack up inside a month or two), or
 *  - any charge is already flagged is_recurring.
 * Amounts must sit within ±35% of the median (room for utility-style
 * variation and one price hike). Frequency and the next expected date
 * come from the observed gap, not an assumed month.
 */
export function detectRecurringExternal(
  externalTxs: ExternalTransaction[],
): RecurringItem[] {
  const groups = new Map<string, ExternalTransaction[]>();
  for (const tx of externalTxs) {
    if (tx.amount >= 0) continue;
    const key = merchantKey(tx.description);
    const list = groups.get(key) ?? [];
    list.push(tx);
    groups.set(key, list);
  }

  const items: RecurringItem[] = [];
  for (const [, txs] of groups) {
    const flagged = txs.some((t) => t.is_recurring);
    const sorted = [...txs].sort((a, b) => a.txn_date.localeCompare(b.txn_date));

    const gaps: number[] = [];
    for (let i = 1; i < sorted.length; i++) {
      const gap = Math.round(
        (parseDateLocal(sorted[i].txn_date).getTime() -
          parseDateLocal(sorted[i - 1].txn_date).getTime()) /
          86_400_000,
      );
      if (gap > 0) gaps.push(gap);
    }
    const medGap = gaps.length ? medianOf(gaps) : 0;
    const gapFrequency = frequencyFromGapDays(medGap);
    const gapsRegular =
      gapFrequency !== null &&
      gaps.every((g) => Math.abs(g - medGap) <= Math.max(4, medGap * 0.25));

    const months = new Set(txs.map((t) => monthKeyOf(t.txn_date)));
    const qualifies =
      flagged ||
      months.size >= 2 ||
      (sorted.length >= 3 && gapsRegular && gapFrequency !== "monthly");
    if (!qualifies) continue;

    const amounts = txs.map((t) => Math.abs(t.amount));
    const medAmount = medianOf(amounts);
    const stable =
      medAmount > 0 &&
      amounts.every((a) => Math.abs(a - medAmount) / medAmount <= 0.35);
    if (!stable && !flagged) continue;

    const latest = sorted[sorted.length - 1];
    const frequency = (gapsRegular && gapFrequency) || "monthly";

    // Recency guard: a bill that stopped months ago (a cancelled service,
    // a lease that ended) must not keep projecting into the forecast.
    const periodDays =
      frequency === "weekly" ? 7 : frequency === "biweekly" ? 14 : 30;
    if (-daysUntil(latest.txn_date) > periodDays * 2 + 5) continue;

    // Next expected: one observed interval after the latest occurrence
    const next = parseDateLocal(latest.txn_date);
    if (frequency === "monthly") {
      next.setMonth(next.getMonth() + 1);
    } else {
      next.setDate(next.getDate() + (frequency === "weekly" ? 7 : 14));
    }
    const nextIso = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, "0")}-${String(next.getDate()).padStart(2, "0")}`;

    items.push({
      id: `ext-${latest.id}`,
      source: "external",
      label: latest.description,
      sublabel: CATEGORY_META[latest.category].label,
      amount: Math.round(medAmount * 100) / 100,
      category: latest.category,
      dueDate: nextIso,
      daysUntilDue: daysUntil(nextIso),
      frequency,
    });
  }
  return items;
}

/**
 * Build the full upcoming list: anke loan payments, anke circle
 * contributions, and detected external recurring bills — sorted by
 * days until due (unknown dates last).
 */
export function buildUpcoming(params: {
  myActiveLoans: Loan[];
  myCircles: {
    id: string;
    name: string;
    min_contribution: number;
    frequency: "weekly" | "biweekly" | "monthly" | "one_time";
  }[];
  externalTxs: ExternalTransaction[];
}): RecurringItem[] {
  const items: RecurringItem[] = [];

  for (const loan of params.myActiveLoans) {
    items.push({
      id: `loan-${loan.id}`,
      source: "anke_loan",
      label: loan.circle?.name
        ? `Loan payment — ${loan.circle.name}`
        : "Loan payment",
      sublabel: `Payment ${loan.payments_made + 1} of ${loan.total_payments}`,
      amount: loan.monthly_payment,
      category: "circles",
      dueDate: loan.next_payment_date,
      daysUntilDue: loan.next_payment_date
        ? daysUntil(loan.next_payment_date)
        : undefined,
      frequency: loan.payment_frequency ?? "monthly",
    });
  }

  for (const circle of params.myCircles) {
    if (circle.frequency === "one_time") continue;
    items.push({
      id: `circle-${circle.id}`,
      source: "anke_contribution",
      label: `Contribution — ${circle.name}`,
      sublabel: `${circle.frequency.charAt(0).toUpperCase()}${circle.frequency.slice(1)} contribution`,
      amount: circle.min_contribution,
      category: "circles",
      frequency: circle.frequency,
    });
  }

  items.push(...detectRecurringExternal(params.externalTxs));

  return items.sort((a, b) => {
    if (a.daysUntilDue === undefined && b.daysUntilDue === undefined) return 0;
    if (a.daysUntilDue === undefined) return 1;
    if (b.daysUntilDue === undefined) return -1;
    return a.daysUntilDue - b.daysUntilDue;
  });
}

/** Estimated total monthly recurring outflow. */
export function monthlyRecurringTotal(items: RecurringItem[]): number {
  const perMonth = (item: RecurringItem) => {
    switch (item.frequency) {
      case "weekly":
        return item.amount * 4.33;
      case "biweekly":
        return item.amount * 2.17;
      default:
        return item.amount;
    }
  };
  return (
    Math.round(items.reduce((sum, i) => sum + perMonth(i), 0) * 100) / 100
  );
}

// ---- Budgets & Goals ----

export interface BudgetProgress {
  budget: Budget;
  spent: number;
  remaining: number;
  percentUsed: number; // 0..100+, may exceed 100
}

export function computeBudgetProgress(
  budgets: Budget[],
  currentMonth: CashFlowSummary | undefined,
): BudgetProgress[] {
  return budgets.map((budget) => {
    const spent =
      currentMonth?.byCategory.find((c) => c.category === budget.category)
        ?.spent ?? 0;
    const remaining = Math.max(0, budget.monthly_limit - spent);
    const percentUsed =
      budget.monthly_limit > 0
        ? Math.round((spent / budget.monthly_limit) * 100)
        : 0;
    return { budget, spent, remaining, percentUsed };
  });
}

export interface GoalProjection {
  goal: SavingsGoal;
  percentComplete: number;
  remaining: number;
  monthsToTarget?: number; // given monthlySaving
  onTrack?: boolean; // vs target_date, when both known
}

export function projectGoal(
  goal: SavingsGoal,
  monthlySaving: number,
): GoalProjection {
  const remaining = Math.max(0, goal.target_amount - goal.saved_amount);
  const percentComplete =
    goal.target_amount > 0
      ? Math.min(100, Math.round((goal.saved_amount / goal.target_amount) * 100))
      : 0;

  let monthsToTarget: number | undefined;
  if (remaining === 0) {
    monthsToTarget = 0;
  } else if (monthlySaving > 0) {
    monthsToTarget = Math.ceil(remaining / monthlySaving);
  }

  let onTrack: boolean | undefined;
  if (goal.target_date && monthsToTarget !== undefined) {
    const monthsLeft =
      (new Date(goal.target_date).getTime() - Date.now()) /
      (30.44 * 86_400_000);
    onTrack = monthsToTarget <= Math.max(0, monthsLeft);
  }

  return { goal, percentComplete, remaining, monthsToTarget, onTrack };
}

// ============================================
// Simulated Bank Link (stand-in for Plaid)
// ============================================

export interface SimulatedInstitution {
  name: string;
  icon: string; // Ionicons name
  color: string;
  accountTypes: ExternalAccountType[];
}

export const SIMULATED_INSTITUTIONS: SimulatedInstitution[] = [
  { name: "Chase", icon: "business", color: "#117aca", accountTypes: ["checking", "savings", "credit"] },
  { name: "Bank of America", icon: "business", color: "#e31837", accountTypes: ["checking", "savings"] },
  { name: "Wells Fargo", icon: "business", color: "#d71e28", accountTypes: ["checking", "credit"] },
  { name: "Capital One", icon: "card", color: "#004977", accountTypes: ["credit", "savings"] },
  { name: "Fidelity", icon: "trending-up", color: "#4e9a51", accountTypes: ["investment"] },
  { name: "American Express", icon: "card", color: "#006fcf", accountTypes: ["credit"] },
];

interface MerchantTemplate {
  description: string;
  category: SpendingCategory;
  min: number;
  max: number;
  recurring?: boolean; // fires once a month at a stable amount
  perMonth?: number; // average occurrences per month (non-recurring)
}

const CHECKING_MERCHANTS: MerchantTemplate[] = [
  { description: "Payroll Deposit", category: "income", min: 2200, max: 2200, recurring: true },
  { description: "Rent Payment", category: "housing", min: 1450, max: 1450, recurring: true },
  { description: "Electric & Gas Co", category: "utilities", min: 90, max: 160, recurring: true },
  { description: "Netflix", category: "subscriptions", min: 15.49, max: 15.49, recurring: true },
  { description: "Spotify", category: "subscriptions", min: 11.99, max: 11.99, recurring: true },
  { description: "Whole Foods Market", category: "groceries", min: 45, max: 140, perMonth: 4 },
  { description: "Trader Joe's", category: "groceries", min: 30, max: 90, perMonth: 2 },
  { description: "Chipotle", category: "dining", min: 12, max: 28, perMonth: 3 },
  { description: "Local Coffee Shop", category: "dining", min: 5, max: 14, perMonth: 6 },
  { description: "Uber", category: "transport", min: 9, max: 38, perMonth: 3 },
  { description: "Shell Gas Station", category: "transport", min: 35, max: 65, perMonth: 2 },
  { description: "AMC Theatres", category: "entertainment", min: 15, max: 45, perMonth: 1 },
  { description: "Amazon", category: "shopping", min: 15, max: 120, perMonth: 3 },
  { description: "CVS Pharmacy", category: "health", min: 10, max: 55, perMonth: 1 },
];

const CREDIT_MERCHANTS: MerchantTemplate[] = [
  { description: "Amazon", category: "shopping", min: 20, max: 150, perMonth: 3 },
  { description: "DoorDash", category: "dining", min: 18, max: 55, perMonth: 3 },
  { description: "Target", category: "shopping", min: 25, max: 110, perMonth: 2 },
  { description: "Hulu", category: "subscriptions", min: 17.99, max: 17.99, recurring: true },
  { description: "Gym Membership", category: "health", min: 45, max: 45, recurring: true },
  { description: "Delta Airlines", category: "transport", min: 180, max: 420, perMonth: 0.3 },
];

/** Simple deterministic PRNG so simulated data is stable per seed. */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface SimulatedAccountData {
  name: string;
  balance: number;
  transactions: {
    amount: number;
    description: string;
    category: SpendingCategory;
    is_recurring: boolean;
    txn_date: string;
  }[];
}

/**
 * Generate ~90 days of plausible account activity for a simulated link.
 * Deterministic for a given institution + type (so re-linking looks stable).
 */
export function generateSimulatedAccount(
  institution: string,
  type: ExternalAccountType,
): SimulatedAccountData {
  let seed = type.length;
  for (let i = 0; i < institution.length; i++) {
    seed = (seed * 31 + institution.charCodeAt(i)) | 0;
  }
  const rand = mulberry32(seed);

  const nameByType: Record<ExternalAccountType, string> = {
    checking: "Everyday Checking",
    savings: "High-Yield Savings",
    credit: "Rewards Card",
    investment: "Brokerage",
    loan: "Personal Loan",
  };

  const transactions: SimulatedAccountData["transactions"] = [];
  const today = new Date();

  if (type === "checking" || type === "credit") {
    const merchants =
      type === "checking" ? CHECKING_MERCHANTS : CREDIT_MERCHANTS;
    for (let monthOffset = 0; monthOffset < 3; monthOffset++) {
      for (const m of merchants) {
        if (m.recurring) {
          const d = new Date(
            today.getFullYear(),
            today.getMonth() - monthOffset,
            1 + Math.floor(rand() * 5),
          );
          if (d > today) continue;
          const amount = m.min + rand() * (m.max - m.min);
          transactions.push({
            amount:
              m.category === "income"
                ? Math.round(amount * 100) / 100
                : -Math.round(amount * 100) / 100,
            description: m.description,
            category: m.category,
            is_recurring: true,
            txn_date: d.toISOString().slice(0, 10),
          });
        } else {
          const count = Math.floor((m.perMonth ?? 1) + rand());
          for (let i = 0; i < count; i++) {
            const d = new Date(
              today.getFullYear(),
              today.getMonth() - monthOffset,
              1 + Math.floor(rand() * 28),
            );
            if (d > today) continue;
            const amount = m.min + rand() * (m.max - m.min);
            transactions.push({
              amount: -Math.round(amount * 100) / 100,
              description: m.description,
              category: m.category,
              is_recurring: false,
              txn_date: d.toISOString().slice(0, 10),
            });
          }
        }
      }
    }
  }

  let balance: number;
  switch (type) {
    case "checking":
      balance = 1200 + rand() * 4800;
      break;
    case "savings":
      balance = 3000 + rand() * 17000;
      break;
    case "credit":
      // amount owed
      balance = 300 + rand() * 2700;
      break;
    case "investment":
      balance = 5000 + rand() * 45000;
      break;
    case "loan":
      balance = 2000 + rand() * 18000;
      break;
  }

  return {
    name: nameByType[type],
    balance: Math.round(balance * 100) / 100,
    transactions: transactions.sort((a, b) =>
      b.txn_date.localeCompare(a.txn_date),
    ),
  };
}
