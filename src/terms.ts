import { createHash } from "node:crypto";
import { stableJson } from "./config.js";
import { toMinor } from "./money.js";
import { normalizeDomain } from "./policy.js";
import type { IntentRecord } from "./types.js";

/**
 * The exact terms an approval covers, in a canonical form: who asked, for what task, whom it pays, how much in whole
 * minor units, in what currency, how often, over which rail, to which payee or on-chain address, or which PayPal tool
 * call with which arguments. Change any of them, even by one cent, and the hash changes.
 */
export function termsOf(rec: IntentRecord): Record<string, unknown> {
  const i = rec.intent;
  return {
    v: 1,
    intent_id: rec.intent_id,
    agent_id: i.agent_id.trim(),
    task_id: i.task_id.trim(),
    line_item_id: i.line_item_id?.trim() || undefined,
    vendor: normalizeDomain(i.vendor_domain),
    // A string, so the hash never depends on how a float prints.
    amount_minor: String(toMinor(i.amount, i.currency)),
    currency: i.currency.toUpperCase(),
    recurring: i.is_recurring,
    rail: rec.rail,
    payee: rec.evidence?.payee ? { field: rec.evidence.payee.field, fingerprint: rec.evidence.payee.fingerprint } : undefined,
    x402: rec.x402
      ? { url: rec.x402.url, network: rec.x402.network, asset: rec.x402.asset.toLowerCase(), pay_to: rec.x402.pay_to.toLowerCase(), amount_atomic: rec.x402.amount_atomic }
      : undefined,
    tool: rec.action ? { name: rec.action.tool, args_hash: rec.action.args_hash } : undefined,
  };
}

/**
 * SHA-256 of the canonical terms, as 64 hex characters: the approval_sha256 an approval binds to. The domain prefix
 * keeps it from ever colliding with another hash of the same JSON.
 */
export function termsHash(rec: IntentRecord): string {
  return createHash("sha256").update(`pursestring-terms-v1\n${stableJson(termsOf(rec))}`).digest("hex");
}
