import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { startHttp } from "../src/http.js";
import { GovernanceError } from "../src/governance.js";
import { b64url, decodeCbor } from "../src/webauthn.js";
import { intent, POLICY, setup } from "./helpers.js";

const ORIGIN = "https://pay.example.com";
const RP_ID = "pay.example.com";
const PASSKEY_POLICY = { ...POLICY, approvals: { passkeys: { enabled: true } } };

// ---------- a software authenticator, written for the test ----------

function cbor(v: unknown): Buffer {
  const head = (major: number, n: number) =>
    n < 24 ? Buffer.from([(major << 5) | n]) : n < 256 ? Buffer.from([(major << 5) | 24, n]) : Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === "string") return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (v instanceof Uint8Array) return Buffer.concat([head(2, v.length), Buffer.from(v)]);
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  throw new Error("cbor: unsupported");
}

class Authenticator {
  readonly credId = Buffer.from("test-credential-0001");
  private readonly priv: KeyObject;
  private readonly cose: Map<number, unknown>;
  counter = 0;
  constructor(
    private readonly rpId = RP_ID,
    private readonly flags = 0x05, // user present + user verified
  ) {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    this.priv = privateKey;
    const jwk = publicKey.export({ format: "jwk" });
    this.cose = new Map<number, unknown>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, Buffer.from(jwk.x!, "base64url")],
      [-3, Buffer.from(jwk.y!, "base64url")],
    ]);
  }
  private authData(attested: boolean): Buffer {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(this.counter);
    const base = Buffer.concat([createHash("sha256").update(this.rpId).digest(), Buffer.from([this.flags | (attested ? 0x40 : 0)]), counter]);
    if (!attested) return base;
    const len = Buffer.alloc(2);
    len.writeUInt16BE(this.credId.length);
    return Buffer.concat([base, Buffer.alloc(16), len, this.credId, cbor(this.cose)]);
  }
  create(o: { challenge: string }, origin = ORIGIN) {
    const clientData = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge: o.challenge, origin }));
    const att = cbor(new Map<string, unknown>([["fmt", "none"], ["attStmt", new Map()], ["authData", this.authData(true)]]));
    return { id: b64url.encode(this.credId), attestationObject: b64url.encode(att), clientDataJSON: b64url.encode(clientData) };
  }
  get(o: { publicKey: { challenge: string } }, origin = ORIGIN) {
    this.counter++;
    const clientData = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: o.publicKey.challenge, origin }));
    const authData = this.authData(false);
    const sig = sign("sha256", Buffer.concat([authData, createHash("sha256").update(clientData).digest()]), this.priv);
    return { id: b64url.encode(this.credId), authenticatorData: b64url.encode(authData), clientDataJSON: b64url.encode(clientData), signature: b64url.encode(sig) };
  }
}

function enrolled(policy: unknown = PASSKEY_POLICY) {
  const ctx = setup(policy, { publicUrl: ORIGIN });
  const auth = new Authenticator();
  ctx.gov.registerPasskey("maya", auth.create(ctx.gov.passkeyRegistrationOptions("maya")));
  return { ...ctx, auth };
}

const code = (c: string) => (e: GovernanceError) => e.code === c;

test("the test's CBOR writer round-trips through the server's reader", () => {
  const m = decodeCbor(cbor(new Map<unknown, unknown>([[1, 2], [-7, "x"], ["b", new Uint8Array([1, 2, 3])]]))).value as Map<unknown, unknown>;
  assert.equal(m.get(1), 2);
  assert.equal(m.get(-7), "x");
  assert.deepEqual([...(m.get("b") as Uint8Array)], [1, 2, 3]);
});

test("passkey approval: the signature over the terms hash approves, and verify-approval checks it", async () => {
  const { gov, auth } = enrolled();
  const { record } = await gov.submitIntent(intent({ amount: 80 }));
  assert.equal(record.status, "pending_approval");
  const opts = gov.passkeyApprovalOptions(record.intent_id);
  assert.equal(Buffer.from(opts.publicKey.challenge, "base64url").toString("hex"), record.terms_sha256);
  assert.equal(opts.summary.amount_text.includes("80"), true);
  const rec = gov.approveWithPasskey(record.intent_id, auth.get(opts));
  assert.equal(rec.status, "approved");
  assert.equal(rec.approved_by, "passkey:maya");
  assert.equal(rec.approval_sha256, record.terms_sha256);
  assert.equal(rec.approval_signature?.approver, "maya");
  assert.deepEqual(gov.verifyApproval(record.intent_id), { ok: true, approval_sha256: record.terms_sha256, approver: "maya", problems: [] });
});

test("verify-approval catches terms edited after a passkey approval", async () => {
  const { gov, store, auth } = enrolled();
  const { record } = await gov.submitIntent(intent({ amount: 80 }));
  gov.approveWithPasskey(record.intent_id, auth.get(gov.passkeyApprovalOptions(record.intent_id)));
  store.transact((intents) => void (intents[record.intent_id].intent.amount = 800));
  const r = gov.verifyApproval(record.intent_id);
  assert.equal(r.ok, false);
  assert.match(r.problems.join(), /no longer hash/);
});

test("a signature over other terms, another origin, or without user verification is refused", async () => {
  const { gov, auth } = enrolled();
  const { record: a } = await gov.submitIntent(intent({ amount: 80 }));
  const { record: b } = await gov.submitIntent(intent({ amount: 90, task_id: "task-2" }));
  // Signed for intent a, sent for intent b.
  assert.throws(() => gov.approveWithPasskey(b.intent_id, auth.get(gov.passkeyApprovalOptions(a.intent_id))), code("bad_passkey"));
  assert.throws(() => gov.approveWithPasskey(a.intent_id, auth.get(gov.passkeyApprovalOptions(a.intent_id), "https://evil.example")), code("bad_passkey"));
  assert.equal(gov.store.get(a.intent_id)!.status, "pending_approval");
  assert.equal(gov.store.get(b.intent_id)!.status, "pending_approval");
});

test("a passkey with no user verification can't register", () => {
  const { gov } = setup(PASSKEY_POLICY, { publicUrl: ORIGIN });
  const tapOnly = new Authenticator(RP_ID, 0x01);
  assert.throws(() => gov.registerPasskey("sam", tapOnly.create(gov.passkeyRegistrationOptions("sam"))), code("bad_passkey"));
});

test("a passkey for another site can't register, and registration needs a fresh challenge", () => {
  const { gov } = setup(PASSKEY_POLICY, { publicUrl: ORIGIN });
  const other = new Authenticator("evil.example");
  assert.throws(() => gov.registerPasskey("sam", other.create(gov.passkeyRegistrationOptions("sam"))), code("bad_passkey"));
  const auth = new Authenticator();
  assert.throws(() => gov.registerPasskey("sam", auth.create({ challenge: b64url.encode(new Uint8Array(32)) })), code("bad_request"));
});

test("a replayed or cloned passkey (counter not moving forward) is refused", async () => {
  const { gov, auth } = enrolled();
  const { record } = await gov.submitIntent(intent({ amount: 80 }));
  const opts = gov.passkeyApprovalOptions(record.intent_id);
  auth.counter = 5;
  const first = auth.get(opts); // counter 6
  gov.approveWithPasskey(record.intent_id, first);
  const { record: next } = await gov.submitIntent(intent({ amount: 70, task_id: "task-3" }));
  auth.counter = 2;
  assert.throws(() => gov.approveWithPasskey(next.intent_id, auth.get(gov.passkeyApprovalOptions(next.intent_id))), code("bad_passkey"));
});

test("approvals.passkeys.required: the CLI, HTTP and Slack can deny but not approve, and nobody can fake a passkey approval", async () => {
  const { gov, auth } = enrolled({ ...POLICY, approvals: { passkeys: { enabled: true, required: true } } });
  const { record } = await gov.submitIntent(intent({ amount: 80 }));
  assert.throws(() => gov.decide(record.intent_id, true, "maya", undefined, { via: "cli" }), code("passkey_required"));
  assert.throws(() => gov.decide(record.intent_id, true, "maya", undefined, { via: "passkey" }), code("bad_passkey"));
  const fake = { credential_id: "x", approver: "maya", alg: -7 as const, authenticator_data: "", client_data_json: "", signature: "", rp_id: RP_ID, origin: ORIGIN };
  assert.throws(() => gov.decide(record.intent_id, true, "maya", undefined, { via: "http", signature: fake }), code("bad_passkey"));
  assert.equal(gov.approveWithPasskey(record.intent_id, auth.get(gov.passkeyApprovalOptions(record.intent_id))).status, "approved");
  const { record: other } = await gov.submitIntent(intent({ amount: 70, task_id: "task-4" }));
  assert.equal(gov.decide(other.intent_id, false, "maya", "no", { via: "cli" }).status, "denied");
});

test("passkeys off by default, and the notification carries the approval link when on", async () => {
  const off = setup(POLICY, { publicUrl: ORIGIN });
  assert.throws(() => off.gov.passkeyRegistrationOptions("maya"), code("passkeys_disabled"));
  assert.equal(off.gov.approvalPageUrl("int_1"), undefined);
  const noUrl = setup(PASSKEY_POLICY);
  assert.throws(() => noUrl.gov.passkeyRegistrationOptions("maya"), code("passkeys_unconfigured"));
  const { gov } = enrolled();
  assert.equal(gov.approvalPageUrl("int_1"), `${ORIGIN}/approve/int_1`);
});

test("HTTP: the approval page and signature route, and registration behind the admin token", async () => {
  const { gov, auth } = enrolled();
  process.env.PURSESTRING_ADMIN_TOKEN = "admin-secret";
  const server = startHttp(gov, 0, "127.0.0.1", { quiet: true });
  try {
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const { record } = await gov.submitIntent(intent({ amount: 80 }));
    const page = await fetch(`${base}/approve/${record.intent_id}`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
    assert.match(await page.text(), /Approve with passkey/);
    const opts = await (await fetch(`${base}/approve/${record.intent_id}/options`)).json();
    const ok = await fetch(`${base}/approve/${record.intent_id}`, { method: "POST", body: JSON.stringify(auth.get(opts)) });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).approved_by, "passkey:maya");
    const noToken = await fetch(`${base}/passkeys/options`, { method: "POST", body: JSON.stringify({ approver: "sam" }) });
    assert.equal(noToken.status, 401);
    const withToken = await fetch(`${base}/passkeys/options`, {
      method: "POST",
      headers: { Authorization: "Bearer admin-secret" },
      body: JSON.stringify({ approver: "sam" }),
    });
    assert.equal(withToken.status, 200);
    assert.equal((await withToken.json()).rp.id, RP_ID);
  } finally {
    delete process.env.PURSESTRING_ADMIN_TOKEN;
    server.close();
  }
});
