import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { NonceGuard, NONCE_WINDOW_MS } from "../src/airwallex-remote-auth.js";
import { startHttp } from "../src/http.js";
import { intent, POLICY, setup } from "./helpers.js";

const SECRET = "awx-remote-auth-test-secret";

function signed(nonce = `${Date.now()}.${Math.random().toString(36).slice(2)}`, secret = SECRET) {
  return { "x-nonce": nonce, "x-signature": createHmac("sha256", secret).update(nonce).digest("base64"), "content-type": "application/json" };
}

async function rig() {
  const ctx = setup(POLICY);
  ctx.gov.config.env.airwallexRemoteAuthSecret = SECRET;
  const { record } = await ctx.gov.submitIntent(intent());
  const { card } = await ctx.gov.requestCard(record.intent_id);
  const server = startHttp(ctx.gov, 0, "127.0.0.1", { quiet: true });
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const ask = async (body: Record<string, unknown>, headers: Record<string, string> = signed()) => {
    const r = await fetch(`${base}/jit/airwallex`, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: r.status, body: (await r.json()) as Record<string, string> };
  };
  const charge = (over: Record<string, unknown> = {}) => ({
    version: 2,
    card_transaction_event_id: `evt_${Math.random()}`,
    card_transaction_id: "txn_1",
    card_id: card.token,
    transaction_type: "AUTHORIZATION",
    transaction_amount: "15.00",
    transaction_currency: "USD",
    merchant: { name: "PDFOCR.IO", category_code: "5734" },
    ...over,
  });
  return { ...ctx, card, server, ask, charge };
}

test("nonce guard: right secret, fresh, once", () => {
  const g = new NonceGuard();
  const h = signed("1700000000000.abc");
  assert.equal(g.check(SECRET, h, 1700000000000), null);
  assert.equal(g.check(SECRET, h, 1700000000001), "nonce already used");
  assert.equal(g.check("other", signed("1700000000000.def"), 1700000000000), "bad signature");
  assert.equal(g.check(SECRET, signed("1700000000000.ghi"), 1700000000000 + NONCE_WINDOW_MS + 1), "stale nonce");
  assert.equal(g.check(SECRET, { "x-nonce": "1" }), "missing x-nonce or x-signature");
});

test("Airwallex remote auth: the approved charge is AUTHORIZED, a second one and an unknown card are DECLINED", async () => {
  const r = await rig();
  try {
    const first = await r.ask(r.charge());
    assert.equal(first.status, 200);
    assert.equal(first.body.response_status, "AUTHORIZED");
    assert.match(first.body.card_transaction_event_id, /^evt_/);
    const again = await r.ask(r.charge({ card_transaction_id: "txn_2" }));
    assert.equal(again.body.response_status, "DECLINED");
    const unknown = await r.ask(r.charge({ card_id: "not-ours" }));
    assert.equal(unknown.body.response_status, "DECLINED");
  } finally {
    r.server.close();
  }
});

test("Airwallex remote auth: over the amount, another currency, or unreadable is DECLINED; a refund is AUTHORIZED", async () => {
  const r = await rig();
  try {
    assert.equal((await r.ask(r.charge({ transaction_amount: "99.00" }))).body.response_status, "DECLINED");
    const eur = await r.ask(r.charge({ transaction_currency: "EUR" }));
    assert.equal(eur.body.response_status, "DECLINED");
    assert.match(eur.body.status_reason, /EUR/);
    assert.equal((await r.ask(r.charge({ transaction_amount: undefined }))).body.response_status, "DECLINED");
    assert.equal((await r.ask(r.charge({ transaction_type: "REFUND", transaction_amount: "-5.00" }))).body.response_status, "AUTHORIZED");
    // v1 payloads answer with transaction_id.
    const v1 = await r.ask(r.charge({ version: 1, transaction_id: "t-v1", card_transaction_event_id: undefined, transaction_amount: 15 }));
    assert.equal(v1.body.transaction_id, "t-v1");
    assert.equal(v1.body.response_status, "AUTHORIZED");
  } finally {
    r.server.close();
  }
});

test("Airwallex remote auth: unsigned or replayed requests are refused, and a halt declines", async () => {
  const r = await rig();
  try {
    assert.equal((await r.ask(r.charge(), { "content-type": "application/json" })).status, 401);
    const h = signed();
    assert.equal((await r.ask(r.charge(), h)).status, 200);
    const replay = await r.ask(r.charge({ transaction_amount: "1.00" }), h);
    assert.equal(replay.status, 401);
    assert.equal(replay.body.response_status, "DECLINED");
    await r.gov.halt({ reason: "test", by: "maya", via: "cli" });
    assert.equal((await r.ask(r.charge({ card_transaction_id: "txn_9" }))).body.response_status, "DECLINED");
  } finally {
    r.server.close();
  }
});
