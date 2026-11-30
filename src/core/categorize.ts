// ============================================
// Descriptor → category inference
// ============================================
// Keyword match on a bank descriptor. Shared by every bank data source
// (SimpleFIN, Stripe Financial Connections) so categories stay consistent
// regardless of where a transaction came from. Merchant→category rules in
// the store run after this and override it.

import type { SpendingCategory } from "./types.js";

// ---- Category inference (descriptor keyword match → our enum) ----
const CATEGORY_RULES: { category: SpendingCategory; keywords: string[] }[] = [
  { category: "income", keywords: ["payroll", "direct dep", "salary", "paycheck", "interest paid", "refund", "irs treas", "tax ref"] },
  { category: "housing", keywords: ["rent", "mortgage", "hoa "] },
  { category: "utilities", keywords: ["electric", "water bill", "utility", "comcast", "xfinity", "internet", "verizon", "t-mobile", "at&t", "spectrum"] },
  { category: "groceries", keywords: ["kroger", "whole foods", "trader joe", "aldi", "safeway", "publix", "wegmans", "grocery", "heb ", "food lion", "meijer", "sam's club", "samsclub"] },
  { category: "dining", keywords: ["restaurant", "mcdonald", "chipotle", "starbucks", "coffee", "doordash", "uber eats", "grubhub", "chick-fil-a", "taco", "pizza", "cafe", "bakery", "wendy", "burger"] },
  { category: "transport", keywords: ["uber", "lyft", "shell", "chevron", "exxon", "marathon", "bp ", "gas station", "parking", "transit", "toll", "delta air", "united air", "american air", "southwest"] },
  { category: "subscriptions", keywords: ["netflix", "spotify", "hulu", "disney", "apple.com", "youtube", "prime video", "hbo", "paramount", "peacock", "audible", "patreon", "openai", "anthropic", "chatgpt", "elevenlabs", "google one", "proton", "kindle"] },
  { category: "entertainment", keywords: ["cinema", "theatre", "theater", "amc ", "gqt", "steam", "playstation", "xbox", "nintendo", "ticketmaster", "eventbrite"] },
  { category: "health", keywords: ["pharmacy", "cvs", "walgreens", "gym", "fitness", "medical", "dental", "clinic", "doctor", "gifthealth"] },
  { category: "shopping", keywords: ["amazon", "target", "walmart", "costco", "best buy", "ebay", "etsy", "ikea", "home depot", "lowe's", "nike", "shein", "temu", "shutterfly"] },
  { category: "transfers", keywords: ["transfer", "zelle", "venmo", "cash app", "paypal", "wire ", "ach ", "withdrawal", "atm ", "credit card payment", "payment thank you", "autopay"] },
];

export function categorize(description: string, amount: number): SpendingCategory {
  const desc = description.toLowerCase();
  for (const rule of CATEGORY_RULES) {
    if (rule.keywords.some((k) => desc.includes(k))) return rule.category;
  }
  return amount > 0 ? "income" : "other";
}

