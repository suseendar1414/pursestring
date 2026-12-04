# Policy reference

PurseString reads one YAML file, `policies.yaml`. Every key is optional; anything you leave out uses the default shown here. Start from the commented example with `pursestring init`, and check what's active with `pursestring policy`.

## How a decision is made

Every rule is evaluated for every intent and recorded in the audit log, pass or fail. Then:

1. If any **deny** rule fails, the intent is **denied**. Nobody can approve it.
2. Otherwise, if any **approval** rule fails, the intent is **paused for a human**.
3. Otherwise it's **auto-approved** and a card can be issued.

| Rule | Fails when | Effect |
|---|---|---|
| `hard_limits.max_amount` | amount is over the hard cap | deny |
| `hard_limits.velocity` | the agent already submitted `max_intents` new intents in the last `window_minutes`, any vendor | deny |
| `vendors.blocklist` | vendor matches the blocklist | deny |
| `currency` | intent currency differs from the policy currency | deny |
| `intent.task_goal` | goal is shorter than `intent.min_goal_length` | human |
| `intent.alternatives_attempted` | no alternatives listed (if `require_alternatives`) | human |
| `require_approval.recurring` | `is_recurring: true` | human |
| `require_approval.over_amount` | amount is over the approval threshold | human |
| `vendors.allowlist` | vendor isn't allowlisted (if `non_allowlisted_vendor`) | human |
| `hard_limits.per_agent_daily_budget` | this spend would take the agent over today's budget | human |
| `auto_approve` | spend falls outside the auto-approve envelope | human |

Auto-approvals are checked again against the daily budget when the card is requested, so two quick purchases can't both slip under it. After a card is issued, every charge on it is checked again in real time; see [just-in-time authorization](how-it-works.md#just-in-time-authorization).

## Full schema with defaults

```yaml
version: 1
currency: USD                     # one currency per policy

vendors:
  allowlist: []                   # e.g. [openai.com, "*.github.com"]
  blocklist: []

auto_approve:
  max_amount: 20                  # strictly under this
  require_allowlisted_vendor: true
  allow_recurring: false

require_approval:
  over_amount: 50
  recurring: true
  non_allowlisted_vendor: true

hard_limits:
  max_amount: 1000
  per_agent_daily_budget: 200     # sum of cards issued to one agent_id since 00:00 UTC
  velocity:                       # how many new intents one agent may submit, across all vendors (see below)
    enabled: true
    max_intents: 20
    window_minutes: 10            # rolling window
  # reserve_floor:                # off unless set: keep live cash above a floor (see below)
  #   amount: 20000
  #   currency: USD
  #   source: airwallex           # airwallex | airwallex_payouts
  #   ring_fence: 25000           # optional: the most of the balance agents may touch

taint:                            # spends after reading untrusted content need a human (see below)
  enabled: true
  mode: require_approval          # require_approval | deny
  window_minutes: 60              # at most 1440
  scope: agent                    # agent | task
  x402_responses: true            # an x402_fetch answer marks the agent

teams: []                         # shared team budgets: [{name, agents, daily_budget, monthly_budget, on_exceed}] (see below)

intent:
  require_alternatives: true
  min_goal_length: 15

idempotency:
  window_minutes: 30

approvals:
  ttl_minutes: 1440               # pending/approved intents expire after this
  # require_code: true            # terminal approvals need the code sent to Slack/Discord (default: on when either is set)
  slack_approvers: []             # Slack user IDs allowed to press Approve; empty = anyone in the channel
  passkeys:
    enabled: false                # approve on a web page by signing the terms hash with a passkey (needs PURSESTRING_PUBLIC_URL)
    required: false               # every approval must be a passkey signature; Slack, CLI and HTTP can then only deny

notifications:
  slack_webhook_url:              # or SLACK_WEBHOOK_URL
  discord_webhook_url:            # or DISCORD_WEBHOOK_URL

adapter:
  type: mock                      # default rail: mock | lithic | privacy | airwallex | paypal | highnote | marqeta | amex | network_token | ach
  lithic:
    environment: sandbox          # sandbox | production
  airwallex:                       # used by both the airwallex (cards) and airwallex_payouts rails
    environment: sandbox          # sandbox (Airwallex demo) | production
    cardholder_id:                # or AIRWALLEX_CARDHOLDER_ID
    created_by:                   # full legal name of the person requesting cards (default "PurseString")
    account_id:                   # or AIRWALLEX_ACCOUNT_ID; only when one API key covers several accounts
    payout_reason:                # reason on each transfer (default professional_business_services)
    transfer_method:              # LOCAL | SWIFT; unset = the beneficiary's first saved method
  paypal:
    environment: sandbox          # sandbox | production

payees: []                        # where payout rails send money, per vendor (see below)

kill_switch:
  loop_detection:
    enabled: true                 # halt an agent that keeps re-buying the same thing (see below)
    window_minutes: 10
    max_similar: 5
    amount_tolerance_percent: 10
  strikes:
    enabled: true                 # halt an agent whose purchases the policy keeps denying (see below)
    max_denials: 5
    window_minutes: 60

agents:                           # verified agent identity (see below); off when no keys are listed
  # require_key: true             # refuse callers without a key (default: on once keys are listed)
  keys: []                        # [{agent_id, key_sha256 | key_env}]

routes: []                        # see "Rail routing" below

cards:
  ttl_minutes: 10                 # single-use cards close this long after issue
  lock_currency: true             # the card refuses other currencies, on rails that can (Airwallex)
  merchants: []                   # per vendor: [{vendor, mcc: ["5734"], airwallex_brand_ids: [...]}] (see below)

jit:
  enabled: true                   # answer the issuer's real-time authorization webhook
  tolerance_percent: 0            # allow this much over the approved amount
  require_merchant_match: true    # decline when the descriptor doesn't mention the vendor
  partial_capture_hold_days: 7    # after a partial capture, keep the rest held this long (split shipments); 0 = a capture ends the hold
```

## Rail routing

Each route can match on `min_amount` (inclusive), `max_amount` (exclusive), `recurring` and `vendors` (allowlist syntax). The first route whose conditions all match picks the rail; with no match, `adapter.type` is used.

```yaml
routes:
  - rail: ach                     # big B2B invoices where cards aren't accepted
    min_amount: 1000
  - rail: amex                    # the company's corporate Amex line
    vendors: ["*.salesforce.com"]
  - rail: lithic                  # everything else under $500 on BaaS virtual cards
    max_amount: 500
```

`privacy` issues [Privacy.com](https://privacy.com) cards funded from the user's own bank account or debit card; set `PRIVACY_API_KEY`. Privacy.com has no sandbox, so these are real cards, and it only takes whole-dollar limits, so a $12.40 approval gets a $13 cap. It also has no real-time authorization hook, so the `jit` checks don't apply to it.

`airwallex` issues [Airwallex Issuing](https://www.airwallex.com/docs/issuing) virtual cards, which work for businesses outside the US (Airwallex issues in 50+ countries, including the UK, the EEA, Australia, Canada, Hong Kong, Singapore and New Zealand). Set `AIRWALLEX_CLIENT_ID`, `AIRWALLEX_API_KEY` and `AIRWALLEX_CARDHOLDER_ID`; the key needs Issuing and card-details access, and the cardholder must be `READY`. Set `adapter.airwallex.created_by` to the full legal name of the person requesting the cards, which is what Airwallex asks for in that field. Cards are capped in the purchase's own currency, so a EUR approval gets a EUR limit. One-time spends get a single-use card; recurring spends get a multi-use card with a monthly cap, which unlike Lithic is not locked to one merchant. `adapter.airwallex.environment` defaults to `sandbox`, which is Airwallex's demo environment (`api-demo.airwallex.com`, the host Airwallex's own SDK and developer MCP server use; set `adapter.airwallex.base_url: https://api.sandbox.airwallex.com` for the newer sandbox hostname). Airwallex keys don't say which environment they belong to, but a production key can't log in to the sandbox, so nothing real moves until you set `environment: production`. Airwallex's real-time authorization (Remote Authorization) isn't wired up yet, so the `jit` checks don't apply to it.

`paypal` doesn't issue a card. It pays the vendor directly with [PayPal Payouts](https://developer.paypal.com/docs/api/payments.payouts-batch/v1/), to the vendor's PayPal or Venmo account listed under `payees`. The agent calls `send_payment` instead of `request_ephemeral_card` and never chooses the recipient, so a vendor with no `payees` entry can't be paid this way. Each intent is paid at most once. Set `PAYPAL_CLIENT_ID` and `PAYPAL_CLIENT_SECRET`; `adapter.paypal.environment` defaults to `sandbox`. Payouts are one-off, so route recurring spend to a card rail. Step-by-step sandbox setup: [paypal.md](paypal.md).

```yaml
payees:
  - vendor: pdfocr.io             # same pattern syntax as the allowlist
    receiver: billing@pdfocr.io   # PayPal email, phone or PayPal account ID
    type: EMAIL                   # EMAIL | PHONE | PAYPAL_ID
    wallet: PAYPAL                # PAYPAL | VENMO
```

Four more payout rails work the same way: the agent calls `send_payment`, the money goes only to the destination on file under `payees`, and each intent is paid at most once (the intent ID is the provider's idempotency key). Each rail reads its own field on a payee entry, so one vendor can have entries for several rails; the first entry for the vendor that has the rail's field is used. None of them has been run against a live account yet: they're built from each provider's API reference and tested against stubbed responses.

| Rail | Pays | Payee field | Credentials |
|---|---|---|---|
| `stripe_connect` | A [Stripe Connect transfer](https://docs.stripe.com/api/transfers/create) from your platform balance to the vendor's connected account. Stripe pays that account out to its bank on its own schedule. | `stripe_account: acct_...` | `STRIPE_SECRET_KEY`. Only test-mode keys (`sk_test_`, `rk_test_`) unless `adapter.stripe_connect.environment: production`. |
| `razorpayx` | A [RazorpayX payout](https://razorpay.com/docs/api/x/payouts/) in INR from your RazorpayX account to the vendor's bank account or UPI ID. Low-balance payouts fail instead of queueing. | `razorpayx_fund_account: fa_...` | `RAZORPAYX_KEY_ID`, `RAZORPAYX_KEY_SECRET`, `RAZORPAYX_ACCOUNT_NUMBER` (or `adapter.razorpayx.account_number`). Only `rzp_test_` keys unless `adapter.razorpayx.environment: production`. `adapter.razorpayx.mode` is `IMPS` by default (`NEFT`, `RTGS`, `UPI`). |
| `modern_treasury` | A [Modern Treasury payment order](https://docs.moderntreasury.com/payments/reference/create-payment-order) (ACH credit by default) from your internal account to the vendor's external account. | `modern_treasury_account: <external account ID>` | `MODERN_TREASURY_ORGANIZATION_ID`, `MODERN_TREASURY_API_KEY`, `MODERN_TREASURY_ORIGINATING_ACCOUNT_ID` (or `adapter.modern_treasury.originating_account_id`). `adapter.modern_treasury.payment_type` is `ach` by default. Whether real money moves depends on the organization: use a sandbox organization to test. |
| `airwallex_payouts` | An [Airwallex transfer](https://www.airwallex.com/docs/payouts) from your Airwallex balance to a beneficiary you already saved (and ideally verified) in Airwallex. No currency conversion: the intent's currency must be the beneficiary's account currency and a balance you hold, and Airwallex's transfer fee is charged to you on top (`fee_paid_by: PAYER`). The transfer method is the beneficiary's own (`LOCAL` or `SWIFT`) unless `adapter.airwallex.transfer_method` says otherwise. | `airwallex_beneficiary: <beneficiary ID>` | `AIRWALLEX_CLIENT_ID`, `AIRWALLEX_API_KEY` (the same as the card rail; no cardholder needed). Sandbox unless `adapter.airwallex.environment: production`. |

```yaml
routes:
  - rail: stripe_connect
    vendors: ["pdfocr.io"]
  - rail: razorpayx
    vendors: ["*.in"]
payees:
  - vendor: pdfocr.io
    stripe_account: acct_1Nv0FGQ9RKHgCVdK
  - vendor: gstfiling.in
    razorpayx_fund_account: fa_00000000000001
  - vendor: acme-supplies.com
    modern_treasury_account: 0f8e3719-3dfd-4613-9bbf-c0333781b59f
  - vendor: sydney-printing.com.au
    airwallex_beneficiary: 8365ea88-2946-4877-abe1-e02a1015288d
```

`highnote`, `marqeta`, `amex`, `network_token` and `ach` are planned: you can route to them now, and a purchase that lands there stops with a link to the tracking issue rather than using another rail.

## x402

`x402_fetch` pays for HTTP resources that answer `402 Payment Required`, in USDC. Each payment becomes a purchase intent for the URL's host and goes through every rule on this page. Off by default; see [x402.md](x402.md).

## Velocity limit

`hard_limits.velocity` caps how many new spend intents one agent can submit in a rolling window, whatever the vendor, rail or amount. It's there for the agent that loops across many merchants: each purchase is small and passes every other rule, but twenty of them a minute can use up the daily budget before anyone reads the Slack alert.

```yaml
hard_limits:
  velocity:
    enabled: true
    max_intents: 20               # the 21st new intent in the window is denied
    window_minutes: 10
```

- **What counts:** every new intent the agent submitted inside the window, approved, pending or denied, on any vendor, rail, x402 payment or governed PayPal tool call. A retry with the same idempotency key returns the original intent and doesn't count. Intents the velocity limit itself refused don't count either, so the window drains as old intents age out.
- **What happens:** the intent is denied with rule `hard_limits.velocity`, and the reason tells the agent how long the window is. It doesn't halt the agent or freeze anything already approved; that's the kill switch's job.
- **Atomic:** the count is read and the new intent written under the same lock as the budget check, so parallel requests, even from separate server processes on one state directory, can't all slip under the limit.
- `check_policy_compliance` shows whether the next intent would pass, without using a slot.

Loop detection (below) is the narrower check: the same vendor at about the same amount, and it halts the agent. The velocity limit is the wide net for everything else.

## Cash reserve floor

Budgets cap what agents spend. The reserve floor protects what the company keeps: no spend may take the cash agents can reach below a floor.

```yaml
hard_limits:
  reserve_floor:
    amount: 20000                 # keep at least this much
    currency: USD                 # the balance checked; spends in other currencies aren't checked
    source: airwallex             # rail whose live balance is read: airwallex, airwallex_payouts, stripe_connect, paypal, modern_treasury
    ring_fence: 25000             # optional: count the balance as at most this much
```

For every spend in that currency: `min(live balance, ring_fence) - committed - amount` must stay at or above `amount`. **Committed** is what PurseString has approved but not yet seen leave the balance: approved intents not yet spent, cards and payouts in flight, and the unused part of every live card (a single-use card's limit until it's charged, a recurring card's monthly cap less this month's charges).

- It is checked when an intent is submitted (rule `hard_limits.reserve_floor`, a deny) and again right before money moves, against a fresh balance. At spend time a failure returns `reserve_floor` and leaves the intent approved, so it can go through once more cash comes in.
- An unreadable balance fails closed: nothing is spent.
- Where the balance comes from (`check_policy_compliance` doesn't read it; the real check happens at submit):

  | `source` | Balance read |
  |---|---|
  | `airwallex`, `airwallex_payouts` | `available_amount` from `GET /api/v1/balances/current` |
  | `stripe_connect` | the platform's `available` balance from `GET /v1/balance` (pending funds don't count) |
  | `paypal` | `available_balance` from `GET /v1/reporting/balances` (the PayPal app needs the balance scope) |
  | `modern_treasury` | the originating account's newest `current_available` (else `closing_available`) from its balance reports |

- **Not supported:** Lithic and Privacy cards draw on your bank account, which PurseString can't see. RazorpayX has no balance endpoint PurseString could confirm, so it isn't offered. For these, put the floor on the account they're funded from if that's one of the sources above, or leave it off.

## Team budget pools

Per-agent budgets don't stop five agents on one team each spending their own limit. A team pool counts every agent on it together:

```yaml
teams:
  - name: research
    agents: [research-1, research-2, research-3]
    daily_budget: 500             # UTC day
    monthly_budget: 5000          # UTC month; give either or both
    on_exceed: deny               # default; require_approval lets a human approve past it
```

Spend is counted like the per-agent budget (cards at their cost less refunds, payouts, governed tool calls, money in flight), in the policy currency, under the same lock, so parallel requests from two agents can't both slip under it. An agent on several teams needs room in each. The rule is `teams.budget`, and its detail names the team and what's left.

## Taint guard

Prompt injection works by getting text in front of the agent: a web page, an email, a PDF, an API answer. An agent that has just read such text may be steered into a purchase nobody asked for. The taint guard puts a human back in front of spending for a while after that:

```yaml
taint:
  enabled: true
  mode: require_approval          # or deny: refuse the agent's spends outright
  window_minutes: 60
  scope: agent                    # one mark covers all the agent's tasks; task: only the task it was reported for
  x402_responses: true
```

- **Marks.** PurseString marks the agent itself when `x402_fetch` hands it a response body. The agent can report what it reads with the `report_untrusted_content` tool, and a gateway that sees what the agent reads (a browsing proxy, an email tool) can call `POST /taint` with the admin token (`{"agent_id", "task_id"?, "source", "url"?}`) before the content reaches it. URLs are stored only as a SHA-256 hash. Reporting can only make spending stricter, so anyone may do it.
- **New spends** from a marked agent get the `taint` rule: they wait for a human (or are denied).
- **Spends approved before the mark** are asked again right before money moves: the intent goes back to `pending_approval` and Slack or Discord gets a fresh request (`taint_reapproval_requested` in the audit log). Under `mode: deny` it's denied (`denied_by: policy:taint`). A human approval given after the mark stands.
- **x402 pay-per-call** isn't held up by its own answers: a host's `x402_fetch` answers don't hold up further x402 payments to that same host. Content from anywhere else still does.
- PayPal's read-only tools pass straight through without an `agent_id`, so their output can't be pinned to an agent automatically; have the agent report it, or put a gateway in front.

## Kill switch and loop detection

A halt stops an agent's spending at once, whatever was approved before it:

- new intents are denied (rule `kill_switch`),
- approved intents can't get a card or be paid (`halted` error), and a card already issued isn't handed out again,
- real-time card authorizations decline (`halted`, sent to Lithic as `CARD_PAUSED`),
- the agent's live cards are frozen at the rail itself (Airwallex `INACTIVE`, Lithic and Privacy `PAUSED`), so a subscription card stops at the merchant too, even on a rail with no real-time hook,
- approvals still waiting on a human are cancelled (denied by `kill_switch`), so nothing the agent asked for while it misbehaved can be waved through after the resume.

`pursestring halts` and `GET /halts` list the frozen cards (`frozen_cards`), any card the rail couldn't freeze (`freeze_failed`, also in the audit log as `card_freeze_failed`; the halt still declines its real-time authorizations) and the cancelled approvals (`cancelled_intents`). Resuming unfreezes only the cards that halt froze, and only when no other halt still covers their agent: lifting one agent's halt under a global halt leaves its cards frozen. Cancelled approvals stay denied.

Pull it by hand for one agent or for all of them:

```bash
pursestring halt --agent invoice-bot --reason "acting strangely"   # one agent
pursestring halt --reason "incident"                               # every agent
pursestring halts                                                  # what's in force
pursestring resume --agent invoice-bot --code XXXXX-XXXXX
```

Over HTTP, with `PURSESTRING_ADMIN_TOKEN`: `POST /halt` and `POST /resume` (JSON body `{"agent_id": "...", "reason": "..."}`, leave `agent_id` out for all agents) and `GET /halts`. Halting is always allowed. Resuming from the terminal needs the one-time code sent to Slack or Discord when approval codes are on, the same rule as `pursestring approve`, so an agent with a shell can't switch itself back on. Resuming one agent leaves a global halt in place.

Loop detection halts an agent on its own when it keeps asking for the same purchase under fresh task IDs, which is what an agent stuck in a retry loop looks like. Retries with the same task ID are already deduplicated and don't count.

```yaml
kill_switch:
  loop_detection:
    enabled: true
    window_minutes: 10            # how far back to look
    max_similar: 5                # the 5th near-identical intent in the window halts the agent
    amount_tolerance_percent: 10  # 15.00 and 16.50 count as the same purchase
```

"Near-identical" means the same agent, the same vendor domain, the same currency and amounts within the tolerance, compared in whole minor units. Governed PayPal refunds count too, compared only with other refunds: five near-identical refunds to different captures halt the agent the same way. The intent that trips it is denied, the halt is written to the audit log with the IDs of the intents that looked like a loop, and Slack or Discord gets the resume command. Intents from before the last resume don't count, so resuming doesn't trip it again straight away.

### Strikes

An agent whose purchases the policy keeps denying (a blocked vendor, over the hard limit, no goal) is either confused or being steered by something it read. Strikes halt it, the same way loop detection does:

```yaml
kill_switch:
  strikes:
    enabled: true
    max_denials: 5                # the 5th policy denial in the window halts the agent
    window_minutes: 60
```

Only denials the policy makes at submit count. A human's denial doesn't (they can halt the agent themselves), nor do denials caused by a halt that's already in force, nor a re-check that failed because the policy changed. Denials from before the last resume don't count.

## Card controls

A card is capped at the approved amount. `cards.merchants` narrows what else it can be used for, per vendor:

```yaml
cards:
  lock_currency: true             # default: the card refuses charges in other currencies (Airwallex)
  merchants:
    - vendor: pdfocr.io
      mcc: ["5734", "7372"]       # merchant category codes the card may be charged under
      airwallex_brand_ids: ["245e5003-58ec-540c-89a0-e148e54c2518"]   # GET /api/v1/issuing/merchant_brands?name=...
```

- **Airwallex** puts them on the card as authorization controls, so Airwallex itself declines anything else: `allowed_currencies`, `allowed_merchant_categories`, `allowed_merchant_brands.ids`, and for a single-use card `active_to`, set to the moment PurseString closes it (`cards.ttl_minutes`).
- **Rails with real-time authorization** (Lithic ASA, `POST /jit/authorize`): PurseString declines a charge under any other category, or with no category, with `category_not_allowed` (`UNAUTHORIZED_MERCHANT` to Lithic).
- Vendors not listed get no category lock. The controls are written to the audit log with the card (`card_issued.controls`).

## Passkey approvals

An approval can be a signature, not just a button press. With `approvals.passkeys.enabled`, the approver opens the
intent's approval page and signs its terms hash (`terms_sha256`, the same hash as `approval_sha256`) with a passkey:
Face ID, Touch ID, Windows Hello or a security key. The passkey must verify the person (biometric or PIN), and it is
bound to the server's address, so a page on another site can't collect one.

```yaml
approvals:
  passkeys:
    enabled: true
    required: true     # optional: approving any other way is refused
```

1. Set `PURSESTRING_PUBLIC_URL` (the https address the server is reached at) and `PURSESTRING_ADMIN_TOKEN`, and run
   `pursestring --http`.
2. Each approver opens `<public url>/passkeys`, enters the admin token and a name, and registers a passkey. Public
   keys are kept in `$PURSESTRING_HOME/passkeys.json`, and each registration is in the audit log.
3. Approval requests in Slack and Discord carry the link `<public url>/approve/<intent_id>`. The page shows the
   amount, vendor, who gets paid, the agent and why it needs a person, and one button.

The signature is stored on the intent (`approval_signature`). `pursestring verify-approval <intent_id>` checks it later
with only the approver's public key: the terms still hash to `approval_sha256`, and the signature is over that hash.
If anything about the payment changes after approval, both the check before money moves and this command catch it.

Passkeys work the same on every rail, since approval happens before any rail is called.

## Verified agent identity

Without keys, `agent_id` is whatever the agent writes in the tool call. An agent that is halted, over its daily budget or at its velocity limit could pass another name and carry on. List your agents with a key and each `agent_id` can only be used by whoever holds its key:

```yaml
agents:
  # require_key: true             # default once keys are listed: callers without a key are refused
  keys:
    - agent_id: invoice-bot
      key_sha256: "<64 hex characters>"   # printf %s "$KEY" | sha256sum
    - agent_id: support-bot
      key_env: SUPPORT_BOT_KEY    # or read the key itself from this environment variable
```

Make a key with `openssl rand -hex 32`. `key_sha256` keeps the secret out of `policies.yaml`; `key_env` keeps it in the server's environment. A `key_env` whose variable is unset still reserves the id, so nobody can use it until the key is set.

**How an agent presents its key.** The key goes in the MCP client's config, not in the model's context, so a prompt injection can't read or change it.

- **stdio** (Claude Desktop, Cursor): set `PURSESTRING_AGENT_KEY` in the server's `env` block. That process then acts as that one agent. A key that matches nothing stops the server at startup.
- **HTTP** (`/mcp`): send `X-PurseString-Agent-Key: <key>`, or send the key as `Authorization: Bearer <key>`. An agent key also counts as signed in when `PURSESTRING_TOKEN` is set. A wrong key in the header gets `401`.

**What's checked.** On a verified connection:

- `submit_purchase_intent`, `check_policy_compliance`, `x402_fetch` and governed PayPal tools must name the verified `agent_id`. Any other id is refused with `agent_identity_mismatch`, so a halted or over-budget agent can't spend under another name. Budgets, velocity limits, loop detection and the kill switch all count against the id the key proved.
- `request_ephemeral_card`, `send_payment`, `get_intent_status` and repeats with an `intent_id` only work on that agent's own intents. Another agent's intent is refused without saying whose it is.

Callers without a key are refused with `agent_key_required` while `require_key` is on. Set `require_key: false` to roll keys out one agent at a time: unkeyed callers keep working under ids that aren't listed, but can't use a listed id or touch a listed agent's intents. Every refusal is written to the decision log as `agent_identity_refused`, with the claimed and verified ids.

Not covered: OAuth sign-ins (ChatGPT, claude.ai) can't send an agent key yet, so they run as unkeyed callers. Admin actions (`pursestring approve`, `halt`, the HTTP admin API) are a human's and use their own tokens.

## Vendor matching

Vendors are compared as domains. `https://www.PDFocr.io/checkout` becomes `pdfocr.io` before matching.

| Pattern | Matches | Doesn't match |
|---|---|---|
| `openai.com` | `openai.com`, `www.openai.com` | `api.openai.com`, `evilopenai.com` |
| `*.openai.com` | `openai.com`, `api.openai.com`, `a.b.openai.com` | `evilopenai.com` |

## Idempotency

The key is `SHA256(agent_id ␟ task_id ␟ normalized vendor ␟ amount to the cent)`, plus `␟ line:<line_item_id>` when the intent has one, with a separator between fields so different splits can't collide. Intents without a line item keep exactly the keys they had before. Within `idempotency.window_minutes`:

- `submit_purchase_intent` with the same key returns the original intent (and doesn't ping Slack again).
- `request_ephemeral_card` for an intent that already has a card returns that same card.

After the window, a card that was already issued is never re-issued for the same intent. A genuinely new purchase needs a new `task_id`, or a new `line_item_id` when one task buys the same thing twice on purpose (two seats, two copies). Line items don't get around loop detection: near-identical purchases count toward `kill_switch.loop_detection` whatever their task or line item.

## Recipes

**Let agents buy API credits freely, but nothing else**

```yaml
vendors:
  allowlist: [openai.com, anthropic.com, "*.together.ai"]
auto_approve:
  max_amount: 50
require_approval:
  over_amount: 50
```

**Everything goes to a human (pilot mode)**

```yaml
auto_approve:
  max_amount: 0
```

**Allow known SaaS subscriptions without a human**

```yaml
vendors:
  allowlist: [github.com, vercel.com]
auto_approve:
  max_amount: 25
  allow_recurring: true
require_approval:
  recurring: false
```

Approved recurring spend always gets a merchant-locked card with a monthly cap.

**Tight budget for an experimental agent**

```yaml
hard_limits:
  max_amount: 100
  per_agent_daily_budget: 30
```

Have a policy others would find useful? Add it here in a PR.
