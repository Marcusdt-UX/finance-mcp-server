#!/usr/bin/env node
/**
 * finance-mcp-server
 *
 * Personal finance tracker exposed as MCP tools. Ingests a Rocket Money
 * CSV into a local SQLite store and answers questions over it —
 * transaction search, spending breakdowns, subscription detection,
 * cash-flow forecasting, merchant history, and debt-payoff planning.
 *
 * All logic in src/core/ is ported verbatim from the anke app (pure,
 * dependency-free) so a future app can share the same engine.
 *
 * Transport: stdio (local, single-user, private).
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { parseRocketMoneyFile } from "./store/import-rocketmoney.js";
import {
  insertTransactions,
  queryTransactions,
  allTransactions,
  categoryTotals,
  dataSpan,
  setMeta,
  getMeta,
  upsertAccount,
  getAccounts,
  addCategoryRule,
  listCategoryRules,
  removeCategoryRule,
  applyRulesToRows,
  recategorizeAll,
  type StoredAccount,
} from "./store/db.js";
import {
  claimSetupToken,
  fetchSimplefin,
  getAccessUrl,
  setAccessUrl,
  hasConnection,
} from "./store/simplefin.js";
import { detectSubscriptions, subscriptionTotals } from "./core/subscriptions.js";
import { detectRecurringExternal } from "./core/planner.js";
import { buildCashFlowProjection } from "./core/cashflow-calendar.js";
import { simulatePayoff, compareStrategies, type DebtInput } from "./core/debt-payoff.js";
import { CATEGORY_META } from "./core/planner.js";
import type { SpendingCategory } from "./core/types.js";

const CHARACTER_LIMIT = 25000;
const SPENDING_CATEGORIES = Object.keys(CATEGORY_META) as SpendingCategory[];

const server = new McpServer({ name: "finance-mcp-server", version: "0.1.0" });

/** Standard tool result: JSON in text + structuredContent mirror. */
function result(data: Record<string, unknown>) {
  let text = JSON.stringify(data, null, 2);
  if (text.length > CHARACTER_LIMIT) {
    text =
      JSON.stringify({ note: "Result truncated — narrow your filters (date range, category, limit)." }) +
      "\n" +
      text.slice(0, CHARACTER_LIMIT);
  }
  return { content: [{ type: "text" as const, text }], structuredContent: data };
}

function errorResult(message: string) {
  return { content: [{ type: "text" as const, text: `Error: ${message}` }], isError: true };
}

const dateRange = {
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Start date inclusive, YYYY-MM-DD"),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("End date inclusive, YYYY-MM-DD"),
};

// ---- import ----
server.registerTool(
  "finance_import_csv",
  {
    title: "Import Rocket Money CSV",
    description:
      "Import a Rocket Money transaction CSV export into the local store. Idempotent: re-importing the same or an updated export dedupes by a stable row hash, so only genuinely new transactions are added. Args: path (absolute path to the .csv). Returns counts (parsed/inserted/skipped), the date span, and any parsing warnings.",
    inputSchema: { path: z.string().min(1).describe("Absolute path to the Rocket Money CSV export") },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ path }) => {
    try {
      const r = parseRocketMoneyFile(path);
      applyRulesToRows(r.rows);
      const { inserted, skipped } = insertTransactions(r.rows);
      setMeta("last_import_at", new Date().toISOString());
      const span = dataSpan();
      return result({
        parsed: r.parsed,
        inserted,
        skipped_duplicates: skipped,
        csv_span: r.span,
        store_total: span.count,
        store_span: { min: span.min, max: span.max },
        warnings: r.warnings,
      });
    } catch (e) {
      return errorResult(e instanceof Error ? e.message : String(e));
    }
  },
);

// ---- overview ----
server.registerTool(
  "finance_data_overview",
  {
    title: "Data Overview",
    description:
      "Summarize what's in the store: total transaction count, date span, last import time, and per-category inflow/outflow totals across all history. Call this first to know what data is available. No args.",
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async () => {
    const span = dataSpan();
    if (span.count === 0) {
      return result({ empty: true, hint: "No data yet — run finance_import_csv with your Rocket Money export first." });
    }
    const accts = getAccounts();
    return result({
      transactions: span.count,
      span: { from: span.min, to: span.max },
      last_import_at: getMeta("last_import_at"),
      bank_linked: hasConnection(),
      ...(accts.length > 0 ? { balances: netWorthView() } : {}),
      by_category: categoryTotals(),
    });
  },
);

// ---- search ----
server.registerTool(
  "finance_search_transactions",
  {
    title: "Search Transactions",
    description:
      "Search transactions with filters. All optional; combine freely. Returns newest-first, paginated. Amounts are signed (positive = money in, negative = money out). Args: from/to (YYYY-MM-DD), category, merchant (substring on name/descriptor), min_amount/max_amount (by absolute value), flow ('in'|'out'|'all'), limit (1-500, default 100), offset. Returns { total, count, offset, has_more, transactions: [{id, txn_date, amount, description, category, account, institution}] }.",
    inputSchema: {
      ...dateRange,
      category: z.enum(SPENDING_CATEGORIES as [string, ...string[]]).optional().describe("Filter to one spending category"),
      merchant: z.string().optional().describe("Substring match on merchant name / bank descriptor"),
      min_amount: z.number().min(0).optional().describe("Minimum absolute amount"),
      max_amount: z.number().min(0).optional().describe("Maximum absolute amount"),
      flow: z.enum(["in", "out", "all"]).default("all").describe("Money in, out, or all"),
      limit: z.number().int().min(1).max(500).default(100),
      offset: z.number().int().min(0).default(0),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async (a) => {
    const { total, rows } = queryTransactions({
      from: a.from, to: a.to,
      category: a.category as SpendingCategory | undefined,
      merchant: a.merchant,
      minAmount: a.min_amount, maxAmount: a.max_amount,
      flow: a.flow, limit: a.limit, offset: a.offset,
    });
    return result({
      total,
      count: rows.length,
      offset: a.offset,
      has_more: total > a.offset + rows.length,
      transactions: rows.map((t) => ({
        id: t.id, txn_date: t.txn_date, amount: t.amount,
        description: t.description, category: t.category,
        account: t.account, institution: t.institution,
      })),
    });
  },
);

// ---- spending by category ----
server.registerTool(
  "finance_spending_by_category",
  {
    title: "Spending by Category",
    description:
      "Total inflow and outflow grouped by category over an optional date range (defaults to all history). Sorted by outflow descending. Args: from/to (YYYY-MM-DD). Returns { range, categories: [{category, inflow, outflow, count}], total_outflow, total_inflow, net }.",
    inputSchema: { ...dateRange },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ from, to }) => {
    const cats = categoryTotals({ from, to });
    const total_outflow = cats.reduce((s, c) => s + c.outflow, 0);
    const total_inflow = cats.reduce((s, c) => s + c.inflow, 0);
    return result({
      range: { from: from ?? null, to: to ?? null },
      categories: cats,
      total_outflow: Math.round(total_outflow * 100) / 100,
      total_inflow: Math.round(total_inflow * 100) / 100,
      net: Math.round((total_inflow - total_outflow) * 100) / 100,
    });
  },
);

// ---- subscriptions ----
server.registerTool(
  "finance_list_subscriptions",
  {
    title: "List Subscriptions & Recurring Charges",
    description:
      "Detect recurring charges (subscriptions, memberships, bills) from transaction history using merchant-key normalization and cadence analysis. Flags price hikes vs the prior baseline. Args: none (analyzes all history). Returns { totals: {monthly, annual, count, hikes}, subscriptions: [{label, category, cadence, lastAmount, monthlyCost, occurrences, lastDate, nextDate, daysUntilNext, priceHike?}] }.",
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async () => {
    const subs = detectSubscriptions(allTransactions());
    return result({
      totals: subscriptionTotals(subs),
      subscriptions: subs.map((s) => ({
        label: s.label, category: s.category, cadence: s.cadence,
        lastAmount: s.lastAmount, monthlyCost: s.monthlyCost,
        occurrences: s.occurrences, lastDate: s.lastDate,
        nextDate: s.nextDate, daysUntilNext: s.daysUntilNext,
        priceHike: s.priceHike ?? null,
      })),
    });
  },
);

// ---- cash flow forecast ----
server.registerTool(
  "finance_cash_flow_forecast",
  {
    title: "Cash Flow Forecast",
    description:
      "Project cash flow over the next N days from detected recurring bills (outflows) and recurring income (inflows, cadence-aware). Args: starting_balance (current available cash; default 0), window_days (7-90, default 30). Returns a day-by-day projection with the running balance and a flag for the lowest point. Note: starting_balance isn't in the CSV — pass your real current balance for an accurate low-point.",
    inputSchema: {
      starting_balance: z.number().default(0).describe("Current available cash to project from"),
      window_days: z.number().int().min(7).max(90).default(30),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ starting_balance, window_days }) => {
    const txns = allTransactions();
    const proj = buildCashFlowProjection({
      upcoming: detectRecurringExternal(txns),
      externalTxs: txns,
      startingBalance: starting_balance,
      windowDays: window_days,
    });
    return result(proj as unknown as Record<string, unknown>);
  },
);

// ---- merchant history ----
server.registerTool(
  "finance_merchant_history",
  {
    title: "Merchant History",
    description:
      "Every charge from a given merchant (substring match on name/descriptor), with a spend summary. Useful for 'how much have I paid X' and spotting creep. Args: merchant (required), from/to (optional). Returns { merchant, count, total_spent, total_received, first_date, last_date, average, transactions: [...] }.",
    inputSchema: {
      merchant: z.string().min(1).describe("Merchant name or descriptor substring, e.g. 'amazon'"),
      ...dateRange,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ merchant, from, to }) => {
    const { total, rows } = queryTransactions({ merchant, from, to, limit: 1000 });
    if (rows.length === 0) return result({ merchant, count: 0, hint: "No matching transactions." });
    const spent = rows.filter((r) => r.amount < 0).reduce((s, r) => s + -r.amount, 0);
    const received = rows.filter((r) => r.amount > 0).reduce((s, r) => s + r.amount, 0);
    const dates = rows.map((r) => r.txn_date).sort();
    const outCount = rows.filter((r) => r.amount < 0).length;
    return result({
      merchant,
      count: total,
      total_spent: Math.round(spent * 100) / 100,
      total_received: Math.round(received * 100) / 100,
      first_date: dates[0],
      last_date: dates[dates.length - 1],
      average_charge: outCount ? Math.round((spent / outCount) * 100) / 100 : 0,
      transactions: rows.map((t) => ({
        txn_date: t.txn_date, amount: t.amount, description: t.description, category: t.category,
      })),
    });
  },
);

// ---- debt payoff ----
const DebtSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  balance: z.number().positive().describe("Amount owed today"),
  apr: z.number().min(0).describe("Annual rate percent, e.g. 24.99"),
  minPayment: z.number().min(0).describe("Monthly minimum payment"),
});

server.registerTool(
  "finance_debt_payoff_plan",
  {
    title: "Debt Payoff Plan",
    description:
      "Simulate a debt-payoff plan given a list of debts and a monthly budget. Strategy 'avalanche' (highest APR first) or 'snowball' (smallest balance first), or 'compare' to run both and show interest/time saved. Debts are provided by you (not read from the CSV). Args: debts: [{id, name, balance, apr, minPayment}], monthly_budget, strategy. Returns the plan(s): months to debt-free, total interest, debt-free date, per-debt payoff month.",
    inputSchema: {
      debts: z.array(DebtSchema).min(1).describe("Debts to pay off"),
      monthly_budget: z.number().positive().describe("Total dollars/month available for all debt payments"),
      strategy: z.enum(["avalanche", "snowball", "compare"]).default("compare"),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ debts, monthly_budget, strategy }) => {
    const input = debts as DebtInput[];
    if (strategy === "compare") {
      return result(compareStrategies(input, monthly_budget) as unknown as Record<string, unknown>);
    }
    return result(simulatePayoff(input, monthly_budget, strategy) as unknown as Record<string, unknown>);
  },
);

// ---- SimpleFIN: real-time balances + live transaction sync ----

const DAY = 86400;

/** Persist a SimpleFIN fetch: upsert balances, insert new transactions. */
function persistSimplefin(accounts: StoredAccount[], txns: import("./store/db.js").StoredTxn[]) {
  for (const a of accounts) upsertAccount(a);
  applyRulesToRows(txns); // honor merchant→category rules on incoming data
  const { inserted } = insertTransactions(txns);
  return { accounts: accounts.length, newTransactions: inserted };
}

/** Net worth from cached account balances (credit/loan stored positive owed). */
function netWorthView() {
  const accts = getAccounts();
  const assets = accts.filter((a) => !["credit", "loan"].includes(a.type)).reduce((s, a) => s + a.balance, 0);
  const liabilities = accts.filter((a) => ["credit", "loan"].includes(a.type)).reduce((s, a) => s + a.balance, 0);
  return {
    accounts: accts.map((a) => ({
      name: a.name, institution: a.institution, type: a.type,
      balance: Math.round(a.balance * 100) / 100, currency: a.currency,
      as_of: a.balance_date, last_synced_at: a.last_synced_at,
    })),
    assets: Math.round(assets * 100) / 100,
    liabilities: Math.round(liabilities * 100) / 100,
    net_worth: Math.round((assets - liabilities) * 100) / 100,
  };
}

server.registerTool(
  "finance_link_bank",
  {
    title: "Link Bank (SimpleFIN)",
    description:
      "Connect a bank via SimpleFIN Bridge for real-time balances and ongoing transaction sync. Get a one-time setup token from bridge.simplefin.org (My Account → generate a token) and pass it here. Claims the token into a durable access URL stored locally, then runs an initial 365-day sync. Idempotent transactions (dedupe by provider id). Args: setup_token. Returns account balances + import counts.",
    inputSchema: { setup_token: z.string().min(1).describe("One-time SimpleFIN setup token (base64) from bridge.simplefin.org") },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  async ({ setup_token }) => {
    try {
      const accessUrl = await claimSetupToken(setup_token);
      setAccessUrl(accessUrl);
      const since = Math.floor(Date.now() / 1000) - 365 * DAY;
      const { accounts, txns, warnings } = await fetchSimplefin(accessUrl, since);
      const counts = persistSimplefin(accounts, txns);
      return result({ ok: true, ...counts, warnings, ...netWorthView() });
    } catch (e) {
      return errorResult(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "finance_balances",
  {
    title: "Real-Time Balances",
    description:
      "Live per-account balances and net worth via SimpleFIN (fetched fresh on each call, then cached). Credit-card and loan balances are shown as positive amounts OWED and subtracted from net worth. If the live fetch fails, returns the last cached balances with a note. Requires finance_link_bank first. No args. Returns { accounts: [{name, institution, type, balance, currency, as_of}], assets, liabilities, net_worth, live }.",
    inputSchema: {},
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async () => {
    if (!hasConnection()) {
      return result({ connected: false, hint: "No bank linked yet — run finance_link_bank with a SimpleFIN setup token from bridge.simplefin.org." });
    }
    // start-date = now → balances with minimal transaction payload
    try {
      const since = Math.floor(Date.now() / 1000) - DAY;
      const { accounts, warnings } = await fetchSimplefin(getAccessUrl()!, since);
      for (const a of accounts) upsertAccount(a);
      return result({ live: true, warnings, ...netWorthView() });
    } catch (e) {
      return result({ live: false, error: e instanceof Error ? e.message : String(e), note: "Live fetch failed — showing last cached balances.", ...netWorthView() });
    }
  },
);

server.registerTool(
  "finance_sync",
  {
    title: "Sync Bank (SimpleFIN)",
    description:
      "Pull new transactions and refresh balances from SimpleFIN. By default fetches from the day after the latest transaction already in the store (so it won't re-pull or double-count history from your CSV) — pass days_back to force a wider window (e.g. 365 for a full refresh). Transactions dedupe by provider id. Requires finance_link_bank first. Args: days_back (optional, 1-730). Returns { accounts, newTransactions, store_span }.",
    inputSchema: { days_back: z.number().int().min(1).max(730).optional().describe("Override: fetch this many days back instead of since the last stored transaction") },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  async ({ days_back }) => {
    if (!hasConnection()) {
      return errorResult("No bank linked yet — run finance_link_bank first.");
    }
    try {
      let since: number;
      if (days_back != null) {
        since = Math.floor(Date.now() / 1000) - days_back * DAY;
      } else {
        const span = dataSpan();
        since = span.max
          ? Math.floor(new Date(span.max).getTime() / 1000) + DAY
          : Math.floor(Date.now() / 1000) - 365 * DAY;
      }
      const { accounts, txns, warnings } = await fetchSimplefin(getAccessUrl()!, since);
      const counts = persistSimplefin(accounts, txns);
      const span = dataSpan();
      return result({ ok: true, ...counts, warnings, store_span: { min: span.min, max: span.max, total: span.count } });
    } catch (e) {
      return errorResult(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "finance_disconnect_bank",
  {
    title: "Disconnect Bank",
    description:
      "Forget the SimpleFIN connection (clears the stored access URL). Imported transactions and cached balances are kept. No args.",
    inputSchema: {},
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  async () => {
    setMeta("simplefin_access_url", "");
    return result({ ok: true, disconnected: true });
  },
);

// ---- Category rules (fix "other"-heavy descriptors) ----

server.registerTool(
  "finance_add_category_rule",
  {
    title: "Add Category Rule",
    description:
      "Create a rule that assigns a category to any transaction whose merchant name or bank descriptor contains a given substring — and immediately recategorize all matching transactions (past and future imports/syncs honor it too). Use this to clean up transactions stuck in 'other'. Match is case-insensitive. Args: match (substring, e.g. 'menards'), category. Returns how many transactions were recategorized. Example: {match:'robinhood', category:'transfers'}.",
    inputSchema: {
      match: z.string().min(2).describe("Substring to match on merchant name / descriptor (case-insensitive)"),
      category: z.enum(SPENDING_CATEGORIES as [string, ...string[]]).describe("Category to assign to matches"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async ({ match, category }) => {
    try {
      const r = addCategoryRule(match, category as SpendingCategory);
      return result({ ok: true, rule: { match: r.match, category }, recategorized: r.recategorized });
    } catch (e) {
      return errorResult(e instanceof Error ? e.message : String(e));
    }
  },
);

server.registerTool(
  "finance_list_category_rules",
  {
    title: "List Category Rules",
    description:
      "List all merchant→category rules (most specific first) and re-apply them across the whole store, returning how many transactions changed. Call after editing rules to resync. No args.",
    inputSchema: {},
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async () => {
    const recategorized = recategorizeAll();
    return result({ rules: listCategoryRules(), count: listCategoryRules().length, recategorized });
  },
);

server.registerTool(
  "finance_remove_category_rule",
  {
    title: "Remove Category Rule",
    description:
      "Delete a category rule by its exact match string. Transactions it already recategorized keep their current category (rules don't store the original). Args: match. Returns whether a rule was removed.",
    inputSchema: { match: z.string().min(1).describe("The exact match string of the rule to remove") },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  async ({ match }) => {
    return result({ ok: true, removed: removeCategoryRule(match) });
  },
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("finance-mcp-server running on stdio");
}

main().catch((e) => {
  console.error("Fatal:", e);
  process.exit(1);
});
