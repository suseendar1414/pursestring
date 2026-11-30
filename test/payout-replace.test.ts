import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Rails } from "../src/adapters/index.js";
import type { CardAdapter, PayoutRequest } from "../src/adapters/types.js";
import { parsePolicy, type Config } from "../src/config.js";
import { Governance, GovernanceError } from "../src/governance.js";
import { payoutState } from "../src/payout-status.js";
import { Store } from "../src/store.js";
import type { IntentRecord } from "../src/types.js";
import { intent } from "./helpers.js";

const BEN = "11111111-2222-3333-4444-555555555555";

/** An Airwallex-like payout rail whose transfer status the test sets. Dedupes on request ID like Airwallex does. */
const PAYEE_FIELD: Record<string, string> = {
  airwallex_payouts: "airwallex_beneficiary",
  paypal: "receiver",
  stripe_connect: "stripe_account",
  razorpayx: "razorpayx_fund_account",
  modern_treasury: "modern_treasury_account",
};

const PAYEE_VALUE: Record<string, string> = { paypal: "vendor@acme.example", stripe_connect: "acct_1Acme", razorpayx: "fa_acme1" };

function rig(policyExtra: Record<string, unknown> = {}, railName = "airwallex_payouts") {
  const dir = mkdtempSync(join(tmpdir(), "pursestring-replace-"));
  const config: Config = {
    policy: parsePolicy({
      adapter: { type: railName },
      vendors: { allowlist: ["acme.example"] },
      payees: [{ vendor: "acme.example", [PAYEE_FIELD[railName]]: PAYEE_VALUE[railName] ?? BEN }],
      ...policyExtra,
    }),
    policyPath: null,
    homeDir: dir,
    env: {},
  };
  const sent: PayoutRequest[] = [];
  const byRequest = new Map<string, string>();
  const status = new Map<string, { status: string; failure_code?: string }>();
  let crashNext = false;
  const rail: CardAdapter = {
    name: railName,
    kind: "payout",
    payeeField: PAYEE_FIELD[railName] as CardAdapter["payeeField"],
    issueCard: async () => assert.fail("no cards"),
    getCard: async () => assert.fail("no cards"),
    sendPayout: async (req) => {
      sent.push(req);
      let id = byRequest.get(req.intent_id);
      if (!id) {
        id = `tr_${byRequest.size + 1}`;
        byRequest.set(req.intent_id, id);
        status.set(id, { status: "PROCESSING" });
      }
      if (crashNext) {
        crashNext = false;
        throw new Error("socket hang up");
      }
      return { payment_id: id, status: status.get(id)!.status };
    },
    getPayout: async (id) => ({ payment_id: id, ...status.get(id)! }),
  };
  const pinged: { rec: IntentRecord; why: string }[] = [];
  const gov = new Governance(config, new Store(dir), new Rails(config, { [railName]: rail }), {
    approvalRequested: async () => {},
    payoutNeedsReview: async (rec, why) => void pinged.push({ rec, why }),
  });
  return { gov, sent, status, pinged, crash: () => (crashNext = true), store: (gov as unknown as { store: Store }).store };
}

async function paid(r: ReturnType<typeof rig>) {
  const { record } = await r.gov.submitIntent(intent({ vendor_domain: "acme.example", amount: 15 }));
  const { payment } = await r.gov.sendPayment(record.intent_id);
  return { id: record.intent_id, payment };
}

test("payout states: unknown statuses count as in flight, never as failed", () => {
  assert.equal(payoutState("airwallex_payouts", "PAID"), "paid");
  assert.equal(payoutState("airwallex_payouts", "CANCELLED"), "failed");
  assert.equal(payoutState("airwallex_payouts", "SOMETHING_NEW"), "in_flight");
  assert.equal(payoutState("paypal", "UNCLAIMED"), "in_flight");
  assert.equal(payoutState("modern_treasury", "returned"), "failed");
  assert.equal(payoutState("unknown_rail", "failed"), "in_flight");
});

test("check_payout reads the rail, and a payment in flight or paid is never replaced", async () => {
  const r = rig();
  const { id, payment } = await paid(r);
  const c = await r.gov.checkPayout(id);
  assert.equal(c.state, "in_flight");
  assert.equal(c.replaceable, false);
  await assert.rejects(r.gov.replacePayout(id, { reason: "vendor says not received", by: "agent:x" }), (e: GovernanceError) => e.code === "in_flight");
  r.status.set(payment.payment_id, { status: "PAID" });
  await assert.rejects(r.gov.replacePayout(id, { reason: "vendor insists", by: "agent:x" }), (e: GovernanceError) => e.code === "already_paid");
  // A person can't override these either.
  await assert.rejects(r.gov.replacePayout(id, { reason: "x", by: "maya", override: true }), (e: GovernanceError) => e.code === "already_paid");
  assert.equal(r.sent.length, 1);
});

test("a safe failure gets exactly one replacement, under a new deterministic request ID", async () => {
  const r = rig();
  const { id, payment } = await paid(r);
  r.status.set(payment.payment_id, { status: "FAILED", failure_code: "CHANNEL_TIMEOUT" });
  const c = await r.gov.checkPayout(id);
  assert.deepEqual([c.state, c.failure_code, c.replaceable], ["failed", "CHANNEL_TIMEOUT", true]);
  const out = await r.gov.replacePayout(id, { reason: "vendor says not received", by: "agent:invoice-bot" });
  assert.equal(r.sent.at(-1)!.intent_id, `${id}-r1`);
  assert.equal(out.payment.replaces, payment.payment_id);
  assert.equal(out.record.replacement!.failed_payment.payment_id, payment.payment_id);
  // The replacement fails too: no second one.
  r.status.set(out.payment.payment_id, { status: "FAILED", failure_code: "CHANNEL_TIMEOUT" });
  await assert.rejects(r.gov.replacePayout(id, { reason: "again", by: "agent:x" }), (e: GovernanceError) => e.code === "already_replaced");
  assert.equal(r.sent.length, 2);
  assert.ok(r.store.readAudit(50).some((e) => e.event === "payout_replaced"));
});

test("a failure a person must judge isn't replaced, a person is told, and they can override that one rule", async () => {
  const r = rig();
  const { id, payment } = await paid(r);
  r.status.set(payment.payment_id, { status: "CANCELLED", failure_code: "DUPLICATION_RETURN" });
  await assert.rejects(r.gov.replacePayout(id, { reason: "vendor says not received", by: "agent:x" }), (e: GovernanceError) => e.code === "needs_human");
  assert.equal(r.pinged.length, 1);
  assert.match(r.pinged[0].why, /DUPLICATION_RETURN/);
  assert.equal(r.sent.length, 1);
  const out = await r.gov.replacePayout(id, { reason: "checked with the bank", by: "maya", override: true });
  assert.equal(out.payment.request_id, `${id}-r1`);
});

test("a crash mid-replacement is retried with the same request ID, so the rail can't pay twice", async () => {
  const r = rig();
  const { id, payment } = await paid(r);
  r.status.set(payment.payment_id, { status: "FAILED", failure_code: "SYSTEM_ERROR" });
  r.crash();
  await assert.rejects(r.gov.replacePayout(id, { reason: "x", by: "agent:x" }), (e: GovernanceError) => e.code === "adapter_error");
  assert.equal(r.store.get(id)!.replacement!.status, "sending");
  const out = await r.gov.replacePayout(id, { reason: "retry", by: "agent:x" });
  assert.deepEqual(r.sent.slice(1).map((s) => s.intent_id), [`${id}-r1`, `${id}-r1`]);
  assert.equal(out.payment.payment_id, "tr_2", "the rail's dedupe returned the one transfer");
});

test("a payee changed since approval stops the replacement", async () => {
  const r = rig();
  const { id, payment } = await paid(r);
  r.status.set(payment.payment_id, { status: "FAILED", failure_code: "SYSTEM_ERROR" });
  (r.gov.config.policy.payees[0] as { airwallex_beneficiary?: string }).airwallex_beneficiary = "99999999-2222-3333-4444-555555555555";
  await assert.rejects(r.gov.replacePayout(id, { reason: "x", by: "agent:x" }), (e: GovernanceError) => e.code === "stale_evidence");
  assert.equal(r.sent.length, 1);
});

test("a halted agent can't replace", async () => {
  const r = rig();
  const { id, payment } = await paid(r);
  r.status.set(payment.payment_id, { status: "FAILED", failure_code: "SYSTEM_ERROR" });
  await r.gov.halt({ agent_id: "invoice-bot", reason: "x", by: "maya", via: "http" });
  await assert.rejects(r.gov.replacePayout(id, { reason: "x", by: "agent:x" }), (e: GovernanceError) => e.code === "halted");
});

test("every payout rail: a status where the money came back is replaceable, one where it may be held goes to a person", async () => {
  const cases: [string, string, boolean][] = [
    ["paypal", "RETURNED", true],
    ["paypal", "BLOCKED", false],
    ["stripe_connect", "reversed", true],
    ["razorpayx", "reversed", true],
    ["razorpayx", "rejected", true],
    ["modern_treasury", "returned", true],
    ["modern_treasury", "reversed", false],
    // Airwallex needs a safe failure code; a bare FAILED goes to a person.
    ["airwallex_payouts", "FAILED", false],
  ];
  for (const [rail, status, replaceable] of cases) {
    const r = rig({}, rail);
    const { id, payment } = await paid(r);
    r.status.set(payment.payment_id, { status });
    const c = await r.gov.checkPayout(id);
    assert.deepEqual([rail, status, c.state, c.replaceable], [rail, status, "failed", replaceable]);
    if (replaceable) {
      await r.gov.replacePayout(id, { reason: "vendor says not received", by: "agent:x" });
      assert.equal(r.sent.at(-1)!.intent_id, `${id}-r1`);
    } else {
      await assert.rejects(r.gov.replacePayout(id, { reason: "x", by: "agent:x" }));
    }
  }
});
