import assert from "node:assert/strict";
import { test } from "node:test";
import { GovernanceError } from "../src/governance.js";
import { intent, POLICY, setup } from "./helpers.js";

const LOOPY = { ...POLICY, hard_limits: { per_agent_daily_budget: 10_000 }, kill_switch: { loop_detection: { max_similar: 3 } } };

test("repeated near-identical purchases under new task IDs halt the agent", async () => {
  const { gov, store } = setup(LOOPY);
  const a = await gov.submitIntent(intent({ task_id: "1", amount: 15 }));
  const b = await gov.submitIntent(intent({ task_id: "2", amount: 16.5 })); // within 10%
  assert.equal(a.record.status, "approved");
  assert.equal(b.record.status, "approved");

  const c = await gov.submitIntent(intent({ task_id: "3", amount: 15.2 }));
  assert.equal(c.record.status, "denied");
  assert.equal(c.record.evaluation.rules[0].rule, "kill_switch.loop_detection");
  assert.match(c.record.evaluation.summary, /loop detected: 3 near-identical purchases \(pdfocr\.io/);

  // Already-approved intents can't be spent once the agent is halted.
  await assert.rejects(gov.requestCard(a.record.intent_id), (e: GovernanceError) => e.code === "halted");
  // Anything new is denied, even an unrelated purchase.
  const d = await gov.submitIntent(intent({ task_id: "4", vendor_domain: "api.openai.com", amount: 5 }));
  assert.equal(d.record.status, "denied");
  assert.equal(d.record.evaluation.rules[0].rule, "kill_switch");
  // Other agents keep working.
  const other = await gov.submitIntent(intent({ agent_id: "other-bot", task_id: "9" }));
  assert.equal(other.record.status, "approved");

  const halts = gov.activeHalts();
  assert.equal(halts.length, 1);
  assert.equal(halts[0].agent_id, "invoice-bot");
  assert.deepEqual(halts[0].intent_ids, [a.record.intent_id, b.record.intent_id, c.record.intent_id]);
  assert.ok(store.readAudit(50).some((e) => e.event === "kill_switch_tripped" && e.by === "policy:loop_detection"));
  assert.equal(store.verifyAudit().ok, true);
});

test("retries, different vendors and different amounts are not a loop", async () => {
  const { gov } = setup(LOOPY);
  for (let i = 0; i < 5; i++) {
    const r = await gov.submitIntent(intent({ task_id: "same" })); // same key: deduplicated, not new
    assert.equal(r.record.status, "approved");
  }
  await gov.submitIntent(intent({ task_id: "x1", amount: 15 }));
  await gov.submitIntent(intent({ task_id: "x2", amount: 17 })); // 2.00 apart is over 10% of 17.00
  const r = await gov.submitIntent(intent({ task_id: "x3", vendor_domain: "api.openai.com", amount: 15 }));
  assert.equal(r.record.status, "approved");
  assert.equal(gov.activeHalts().length, 0);
});

test("loop detection can be turned off", async () => {
  const { gov } = setup({ ...LOOPY, kill_switch: { loop_detection: { enabled: false, max_similar: 2 } } });
  for (let i = 0; i < 4; i++) assert.equal((await gov.submitIntent(intent({ task_id: `t${i}` }))).record.status, "approved");
});

test("a resumed agent isn't tripped again by the loop it was resumed from", async () => {
  const { gov } = setup(LOOPY);
  for (const t of ["1", "2", "3"]) await gov.submitIntent(intent({ task_id: t }));
  assert.equal(gov.activeHalts().length, 1);
  await gov.resume({ agent_id: "invoice-bot", by: "maya", via: "http" });
  assert.equal(gov.activeHalts().length, 0);
  const next = await gov.submitIntent(intent({ task_id: "4" }));
  assert.equal(next.record.status, "approved");
});

test("the global kill switch stops every agent, declines card charges and keeps the first halt", async () => {
  const { gov } = setup();
  const { record } = await gov.submitIntent(intent());
  const { card } = await gov.requestCard(record.intent_id);

  const h = await gov.halt({ reason: "incident 42", by: "maya", via: "cli" });
  assert.equal(h.scope, "all");
  const again = await gov.halt({ reason: "second", by: "sam", via: "cli" });
  assert.equal(again.reason, "incident 42");

  const auth = gov.authorize({ card_token: card.token, amount: 15, merchant: "PDFOCR.IO" });
  assert.equal(auth.approved, false);
  assert.equal(auth.code, "halted");
  await assert.rejects(gov.requestCard(record.intent_id), (e: GovernanceError) => e.code === "halted");
  const other = await gov.submitIntent(intent({ agent_id: "other-bot" }));
  assert.equal(other.record.status, "denied");

  // Lifting one agent's halt doesn't lift the global one.
  await assert.rejects(gov.resume({ agent_id: "other-bot", by: "maya", via: "cli" }), (e: GovernanceError) => e.code === "not_halted");
  await gov.resume({ by: "maya", via: "cli" });
  assert.equal(gov.authorize({ card_token: card.token, amount: 15, merchant: "PDFOCR.IO" }).approved, true);
});

test("with approval codes on, a terminal resume needs the code sent to Slack", async () => {
  const { gov } = setup(POLICY, { slackWebhookUrl: "https://hooks.slack.test/x" });
  const sent: (string | undefined)[] = [];
  gov.notifier.killSwitchTripped = async (_h, extras) => void sent.push(extras?.code);
  await gov.halt({ agent_id: "invoice-bot", reason: "suspicious", by: "maya", via: "http" });
  const code = sent[0]!;
  assert.match(code, /^[0-9A-Z]{5}-[0-9A-Z]{5}$/);
  assert.equal(JSON.stringify(gov.activeHalts()).includes("salt"), false, "the code hash is never shown");

  await assert.rejects(gov.resume({ agent_id: "invoice-bot", by: "agent", via: "cli" }), (e: GovernanceError) => e.code === "code_required");
  await assert.rejects(
    gov.resume({ agent_id: "invoice-bot", by: "agent", via: "cli", code: "AAAAA-AAAAA" }),
    (e: GovernanceError) => e.code === "bad_code",
  );
  assert.equal(gov.activeHalts().length, 1);
  await gov.resume({ agent_id: "invoice-bot", by: "maya", via: "cli", code });
  assert.equal(gov.activeHalts().length, 0);
});

test("a halt freezes the agent's live cards at the rail, and resuming unfreezes only those", async () => {
  const { gov, adapter, store } = setup({ ...POLICY, hard_limits: { per_agent_daily_budget: 10_000 } });
  const sub = await gov.submitIntent(intent({ is_recurring: true, task_id: "sub" }));
  // A recurring purchase needs a human; approve it so it gets a card.
  gov.decide(sub.record.intent_id, true, "maya", undefined, { via: "http" });
  const { card: subCard } = await gov.requestCard(sub.record.intent_id);
  const other = await gov.submitIntent(intent({ agent_id: "other-bot", task_id: "o1" }));
  const { card: otherCard } = await gov.requestCard(other.record.intent_id);

  const h = await gov.halt({ agent_id: "invoice-bot", reason: "suspicious", by: "maya", via: "http" });
  assert.deepEqual(h.frozen_cards, [sub.record.intent_id]);
  assert.equal(adapter.frozen.has(subCard.token), true, "the recurring card is frozen at the rail");
  assert.equal(adapter.frozen.has(otherCard.token), false, "other agents' cards keep working");
  assert.equal(store.get(sub.record.intent_id)!.card!.frozen_by, "agent:invoice-bot");

  // A global halt on top freezes the rest; lifting the agent's own halt leaves its card frozen while the global one holds.
  await gov.halt({ reason: "incident", by: "maya", via: "http" });
  assert.equal(adapter.frozen.has(otherCard.token), true);
  await gov.resume({ agent_id: "invoice-bot", by: "maya", via: "http" });
  assert.equal(adapter.frozen.has(subCard.token), true, "still covered by the global halt");
  await gov.resume({ by: "maya", via: "http" });
  assert.equal(adapter.frozen.has(otherCard.token), false, "the global resume unfreezes what the global halt froze");
  assert.equal(adapter.frozen.has(subCard.token), true, "the agent halt's card waits for that halt's own resume");
  assert.ok(store.readAudit(100).some((e) => e.event === "card_frozen"));
  assert.ok(store.readAudit(100).some((e) => e.event === "card_unfrozen"));
});

test("a rail that can't freeze is recorded, and the halt still declines the card", async () => {
  const { gov, store } = setup();
  const { record } = await gov.submitIntent(intent());
  const { card } = await gov.requestCard(record.intent_id);
  delete (gov.rails.get("mock") as { freezeCard?: unknown }).freezeCard;
  const h = await gov.halt({ agent_id: "invoice-bot", reason: "x", by: "maya", via: "http" });
  assert.deepEqual(h.freeze_failed, [record.intent_id]);
  assert.equal(gov.authorize({ card_token: card.token, amount: 15, merchant: "PDFOCR.IO" }).code, "halted");
  assert.ok(store.readAudit(50).some((e) => e.event === "card_freeze_failed"));
});

test("a halt cancels the agent's approvals still waiting on a human", async () => {
  const { gov } = setup();
  const waiting = await gov.submitIntent(intent({ amount: 80, task_id: "big" }));
  assert.equal(waiting.record.status, "pending_approval");
  const others = await gov.submitIntent(intent({ agent_id: "other-bot", amount: 80, task_id: "big" }));
  const h = await gov.halt({ agent_id: "invoice-bot", reason: "suspicious", by: "maya", via: "http" });
  assert.deepEqual(h.cancelled_intents, [waiting.record.intent_id]);
  const rec = await gov.getStatus(waiting.record.intent_id);
  assert.equal(rec.status, "denied");
  assert.equal(rec.denied_by, "kill_switch");
  assert.equal((await gov.getStatus(others.record.intent_id)).status, "pending_approval");
  await gov.resume({ agent_id: "invoice-bot", by: "maya", via: "http" });
  assert.equal((await gov.getStatus(waiting.record.intent_id)).status, "denied", "stays denied after the resume");
});

test("strikes: an agent the policy keeps denying is halted", async () => {
  const { gov, store } = setup({ ...POLICY, kill_switch: { strikes: { max_denials: 3 } } });
  for (const t of ["1", "2"]) {
    const r = await gov.submitIntent(intent({ task_id: t, vendor_domain: "lucky.casino" }));
    assert.equal(r.record.status, "denied");
    assert.ok(r.record.strike_at);
  }
  assert.equal(gov.activeHalts().length, 0);
  const third = await gov.submitIntent(intent({ task_id: "3", vendor_domain: "lucky.casino" }));
  assert.equal(third.record.evaluation.rules[0].rule, "kill_switch.strikes");
  const [h] = gov.activeHalts();
  assert.equal(h.agent_id, "invoice-bot");
  assert.equal(h.by, "policy:strikes");
  assert.equal(h.intent_ids!.length, 3);
  // Now even an allowed purchase is refused, and the kill switch's own denials aren't counted as more strikes.
  const next = await gov.submitIntent(intent({ task_id: "4" }));
  assert.equal(next.record.status, "denied");
  assert.equal(next.record.strike_at, undefined);
  // Other agents are untouched, and a resumed agent starts with no strikes.
  assert.equal((await gov.submitIntent(intent({ agent_id: "other-bot", task_id: "1" }))).record.status, "approved");
  await gov.resume({ agent_id: "invoice-bot", by: "maya", via: "http" });
  const after = await gov.submitIntent(intent({ task_id: "5", vendor_domain: "lucky.casino" }));
  assert.equal(after.record.status, "denied");
  assert.equal(gov.activeHalts().length, 0);
  assert.ok(store.readAudit(100).some((e) => e.event === "kill_switch_tripped" && e.by === "policy:strikes"));
});

test("strikes can be turned off", async () => {
  const { gov } = setup({ ...POLICY, kill_switch: { strikes: { enabled: false, max_denials: 2 } } });
  for (const t of ["1", "2", "3"]) await gov.submitIntent(intent({ task_id: t, vendor_domain: "lucky.casino" }));
  assert.equal(gov.activeHalts().length, 0);
});
