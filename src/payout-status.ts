/**
 * What a payout rail's status means for "the vendor says they never got paid". Three states:
 * - in_flight: the money may still arrive. Never pay again.
 * - paid: the rail says it arrived. Never pay again; a person should take it up with the vendor.
 * - failed: the rail says it won't arrive. A replacement may be safe, depending on why it failed.
 * Any status not listed counts as in_flight, so a status a rail adds later can never trigger a second payment.
 */
export type PayoutState = "in_flight" | "paid" | "failed";

const STATES: Record<string, { paid: string[]; failed: string[] }> = {
  // Transfer statuses; FAILED and CANCELLED are the terminal failures. A transfer can go PAID then CANCELLED on a late
  // bank return, which reads as failed here and, without a safe failure code, goes to a person.
  airwallex_payouts: { paid: ["PAID"], failed: ["FAILED", "CANCELLED"] },
  // Payout item transaction_status (the batch status when there is no item). UNCLAIMED is still in flight: the money
  // waits for the receiver.
  paypal: { paid: ["SUCCESS"], failed: ["FAILED", "RETURNED", "BLOCKED", "REFUNDED", "REVERSED", "DENIED", "CANCELED"] },
  // Our own reading of a Stripe transfer (see stripe-connect.ts): a reversed transfer came back.
  stripe_connect: { paid: ["transferred", "partially_reversed"], failed: ["reversed"] },
  razorpayx: { paid: ["processed"], failed: ["rejected", "cancelled", "reversed", "failed"] },
  modern_treasury: { paid: ["completed"], failed: ["cancelled", "denied", "failed", "returned", "reversed"] },
};

export function payoutState(rail: string, status: string): PayoutState {
  const s = STATES[rail];
  if (!s) return "in_flight";
  if (s.failed.includes(status)) return "failed";
  if (s.paid.includes(status)) return "paid";
  return "in_flight";
}
