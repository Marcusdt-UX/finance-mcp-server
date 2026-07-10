// ============================================
// Rocket Money CSV importer
// ============================================
// Maps a Rocket Money transaction export into StoredTxn rows. Tolerant
// of header casing/variants; IDs are deterministic (hash of the row's
// stable fields) so re-importing an updated export dedupes instead of
// duplicating.

import { parse } from "csv-parse/sync";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { merchantKey } from "../core/planner.js";
import type { SpendingCategory } from "../core/types.js";
import type { StoredTxn } from "./db.js";

export interface ImportResult {
  parsed: number;
  rows: StoredTxn[];
  warnings: string[];
  span: { min: string; max: string };
}

// Rocket Money categories → our SpendingCategory. Keyword-matched
// (lowercased substring) so sub-categories fold into the right bucket.
const CATEGORY_RULES: { match: string[]; category: SpendingCategory }[] = [
  { match: ["paycheck", "income", "interest", "dividend", "deposit", "refund", "reimburse"], category: "income" },
  { match: ["rent", "mortgage", "home improvement", "housing", "hoa"], category: "housing" },
  { match: ["utilit", "internet", "phone", "electric", "gas & electric", "water", "cable"], category: "utilities" },
  { match: ["grocer", "supermarket"], category: "groceries" },
  { match: ["restaurant", "dining", "coffee", "fast food", "bars", "food & drink"], category: "dining" },
  { match: ["gas", "fuel", "auto", "car", "transit", "rideshare", "uber", "lyft", "parking", "transport"], category: "transport" },
  { match: ["entertain", "movie", "music", "games", "hobbies"], category: "entertainment" },
  { match: ["subscription", "streaming", "software"], category: "subscriptions" },
  { match: ["health", "medical", "pharmacy", "doctor", "dental", "fitness", "gym"], category: "health" },
  { match: ["shopping", "clothing", "amazon", "electronics", "merchandise", "general merchandise"], category: "shopping" },
  { match: ["transfer", "credit card payment", "venmo", "cash", "withdrawal", "payment"], category: "transfers" },
];

const INCOME_HINTS = ["paycheck", "income", "interest", "dividend", "deposit", "refund", "reimburse"];

function mapCategory(rmCategory: string): SpendingCategory {
  const c = (rmCategory || "").toLowerCase().trim();
  if (!c) return "other";
  for (const rule of CATEGORY_RULES) {
    if (rule.match.some((k) => c.includes(k))) return rule.category;
  }
  return "other";
}

/** Normalize a header key: lowercase, strip non-alphanumerics. */
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Pick the first present column from a list of candidate header names. */
function pick(row: Record<string, string>, candidates: string[]): string {
  const keys = Object.keys(row);
  for (const cand of candidates) {
    const want = norm(cand);
    const hit = keys.find((k) => norm(k) === want);
    if (hit && row[hit] != null && row[hit] !== "") return row[hit];
  }
  return "";
}

/** YYYY-MM-DD from common RM date formats (ISO or M/D/YYYY). */
function normalizeDate(raw: string): string {
  const s = (raw || "").trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
  if (m) {
    const [, mm, dd, yy] = m;
    const year = yy.length === 2 ? `20${yy}` : yy;
    return `${year}-${mm.padStart(2, "0")}-${dd.padStart(2, "0")}`;
  }
  const d = new Date(s);
  return isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
}

function stableId(parts: (string | number)[]): string {
  return createHash("sha1").update(parts.join("|")).digest("hex").slice(0, 20);
}

/** Parse a Rocket Money CSV string into StoredTxn rows. */
export function parseRocketMoneyCsv(csv: string): ImportResult {
  const records = parse(csv, {
    columns: true,
    skip_empty_lines: true,
    trim: true,
    relax_column_count: true,
    bom: true,
  }) as Record<string, string>[];

  const warnings: string[] = [];
  const now = new Date().toISOString();

  // First pass: detect whether the file uses signed amounts at all.
  const rawAmounts = records.map((r) =>
    parseFloat(pick(r, ["Amount", "amount"]).replace(/[$,]/g, "")),
  );
  const hasNegatives = rawAmounts.some((a) => a < 0);
  if (!hasNegatives && records.length > 0) {
    warnings.push(
      "No negative amounts found — treating the file as unsigned and inferring outflow/inflow from category (income-like categories = inflow, everything else = outflow). Verify a few rows.",
    );
  }

  const rows: StoredTxn[] = [];
  let skippedNoDate = 0;
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    const txn_date = normalizeDate(pick(r, ["Date", "date", "Original Date"]));
    if (!txn_date) {
      skippedNoDate++;
      continue;
    }
    const rmCategory = pick(r, ["Category", "category"]);
    const category = mapCategory(rmCategory);

    // Prefer the friendly Name; fall back to Description for the raw descriptor
    const name = pick(r, ["Name", "Custom Name", "Merchant"]);
    const rawDescription =
      pick(r, ["Description", "Original Description", "description"]) || name;
    const description = name || rawDescription;

    let amount = rawAmounts[i];
    if (isNaN(amount)) continue;
    if (!hasNegatives) {
      // Unsigned file: income-ish categories are inflow, rest outflow
      const isInflow = INCOME_HINTS.some((k) =>
        rmCategory.toLowerCase().includes(k),
      );
      amount = isInflow ? Math.abs(amount) : -Math.abs(amount);
    }

    const account = pick(r, ["Account Name", "Account", "accountname"]);
    const institution = pick(r, ["Institution Name", "Institution"]);
    const mkey = merchantKey(rawDescription || description || "unknown");

    rows.push({
      id: stableId([txn_date, amount.toFixed(2), rawDescription, account]),
      account_id: account,
      user_id: "local",
      amount,
      description: description || "(no description)",
      raw_description: rawDescription || description || "",
      merchant_key: mkey,
      category,
      is_recurring: false,
      txn_date,
      account,
      institution,
      created_at: now,
    });
  }

  if (skippedNoDate > 0) {
    warnings.push(`Skipped ${skippedNoDate} row(s) with an unparseable date.`);
  }
  const dates = rows.map((r) => r.txn_date).sort();
  return {
    parsed: records.length,
    rows,
    warnings,
    span: { min: dates[0] ?? "", max: dates[dates.length - 1] ?? "" },
  };
}

export function parseRocketMoneyFile(path: string): ImportResult {
  return parseRocketMoneyCsv(readFileSync(path, "utf8"));
}
