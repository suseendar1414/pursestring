import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { AuthorizationDecision, AuthorizationRequest } from "./governance.js";

/**
 * Airwallex Issuing remote authorization: with it switched on, Airwallex asks this server about every charge on a
 * PurseString card and waits for AUTHORIZED or DECLINED (POST /api/v1/issuing/config/update, remote_auth).
 *
 * Request format, as far as it can be checked from here: Airwallex's OpenAPI spec (2026-08-21) has the config
 * (url, enabled, default_action, version 1|2, shared_secret) and the decision it records on the transaction
 * (remote_auth.response AUTHORIZED|DECLINED, reason). The payload and signature come from a public run against the
 * Airwallex sandbox: headers x-nonce ("<unix ms>.<random>") and x-signature (base64 HMAC-SHA256 of the nonce with
 * the shared secret); body version, card_id, transaction_type, transaction_amount (decimal), transaction_currency,
 * merchant.name and merchant.category_code, card_transaction_id, and card_transaction_event_id (v2) or
 * transaction_id (v1). Airwallex's own remote-auth guide wasn't reachable when this was written: check it before
 * going live.
 *
 * The signature covers the nonce, not the body, so each nonce is accepted once: a replayed nonce with another body
 * is refused. Anything unreadable is declined. Set default_action DECLINED in Airwallex too, so a timeout fails closed.
 */

export const NONCE_WINDOW_MS = 5 * 60_000;
/** Money coming back to the card: approved without counting against anything. */
const CREDIT_TYPES = new Set(["REFUND", "REVERSAL", "CREDIT", "CREDIT_VOUCHER"]);

export interface AirwallexRemoteAuthPayload {
  version?: number;
  card_id?: string;
  transaction_type?: string;
  transaction_amount?: number | string;
  transaction_currency?: string;
  card_transaction_id?: string;
  card_transaction_event_id?: string;
  transaction_id?: string;
  merchant?: { name?: string; category_code?: string; id?: string };
}

export class NonceGuard {
  private readonly seen = new Map<string, number>();

  /** Null when the request is genuine, fresh and not seen before; otherwise why not. */
  check(secret: string, headers: IncomingHttpHeaders, now = Date.now()): string | null {
    const nonce = String(headers["x-nonce"] ?? "");
    const sig = String(headers["x-signature"] ?? "");
    if (!nonce || !sig) return "missing x-nonce or x-signature";
    const want = createHmac("sha256", secret).update(nonce).digest();
    const got = Buffer.from(sig, "base64");
    if (got.length !== want.length || !timingSafeEqual(got, want)) return "bad signature";
    const sent = Number(nonce.split(".", 1)[0]);
    if (!Number.isFinite(sent) || Math.abs(now - sent) > NONCE_WINDOW_MS) return "stale nonce";
    for (const [n, at] of this.seen) if (now - at > NONCE_WINDOW_MS * 2) this.seen.delete(n);
    if (this.seen.has(nonce)) return "nonce already used";
    this.seen.set(nonce, now);
    return null;
  }
}

/** Read the payload into PurseString's authorization request; a reason string when it can't be read. */
export function toAuthorizationRequest(p: AirwallexRemoteAuthPayload): AuthorizationRequest | string {
  if (!p.card_id) return "no card_id";
  const amount = Math.abs(Number(p.transaction_amount));
  if (p.transaction_amount === undefined || p.transaction_amount === "" || !Number.isFinite(amount)) return "no readable transaction_amount";
  if (!p.transaction_currency) return "no transaction_currency";
  return {
    card_token: p.card_id,
    amount,
    currency: p.transaction_currency,
    merchant: p.merchant?.name ?? "",
    ...(p.merchant?.id ? { merchant_id: p.merchant.id } : {}),
    ...(p.merchant?.category_code ? { mcc: p.merchant.category_code } : {}),
    // The charge's ID, shared by its authorization and clearing, so a retry or a clearing updates the one hold.
    ...(p.card_transaction_id ? { transaction_id: p.card_transaction_id } : {}),
  };
}

export function isCredit(p: AirwallexRemoteAuthPayload): boolean {
  return CREDIT_TYPES.has(String(p.transaction_type ?? "").toUpperCase());
}

/** The answer Airwallex expects: the event's ID back, and AUTHORIZED or DECLINED. */
export function remoteAuthAnswer(p: AirwallexRemoteAuthPayload, approved: boolean, reason: string) {
  const idField = (p.version ?? 2) >= 2 ? "card_transaction_event_id" : "transaction_id";
  return { [idField]: p[idField] ?? "", response_status: approved ? "AUTHORIZED" : "DECLINED", status_reason: reason.slice(0, 200) };
}

export function decideRemoteAuth(
  p: AirwallexRemoteAuthPayload,
  authorize: (req: AuthorizationRequest) => AuthorizationDecision,
): { answer: ReturnType<typeof remoteAuthAnswer>; decision?: AuthorizationDecision } {
  if (isCredit(p)) return { answer: remoteAuthAnswer(p, true, "Money back to the card.") };
  const req = toAuthorizationRequest(p);
  if (typeof req === "string") return { answer: remoteAuthAnswer(p, false, `Unreadable request: ${req}.`) };
  const decision = authorize(req);
  return { answer: remoteAuthAnswer(p, decision.approved, decision.reason), decision };
}
