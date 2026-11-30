import type { CardDetails, CardReference, Payee, PayeeDestinationField } from "../types.js";

export interface IssueCardRequest {
  intent_id: string;
  /** Spend limit in major units (e.g. 15.00). */
  amount: number;
  currency: string;
  vendor_domain: string;
  /** Single-use cards close after one authorization; recurring cards stay merchant-locked. */
  single_use: boolean;
  memo: string;
  /** Merchant category codes the card may be charged under, from cards.merchants. Rails that can, set them on the card. */
  mcc?: string[];
  /** Airwallex merchant brand IDs the card may be charged by, from cards.merchants. */
  merchant_brand_ids?: string[];
  /** Single-use cards: no authorization after this time (ISO 8601). Rails that can, set it on the card. */
  valid_until?: string;
  /** Refuse charges in any other currency than `currency`, on rails that can (cards.lock_currency). */
  lock_currency?: boolean;
  /** The approved terms' hash. Rails with metadata store it on the card, so the issuer's record shows what was approved. */
  approval_sha256?: string;
}

export interface PayoutRequest {
  intent_id: string;
  /** Amount in major units (e.g. 15.00). */
  amount: number;
  currency: string;
  payee: Payee;
  /** Shown to the vendor with the payment. */
  note: string;
  /** The approved terms' hash. Rails with metadata store it on the payment. */
  approval_sha256?: string;
}

export interface PayoutResult {
  payment_id: string;
  status: string;
  /** Why a failed payment failed, as the rail names it (Airwallex: failure.code). */
  failure_code?: string;
}

/**
 * A payment rail. PurseString decides; the adapter only moves money.
 * Add a rail by implementing these two methods (see CONTRIBUTING.md).
 */
export interface CardAdapter {
  readonly name: string;
  /**
   * "card" rails mint virtual cards; "payout" rails send money straight to the vendor's account on file
   * (PayPal, Venmo, Stripe Connect, RazorpayX, Modern Treasury, Airwallex); "bank_transfer" rails move money by ACH / wire / SEPA;
   * "x402" pays an HTTP 402 resource in USDC (see src/x402.ts).
   */
  readonly kind: "card" | "payout" | "bank_transfer" | "x402";
  issueCard(req: IssueCardRequest): Promise<CardDetails>;
  /** Re-fetch full card details from a stored reference, used to replay idempotent requests. */
  getCard(ref: CardReference): Promise<CardDetails>;
  /** Close a card so it can't be used again. Called when a single-use card's time is up. */
  closeCard?(ref: CardReference): Promise<void>;
  /** Stop a card working without closing it. Called when the kill switch halts the card's agent. */
  freezeCard?(ref: CardReference): Promise<void>;
  /** Let a frozen card work again. Called when that halt is lifted. */
  unfreezeCard?(ref: CardReference): Promise<void>;
  /** Payout rails: which payee field in policies.yaml holds this rail's destination. */
  readonly payeeField?: PayeeDestinationField;
  /** Payout rails: send the approved amount to the payee. Must be idempotent on intent_id. */
  sendPayout?(req: PayoutRequest): Promise<PayoutResult>;
  /** The account's available balance in a currency, in major units, for hard_limits.reserve_floor. */
  getBalance?(currency: string): Promise<number>;
  /** Payout rails: the payment's current status. */
  getPayout?(paymentId: string): Promise<PayoutResult>;
}
