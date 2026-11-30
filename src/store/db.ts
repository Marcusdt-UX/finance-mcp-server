// ============================================
// Local SQLite store
// ============================================
// A single-file database of transactions (and a little metadata). Real
// financial history never leaves the machine. Rows hydrate into the
// core's ExternalTransaction shape so the ported planner logic runs
// unchanged.

import Database from "better-sqlite3";
import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { ExternalTransaction, SpendingCategory } from "../core/types.js";

/** A stored transaction: the ExternalTransaction fields plus RM extras. */
export interface StoredTxn extends ExternalTransaction {
  account: string; // account name (e.g. "Freedom Unlimited")
  institution: string; // institution (e.g. "Chase")
  raw_description: string; // original bank descriptor, pre-normalization
  merchant_key: string; // normalized merchant grouping key
}

export interface DateRange {
  from?: string; // YYYY-MM-DD inclusive
  to?: string; // YYYY-MM-DD inclusive
}

/** Filesystem path of a URL relative to this file (handles Windows drive letters). */
const pathFromHere = (rel: string) =>
  decodeURIComponent(new URL(rel, import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, "$1");

/**
 * Resolve FINANCE_DB_PATH. Claude Desktop can pass an extension setting's
 * default through unexpanded (a literal "${__dirname}/data/finance.db"), which
 * would otherwise resolve against the process cwd (e.g. C:\Windows\system32).
 * Expand ${__dirname} to the extension root ourselves, and treat any other
 * leftover "${…}" or a blank value as unset.
 */
export function resolveDbPath(raw: string | undefined): string {
  const fallback = pathFromHere("../../data/finance.db");
  const v = raw?.trim();
  if (!v) return fallback;
  const expanded = v.replace(/\$\{__dirname\}/g, pathFromHere("../.."));
  return expanded.includes("${") ? fallback : expanded;
}

const DEFAULT_DB_PATH = resolveDbPath(process.env.FINANCE_DB_PATH);

let _db: Database.Database | null = null;

export function getDb(dbPath: string = DEFAULT_DB_PATH): Database.Database {
  if (_db) return _db;
  const dir = dirname(dbPath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY,
      txn_date TEXT NOT NULL,          -- YYYY-MM-DD
      amount REAL NOT NULL,            -- + inflow, - outflow
      description TEXT NOT NULL,       -- cleaned display name
      raw_description TEXT NOT NULL,   -- original bank descriptor
      merchant_key TEXT NOT NULL,      -- normalized grouping key
      category TEXT NOT NULL,
      account TEXT NOT NULL DEFAULT '',
      institution TEXT NOT NULL DEFAULT '',
      is_recurring INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_txn_date ON transactions(txn_date);
    CREATE INDEX IF NOT EXISTS idx_txn_category ON transactions(category);
    CREATE INDEX IF NOT EXISTS idx_txn_merchant ON transactions(merchant_key);
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS category_rules (
      match TEXT PRIMARY KEY,          -- lowercased substring matched on desc/raw/merchant
      category TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS accounts (
      external_id TEXT PRIMARY KEY,     -- provider account id (e.g. SimpleFIN)
      name TEXT NOT NULL,
      institution TEXT NOT NULL DEFAULT '',
      type TEXT NOT NULL DEFAULT 'checking',  -- checking|savings|credit|loan|investment
      balance REAL NOT NULL DEFAULT 0,  -- credit/loan stored as positive amount OWED
      currency TEXT NOT NULL DEFAULT 'USD',
      balance_date TEXT,                -- YYYY-MM-DD of the balance
      last_synced_at TEXT NOT NULL
    );
  `);
  _db = db;
  return db;
}

function rowToTxn(r: any): StoredTxn {
  return {
    id: r.id,
    account_id: r.account,
    user_id: "local",
    amount: r.amount,
    description: r.description,
    raw_description: r.raw_description,
    merchant_key: r.merchant_key,
    category: r.category as SpendingCategory,
    is_recurring: !!r.is_recurring,
    txn_date: r.txn_date,
    account: r.account,
    institution: r.institution,
    created_at: r.created_at,
  };
}

/**
 * Identity of a real-world transaction, independent of which source
 * reported it. CSV rows and SimpleFIN rows describe the same events but
 * carry different ids (content hash vs `sf:ACT-…`), so id alone can't
 * dedupe across sources.
 */
export function contentKey(t: {
  txn_date: string;
  amount: number;
  raw_description: string;
}): string {
  return `${t.txn_date}|${t.amount.toFixed(2)}|${(t.raw_description || "").trim().toLowerCase()}`;
}

/**
 * Insert transactions, reconciling against what's already stored.
 *
 * Multiset semantics: for each distinct real-world transaction, the store
 * should end up holding max(existing, incoming) rows — never the sum. That
 * dedupes the same event arriving from both the CSV and SimpleFIN, while
 * still preserving genuinely repeated charges (two identical same-day
 * purchases in one source stay two rows).
 */
export function insertTransactions(rows: StoredTxn[]): {
  inserted: number;
  skipped: number;
} {
  const db = getDb();
  const countStmt = db.prepare(
    `SELECT COUNT(*) n FROM transactions
     WHERE txn_date = ? AND ROUND(amount, 2) = ? AND LOWER(TRIM(raw_description)) = ?`,
  );

  // Group the incoming batch by real-world identity
  const batches = new Map<string, StoredTxn[]>();
  for (const t of rows) {
    const k = contentKey(t);
    const list = batches.get(k) ?? [];
    list.push(t);
    batches.set(k, list);
  }

  // Keep only the shortfall per group: incoming beyond what's already stored
  const toInsert: StoredTxn[] = [];
  for (const [, group] of batches) {
    const sample = group[0];
    const existing = (
      countStmt.get(
        sample.txn_date,
        Number(sample.amount.toFixed(2)),
        (sample.raw_description || "").trim().toLowerCase(),
      ) as { n: number }
    ).n;
    if (group.length > existing) toInsert.push(...group.slice(existing));
  }

  const stmt = db.prepare(`
    INSERT OR IGNORE INTO transactions
      (id, txn_date, amount, description, raw_description, merchant_key,
       category, account, institution, is_recurring, created_at)
    VALUES
      (@id, @txn_date, @amount, @description, @raw_description, @merchant_key,
       @category, @account, @institution, @is_recurring, @created_at)
  `);
  let inserted = 0;
  const tx = db.transaction((items: StoredTxn[]) => {
    for (const t of items) {
      const info = stmt.run({
        id: t.id,
        txn_date: t.txn_date,
        amount: t.amount,
        description: t.description,
        raw_description: t.raw_description,
        merchant_key: t.merchant_key,
        category: t.category,
        account: t.account,
        institution: t.institution,
        is_recurring: t.is_recurring ? 1 : 0,
        created_at: t.created_at,
      });
      inserted += info.changes;
    }
  });
  tx(toInsert);
  return { inserted, skipped: rows.length - inserted };
}

/**
 * One-time repair: remove rows duplicated because the CSV import and the
 * SimpleFIN sync both recorded the same events under different id schemes.
 *
 * For each real-world transaction the true count is max(csv_rows, sf_rows)
 * — each source independently observed the real events, so the larger of
 * the two is the honest number. Excess rows are dropped, preferring to keep
 * the SimpleFIN row (its provider id keeps future syncs idempotent).
 */
export function dedupeAcrossSources(): { removed: number; groups: number } {
  const db = getDb();
  const groups = db
    .prepare(
      `SELECT txn_date, ROUND(amount,2) amt, LOWER(TRIM(raw_description)) rd, COUNT(*) n
       FROM transactions
       GROUP BY txn_date, amt, rd
       HAVING n > 1`,
    )
    .all() as { txn_date: string; amt: number; rd: string; n: number }[];

  let removed = 0;
  let touched = 0;
  const tx = db.transaction(() => {
    for (const g of groups) {
      const rows = db
        .prepare(
          `SELECT id FROM transactions
           WHERE txn_date = ? AND ROUND(amount,2) = ? AND LOWER(TRIM(raw_description)) = ?
           ORDER BY (CASE WHEN id LIKE 'sf:%' THEN 0 ELSE 1 END), rowid`,
        )
        .all(g.txn_date, g.amt, g.rd) as { id: string }[];
      const sf = rows.filter((r) => r.id.startsWith("sf:")).length;
      const csv = rows.length - sf;
      const keep = Math.max(sf, csv, 1); // honest count = larger source's view
      if (rows.length <= keep) continue;
      // rows are ordered sf-first, so slicing past `keep` drops CSV copies
      const del = db.prepare("DELETE FROM transactions WHERE id = ?");
      for (const r of rows.slice(keep)) {
        del.run(r.id);
        removed += 1;
      }
      touched += 1;
    }
  });
  tx();
  return { removed, groups: touched };
}

export interface TxnQuery extends DateRange {
  category?: SpendingCategory;
  merchant?: string; // substring match on description/raw/merchant_key
  minAmount?: number; // by absolute value
  maxAmount?: number;
  flow?: "in" | "out" | "all";
  limit?: number;
  offset?: number;
}

export function queryTransactions(q: TxnQuery = {}): {
  total: number;
  rows: StoredTxn[];
} {
  const db = getDb();
  const where: string[] = [];
  const params: Record<string, unknown> = {};
  if (q.from) {
    where.push("txn_date >= @from");
    params.from = q.from;
  }
  if (q.to) {
    where.push("txn_date <= @to");
    params.to = q.to;
  }
  if (q.category) {
    where.push("category = @category");
    params.category = q.category;
  }
  if (q.merchant) {
    where.push(
      "(LOWER(description) LIKE @m OR LOWER(raw_description) LIKE @m OR merchant_key LIKE @m)",
    );
    params.m = `%${q.merchant.toLowerCase()}%`;
  }
  if (q.minAmount != null) {
    where.push("ABS(amount) >= @minAmount");
    params.minAmount = q.minAmount;
  }
  if (q.maxAmount != null) {
    where.push("ABS(amount) <= @maxAmount");
    params.maxAmount = q.maxAmount;
  }
  if (q.flow === "in") where.push("amount > 0");
  if (q.flow === "out") where.push("amount < 0");

  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const total = (
    db
      .prepare(`SELECT COUNT(*) AS n FROM transactions ${whereSql}`)
      .get(params) as { n: number }
  ).n;

  const limit = Math.min(q.limit ?? 100, 1000);
  const offset = q.offset ?? 0;
  const rows = db
    .prepare(
      `SELECT * FROM transactions ${whereSql} ORDER BY txn_date DESC, rowid DESC LIMIT @limit OFFSET @offset`,
    )
    .all({ ...params, limit, offset }) as any[];
  return { total, rows: rows.map(rowToTxn) };
}

/** All transactions in range as core ExternalTransaction[] (for analytics). */
export function allTransactions(range: DateRange = {}): StoredTxn[] {
  return queryTransactions({ ...range, limit: 1000000 }).rows;
}

export function categoryTotals(
  range: DateRange = {},
): { category: string; inflow: number; outflow: number; count: number }[] {
  const db = getDb();
  const where: string[] = [];
  const params: Record<string, unknown> = {};
  if (range.from) {
    where.push("txn_date >= @from");
    params.from = range.from;
  }
  if (range.to) {
    where.push("txn_date <= @to");
    params.to = range.to;
  }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  return db
    .prepare(
      `SELECT category,
              SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END) AS inflow,
              SUM(CASE WHEN amount < 0 THEN -amount ELSE 0 END) AS outflow,
              COUNT(*) AS count
       FROM transactions ${whereSql}
       GROUP BY category
       ORDER BY outflow DESC`,
    )
    .all(params) as any[];
}

export function dataSpan(): { min: string; max: string; count: number } {
  const db = getDb();
  const r = db
    .prepare(
      "SELECT MIN(txn_date) AS min, MAX(txn_date) AS max, COUNT(*) AS count FROM transactions",
    )
    .get() as any;
  return { min: r.min ?? "", max: r.max ?? "", count: r.count ?? 0 };
}

export function setMeta(key: string, value: string): void {
  getDb()
    .prepare(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .run(key, value);
}

export function getMeta(key: string): string | null {
  const r = getDb().prepare("SELECT value FROM meta WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return r?.value ?? null;
}

// ---- Accounts (balances) ----

export interface StoredAccount {
  external_id: string;
  name: string;
  institution: string;
  type: string;
  balance: number;
  currency: string;
  balance_date: string | null;
  last_synced_at: string;
}

export function upsertAccount(a: StoredAccount): void {
  getDb()
    .prepare(
      `INSERT INTO accounts
        (external_id, name, institution, type, balance, currency, balance_date, last_synced_at)
       VALUES (@external_id, @name, @institution, @type, @balance, @currency, @balance_date, @last_synced_at)
       ON CONFLICT(external_id) DO UPDATE SET
         name=excluded.name, institution=excluded.institution, type=excluded.type,
         balance=excluded.balance, currency=excluded.currency,
         balance_date=excluded.balance_date, last_synced_at=excluded.last_synced_at`,
    )
    .run(a);
}

export function getAccounts(): StoredAccount[] {
  return getDb()
    .prepare("SELECT * FROM accounts ORDER BY institution, name")
    .all() as StoredAccount[];
}

// ---- Category rules (merchant → category overrides) ----

export interface CategoryRule {
  match: string; // lowercased substring
  category: SpendingCategory;
  created_at: string;
}

export function listCategoryRules(): CategoryRule[] {
  // Longer matches first so more specific rules win when several apply.
  return getDb()
    .prepare("SELECT * FROM category_rules ORDER BY LENGTH(match) DESC, match")
    .all() as CategoryRule[];
}

/** Add/replace a rule and immediately recategorize matching transactions. */
export function addCategoryRule(
  matchRaw: string,
  category: SpendingCategory,
): { match: string; recategorized: number } {
  const match = matchRaw.trim().toLowerCase();
  if (!match) throw new Error("Rule match text is empty");
  const db = getDb();
  db.prepare(
    `INSERT INTO category_rules (match, category, created_at)
     VALUES (?, ?, ?)
     ON CONFLICT(match) DO UPDATE SET category = excluded.category`,
  ).run(match, category, new Date().toISOString());
  const like = `%${match}%`;
  const info = db
    .prepare(
      `UPDATE transactions SET category = @category
       WHERE lower(description) LIKE @like
          OR lower(raw_description) LIKE @like
          OR merchant_key LIKE @like`,
    )
    .run({ category, like });
  return { match, recategorized: info.changes };
}

export function removeCategoryRule(matchRaw: string): boolean {
  const info = getDb()
    .prepare("DELETE FROM category_rules WHERE match = ?")
    .run(matchRaw.trim().toLowerCase());
  return info.changes > 0;
}

/** Override a row's category if any rule matches (used at import/sync time). */
export function applyRulesToRows(rows: StoredTxn[]): number {
  const rules = listCategoryRules();
  if (rules.length === 0) return 0;
  let changed = 0;
  for (const row of rows) {
    const hay = `${row.description} ${row.raw_description} ${row.merchant_key}`.toLowerCase();
    const hit = rules.find((r) => hay.includes(r.match));
    if (hit && row.category !== hit.category) {
      row.category = hit.category;
      changed += 1;
    }
  }
  return changed;
}

/** Re-apply every rule across the whole store (after editing rules). */
export function recategorizeAll(): number {
  const db = getDb();
  const rules = listCategoryRules();
  let total = 0;
  const tx = db.transaction(() => {
    for (const r of rules) {
      const like = `%${r.match}%`;
      const info = db
        .prepare(
          `UPDATE transactions SET category = @category
           WHERE (lower(description) LIKE @like OR lower(raw_description) LIKE @like OR merchant_key LIKE @like)
             AND category != @category`,
        )
        .run({ category: r.category, like });
      total += info.changes;
    }
  });
  tx();
  return total;
}
