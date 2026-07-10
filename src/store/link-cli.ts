// ============================================
// CLI: link a SimpleFIN bank connection
// ============================================
// Usage: npm run link -- "<simplefin-setup-token>"
// Get a one-time setup token from bridge.simplefin.org (My Account).
// The token is claimed into a durable access URL stored locally in the
// finance.db meta table — it never leaves your machine.

import { claimSetupToken, fetchSimplefin, setAccessUrl } from "./simplefin.js";
import { upsertAccount, insertTransactions, dataSpan, applyRulesToRows } from "./db.js";

const token = process.argv[2];
if (!token) {
  console.error('Usage: npm run link -- "<simplefin-setup-token>"');
  process.exit(1);
}

const accessUrl = await claimSetupToken(token);
setAccessUrl(accessUrl);
console.log("Linked ✓ — access URL stored locally.");

const since = Math.floor(Date.now() / 1000) - 365 * 86400;
const { accounts, txns, warnings } = await fetchSimplefin(accessUrl, since);
for (const a of accounts) upsertAccount(a);
applyRulesToRows(txns);
const { inserted } = insertTransactions(txns);

console.log(`\nAccounts (${accounts.length}):`);
for (const a of accounts)
  console.log(`  ${a.institution} · ${a.name} [${a.type}]  $${a.balance.toFixed(2)} ${a.currency}`);
console.log(`\nInitial sync: ${inserted} new transactions added.`);
for (const w of warnings) console.log(`  ⚠️  ${w}`);
const span = dataSpan();
console.log(`Store now holds ${span.count} transactions (${span.min} → ${span.max}).`);
