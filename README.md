<p align="center">
  <img src="assets/banner.svg" alt="PurseString: open-source spending guardrails for AI agents" width="100%">
</p>

<p align="center">
  <b>PurseString is an open-source MCP server that gives AI agents spending guardrails:<br>your rules, and a human when needed, are checked before a card is issued or money moves.</b>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-blue.svg" alt="License: Apache 2.0"></a>
  <a href="https://github.com/suseendar1414/pursestring/actions/workflows/ci.yml"><img src="https://github.com/suseendar1414/pursestring/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://modelcontextprotocol.io"><img src="https://img.shields.io/badge/MCP-server-6366f1" alt="MCP server"></a>
  <a href="https://github.com/suseendar1414/pursestring/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22"><img src="https://img.shields.io/github/issues/suseendar1414/pursestring/good%20first%20issue?color=7057ff&label=good%20first%20issues" alt="Good first issues"></a>
  <a href="https://discord.gg/qBqgx2GB86"><img src="https://img.shields.io/badge/chat-Discord-5865F2?logo=discord&logoColor=white" alt="Discord"></a>
  <a href="https://mcpservers.org/servers/suseendar1414/pursestring"><img src="https://mcpservers.org/badge.svg" alt="Listed on mcpservers.org"></a>
  <a href="https://glama.ai/mcp/servers/suseendar1414/pursestring"><img src="https://glama.ai/mcp/servers/suseendar1414/pursestring/badges/score.svg" alt="suseendar1414/pursestring MCP server"></a>
</p>

<p align="center">
  <a href="docs/try-it.md">Try it</a> ·
  <a href="#-quickstart">Quickstart</a> ·
  <a href="docs/deploy.md">Deploy</a> ·
  <a href="docs/policies.md">Policies</a> ·
  <a href="docs/how-it-works.md">How it works</a> ·
  <a href="docs/attack-benchmark.md">Attack benchmark</a> ·
  <a href="docs/VISION.md">Vision</a> ·
  <a href="https://discord.gg/qBqgx2GB86">Discord</a> ·
  <a href="CONTRIBUTING.md">Contribute</a>
</p>

---

AI agents can now pay for things: API credits, SaaS seats, datasets, cloud resources, invoices. Every bank, card issuer and payment provider gives them a different API, and none of them knows *why* the agent is spending. That's how you end up with:

- 🔁 A checkout page hangs, the agent retries, and **you pay twice**.
- 📆 A $15 "trial" fits under the $50 cap and **auto-renews forever**.
- 🤷 Finance asks "what was this charge?" and **nobody can say why the agent bought it**.

**PurseString** is an open-source, self-hosted [MCP](https://modelcontextprotocol.io) server that gives AI agents spending guardrails. The agent declares *what* it wants to pay for, *why*, and *what it tried first*. PurseString checks that against your `policies.yaml`, blocks duplicates, pauses risky spend for a human in Slack or Discord, records the decision, and only then executes it on the right provider.

> [!WARNING]
> **v0.4.0 alpha** ([changelog](CHANGELOG.md)). PurseString issues real Lithic cards: use a production Lithic key and set `adapter.lithic.environment: production`. It's early software, so start with low limits. Tested end to end on the Lithic sandbox: card issue, duplicate-request replay, auto-close after 10 minutes, and real-time charge approval (answered in under 3 ms; [try it yourself](docs/real-time-approval.md)). Tell us what breaks in [issues](https://github.com/suseendar1414/pursestring/issues).

<p align="center">
  <img src="assets/demo.gif" width="760" alt="Screen recording in Claude Desktop: Claude asks to use PurseString's tools, gets a $12 single-use Lithic sandbox card ending in 1084, then retries the same purchase after a hung checkout and PurseString returns the same intent and card with deduplicated: true.">
  <br><sub>A checkout hangs, the agent retries, and PurseString hands back the same card. Claude Desktop on the Lithic sandbox, sped up 2.5×.</sub>
</p>

## 🏆 PayPal AI Hackathon: how PurseString uses PayPal and AI

- **PayPal Agent Toolkit / PayPal MCP server** (`@paypal/mcp`): PurseString runs PayPal's own MCP server behind itself and re-exposes its tools to the agent, with guardrails. Read-only tools pass through. Refunds are auto-run, paused for a human, or refused, depending on the amount. Accepting a dispute or cancelling always needs a human. A retried refund returns PayPal's first answer instead of refunding twice.
- **PayPal Payouts API** (PayPal and Venmo): the `send_payment` tool pays vendors. The recipient comes from a payee directory in `policies.yaml`, never from the agent, so a prompt injection has no address to swap in. The intent ID is sent as `PayPal-Request-Id`, so a payout can't happen twice.
- **PayPal OAuth** (client credentials): PurseString keeps the client secret, and PayPal's MCP server only ever sees short-lived access tokens.
- **AI:** the agent being governed is any MCP-capable model. We built and tested with **Claude** (Claude Desktop and Claude Code), and the project speaks the **Model Context Protocol** through the official TypeScript SDK. **Claude Code** was also used as a pair programmer for the code, tests and docs.

Setup in the PayPal sandbox takes about 5 minutes: see **[docs/paypal.md](docs/paypal.md#set-it-up-in-the-paypal-sandbox-about-5-minutes-no-real-money)**.

## 🧩 What it does, and what works today

| | | Status |
|---|---|---|
| 🔌 **Connect** | Banks, payment providers and card issuers behind one MCP interface, through community-built adapters. | 🟡 **Virtual cards via [Lithic](https://lithic.com)** (sandbox and production), [Privacy.com](https://privacy.com) cards funded from your own bank account and [Airwallex](https://www.airwallex.com/docs/issuing) cards for businesses outside the US (both new, untested with a live account), [PayPal and Venmo payouts](docs/paypal.md) straight to a vendor's account on file, [Stripe Connect, RazorpayX, Modern Treasury and Airwallex payouts](docs/policies.md#rail-routing) (new, tested against stubbed API responses only), [x402](docs/x402.md) pay-per-request APIs in USDC (new, testnet by default, not yet run against a live facilitator), guardrails in front of [PayPal's own MCP server](docs/paypal.md#govern-paypals-mcp-server) (refunds, disputes, cancellations), plus a mock rail for testing. Not yet: your existing card directly, and other providers ([see roadmap](#-roadmap)). |
| 🛡️ **Govern** | Budgets, vendor allow and block lists, and human approvals, defined once and enforced the same way on every provider. | ✅ **Live:** `policies.yaml`, per-agent daily budgets, a [velocity limit](docs/policies.md#velocity-limit) on spends per agent across all merchants, Slack / Discord approval pause, per-purchase rail routing, a [kill switch](docs/policies.md#kill-switch-and-loop-detection) for one agent or all of them that freezes their cards at the rail and trips itself when an agent keeps re-buying the same thing or keeps getting denied, and [card controls](docs/policies.md#card-controls) that lock a card to the vendor's merchant categories. |
| 💳 **Execute** | Authorized payments and other supported financial operations. | 🟡 **Single-use and merchant-locked virtual cards** today. Bank transfers (ACH / wire) are on the roadmap ([#16](https://github.com/suseendar1414/pursestring/issues/16)). |
| 🔒 **Protect** | No duplicate operations, safe handling of uncertain payment states, and a record of every decision. | ✅ **Live:** idempotency keys, safe retries after a hung checkout, real-time checks on every card charge, cards that close after 10 minutes, hash-chained audit log (`pursestring verify-log`). |
| 🌍 **Expand** | Developers add integrations for more providers and countries. | ✅ **Live:** a small adapter interface and a [contributor guide](CONTRIBUTING.md#adding-a-payment-rail). The first community adapters are [up for grabs](https://github.com/suseendar1414/pursestring/issues?q=is%3Aissue+is%3Aopen+label%3Aadapter). |

<sub>✅ live today · 🟡 partly live, more on the roadmap</sub>

### Govern and Protect in detail

| | |
|---|---|
| 🛑 **No double charges** | Every intent gets a deterministic key, `SHA256(agent_id, task_id, vendor, amount)`. Retry inside 30 minutes and you get the **same card back**, not a second transaction. |
| 📆 **No surprise subscriptions** | Anything marked `is_recurring` goes to a human, whatever the amount. Approved subscriptions get a merchant-locked card with a monthly cap, so they can't be reused elsewhere. |
| 🙋 **Approve by risk, not by dollar amount** | Small, one-time, allowlisted spend is auto-approved. Recurring, over-threshold or unknown-vendor spend pauses and pings Slack or Discord. Blocklisted vendors and spend over the hard cap are refused outright. |
| ⚡ **Every charge checked as it happens** | With just-in-time authorization, the card issuer asks PurseString before each charge goes through. Only a charge that matches the approved intent (right card, right amount, first use, still live) is approved. |
| ⏱️ **Cards that close themselves** | Single-use cards close 10 minutes after issue, so a leaked number is worthless. |
| 🧠 **Intent before money** | The agent must state the goal and the free alternatives it tried. A vague goal or no alternatives means a human looks first. |
| 📼 **A black box recorder for every decision** | Goal, alternatives, the agent's reasoning, every rule and how it ruled, who approved, and what was executed, as append-only JSON lines. Card numbers are never written to disk. |
| 🔀 **One policy, routed per provider** | `routes` in `policies.yaml` picks the provider per purchase by amount, vendor or recurrence, so the same rules apply wherever the money moves. |
| 📏 **Measured, not claimed** | An [attack benchmark](docs/attack-benchmark.md) runs prompt-injected refunds, split payouts, swapped payees, retries, loops and over-budget agents with and without PurseString (mock mode, `npm run bench`). With the default policy, unwanted spend fell from $8,767.61 to $1,409.59 (83.9% stopped), and money reaching an attacker fell from $3,399.74 to $291.49. With verified agent identity on, unwanted spend fell to $532.43 (93.9% stopped). |
| 🏠 **Self-hosted, Apache 2.0** | Runs on your laptop or in your VPC. Your financial credentials never leave your infrastructure. |

## 🤝 Use it with your rail, not instead of it

PurseString doesn't replace your card issuer or bank. It's the interface and policy layer on top, so the same rules apply whichever provider moves the money.

| | Card issuer controls<br><sub>(Ramp, Stripe Issuing, Lithic)</sub> | **PurseString on top** |
|---|:---:|:---:|
| Spend caps and merchant locks | ✅ | ✅ (enforced on the card it issues) |
| One policy across several rails | Each rail has its own | ✅ |
| Agent must declare goal and alternatives | | ✅ |
| Intent-level duplicate-charge protection | | ✅ |
| Real-time approval checked against *why* the card was issued | | ✅ |
| Recurring charges always routed to a human | | ✅ |
| Reasoning-level audit trail ("why did it buy this?") | | ✅ |
| Open source, self-hosted | | ✅ |

## 🚀 Quickstart

> **New here?** [Try it in 10 minutes](docs/try-it.md) with Claude Desktop and test cards: an auto-approved purchase, a blocked double charge, and a subscription that waits for your approval.

**1. Add it to your MCP client.** Claude Desktop (`claude_desktop_config.json`), Cursor (`.cursor/mcp.json`) and most others use the same shape:

```json
{
  "mcpServers": {
    "pursestring": {
      "command": "npx",
      "args": ["-y", "pursestring"],
      "env": { "SLACK_WEBHOOK_URL": "https://hooks.slack.com/services/..." }
    }
  }
}
```

With Claude Code: `claude mcp add pursestring -- npx -y pursestring`

With ChatGPT (developer mode) or claude.ai custom connectors: run it as a server and sign in with OAuth. See **[docs/chatgpt.md](docs/chatgpt.md)**.

**2. Write a policy.** Run `npx -y pursestring init` to get a commented [`policies.yaml`](examples/policies.yaml), then edit the vendor allowlist. With no file, safe defaults apply: auto-approve under $20 on allowlisted vendors, a human above $50 or for anything recurring.

**3. Ask your agent to buy something.** It calls the tools below. Out of the box it uses the **mock rail** (test card numbers, no money moves). Set `LITHIC_API_KEY` to issue real [Lithic](https://docs.lithic.com) cards: a sandbox key for testing, or a production key plus `adapter.lithic.environment: production` for live cards.

Prefer Docker? Run the prebuilt image (linux/amd64 and arm64) and the server answers over HTTP at `http://localhost:8787/mcp`:

```bash
npx -y pursestring init        # writes policies.yaml; edit the allowlist
docker run -d --name pursestring -p 127.0.0.1:8787:8787 \
  -v $PWD/policies.yaml:/config/policies.yaml:ro -v pursestring-data:/data \
  ghcr.io/suseendar1414/pursestring:latest
```

Or `docker compose up -d` from a clone. See **[docs/deploy.md](docs/deploy.md)**.

## 🧰 Tools your agent gets

| Tool | What it does |
|---|---|
| `check_policy_compliance` | Dry run. Returns `auto_approve`, `require_approval` or `deny`, and every rule checked. Nothing is issued, nobody is pinged. |
| `submit_purchase_intent` | Declares the purchase. Policy decides; risky spend pauses and pings a human. Identical retries return the original intent. |
| `request_ephemeral_card` | Issues a single-use card capped at the approved amount, only for an approved intent. Retries return the same card. |
| `send_payment` | Pays an approved intent through a payout rail to the vendor's account on file in the policy. The agent can't choose the recipient, and each intent is paid at most once. |
| `check_payout` | When a vendor says a payment never arrived, reads its real status from the rail, never from the vendor's message. |
| `replace_payout` | Sends one replacement, only when the rail says the first payout failed and the money came back. |
| `get_intent_status` | Checks status, or waits up to 5 minutes for a human to approve or deny. |
| `report_untrusted_content` | The agent reports that it read outside content (a web page, an email); its spends then need a human for a while. |

Optional: `x402_fetch` pays for HTTP 402 APIs in USDC ([docs/x402.md](docs/x402.md)), and PayPal's own MCP tools can be re-exposed with guardrails ([docs/paypal.md](docs/paypal.md#govern-paypals-mcp-server)). For a one-page summary written for AI assistants, see [`llms.txt`](llms.txt).

What the agent sends:

```json
{
  "agent_id": "invoice-bot",
  "task_id": "102",
  "task_goal": "Parse invoice PDF for task #102",
  "vendor_domain": "pdfocr.io",
  "amount": 15.00,
  "is_recurring": true,
  "alternatives_attempted": ["PyPDF2 (failed OCR)"]
}
```

What it gets back:

```json
{
  "intent_id": "int_19099cd4d52542c2a33f",
  "status": "pending_approval",
  "summary": "Needs human approval: require_approval.recurring (recurring charge: will renew until cancelled)",
  "next_step": "Paused for human approval. Do not buy another way. Call get_intent_status ..."
}
```

A human approves with the Slack **Approve** button, from the terminal, or through the [HTTP approval API](docs/deploy.md#approving-over-http). When Slack or Discord is set up, the terminal needs the one-time code from that message, so an agent with a shell can't approve its own purchase ([who can approve](docs/deploy.md#who-can-approve)):

```console
$ npm i -g pursestring
$ pursestring pending
int_19099cd4d52542c2a33f  15.00 USD  pdfocr.io (recurring)  agent=invoice-bot task=102
$ pursestring approve int_19099cd4d52542c2a33f --code 7KQ2M-X9D4T --note "ok for one month"
```

## 🏗️ How it works

```mermaid
flowchart LR
  A["AI agent<br/>Claude · Cursor · LangGraph · CrewAI"] -->|"intent: goal, amount,<br/>vendor, recurring, alternatives"| S
  subgraph S["PurseString"]
    direction TB
    I["Intent check"] --> D["Idempotency lock"] --> P["Policy engine<br/>auto · human · deny"] --> L["Decision log"]
  end
  P -.->|"risky spend"| H["Slack / Discord<br/>human approves"]
  S -->|"approved only, routed by policy"| R["Payment adapters"]
  R --> C1["BaaS virtual cards<br/>Lithic · Highnote* · Marqeta*"]
  R --> C2["Corporate cards<br/>Amex*"]
  R --> C3["Bank transfers<br/>ACH / wire*"]
  C1 -.->|"real-time: approve this charge?"| S
```
<sub>* on the roadmap, contributions welcome</sub>

Deep dive: **[docs/how-it-works.md](docs/how-it-works.md)**. Policy reference: **[docs/policies.md](docs/policies.md)**.

## 🗺️ Roadmap

- [x] MCP server (stdio + Streamable HTTP), intent schema, policy engine
- [x] OAuth sign-in for remote clients (ChatGPT developer mode, claude.ai connectors)
- [x] Idempotency locks, single-use cards, decision log
- [x] Slack / Discord approval pause, CLI and HTTP approve/deny
- [x] One-click Slack approve/deny buttons, and one-time approval codes so agents can't approve themselves
- [x] Mock rail, Lithic virtual cards, Docker image
- [x] Just-in-time authorization (Lithic ASA), cards that close after 10 minutes
- [x] Policy-based rail routing
- [ ] **Connect more providers:** Highnote ([#13](https://github.com/suseendar1414/pursestring/issues/13)), Marqeta ([#14](https://github.com/suseendar1414/pursestring/issues/14)), Amex corporate cards ([#15](https://github.com/suseendar1414/pursestring/issues/15)), the user's own Visa / Mastercard via Visa Intelligent Commerce and Mastercard Agent Pay ([#20](https://github.com/suseendar1414/pursestring/issues/20)), Stripe Issuing ([#1](https://github.com/suseendar1414/pursestring/issues/1)), x402 / USDC ([#2](https://github.com/suseendar1414/pursestring/issues/2))
- [ ] **Existing bank accounts:** ACH / wire transfers from the company's own account, with reconciliation of uncertain transfer states ([#16](https://github.com/suseendar1414/pursestring/issues/16))
- [ ] **More countries:** SEPA and local rails, contributed as adapters
- [ ] Per-agent and per-team policies
- [ ] Audit log viewer
- [ ] Framework examples: LangGraph, CrewAI, Vercel AI SDK, OpenAI Agents SDK

Want one of these? Grab a [good first issue](https://github.com/suseendar1414/pursestring/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) and comment "I'd like to take this".

## 🧭 Open core

PurseString is open core. Everything in this repository is free and stays Apache 2.0: the MCP server, `policies.yaml`, the decision log, the approval pause, and the card adapters. A hosted **PurseString Cloud** for teams running agents in production is planned on top of it:

| Community core (this repo, free) | PurseString Cloud (planned) |
|---|---|
| Self-hosted MCP server, YAML policies | Audit dashboard with visual decision trees for every charge |
| Local JSON decision log | One-click Slack / Teams approvals |
| Slack / Discord approval pause | Role-based access: policies per department, project or agent squad |
| Card adapters (Lithic, Privacy.com, Airwallex) | Enterprise rails: Amex, bank ACH / wires, ERP purchase orders |

The full product vision is in **[docs/VISION.md](docs/VISION.md)**.

## 💬 Community

- **[Discord](https://discord.gg/qBqgx2GB86)**: questions, ideas, show what you built
- **[Issues](https://github.com/suseendar1414/pursestring/issues)**: bugs and feature requests
- **[Contributing guide](CONTRIBUTING.md)**: set up in two minutes, add a rail in an afternoon

If PurseString saves you from a double charge, a ⭐ helps other agent builders find it.

## 🔒 Security

PurseString handles payment credentials, so it's built to be read: no telemetry, no outbound calls except to your configured rail and webhooks, and card numbers are never written to state or logs. Found a vulnerability? Please follow **[SECURITY.md](SECURITY.md)** instead of opening a public issue.

## 📄 License

[Apache 2.0](LICENSE). Use it commercially, fork it, run it in your VPC. Apache 2.0 includes an explicit patent grant, which matters for anything that touches payments and is what enterprise security and legal teams expect to see.
