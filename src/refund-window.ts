import type { Policy } from "./config.js";
import { toMajor, toMinor } from "./money.js";
import type { IntentRecord } from "./types.js";

/** PayPal MCP tools that refund money. Their auto-approved total is capped by paypal_tools.refunds.auto_approve_window. */
export const REFUND_TOOLS = new Set(["create_refund"]);

/**
 * What has been refunded without a human inside the rolling window, across every agent: refunds the policy
 * auto-approved that ran, are running, or are approved and about to run. Counted across agents on purpose, so an agent
 * that claims a new agent_id gets no new allowance. `excludeId` leaves out the intent being ruled on (it is re-checked
 * right before it runs, when it is already in the store). Run inside the store lock, like the budget check.
 */
export function autoRefundedInWindow(policy: Policy, intents: Record<string, IntentRecord>, now: Date, excludeId?: string): number {
  const w = policy.paypal_tools.refunds.auto_approve_window;
  const cur = policy.currency;
  const since = now.getTime() - w.minutes * 60_000;
  let sum = 0;
  for (const r of Object.values(intents)) {
    if (r.intent_id === excludeId || !r.action || !REFUND_TOOLS.has(r.action.tool)) continue;
    if (r.approved_by !== "policy:auto_approve") continue;
    if (r.status !== "approved" && r.status !== "executing" && r.status !== "executed") continue;
    if (r.action.is_error) continue;
    if (new Date(r.created_at).getTime() <= since) continue;
    sum += toMinor(r.intent.amount, cur);
  }
  return toMajor(sum, cur);
}
