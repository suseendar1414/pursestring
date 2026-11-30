import { toMajor, toMinor } from "../money.js";
import type { CardDetails } from "../types.js";
import { basicAuth, callRail } from "./http-json.js";
import type { CardAdapter, PayoutRequest, PayoutResult } from "./types.js";

export interface ModernTreasuryOptions {
  organizationId: string;
  apiKey: string;
  /** The internal account (your bank account in Modern Treasury) the money leaves from. */
  originatingAccountId: string;
  /** Payment type: ach, wire, rtp, sepa, ... Must suit both accounts. */
  paymentType?: string;
}

interface PaymentOrder {
  id: string;
  status: string;
}

/**
 * Modern Treasury payment orders (https://docs.moderntreasury.com/payments/reference/create-payment-order).
 * Sends a credit (ACH by default) from your internal account to the vendor's external account listed under payees
 * in policies.yaml. The intent ID is the Idempotency-Key, so a retried call can't create a second payment order.
 * Whether money really moves depends on the organization: a sandbox organization never touches a bank.
 */
export class ModernTreasuryAdapter implements CardAdapter {
  readonly name = "modern_treasury";
  readonly kind = "payout" as const;
  readonly payeeField = "modern_treasury_account" as const;
  private readonly baseUrl = "https://app.moderntreasury.com";

  constructor(private readonly opts: ModernTreasuryOptions) {}

  private headers(idempotencyKey?: string): Record<string, string> {
    return {
      Authorization: basicAuth(this.opts.organizationId, this.opts.apiKey),
      "Content-Type": "application/json",
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    };
  }

  async sendPayout(req: PayoutRequest): Promise<PayoutResult> {
    const receiving = req.payee.modern_treasury_account;
    if (!receiving) throw new Error("No modern_treasury_account on this payee.");
    const cur = req.currency.toUpperCase();
    const po = await callRail<PaymentOrder>("Modern Treasury", `${this.baseUrl}/api/payment_orders`, {
      method: "POST",
      headers: this.headers(req.intent_id),
      body: JSON.stringify({
        type: this.opts.paymentType ?? "ach",
        direction: "credit",
        amount: toMinor(req.amount, cur),
        currency: cur,
        originating_account_id: this.opts.originatingAccountId,
        receiving_account_id: receiving,
        description: req.note.slice(0, 500),
        metadata: { pursestring_intent_id: req.intent_id, ...(req.approval_sha256 ? { approval_sha256: req.approval_sha256 } : {}) },
      }),
    });
    return { payment_id: po.id, status: po.status };
  }

  /**
   * The originating account's available balance (GET /api/internal_accounts/{id}/balance_reports), in major units:
   * the newest report's current_available, else its closing_available. Payment orders draw on this account.
   */
  async getBalance(currency: string): Promise<number> {
    const cur = currency.toUpperCase();
    type Report = { as_of_date?: string; as_of_time?: string; balances?: { amount: number; currency: string; balance_type: string }[] };
    const reports = await callRail<Report[]>(
      "Modern Treasury",
      `${this.baseUrl}/api/internal_accounts/${encodeURIComponent(this.opts.originatingAccountId)}/balance_reports`,
      { method: "GET", headers: this.headers() },
    );
    const newest = [...reports].sort((a, b) => `${b.as_of_date}T${b.as_of_time ?? ""}`.localeCompare(`${a.as_of_date}T${a.as_of_time ?? ""}`));
    for (const r of newest) {
      const mine = (r.balances ?? []).filter((x) => x.currency.toUpperCase() === cur);
      const hit = mine.find((x) => x.balance_type === "current_available") ?? mine.find((x) => x.balance_type === "closing_available");
      if (hit) return toMajor(hit.amount, cur);
    }
    throw new Error(`Modern Treasury reports no available ${cur} balance for account ${this.opts.originatingAccountId}.`);
  }

  async getPayout(paymentId: string): Promise<PayoutResult> {
    const po = await callRail<PaymentOrder>("Modern Treasury", `${this.baseUrl}/api/payment_orders/${encodeURIComponent(paymentId)}`, {
      method: "GET",
      headers: this.headers(),
    });
    return { payment_id: po.id, status: po.status };
  }

  private cardless(): never {
    throw new Error("The modern_treasury rail pays the vendor's bank account and issues no card. Call send_payment instead.");
  }

  async issueCard(): Promise<CardDetails> {
    this.cardless();
  }

  async getCard(): Promise<CardDetails> {
    this.cardless();
  }
}
