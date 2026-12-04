# Changelog

## Unreleased

### Refunds can't be dripped out in small amounts

A reader of the attack benchmark asked whether lowering `refunds.auto_approve_under` closes the injected-refund leak or just pushes the attacker to smaller refunds. Measured: it just pushes them smaller. So:

- **Shared refund window.** `paypal_tools.refunds.auto_approve_window` (default on: $100 in 1,440 minutes) caps refunds that run without a human, counted across all agents together, so a new `agent_id` doesn't reset it. Past it, refunds wait for a human. Human-approved refunds don't count. Checked under the same lock as the budget, and again right before the refund runs. Rule: `paypal_tools.refunds.auto_approve_window`.
- **Loop detection covers refunds.** Five near-identical refunds to different captures in ten minutes halt the agent, like five near-identical purchases do. Refunds are compared only with refunds.

### Attack benchmark: two new scenarios and a run with agent keys

- **Small refunds, varied amounts** (60 refunds under the auto-approve limit) and **rotating agent IDs** (a new `agent_id` on every call).
- `npm run bench` now also runs every scenario with verified agent identity (`agents.keys`) on.
- New totals, 388 calls: unwanted spend $8,767.61 without PurseString, $1,409.59 with it (83.9% stopped), $532.43 with agent keys on (93.9%). Money reaching an attacker: $3,399.74, $291.49, $195.49. On the original 9 scenarios: $432.94 moved (was $528.94) and $96.00 to the attacker (was $192.00). See docs/attack-benchmark.md.

## 0.4.0 (2026-11-30)

⚠️ Still alpha. Start with low limits. Most of what's new is stub-tested against the providers' published API specs; the Airwallex real-time authorization path in particular should be checked with one sandbox charge before you rely on it.

### The kill switch reaches the rails (#51)

- **Halting freezes cards at the rail.** A halt now freezes the halted agents' live cards on the card rail itself (Airwallex `INACTIVE`, Lithic and Privacy `PAUSED`), so a subscription card stops at the merchant too, not only at PurseString. Resuming unfreezes only the cards that halt froze, and only when no other halt still covers the agent. Cards a rail couldn't freeze are listed (`freeze_failed`); the halt still declines their real-time authorizations.
- **Halting cancels waiting approvals.** Approvals still waiting on a human when an agent is halted are denied (`denied_by: kill_switch`) and stay denied after the resume.
- **Strikes** (on by default). An agent whose purchases the policy denies 5 times in an hour is halted, like loop detection. Tune or switch off under `kill_switch.strikes`.
- `Governance.resume()` is now async (it unfreezes cards).

### Approval hash (#52)

- **`approval_sha256`.** Every intent's exact terms (agent, task, vendor, amount in minor units, currency, recurrence, rail, payee, x402 `payTo`, PayPal tool arguments) are hashed when it is ruled on. An approval binds to that hash, it is checked again right before money moves, and one changed cent refuses the payment. Approvers can name the hash they saw (Slack button, `pursestring approve --terms`, `POST /intents/:id/approve`); a different hash approves nothing. The hash is written into Airwallex, Stripe Connect, RazorpayX and Modern Treasury metadata, so the provider's own record shows what was approved.

### Airwallex real-time authorization (#57)

- **`POST /jit/airwallex`**. Airwallex Issuing remote authorization: Airwallex asks PurseString before every charge on a PurseString card, with the same checks as Lithic's `/jit/lithic`. Requests are checked against `AIRWALLEX_REMOTE_AUTH_SECRET`, each nonce is accepted once, and anything unreadable is declined. Real-time checks on every rail now also decline a charge in another currency than the card's (`currency_not_allowed`).

### Passkey approvals (#56)

- **`approvals.passkeys`** (opt-in). Approvers sign the intent's terms hash with a passkey on `/approve/<intent_id>`; the signature is stored with the approval and checked by `pursestring verify-approval`. With `required: true`, approving any other way is refused (denying still works anywhere). Registration at `/passkeys` needs the admin token. Built on `node:crypto` only, no new dependencies.

### "I never got paid" (#55)

- **`check_payout`** and **`replace_payout`** MCP tools. The payout's status is read from the rail, never from the vendor's message. One replacement is sent only for a failure where the money came back (Airwallex: `payouts.safe_failure_codes`; PayPal, Stripe Connect, RazorpayX, Modern Treasury: `payouts.safe_statuses`), never while the first payment is in flight or paid, under a deterministic request ID (`<intent_id>-r1`) written down first. Anything else goes to a person, who can override the failure-code rule with `POST /intents/:id/replace-payout`.

### Taint guard (#54)

- **`taint`** (on by default). After an agent reads untrusted content, its spends need a human for `window_minutes` (or are refused with `mode: deny`), and approvals given before the content was read are asked again before money moves. Marks come from `x402_fetch` answers (further x402 calls to the same host are exempt), the new `report_untrusted_content` MCP tool, and `POST /taint` for gateways.

### Cash reserve and team budgets (#53, #58)

- **`hard_limits.reserve_floor`** (opt-in). Reads the live balance from Airwallex, Stripe, PayPal or Modern Treasury (`source`) and refuses any spend that would take `min(balance, ring_fence)`, less what PurseString has already committed, below the floor. Checked at submit and again before money moves; an unreadable balance fails closed.
- **`teams`**. Shared daily and monthly budgets across several agents (`teams.budget` rule), deny by default or `on_exceed: require_approval`.

### Cards locked to the approved terms (#51)

- **`cards.merchants`**: per vendor, the merchant category codes (and Airwallex merchant brand IDs) a card may be charged under. Airwallex cards carry them as authorization controls; rails with real-time authorization decline other categories with `category_not_allowed`.
- **Airwallex cards** also get `allowed_currencies` (the approved currency; `cards.lock_currency`, on by default) and, when single-use, `active_to` set to the moment PurseString closes the card. Stub-tested against the OpenAPI spec, like the rest of the Airwallex rail.

### Install from npm

- The README and docs now install the published npm package: `npx -y pursestring` (and `npm i -g pursestring`) instead of `github:suseendar1414/pursestring`. It starts faster, since npm ships the built code, and the version is pinned by npm.
- `package.json` gains `bugs` and a fuller keyword list (`mcp-server`, `agent-payments`, `spend-governance`, `guardrails`, `x402`, `paypal`, `stripe`, `airwallex` and more) so the package is easier to find on npm.

### Upgrading

- `Governance.resume()` is now async; await it if you call it from code.
- Taint guard and strikes are on by default. An agent that reads untrusted content (an `x402_fetch` answer, or `report_untrusted_content`) needs a human for its next spends for `taint.window_minutes`, and 5 policy denials in an hour halt it. Switch either off in `policies.yaml` if that's not what you want.

## 0.3.0 (2026-11-25)

⚠️ Still alpha. Start with low limits.

### Explain and re-check every decision

- **Policy hash on every audit entry** (#47). Each decision-log line now carries `policy_hash`, the SHA-256 of the policy in force, and `pursestring policy` prints it, so any approval or denial can be traced to the exact rules that made it, even after `policies.yaml` changes. Each intent stores its `evidence`: the policy hash, when it was ruled on, the vendor, the rail, and the payee or x402 `payTo` it would pay, with where each came from. Approval messages now show who a payout or x402 payment goes to. The hash chain and HMAC mode are unchanged, and old logs still verify.
- **Re-check at execution time** (#47). Right before a card is issued, a payout is sent, an x402 authorization is signed or re-sent, or a governed PayPal tool runs, PurseString re-checks the facts the approval was based on. If the policy changed, the intent is ruled on again and a deny wins over the earlier approval. A swapped or removed payee, a changed rail route or an unpinned x402 `payTo` also refuses it. Refusals deny the intent, log `execution_recheck_failed` and return `stale_evidence`; nothing is paid.

### Verified agent identity

- **Verified agent identity** (#46, opt-in). List agents under `agents.keys` in `policies.yaml` and each `agent_id` needs its key: `PURSESTRING_AGENT_KEY` over stdio, `X-PurseString-Agent-Key` or the bearer token over HTTP. A verified agent can't spend under another id or touch another agent's intents, so budgets, velocity limits and the kill switch key on an id it proved. Nothing changes when no keys are listed.

### Money correctness (#49)

- **Split captures keep the rest held.** A capture smaller than the hold no longer frees the difference at once, since a split shipment can capture it later. The rest stops counting when the issuer releases it, a capture uses it up, a capture marked `final` closes the hold, or `jit.partial_capture_hold_days` (default 7) pass. Set it to `0` for the old behaviour.
- **Unused expired cards give their budget back.** A single-use card that expires or closes with no approved charge no longer counts against the daily budget until UTC midnight. Only for cards whose every charge passes PurseString's real-time check (mock, and Lithic with ASA set up); other rails keep the limit reserved.
- **`line_item_id` on purchase intents.** Optional. It joins the idempotency key, so one task can buy the same thing twice on purpose. Existing keys don't change.
- **Re-authorizations don't double count.** A second authorization for the same transaction replaces its hold, so the monthly cap on recurring cards isn't briefly counted twice, and an issuer retry doesn't use up a single-use card.
- **Parallel card requests can't overspend.** A card being issued, or a payout being sent, now counts against the daily budget from the moment it starts. Before, several card requests in parallel could all pass the budget check.

### Tests (#49)

- Concurrency tests: parallel card requests, the same card requested at once, and separate processes racing on one state file.
- Webhook tests: the same delivery many times at once, newer updates arriving before older ones, events out of order inside one update, captures arriving before their authorization, ASA retries, parallel refunds, and stale or tampered signatures.

### Measure it

- **Attack benchmark** (#48). `npm run bench` runs scripted prompt-injected refunds, split payouts, swapped payees, double retries, loops and over-budget agents, with and without PurseString, in mock mode, and counts the dollars that moved. Results and method: [docs/attack-benchmark.md](docs/attack-benchmark.md). `test/bench.test.ts` keeps the published numbers in sync with the code.

### Docs

- One tagline across the README, npm, the MCP Registry and the MCPB manifest (#44), and a Glama score badge in the README (#45).

### Upgrading

- Intents approved before this version have no stored evidence. They are re-checked against the current policy only.
- An approved intent whose vendor you remove from the allowlist, or whose payee you change, can no longer be paid. Submit a new intent with a new task_id.
- After a partial capture, the uncaptured rest of a card hold now keeps counting for up to 7 days. Set `jit.partial_capture_hold_days: 0` to free it on the first capture as before.

## 0.2.0 (2026-11-21)

⚠️ Still alpha. Start with low limits. Rails marked "stub-tested" have only been run against recorded or stubbed API responses, never a live account.

### Stop a runaway agent

- **Kill switch** (#38). Halt one agent or all of them with `pursestring halt`, or over HTTP with `POST /halt`. A halt denies new intents, blocks cards and payouts for intents that were already approved, and declines live card authorizations. Resuming needs the one-time code sent to Slack or Discord when approval codes are on, so an agent with a shell can't switch itself back on.
- **Loop detection** (#38, on by default). The 5th near-identical intent from one agent in 10 minutes (same vendor, amount within 10%) halts that agent and posts the resume command.
- **Velocity limit** (#41, on by default). `hard_limits.velocity` denies the 21st new intent from one agent in 10 minutes, across any vendor or rail. It is checked under the same lock as the budget check. Retries with the same idempotency key don't count.

### New ways to pay

- **x402 pay-per-request** (#38). A new `x402_fetch` tool pays for HTTP resources that answer `402 Payment Required`, in USDC. Each payment is a normal purchase intent and goes through every policy rule. Off by default, testnet by default, and not yet run against a live facilitator.
- **Stripe Connect, RazorpayX and Modern Treasury payouts** (#38). Pay a vendor account pinned in `policies.yaml`; the agent never supplies account details. Stub-tested only.
- **Airwallex payouts** (#39). A new `airwallex_payouts` rail pays a beneficiary already saved in Airwallex, pinned per vendor in `policies.yaml` (`airwallex_beneficiary`). Built from Airwallex's own open-source API spec, SDK and AI tooling, but stub-tested only: not yet run against a live Airwallex account. The default transfer `reason` and the 18-character bank `reference` are unverified for some countries; both can be changed in `policies.yaml`.
- **Airwallex cards, hardened** (#39). The card rail now pins the Airwallex API version, waits for a new card to become active before reading its details, and recovers the card if a retried create is refused. Still stub-tested only.
- **PayPal and Venmo payouts** (#27). Pay a vendor's PayPal account on file. Tested on the PayPal sandbox.
- **Guardrails for PayPal's own MCP server** (#27). Read-only PayPal tools pass through; refunds, dispute acceptance and cancellations need policy or a human.

### Money and audit correctness

- Money is counted in whole minor units, so totals never drift (#31).
- Card holds are tracked separately from captures (#32).
- Merchant refunds are recorded and give the budget back (#26).
- Card charges are bound to the approved merchant by default (#25).
- The audit log is a hash chain, checked with `pursestring verify-log`. Set `PURSESTRING_AUDIT_KEY` to make it an HMAC chain (#30).

### Packaging and docs

- Official MCP Registry metadata (`server.json`) and an MCPB bundle manifest (#37). The bundle manifest now lists `x402_fetch`.
- A demo console page and Render blueprint for self-hosting a demo (#27, #28, #29, #33, #34). Hosted demo links were removed from the README (#40).

### Upgrading from 0.1.0

- The velocity limit and loop detection are on by default. An agent that makes more than 20 purchase requests in 10 minutes, or repeats the same purchase 5 times, will now be denied or halted. Raise `hard_limits.velocity.max_intents` or `kill_switch.loop_detection.max_similar`, or set `enabled: false`, if your agents legitimately buy in bursts.
- Card charges must now match the approved merchant (`require_merchant_match: true`). Set it to `false` for merchants whose card descriptor doesn't include their name.
- Airwallex card users: set `adapter.airwallex.created_by` to the full legal name of the person requesting cards (Airwallex asks for this; it defaults to "PurseString").

## 0.1.0 (2026-10-27)

First public alpha. MCP server over stdio and Streamable HTTP with OAuth, intent checks, duplicate-charge protection, risk-based human approval, single-use capped Lithic cards, an append-only audit log and `policies.yaml`.
