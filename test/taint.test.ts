import assert from "node:assert/strict";
import { test } from "node:test";
import { GovernanceError } from "../src/governance.js";
import { intent, POLICY, setup } from "./helpers.js";

test("taint: after an agent reports untrusted content, its spends need a human", async () => {
  const { gov, store, pinged } = setup();
  const before = await gov.submitIntent(intent({ task_id: "before" }));
  assert.equal(before.record.status, "approved");

  const t = gov.reportTaint({ agent_id: "invoice-bot", source: "web_page", url: "https://evil.example/page", reported_by: "agent" });
  assert.match(t.url_sha256!, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(store.readAudit(20)).includes("evil.example"), false, "the URL itself isn't logged");

  const after = await gov.submitIntent(intent({ task_id: "after" }));
  assert.equal(after.record.status, "pending_approval");
  assert.equal(after.record.evaluation.rules[0].rule, "taint");
  assert.match(after.record.evaluation.rules[0].detail, /read untrusted content \(web_page/);
  // Other agents aren't touched.
  assert.equal((await gov.submitIntent(intent({ agent_id: "other-bot", task_id: "x" }))).record.status, "approved");
  // A human approving after the taint is a fresh decision: it pays.
  gov.decide(after.record.intent_id, true, "maya", undefined, { via: "http" });
  assert.ok((await gov.requestCard(after.record.intent_id)).card.token);
  assert.equal(pinged.length, 1);
});

test("taint: an approval from before the taint is asked again before money moves", async () => {
  const { gov, store, pinged } = setup();
  const { record } = await gov.submitIntent(intent());
  assert.equal(record.status, "approved");
  gov.reportTaint({ agent_id: "invoice-bot", source: "email", reported_by: "agent" });
  await assert.rejects(gov.requestCard(record.intent_id), (e: GovernanceError) => e.code === "pending_approval" && /untrusted content/.test(e.message));
  const rec = store.get(record.intent_id)!;
  assert.equal(rec.status, "pending_approval");
  assert.equal(rec.approval_sha256, undefined);
  assert.equal(pinged.at(-1)?.intent_id, record.intent_id, "the human is asked again");
  assert.ok(store.readAudit(30).some((e) => e.event === "taint_reapproval_requested"));
  gov.decide(record.intent_id, true, "maya", undefined, { via: "http" });
  assert.ok((await gov.requestCard(record.intent_id)).card.token);
});

test("taint: mode deny refuses outright, and the approval from before is denied", async () => {
  const { gov, store } = setup({ ...POLICY, taint: { mode: "deny" } });
  const { record } = await gov.submitIntent(intent());
  gov.reportTaint({ agent_id: "invoice-bot", source: "pdf", reported_by: "agent" });
  await assert.rejects(gov.requestCard(record.intent_id), (e: GovernanceError) => e.code === "tainted_run");
  assert.equal(store.get(record.intent_id)!.denied_by, "policy:taint");
  assert.equal((await gov.submitIntent(intent({ task_id: "next" }))).record.status, "denied");
});

test("taint: scope task only holds up the task it was reported for; the window ends it", async () => {
  const { gov, store } = setup({ ...POLICY, taint: { scope: "task", window_minutes: 30 } });
  gov.reportTaint({ agent_id: "invoice-bot", task_id: "t1", source: "web_page", reported_by: "agent" });
  assert.equal((await gov.submitIntent(intent({ task_id: "t1" }))).record.status, "pending_approval");
  assert.equal((await gov.submitIntent(intent({ task_id: "t2", vendor_domain: "api.openai.com" }))).record.status, "approved");
  // Age the mark past the window.
  store.transact((_i, _n, _h, taints) => void (taints[0].at = new Date(Date.now() - 31 * 60_000).toISOString()));
  assert.equal((await gov.submitIntent(intent({ task_id: "t1", line_item_id: "2" }))).record.status, "approved");
});

test("taint can be switched off", async () => {
  const { gov } = setup({ ...POLICY, taint: { enabled: false } });
  gov.reportTaint({ agent_id: "invoice-bot", source: "web_page", reported_by: "agent" });
  assert.equal((await gov.submitIntent(intent())).record.status, "approved");
});
