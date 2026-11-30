# How PurseString works

PurseString is a control plane. Agents talk to it over MCP; it talks to a payment rail through an adapter. Money only moves after a decision has been made and written down.

```mermaid
sequenceDiagram
  participant A as Agent
  participant S as PurseString
  participant H as Human (Slack)
  participant R as Card rail
  A->>S: submit_purchase_intent(goal, amount, vendor, recurring, alternatives)
  S->>S: idempotency key, policy rules, audit log
  alt auto-approved
    S-->>A: approved
  else needs a human
    S->>H: approval request + one-time code
    S-->>A: pending_approval
    A->>S: get_intent_status(wait_seconds=300)
    H->>S: Slack Approve, or pursestring approve int_... --code
    S-->>A: approved
  end
  A->>S: request_ephemeral_card(intent_id)
  S->>R: single-use card, capped at amount
  R-->>S: card
  S-->>A: card
  Note over A,S: checkout hangs, agent retries
  A->>S: request_ephemeral_card(intent_id)
  S->>R: fetch existing card by token
  S-->>A: same card, replayed: true (no new charge)
```

## Rail routing

At submit time, policy picks the rail for the purchase from `routes` in `policies.yaml` (first match on amount, vendor and recurrence, else `adapter.type`). The rail is recorded on the intent, shown to the approver in Slack, and returned to the agent. A purchase routed to a bank-transfer rail never gets a card.

| Rail | Kind | Status |
|---|---|---|
| `mock` | card | ✅ test cards, no network |
| `lithic` | card | ✅ sandbox and production, JIT authorization via ASA |
| `privacy` | card | ✅ Privacy.com cards funded from the user's own bank account (production only, no real-time authorization) |
| `airwallex` | card | ✅ Airwallex Issuing cards in 50+ countries, demo and production (no real-time authorization yet; not yet tested against a live account) |
| `airwallex_payouts` | payout | ✅ Airwallex transfers to a beneficiary saved in Airwallex, from the policy's payee directory, sandbox and production (not yet tested against a live account) |
| `paypal` | payout | ✅ pays the vendor's PayPal or Venmo account from the policy's payee directory, sandbox and production ([setup](paypal.md)) |
| `highnote` | card | planned (commercial charge cards) |
| `marqeta` | card | planned (JIT funding) |
| `amex` | card | planned (Amex single-use virtual numbers on a corporate line) |
| `network_token` | card | planned (the user's own Visa / Mastercard via Visa Intelligent Commerce and Mastercard Agent Pay, [#20](https://github.com/suseendar1414/pursestring/issues/20)) |
| `ach` | bank transfer | planned (ACH / wire / SEPA via treasury APIs) |

A planned rail can already be named in `routes`; a purchase routed to it stops with an error that links to its issue, instead of silently falling back to another rail.

## Just-in-time authorization

Issuing a card capped at the amount is the first line of defence. The second is answering the issuer's real-time authorization webhook. When a merchant charges a PurseString card, the issuer asks *"Merchant X wants $45 on card Y. Approve?"* and PurseString checks the charge against the intent the card was issued for:

```mermaid
sequenceDiagram
  participant M as Merchant
  participant N as Visa / Mastercard
  participant I as Issuer (Lithic)
  participant S as PurseString
  M->>N: charge $15.00 on card ••4242
  N->>I: authorization request
  I->>S: POST /jit/lithic (signed)
  S->>S: find intent by card, check live, amount, uses, merchant
  S-->>I: { token, result: "APPROVED" }
  I-->>N: approved
  Note over S: decision + latency written to the audit log
```

| Check | Declines with (Lithic ASA result) |
|---|---|
| The card belongs to a PurseString intent that has a card issued | `CARD_PAUSED` |
| A single-use card is still inside its TTL and not closed | `CARD_PAUSED` |
| A single-use card hasn't been charged before | `VELOCITY_EXCEEDED` |
| The amount is within the approved amount (+ `jit.tolerance_percent`); for subscriptions, within the monthly cap | `INSUFFICIENT_FUNDS` |
| The merchant descriptor mentions the vendor (`jit.require_merchant_match`, on by default; a missing descriptor is declined) | `UNAUTHORIZED_MERCHANT` |
| A subscription card is only charged by the merchant (ID and category) that first charged it | `UNAUTHORIZED_MERCHANT` |

Decisions are local (one locked JSON read) and take a few milliseconds, well inside Lithic's 6-second limit. Requests must carry a valid [Standard Webhooks](https://www.standardwebhooks.com) signature made with your Lithic ASA HMAC key (`LITHIC_WEBHOOK_SECRET`). Other rails can call the generic `POST /jit/authorize` with the admin token. To try it locally on the mock rail: `pursestring simulate-charge <intent_id> <amount>`.

## Holds and captures

An approved authorization is a hold, not a charge. Lithic later reports what happened to it on the same transaction (the ASA request's `token`), and PurseString applies those events to the hold it approved:

| Lithic event | What PurseString does |
|---|---|
| `CLEARING`, `FINANCIAL_AUTHORIZATION` | Records what was captured. A capture smaller than the hold keeps the rest held, because a split shipment can capture it later; it stops counting when the issuer releases it, when a capture uses it up, or `jit.partial_capture_hold_days` (default 7) after the first capture. A bigger capture (a tip) counts what was really taken. |
| `AUTHORIZATION_REVERSAL`, `VOID` | Frees that much of the hold, or all of it when the event has no amount. |
| `AUTHORIZATION_EXPIRY` | Frees whatever is still held. |

What that changes:

- **Recurring cards** are capped on what was captured plus what is still held, so a released hold or a final smaller capture gives room back under the monthly cap.
- **Re-authorizations** of the same transaction (the issuer asking again about the same `token`) replace that transaction's hold instead of adding a second one, so they aren't counted twice against the monthly cap and don't use up a single-use card. The new amount is the hold's new total and is held to the same limit. Once a capture or release has landed on the transaction, a further authorization counts on its own.
- **Single-use cards** are used up by a hold that's still open or captured, not by one the merchant released, so a hotel or gas station that drops a hold and places a new one isn't refused by PurseString. Lithic's own `SINGLE_USE` cards close at the issuer after their first approved authorization, so on Lithic the issuer may still decline that second hold.
- **The daily budget** reserves a single-use card's limit until its charge is captured, then counts what was captured plus any part still held. A single-use card that expires or closes with no approved charge (or only released ones) gives its limit back, when every charge on it had to pass PurseString's real-time check: the mock rail, and Lithic with ASA set up (`jit.enabled` and `LITHIC_WEBHOOK_SECRET`). On rails without that check (Privacy, Airwallex) the limit stays reserved, since a charge could have happened that PurseString never saw. Recurring cards keep their limit reserved, since they can still renew. A card being issued or a payout being sent counts from the moment it starts, so parallel requests can't overspend between the check and the rail call.
- **Refunds** are checked against what was captured, not the hold.

Events arrive on `POST /webhooks/lithic` with refunds (same subscription, same `LITHIC_EVENTS_SECRET`). Each event's ID is applied once, so Lithic re-sending the whole event list is harmless. An event for a hold PurseString didn't approve is logged as `settlement_unmatched` and changes nothing. Other rails, or a person, can call `POST /settlements` with the admin token: `{"event_id": "...", "kind": "capture", "amount": 12.00, "transaction_id": "..."}` (`kind` is `capture` or `release`; add `"final": true` to a capture when no more captures will come, which frees the rest of the hold now; `card_token` works instead of `transaction_id` when the card has exactly one open hold). Pass `transaction_id` to `POST /jit/authorize` so later events can find the hold.

## Short-lived cards

Single-use cards close `cards.ttl_minutes` (default 10) after issue. JIT authorization declines them from that moment, `request_ephemeral_card` stops replaying them, and a background sweep closes them at the rail. Approved subscriptions get a merchant-locked card with a monthly cap instead, since they have to keep renewing.

## Refunds

When a merchant refunds a purchase, PurseString records it against the intent that paid for it and gives that money back to the agent's daily budget. The original intent is never edited: the refund is added next to it (`refunds`, `refunded_total`, `refund_status` of `partially_refunded` or `refunded`), so the log shows both what was spent and what came back.

- **Where refunds come from.** Lithic sends a signed `RETURN` event to `POST /webhooks/lithic` (subscribe to transaction events and set `LITHIC_EVENTS_SECRET` to that subscription's secret). Other rails, or a person, can call `POST /refunds` with the admin token: `{"refund_id": "...", "amount": 6.00, "intent_id": "int_..."}` (or `card_token`).
- **Only settled refunds count.** A credit authorization can still fall through, so budget comes back on the settled return, never on the agent's say-so.
- **Retries are harmless.** Each refund carries the issuer's ID. The same ID twice is recorded once.
- **Never more than was charged.** Refunds that would add up past the charge aren't credited. Neither are refunds on cards PurseString didn't issue. Both are logged and sent to Slack or Discord for a person to check.
- **Everyone hears about it.** A credited refund posts to Slack or Discord with the amount, the intent and today's spend. Set `REFUND_WEBHOOK_URL` to also get a JSON `intent.refunded` (or `refund.needs_review`) event, signed with [Standard Webhooks](https://www.standardwebhooks.com) headers using `REFUND_WEBHOOK_SECRET`. The agent sees `refund_status` in `get_intent_status`.

Budget comes back on the day the card was issued, since that's the day it counted against. The intent's `status` doesn't change, so a partly refunded subscription card keeps working.

## The intent

| Field | Why it's required |
|---|---|
| `agent_id`, `task_id` | Who is spending, for what. Half of the idempotency key, and the unit for daily budgets. |
| `line_item_id` (optional) | Set it when one task buys the same thing more than once on purpose (`seat-1`, `seat-2`). It joins the idempotency key, so each line item is its own purchase and a retry of one line item is still deduplicated. |
| `task_goal` | Forces the agent to state the purpose. Goes in the approval message and the log. |
| `vendor_domain`, `amount`, `currency` | What the card will be locked to. |
| `is_recurring` | Subscriptions are the highest-risk spend because they keep charging. They always go to a human by default. |
| `alternatives_attempted` | Did the agent try the free option first? No alternatives means a human looks. |
| `reasoning` (optional) | The agent's step-by-step reasoning, stored verbatim in the log. |

## Intent lifecycle

```mermaid
stateDiagram-v2
  [*] --> approved: all rules pass
  [*] --> pending_approval: an approval rule fails
  [*] --> denied: a deny rule fails
  pending_approval --> approved: human approves
  pending_approval --> denied: human denies
  pending_approval --> expired: ttl passes
  approved --> issuing: request_ephemeral_card
  approved --> expired: ttl passes
  issuing --> card_issued
  issuing --> approved: rail error
  card_issued --> card_issued: retry inside window (same card)
  card_issued --> card_issued: JIT authorization (approve / decline)
```

## The decision log

`$PURSESTRING_HOME/decisions.jsonl` is append-only, one JSON object per event. Events: `policy_checked`, `intent_submitted`, `duplicate_intent_blocked`, `human_approved`, `human_denied`, `card_issued`, `card_replayed`, `card_issue_failed`, `jit_authorization`, `card_closed`, `card_close_failed`, `refund_credited`, `refund_duplicate`, `refund_unmatched`, `refund_over_original`, `refund_notify_failed`.

An `intent_submitted` entry carries the full reasoning tree:

```json
{
  "ts": "2026-10-14T20:21:27.411Z",
  "event": "intent_submitted",
  "intent_id": "int_19099cd4d52542c2a33f",
  "idempotency_key": "fba9d925…",
  "intent": { "agent_id": "invoice-bot", "task_id": "102", "amount": 15, "vendor_domain": "pdfocr.io", "is_recurring": true, "…": "…" },
  "reasoning_tree": {
    "goal": "Parse invoice PDF for task #102",
    "alternatives_attempted": ["PyPDF2 (failed OCR)"],
    "agent_reasoning": [],
    "policy_rules": [
      { "rule": "hard_limits.max_amount", "passed": true, "effect": "deny", "detail": "15.00 USD vs hard cap 1000.00 USD" },
      { "rule": "require_approval.recurring", "passed": false, "effect": "require_approval", "detail": "recurring charge: will renew until cancelled" }
    ],
    "decision": "require_approval",
    "summary": "Needs human approval: require_approval.recurring (recurring charge: will renew until cancelled)"
  },
  "status": "pending_approval",
  "policy_file": "/home/me/project/policies.yaml",
  "seq": 2,
  "prev": "sha256:0870ce5a…",
  "hash": "sha256:a68bc3e0…"
}
```

Card events record the rail, the card token and the last four digits. Full card numbers and CVVs are never written to the log or to `state.json`.

### Tamper evidence

Every entry is hash-chained. `seq` counts up from 1, `prev` is the previous entry's `hash`, and `hash` is SHA-256 over the exact line without the `hash` field. Edit, delete, insert or reorder a line and the chain breaks there:

```
$ pursestring verify-log
BROKEN at line 2 (seq 2): hash mismatch: entry was edited
```

`pursestring verify-log` exits 1 on a break. Over HTTP, `GET /audit/verify` with the admin token returns the same report (409 when broken).

Plain SHA-256 catches edits, but anyone who can write the file can rebuild the whole chain. Set `PURSESTRING_AUDIT_KEY` to a secret kept away from the data volume and entries are HMAC-SHA256 instead, so the chain can't be rebuilt without the key. The key is needed again to verify. You can turn a key on for an existing log; the first keyed entry pins everything before it.

Limits: a chain can't tell that the newest entries were cut off the end. `verify-log` prints the head hash, so record it somewhere else (a ticket, a Slack message) when you need to prove later that nothing was dropped. Lines written before chaining existed are reported as `legacy_entries` and are not protected.

### Which rules decided

Every entry carries `policy_hash`: SHA-256 over the policy the deciding process enforced, after defaults and environment overrides are filled in. Comments and key order in `policies.yaml` don't change it; any rule change does. `pursestring policy` prints the hash of the policy in force, so keep `policies.yaml` in version control and you can later match any decision to the exact rules that made it.

Each intent also stores its `evidence`: the policy hash it was ruled on, when it was ruled on (`observed_at`), the vendor, the rail, and where the money would go. For payout rails that's the payee from `policies.yaml` (with a fingerprint of the whole entry); for x402 it's the `payTo`, network, asset and price read from the resource's 402 answer. `human_approved` entries carry `decided_under_policy_hash` too, since the approving terminal may run a different policy file than the server.

### Re-check before money moves

An approval is only as good as the facts it was made on. Right before a card is issued, a payout is sent, an x402 authorization is signed or re-sent, or a governed PayPal tool runs, PurseString checks those facts again:

- If the policy changed since the decision, the intent is ruled on again. A deny now beats the earlier approval, whether a person or the policy approved it.
- The rail must still be the one policy routes the vendor to.
- A payout must still go to the payee the approver saw. A payee swapped or removed in `policies.yaml` refuses the payment.
- An x402 `payTo` must still match the address pinned in `x402.pay_to`.
- The terms must still hash to the `approval_sha256` the approval covers (see below).

A failed re-check denies the intent (`denied_by: policy:execution_recheck`), logs `execution_recheck_failed` with what changed, and returns `stale_evidence` to the agent; nothing is paid. Passing re-checks are logged on the payment entry as `recheck.outcome`: `unchanged`, `re_evaluated` (policy changed, still allowed) or `no_evidence` (an intent from before this version, checked against today's policy only). A payee added to `policies.yaml` after the decision is paid and marked `payee_added_after_decision`, because adding it is itself a human edit. A payout that crashed mid-call and whose payee has since changed is not re-sent anywhere: it returns `outcome_unknown` so a human can check the rail first.

### Approval hash (approval_sha256)

An approval covers one exact set of terms, not just an intent ID. When an intent is ruled on, PurseString hashes its terms (`terms_sha256`): the intent ID, agent, task and line item, the vendor, the amount in whole minor units, the currency, whether it recurs, the rail, the payee's fingerprint, the x402 `payTo`, network, asset and price, or the PayPal tool and its arguments. Change any of them, even by one cent, and the hash changes. The code is in `src/terms.ts`.

- The Slack or Discord message shows the hash, and the Slack Approve button carries it, so pressing it approves exactly the terms in the message. `pursestring approve <id> --terms <hash>` and `POST /intents/:id/approve` with `{"terms_sha256": "..."}` do the same from the terminal and over HTTP. A hash that doesn't match approves nothing (`terms_mismatch`).
- Terms edited after they were shown can't be approved at all.
- The approval stores `approval_sha256`. Auto-approvals get it too.
- Right before money moves, the terms are hashed again. If they no longer match, the re-check fails and nothing is paid.
- The hash goes into the rail's own record where the rail has metadata: Airwallex cards and transfers, Stripe Connect transfers, RazorpayX payouts and Modern Treasury payment orders (`metadata.approval_sha256`). The provider's record then shows which exact terms were approved, and can be checked against the audit log (`human_approved`, `card_issued` and `payment_sent` entries).

## "I never got paid"

A vendor saying a payout never arrived is a classic way to get paid twice: the agent believes the message and pays again while the first payment is still on its way, or after it already landed. PurseString never takes the claim's word:

- **`check_payout`** reads the payment's status from the payout rail itself and says whether it is `in_flight`, `paid` or `failed`. Statuses PurseString doesn't recognize count as in flight, so a status a rail adds later can never trigger a second payment.
- **`replace_payout`** sends one replacement only when a fresh read says the first payment failed in a way where the money came back and the vendor can't hold it. It works on every payout rail:
  - **Airwallex** reports a failure code, which must be in `payouts.safe_failure_codes` (default `CHANNEL_TIMEOUT`, `SYSTEM_ERROR`, `UNABLE_TO_APPLY`).
  - **PayPal, Stripe Connect, RazorpayX and Modern Treasury** report no such code, so the failed status itself decides, from `payouts.safe_statuses`: PayPal `FAILED`, `RETURNED`, `REFUNDED`, `DENIED`, `CANCELED`; Stripe `reversed`; RazorpayX `rejected`, `cancelled`, `failed`, `reversed`; Modern Treasury `cancelled`, `denied`, `failed`, `returned`. PayPal `BLOCKED` and `REVERSED` and Modern Treasury `reversed` are left out on purpose and go to a person.
  - Card rails (Lithic, Privacy, Airwallex cards) and x402 aren't payouts: a charge the merchant says failed is checked with the card's own records instead. The payee and the approved terms (`approval_sha256`) must be unchanged and the agent not halted.
- **Everything else goes to a person**: other failure codes or statuses (a recall, a hold, wrong details, a duplicate). Slack or Discord gets the details. A person can send one replacement anyway with `POST /intents/:id/replace-payout` (admin token). That waives only the failure-code rule: nothing is ever sent while the first payment is in flight or paid, and an intent gets one replacement at most.
- **Exactly once**: the replacement's request ID, `<intent_id>-r1`, is written down before the rail is called. A crash or a lost answer re-sends the same ID, and the rail's own dedupe returns the one transfer.
- The audit log records `payout_checked`, `payout_replaced` (with the failed payment it replaces) and `payout_replacement_refused`.

The failure codes are the ones another team's sandbox runs reported; Airwallex's spec doesn't list them, and its own examples use numeric codes. With codes PurseString doesn't know, a failed payout goes to a person, which is the safe side. Add the codes you see in production to `payouts.safe_failure_codes` once you've checked what each one means.

## Payment adapters

An adapter is two methods:

```ts
interface CardAdapter {
  readonly name: string;
  readonly kind: "card" | "bank_transfer";
  issueCard(req: IssueCardRequest): Promise<CardDetails>;   // create a card capped at req.amount
  getCard(ref: CardReference): Promise<CardDetails>;        // re-fetch a card by token, for replays
  closeCard?(ref: CardReference): Promise<void>;            // close a single-use card when its time is up
}
```

`single_use` on the request tells the adapter whether this is a one-time spend (close after one authorization) or an approved recurring spend (merchant-locked, monthly cap). See [`src/adapters/lithic.ts`](../src/adapters/lithic.ts) for a real one and [`src/adapters/mock.ts`](../src/adapters/mock.ts) for the simplest. Adding a rail is described in [CONTRIBUTING.md](../CONTRIBUTING.md#adding-a-payment-rail).

## Source map

| File | What's in it |
|---|---|
| `src/server.ts` | The four MCP tools and what the agent is told after each call |
| `src/governance.ts` | The control plane: submit, dedupe, issue, replay, approve |
| `src/policy.ts` | Pure rule evaluation, rail routing and domain matching |
| `src/store.ts` | Locked JSON state, idempotency key, audit log |
| `src/holds.ts` | What a hold costs once it is captured, partly captured or released |
| `src/notify.ts` | Slack and Discord webhooks |
| `src/adapters/` | Payment rails (`planned.ts` holds the not-yet-built ones) |
| `src/webhooks.ts` | Standard Webhooks signature verification for issuer callbacks |
| `src/http.ts` | Streamable HTTP transport, the approval API and the JIT endpoints |
| `src/index.ts` | CLI entry point |
