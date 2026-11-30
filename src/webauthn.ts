import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify, type KeyObject } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Passkeys (WebAuthn) for approvals, verified with node:crypto alone. An approver registers a passkey once; after
 * that an approval is the passkey's signature over the approval's terms hash (approval_sha256, see terms.ts): the
 * WebAuthn challenge *is* the 32-byte hash, so the signed clientDataJSON names exactly the terms approved, and anyone
 * holding the public key can check it later. Written from the W3C WebAuthn Level 2 spec (registration §7.1,
 * assertion §7.2) and RFC 8152 (COSE keys). Attestation is not checked ("none"): which device made the key doesn't
 * matter here, only that the same key signs later.
 */

export const b64url = {
  encode: (b: Uint8Array) => Buffer.from(b).toString("base64url"),
  decode: (s: string) => new Uint8Array(Buffer.from(s, "base64url")),
};

// ---------- minimal CBOR (RFC 8949): what attestation objects and COSE keys use ----------

type Cbor = number | bigint | string | Uint8Array | boolean | null | undefined | Cbor[] | Map<Cbor, Cbor>;

export function decodeCbor(buf: Uint8Array): { value: Cbor; end: number } {
  let pos = 0;
  const need = (n: number) => {
    if (pos + n > buf.length) throw new Error("CBOR: truncated");
  };
  const readLen = (info: number): number => {
    if (info < 24) return info;
    const sizes: Record<number, number> = { 24: 1, 25: 2, 26: 4, 27: 8 };
    const n = sizes[info];
    if (!n) throw new Error("CBOR: indefinite lengths aren't used in WebAuthn");
    need(n);
    let v = 0;
    for (let i = 0; i < n; i++) v = v * 256 + buf[pos + i];
    pos += n;
    if (!Number.isSafeInteger(v)) throw new Error("CBOR: integer too large");
    return v;
  };
  const item = (depth: number): Cbor => {
    if (depth > 16) throw new Error("CBOR: nested too deep");
    need(1);
    const head = buf[pos++];
    const major = head >> 5;
    const info = head & 31;
    switch (major) {
      case 0:
        return readLen(info);
      case 1:
        return -1 - readLen(info);
      case 2: {
        const n = readLen(info);
        need(n);
        const out = buf.slice(pos, pos + n);
        pos += n;
        return out;
      }
      case 3: {
        const n = readLen(info);
        need(n);
        const out = Buffer.from(buf.slice(pos, pos + n)).toString("utf8");
        pos += n;
        return out;
      }
      case 4: {
        const n = readLen(info);
        const arr: Cbor[] = [];
        for (let i = 0; i < n; i++) arr.push(item(depth + 1));
        return arr;
      }
      case 5: {
        const n = readLen(info);
        const map = new Map<Cbor, Cbor>();
        for (let i = 0; i < n; i++) {
          const k = item(depth + 1);
          map.set(k, item(depth + 1));
        }
        return map;
      }
      case 7:
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22) return null;
        if (info === 23) return undefined;
        throw new Error("CBOR: floats aren't used in WebAuthn");
      default:
        throw new Error(`CBOR: major type ${major} isn't supported`);
    }
  };
  const value = item(0);
  return { value, end: pos };
}

// ---------- authenticator data (§6.1) ----------

export interface AuthData {
  rpIdHash: Uint8Array;
  /** User present. */
  up: boolean;
  /** User verified (PIN, Face ID, fingerprint). */
  uv: boolean;
  signCount: number;
  credentialId?: Uint8Array;
  /** The COSE public key, and its raw CBOR bytes. */
  cosePublicKey?: Map<Cbor, Cbor>;
}

export function parseAuthData(d: Uint8Array): AuthData {
  if (d.length < 37) throw new Error("authenticator data is too short");
  const flags = d[32];
  const out: AuthData = {
    rpIdHash: d.slice(0, 32),
    up: Boolean(flags & 0x01),
    uv: Boolean(flags & 0x04),
    signCount: ((d[33] << 24) >>> 0) + (d[34] << 16) + (d[35] << 8) + d[36],
  };
  if (flags & 0x40) {
    if (d.length < 55) throw new Error("attested credential data is truncated");
    const idLen = (d[53] << 8) + d[54];
    if (d.length < 55 + idLen) throw new Error("credential ID is truncated");
    out.credentialId = d.slice(55, 55 + idLen);
    const key = decodeCbor(d.slice(55 + idLen)).value;
    if (!(key instanceof Map)) throw new Error("credential public key isn't a COSE map");
    out.cosePublicKey = key;
  }
  return out;
}

// ---------- COSE keys (RFC 8152 §13, RFC 8230) ----------

/** COSE algorithms accepted: ES256, EdDSA (Ed25519), RS256. What passkey providers use. */
export const COSE_ALGS = [-7, -8, -257] as const;
export type CoseAlg = (typeof COSE_ALGS)[number];

export function coseToKey(cose: Map<Cbor, Cbor>): { key: KeyObject; alg: CoseAlg } {
  const kty = cose.get(1);
  const alg = cose.get(3);
  const bytes = (label: number) => {
    const v = cose.get(label);
    if (!(v instanceof Uint8Array)) throw new Error(`COSE key is missing parameter ${label}`);
    return Buffer.from(v).toString("base64url");
  };
  if (kty === 2 && alg === -7) {
    if (cose.get(-1) !== 1) throw new Error("ES256 key isn't on P-256");
    return { key: createPublicKey({ key: { kty: "EC", crv: "P-256", x: bytes(-2), y: bytes(-3) }, format: "jwk" }), alg };
  }
  if (kty === 1 && alg === -8) {
    if (cose.get(-1) !== 6) throw new Error("EdDSA key isn't Ed25519");
    return { key: createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: bytes(-2) }, format: "jwk" }), alg };
  }
  if (kty === 3 && alg === -257) {
    return { key: createPublicKey({ key: { kty: "RSA", n: bytes(-1), e: bytes(-2) }, format: "jwk" }), alg };
  }
  throw new Error(`unsupported COSE key (kty ${String(kty)}, alg ${String(alg)}): use ES256, EdDSA or RS256`);
}

function verifySig(alg: CoseAlg, key: KeyObject, data: Uint8Array, sig: Uint8Array): boolean {
  try {
    if (alg === -8) return verify(null, data, key, sig);
    // ES256 signatures from authenticators are DER-encoded (§6.5.6).
    return verify("sha256", data, alg === -7 ? { key, dsaEncoding: "der" } : key, sig);
  } catch {
    return false;
  }
}

// ---------- client data (§5.8.1) ----------

interface ClientData {
  type: string;
  challenge: string;
  origin: string;
  crossOrigin?: boolean;
}

function checkClientData(json: Uint8Array, type: string, challenge: Uint8Array, origin: string): void {
  let cd: ClientData;
  try {
    cd = JSON.parse(Buffer.from(json).toString("utf8"));
  } catch {
    throw new Error("clientDataJSON isn't JSON");
  }
  if (cd.type !== type) throw new Error(`clientDataJSON type is ${cd.type}, not ${type}`);
  const got = Buffer.from(cd.challenge ?? "", "base64url");
  if (got.length !== challenge.length || !timingSafeEqual(got, Buffer.from(challenge))) throw new Error("the challenge doesn't match");
  if (cd.origin !== origin) throw new Error(`origin ${cd.origin} isn't ${origin}`);
  if (cd.crossOrigin) throw new Error("cross-origin requests aren't accepted");
}

function checkRp(auth: AuthData, rpId: string): void {
  const want = createHash("sha256").update(rpId).digest();
  if (!timingSafeEqual(Buffer.from(auth.rpIdHash), want)) throw new Error(`the passkey isn't for ${rpId}`);
  if (!auth.up) throw new Error("the user wasn't present");
  // User verification: a PIN or biometric, not just a tap. An approval should prove who, not just that someone was there.
  if (!auth.uv) throw new Error("the user wasn't verified (no PIN or biometric)");
}

// ---------- registration and assertion ----------

export interface StoredPasskey {
  /** Credential ID, base64url. */
  id: string;
  /** Who this passkey belongs to: shown as approved_by "passkey:<approver>". */
  approver: string;
  alg: CoseAlg;
  /** SubjectPublicKeyInfo, PEM. Public: anyone may hold it to check approvals. */
  public_key_pem: string;
  sign_count: number;
  created_at: string;
}

export interface RegistrationResponse {
  id: string;
  attestationObject: string;
  clientDataJSON: string;
}

export function verifyRegistration(
  r: RegistrationResponse,
  expected: { challenge: Uint8Array; origin: string; rpId: string; approver: string },
): StoredPasskey {
  checkClientData(b64url.decode(r.clientDataJSON), "webauthn.create", expected.challenge, expected.origin);
  const att = decodeCbor(b64url.decode(r.attestationObject)).value;
  if (!(att instanceof Map)) throw new Error("attestationObject isn't a CBOR map");
  const authData = att.get("authData");
  if (!(authData instanceof Uint8Array)) throw new Error("attestationObject has no authData");
  const auth = parseAuthData(authData);
  checkRp(auth, expected.rpId);
  if (!auth.credentialId || !auth.cosePublicKey) throw new Error("registration carries no credential");
  if (b64url.encode(auth.credentialId) !== r.id) throw new Error("credential ID doesn't match the authenticator data");
  const { key, alg } = coseToKey(auth.cosePublicKey);
  return {
    id: r.id,
    approver: expected.approver,
    alg,
    public_key_pem: key.export({ type: "spki", format: "pem" }).toString(),
    sign_count: auth.signCount,
    created_at: new Date().toISOString(),
  };
}

export interface AssertionResponse {
  id: string;
  authenticatorData: string;
  clientDataJSON: string;
  signature: string;
}

/** Check a passkey signature. Returns the new signature counter; throws with the reason when it doesn't verify. */
export function verifyAssertion(
  a: AssertionResponse,
  pk: StoredPasskey,
  expected: { challenge: Uint8Array; origin: string; rpId: string },
): number {
  if (a.id !== pk.id) throw new Error("signed with a different passkey");
  const clientData = b64url.decode(a.clientDataJSON);
  checkClientData(clientData, "webauthn.get", expected.challenge, expected.origin);
  const authData = b64url.decode(a.authenticatorData);
  const auth = parseAuthData(authData);
  checkRp(auth, expected.rpId);
  const signed = Buffer.concat([authData, createHash("sha256").update(clientData).digest()]);
  const key = createPublicKey(pk.public_key_pem);
  if (!verifySig(pk.alg, key, signed, b64url.decode(a.signature))) throw new Error("the signature doesn't verify");
  // §7.2 step 21: a counter that doesn't move forward can mean a cloned authenticator. Synced passkeys report 0.
  if ((auth.signCount !== 0 || pk.sign_count !== 0) && auth.signCount <= pk.sign_count) {
    throw new Error("the passkey's signature counter went backwards: it may have been cloned");
  }
  return auth.signCount;
}

/** The terms hash (64 hex) as the 32 bytes the passkey signs as its challenge. */
export function termsChallenge(termsSha256: string): Uint8Array {
  if (!/^[0-9a-f]{64}$/.test(termsSha256)) throw new Error("not a terms hash");
  return new Uint8Array(Buffer.from(termsSha256, "hex"));
}

export function newChallenge(): Uint8Array {
  return new Uint8Array(randomBytes(32));
}

// ---------- the approvers' passkeys, in <home>/passkeys.json ----------

export class PasskeyStore {
  private readonly path: string;
  constructor(homeDir: string) {
    this.path = join(homeDir, "passkeys.json");
  }
  list(): StoredPasskey[] {
    if (!existsSync(this.path)) return [];
    return (JSON.parse(readFileSync(this.path, "utf8")) as { passkeys: StoredPasskey[] }).passkeys ?? [];
  }
  get(id: string): StoredPasskey | undefined {
    return this.list().find((p) => p.id === id);
  }
  private save(all: StoredPasskey[]) {
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify({ passkeys: all }, null, 2), { mode: 0o600 });
    renameSync(tmp, this.path);
  }
  add(pk: StoredPasskey) {
    const all = this.list().filter((p) => p.id !== pk.id);
    all.push(pk);
    this.save(all);
  }
  setCount(id: string, count: number) {
    const all = this.list();
    const p = all.find((x) => x.id === id);
    if (p) {
      p.sign_count = count;
      this.save(all);
    }
  }
}
