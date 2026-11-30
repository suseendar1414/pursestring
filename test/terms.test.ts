import assert from "node:assert/strict";
import { test } from "node:test";
import { GovernanceError } from "../src/governance.js";
import { slackButtons } from "../src/notify.js";
import { termsHash, termsOf } from "../src/terms.js";
import { intent, POLICY, setup } from "./helpers.js";

test("terms hash: 64 hex, stable, and one changed cent changes it", async () => {
  const { gov } = setup();
  const { record } = await gov.submitIntent(intent());
  assert.match(record.terms_sha256!, /^[0-9a-f]{64}$/);
  assert.equal(termsHash(record), record.terms_sha256);
  // Key order and float printing don't matter: the amount is whole minor units, as a string.
  assert.equal(termsOf(record).amount_minor, "1500");
  const cent = structuredClone(record);
  cent.intent.amount = 15.01;
  assert.notEqual(termsHash(cent), record.terms_sha256);
  const vendor = structuredClone(record);
  vendor.intent.vendor_domain = "pdf0cr.io";
  assert.notEqual(termsHash(vendor), record.terms_sha256);
});

test("an auto-approval binds to the terms, and the card and the audit log carry approval_sha256", async () => {
  const { gov, store } = setup();
  const { record } = await gov.submitIntent(intent());
  assert.equal(record.status, "approved");
  assert.equal(record.approval_sha256, record.terms_sha256);
  await gov.requestCard(record.intent_id);
  const issued = store.readAudit(20).find((e) => e.event === "card_issued");
  assert.equal(issued?.approval_sha256, record.approval_sha256);
  assert.equal(store.readAudit(20).find((e) => e.event === "intent_submitted")?.terms_sha256, record.terms_sha256);
});

test("a human approval naming the terms hash goes through only for exactly those terms", async () => {
  const { gov, store } = setup();
  const { record } = await gov.submitIntent(intent({ amount: 80 }));
  assert.equal(record.status, "pending_approval");
  assert.equal(record.approval_sha256, undefined);
  assert.throws(
    () => gov.decide(record.intent_id, true, "maya", undefined, { via: "http", terms_sha256: "0".repeat(64) }),
    (e: GovernanceError) => e.code === "terms_mismatch",
  );
  assert.equal(store.get(record.intent_id)!.status, "pending_approval");
  const ok = gov.decide(record.intent_id, true, "maya", undefined, { via: "http", terms_sha256: record.terms_sha256!.toUpperCase() });
  assert.equal(ok.status, "approved");
  assert.equal(ok.approval_sha256, record.terms_sha256);
  assert.equal(store.readAudit(20).find((e) => e.event === "human_approved")?.approval_sha256, record.terms_sha256);
});

test("terms edited after they were shown can't be approved", async () => {
  const { gov, store } = setup();
  const { record } = await gov.submitIntent(intent({ amount: 80 }));
  store.transact((intents) => void (intents[record.intent_id].intent.amount = 80.01));
  assert.throws(() => gov.decide(record.intent_id, true, "maya", undefined, { via: "http" }), (e: GovernanceError) => e.code === "terms_mismatch");
});

test("terms edited after approval: nothing is paid, the intent is denied", async () => {
  const { gov, store, issuedCount } = setup();
  const { record } = await gov.submitIntent(intent());
  store.transact((intents) => void (intents[record.intent_id].intent.amount = 15.01));
  await assert.rejects(gov.requestCard(record.intent_id), (e: GovernanceError) => e.code === "stale_evidence" && /approved terms/.test(e.message));
  assert.equal(issuedCount(), 0);
  assert.equal(store.get(record.intent_id)!.status, "denied");
  assert.ok(store.readAudit(20).some((e) => e.event === "execution_recheck_failed"));
});

test("the Slack approve button carries the terms hash it was shown with", () => {
  const b = slackButtons("int_1", "ab".repeat(32));
  assert.equal(b.elements[0].value, `int_1|${"ab".repeat(32)}`);
  assert.equal(b.elements[1].value, "int_1", "deny needs no hash");
  assert.equal(slackButtons("int_1").elements[0].value, "int_1");
});

test("records from before terms hashes still pay (no approval_sha256 to check)", async () => {
  const { gov, store } = setup(POLICY);
  const { record } = await gov.submitIntent(intent());
  store.transact((intents) => {
    delete intents[record.intent_id].approval_sha256;
    delete intents[record.intent_id].terms_sha256;
  });
  const { card } = await gov.requestCard(record.intent_id);
  assert.ok(card.token);
});
