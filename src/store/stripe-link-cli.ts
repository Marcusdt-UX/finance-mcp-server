// ============================================
// CLI: link a bank through Stripe Financial Connections
// ============================================
// Usage: set STRIPE_SECRET_KEY and STRIPE_PUBLISHABLE_KEY, then
//   npm run link:stripe
// Opens Stripe's linking page in your browser, waits until you finish,
// then runs the first sync into the local store.

import { startStripeLink, fetchStripe, getLinkStatus, STRIPE_INITIAL_SINCE } from "./stripe.js";
import { upsertAccount, insertTransactions, dataSpan, applyRulesToRows } from "./db.js";

async function firstSync(): Promise<void> {
  const { accounts, txns, warnings } = await fetchStripe(STRIPE_INITIAL_SINCE());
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
  console.log("Stripe may still be fetching older transactions; run a sync again in a few minutes.");
}

try {
  const synced = new Promise<void>((resolve, reject) => {
    startStripeLink(async () => {
      await firstSync().then(resolve, reject);
    })
      .then((link) => {
        console.log(`Stripe ${link.mode} mode. Opening ${link.url}`);
        console.log(`(Open it yourself if no tab appears. The link expires in ${link.expires_in_minutes} minutes.)`);
        const poll = setInterval(() => {
          const s = getLinkStatus();
          if (s && ["cancelled", "error", "expired"].includes(s.state)) {
            clearInterval(poll);
            reject(new Error(`Link ${s.state}${s.message ? `: ${s.message}` : ""}`));
          }
        }, 1000);
      })
      .catch(reject);
  });
  await synced;
  process.exit(0);
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
}
