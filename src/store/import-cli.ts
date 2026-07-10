// ============================================
// CLI: import a Rocket Money CSV into the local store
// ============================================
// Usage: npm run import -- "C:/path/to/rocket-money-export.csv"

import { parseRocketMoneyFile } from "./import-rocketmoney.js";
import { insertTransactions, setMeta, dataSpan, applyRulesToRows } from "./db.js";

const path = process.argv[2];
if (!path) {
  console.error('Usage: npm run import -- "path/to/rocketmoney.csv"');
  process.exit(1);
}

const result = parseRocketMoneyFile(path);
applyRulesToRows(result.rows);
const { inserted, skipped } = insertTransactions(result.rows);
setMeta("last_import_at", new Date().toISOString());
setMeta("last_import_file", path);

console.log(`Parsed ${result.parsed} CSV rows → ${result.rows.length} transactions`);
console.log(`Inserted ${inserted} new, skipped ${skipped} duplicates`);
console.log(`CSV span: ${result.span.min} → ${result.span.max}`);
for (const w of result.warnings) console.log(`  ⚠️  ${w}`);
const span = dataSpan();
console.log(`Store now holds ${span.count} transactions (${span.min} → ${span.max})`);
