# Deploying PurseString

PurseString runs in two modes:

| Mode | Use it when | Transport |
|---|---|---|
| **Local (stdio)** | One developer, an MCP client on the same machine (Claude Desktop, Claude Code, Cursor, Windsurf) | stdin/stdout |
| **Server (HTTP)** | Agents running in containers, CI, or on other machines; a team sharing one policy | Streamable HTTP at `/mcp` |

Both modes use the same policy file and keep their state in one directory (`PURSESTRING_HOME`, default `~/.pursestring`):

```
~/.pursestring/
├── policies.yaml     # optional, if you don't keep it next to your project
├── state.json        # intents, approvals, card references (never card numbers)
└── decisions.jsonl   # the audit log, one JSON object per decision
```

**Contents**

- [Requirements](#requirements)
- [1. Local with an MCP client](#1-local-with-an-mcp-client)
- [2. Docker](#2-docker)
- [3. From source](#3-from-source)
- [Slack and Discord approvals](#slack-and-discord-approvals)
- [Approving over HTTP](#approving-over-http)
- [ChatGPT and other OAuth clients](#chatgpt-and-other-oauth-clients)
- [Lithic virtual cards](#lithic-virtual-cards)
- [Public demo on Render](#public-demo-on-render)
- [Environment variables](#environment-variables)
- [Production checklist](#production-checklist)
- [Troubleshooting](#troubleshooting)

## Requirements

- Node.js 20 or newer (for `npx` and source installs), **or** Docker
- Optional: a Slack or Discord incoming webhook, a Lithic API key

## 1. Local with an MCP client

### Claude Desktop

Open *Settings → Developer → Edit Config* and add:

```json
{
  "mcpServers": {
    "pursestring": {
      "command": "npx",
      "args": ["-y", "pursestring"],
      "env": {
        "PURSESTRING_POLICY": "/absolute/path/to/policies.yaml",
        "SLACK_WEBHOOK_URL": "https://hooks.slack.com/services/..."
      }
    }
  }
}
```

Restart Claude Desktop. You should see four PurseString tools in the tools menu.

### Claude Code

```bash
claude mcp add pursestring \
  -e PURSESTRING_POLICY=$PWD/policies.yaml \
  -e SLACK_WEBHOOK_URL=https://hooks.slack.com/services/... \
  -- npx -y pursestring
```

### Cursor

Create `.cursor/mcp.json` in your project (or `~/.cursor/mcp.json` for all projects) with the same `mcpServers` block as Claude Desktop.

### Install the CLI

The approve/deny commands and the policy checker live in the same package:

```bash
npm i -g pursestring
pursestring init          # writes a commented policies.yaml here
pursestring policy        # shows the active policy and where it was loaded from
pursestring pending       # intents waiting for a human
pursestring approve <id>  # or: pursestring deny <id> --note "use the free tier"
pursestring log -n 20     # latest audit log entries
```

The CLI and the MCP server share `PURSESTRING_HOME`, so an approval in your terminal unblocks the agent immediately.

## 2. Docker

The image runs the HTTP server on port 8787 as a non-root user, keeps state in the `/data` volume and reads the policy from `/config/policies.yaml`.

Prebuilt images for linux/amd64 and linux/arm64 are published on every release:

```bash
docker pull ghcr.io/suseendar1414/pursestring:latest      # or a version, e.g. :0.4.0
```

### docker compose (recommended)

```bash
git clone https://github.com/suseendar1414/pursestring.git
cd pursestring
cp examples/policies.yaml policies.yaml      # edit the allowlist
cp .env.example .env                         # set tokens and webhooks
docker compose up -d
curl http://localhost:8787/healthz           # {"ok":true,"version":"0.4.0","rail":"mock"}
```

The compose file binds to `127.0.0.1` only. Put a reverse proxy with TLS in front of it before exposing it to other machines.

### docker run

```bash
docker run -d --name pursestring \
  -p 127.0.0.1:8787:8787 \
  -e PURSESTRING_TOKEN=agent-secret \
  -e PURSESTRING_ADMIN_TOKEN=admin-secret \
  -e SLACK_WEBHOOK_URL=https://hooks.slack.com/services/... \
  -v $PWD/policies.yaml:/config/policies.yaml:ro \
  -v pursestring-data:/data \
  ghcr.io/suseendar1414/pursestring:latest
```

To build the image yourself instead: `docker build -t pursestring .` and use `pursestring` as the image name.

CLI commands work inside the container:

```bash
docker exec pursestring pursestring pending
docker exec pursestring pursestring approve int_...
```

### Connecting an agent to the HTTP server

Any MCP client that speaks Streamable HTTP can connect to `http://<host>:8787/mcp`. Send `Authorization: Bearer $PURSESTRING_TOKEN` if you set one. In Claude Code:

```bash
claude mcp add --transport http pursestring http://localhost:8787/mcp \
  --header "Authorization: Bearer agent-secret"
```

For a stdio-only client, run the container in stdio mode instead:

```json
{
  "mcpServers": {
    "pursestring": {
      "command": "docker",
      "args": ["run", "-i", "--rm", "-e", "PURSESTRING_TRANSPORT=stdio",
               "-v", "pursestring-data:/data", "pursestring"]
    }
  }
}
```

## 3. From source

```bash
git clone https://github.com/suseendar1414/pursestring.git
cd pursestring
npm install          # also builds dist/
npm test
node dist/index.js serve --http --port 8787
```

## Slack and Discord approvals

When an intent needs a human, PurseString posts the agent, task, goal, amount, vendor, the alternatives it tried, the rules that triggered, and the exact approve/deny command, including a one-time approval code.

**Slack:** create an app at <https://api.slack.com/apps>, enable *Incoming Webhooks*, add one to your approvals channel, and set `SLACK_WEBHOOK_URL`.

**Discord:** *Channel settings → Integrations → Webhooks → New Webhook*, copy the URL, set `DISCORD_WEBHOOK_URL`.

You can set both. If neither is set, the request is printed to the server's stderr. Webhook failures are logged and never block the agent: the intent simply stays pending.

**Slack buttons (optional):** to approve with one click instead of the terminal, run PurseString in HTTP mode at a public https address, then in your Slack app turn on *Interactivity & Shortcuts* with the request URL `https://<your server>/slack/actions`, and set `SLACK_SIGNING_SECRET` to the app's signing secret (*Basic Information → App Credentials*). The webhook must belong to that same app. Each click is checked against Slack's signature, and the approver's Slack name and ID are written to the log. To limit who can approve, list Slack user IDs in `approvals.slack_approvers`.

### Who can approve

The agent runs on the same machine as PurseString more often than not, and an agent with a shell could run `pursestring approve` itself. So when Slack or Discord is set up, each pending intent gets a one-time code that is sent only there:

```bash
pursestring approve int_... --code 7KQ2M-X9D4T
```

- The code is never shown to the agent, and only a scrypt hash of it is stored, so reading `state.json` doesn't give it away. Five wrong codes deny the intent.
- Denying never needs a code. Slack buttons and the HTTP approval API don't need one either: the Slack signing secret and the admin token do the same job.
- Every decision records how it arrived (`via: cli`, `http` or `slack`) in `decisions.jsonl` and on the intent.
- Codes are on by default whenever Slack or Discord is configured. Set `approvals.require_code: true` or `false` to choose yourself. With codes off, the server warns at startup.

Codes stop an agent that can run commands. They don't stop one that can edit files as you: it could rewrite `policies.yaml`, `state.json` or the log. For that, run PurseString as a separate OS user, or in Docker as shown above, and keep its home directory, environment and secrets out of the agent's reach.

While an intent is pending, the agent is told not to buy another way and to call `get_intent_status` with `wait_seconds` (up to 300) to wait for your answer.

## Approving over HTTP

In HTTP mode, set `PURSESTRING_ADMIN_TOKEN` to enable a small approval API:

```bash
# list pending intents
curl -H "Authorization: Bearer $PURSESTRING_ADMIN_TOKEN" \
  "http://localhost:8787/intents?status=pending_approval"

# approve or deny
curl -X POST -H "Authorization: Bearer $PURSESTRING_ADMIN_TOKEN" \
  -d '{"by":"alice","note":"ok for one month"}' \
  http://localhost:8787/intents/int_.../approve
```

Without `PURSESTRING_ADMIN_TOKEN` the API is disabled.

## ChatGPT and other OAuth clients

ChatGPT's developer mode and claude.ai custom connectors sign in with OAuth instead of sending a fixed token. Set `PURSESTRING_PUBLIC_URL` to the server's public https address (and `PURSESTRING_ADMIN_TOKEN`, which becomes the consent-page password), then add `<PURSESTRING_PUBLIC_URL>/mcp` as a connector. Step by step: **[chatgpt.md](chatgpt.md)**.

## Lithic virtual cards

1. Sign up at <https://lithic.com> and copy an API key: sandbox for testing, production for live cards.
2. Set `LITHIC_API_KEY`. PurseString switches from the mock rail to Lithic automatically and uses the sandbox unless your policy says `adapter.lithic.environment: production`.
3. One-time spends get a `SINGLE_USE` card capped at the approved amount for one transaction. Approved recurring spends get a `MERCHANT_LOCKED` card with a monthly cap.

Card numbers come back to the agent in the tool result and are never written to `state.json` or the log; replays re-fetch the card from Lithic by its token. Your Lithic key needs access to card PAN/CVV for this to work.

### Real-time authorization (Lithic ASA)

With Auth Stream Access, Lithic asks PurseString to approve every charge on its cards as it happens, so a card can only be used for the purchase it was approved for.

1. Run PurseString in HTTP mode somewhere Lithic can reach over HTTPS (the Docker image behind your reverse proxy). To try it from a laptop, a Cloudflare quick tunnel works: see **[real-time-approval.md](real-time-approval.md)**.
2. Enroll your endpoint `https://<your-host>/jit/lithic` with `POST /v1/responder_endpoints` and `{"type":"AUTH_STREAM_ACCESS","url":"..."}`.
3. Fetch your ASA HMAC secret from Lithic's "retrieve ASA HMAC secret" endpoint and set it as `LITHIC_WEBHOOK_SECRET`. Requests without a valid signature get `401`, and the endpoint stays off (`503`) until the secret is set.
4. Use Lithic's sandbox transaction simulator to send an authorization and watch `pursestring log` for a `jit_authorization` entry.

5. For refunds, captures and released holds, add a Lithic event subscription for transaction events pointing at `https://<your-host>/webhooks/lithic`, and set its secret as `LITHIC_EVENTS_SECRET`. See [how-it-works.md](how-it-works.md#refunds) and [holds and captures](how-it-works.md#holds-and-captures).

To try the logic without Lithic, use the mock rail: `pursestring simulate-charge <intent_id> 15 --merchant "PDFOCR.IO"`.

### Routing purchases to different rails

`routes` in `policies.yaml` picks the rail per purchase (by amount, vendor or recurrence). See [policies.md](policies.md#rail-routing).

To force a rail regardless of the policy file, set `PURSESTRING_ADAPTER` to a rail name (for example `mock` or `lithic`).

## Public demo on Render

`PURSESTRING_DEMO=1` adds a public demo page at `/demo` (and redirects `/` there). A scripted agent makes real MCP tool calls to a real PurseString server, and the visitor approves or denies what policy pauses. The scenarios cover purchases paid through the PayPal payout rail and refunds made through PayPal's MCP tools. The demo keeps its own throwaway state, so `/mcp` and the approval API stay separate and locked behind their tokens. A simple global limit stops the page from being used to flood the PayPal sandbox.

The repo ships a Render Blueprint (`render.yaml`):

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/suseendar1414/pursestring)

1. Click the button and sign in to Render. It builds the Dockerfile on the free plan and generates `PURSESTRING_TOKEN` and `PURSESTRING_ADMIN_TOKEN`.
2. Optionally fill in `PAYPAL_CLIENT_ID` and `PAYPAL_CLIENT_SECRET` from a PayPal **sandbox** app ([docs/paypal.md](paypal.md)), and `DEMO_PAYEE_EMAIL` with a sandbox personal account. With these set, demo payouts land in the PayPal sandbox and show up in that account. Without them, payouts are simulated, and the page says so.
3. Open `https://<your-service>.onrender.com/demo`.

Refunds in the demo always go to a built-in stand-in for PayPal's MCP server with the same tool names and arguments, because a real refund needs a real captured payment. The page labels them as simulated. Free Render services sleep when idle, so the first visit can take about 30 seconds.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `PURSESTRING_HOME` | `~/.pursestring` (`/data` in Docker) | State and audit log directory |
| `PURSESTRING_POLICY` | `./policies.yaml`, then `$PURSESTRING_HOME/policies.yaml` | Policy file |
| `PURSESTRING_TRANSPORT` | `stdio` (`http` in Docker) | `http` runs the HTTP server without `--http` |
| `HOST`, `PORT` | `127.0.0.1`, `8787` | HTTP bind address |
| `PURSESTRING_TOKEN` | unset | Bearer token required on `/mcp` |
| `PURSESTRING_AGENT_KEY` | unset | stdio only: the agent key this process runs as (`agents.keys` in policies.yaml). Over HTTP, agents send `X-PurseString-Agent-Key` instead |
| `PURSESTRING_ADMIN_TOKEN` | unset | Enables the approval API; also the password on the OAuth consent page |
| `PURSESTRING_PUBLIC_URL` | unset | Public https address; turns on OAuth sign-in for ChatGPT and claude.ai. See [chatgpt.md](chatgpt.md) |
| `SLACK_WEBHOOK_URL` | unset | Slack approval requests |
| `DISCORD_WEBHOOK_URL` | unset | Discord approval requests |
| `LITHIC_API_KEY` | unset | Use Lithic cards |
| `LITHIC_WEBHOOK_SECRET` | unset | Lithic ASA HMAC key; enables real-time authorization at `/jit/lithic` |
| `LITHIC_EVENTS_SECRET` | unset | Lithic event subscription secret; enables refunds, captures and released holds at `/webhooks/lithic` |
| `REFUND_WEBHOOK_URL` | unset | Your own URL to receive signed `intent.refunded` events |
| `REFUND_WEBHOOK_SECRET` | unset | Signs the events sent to `REFUND_WEBHOOK_URL` (Standard Webhooks) |
| `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET` | unset | PayPal payouts and governing PayPal's MCP server. See [paypal.md](paypal.md) |
| `STRIPE_SECRET_KEY` | unset | Enables the `stripe_connect` payout rail. See [policies.md](policies.md#rail-routing) |
| `RAZORPAYX_KEY_ID`, `RAZORPAYX_KEY_SECRET`, `RAZORPAYX_ACCOUNT_NUMBER` | unset | Enable the `razorpayx` payout rail (INR) |
| `MODERN_TREASURY_ORGANIZATION_ID`, `MODERN_TREASURY_API_KEY`, `MODERN_TREASURY_ORIGINATING_ACCOUNT_ID` | unset | Enable the `modern_treasury` payout rail (ACH by default) |
| `AIRWALLEX_CLIENT_ID`, `AIRWALLEX_API_KEY` | unset | Enable the `airwallex_payouts` rail (transfers to a beneficiary saved in Airwallex); with `AIRWALLEX_CARDHOLDER_ID` also the `airwallex` card rail. Sandbox unless `adapter.airwallex.environment: production` |
| `AIRWALLEX_ACCOUNT_ID` | unset | Account to act as when one Airwallex API key covers several (`x-login-as`) |
| `X402_PRIVATE_KEY` | unset | Wallet key that signs USDC payments for `x402_fetch`. See [x402.md](x402.md) |
| `PURSESTRING_DEMO` | unset | `1` serves the public demo at `/demo` in HTTP mode |
| `DEMO_PAYEE_EMAIL` | `vendor@pdfocr.example` | Who receives the demo's sandbox payouts |
| `PURSESTRING_ADAPTER` | from policy | Force the default rail |

## Production checklist

- [ ] Start on the Lithic **sandbox** and run your agent end to end before switching to production.
- [ ] Keep `vendors.allowlist` short and `auto_approve.max_amount` low. Widen them once the audit log shows what your agents actually buy.
- [ ] Set `PURSESTRING_TOKEN` and `PURSESTRING_ADMIN_TOKEN` to long random values, and serve HTTP only behind TLS.
- [ ] Back up the `/data` volume. `decisions.jsonl` is your audit trail.
- [ ] Set `PURSESTRING_AUDIT_KEY` (kept outside `/data`) so the audit trail is HMAC-chained, and run `pursestring verify-log` after restoring a backup.
- [ ] Run one PurseString instance per state directory. Several processes on one machine can share it safely (writes are locked), but don't put it on a network file system shared between hosts.
- [ ] Keep payment keys in your secret manager, not in `policies.yaml`.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `Invalid policy: ...` on startup | The message names the bad key. Compare with [`examples/policies.yaml`](../examples/policies.yaml). |
| Tools don't appear in Claude Desktop | Check *Settings → Developer* for the server log. `npx` needs Node 20+ on your `PATH`. |
| Everything needs approval | Check the vendor is on the allowlist, the amount is under `auto_approve.max_amount`, and the agent listed `alternatives_attempted`. `check_policy_compliance` shows which rule failed. |
| No Slack message | Run with the webhook set and watch stderr for `notification failed`. |
| `Lithic did not return PAN/CVV` | Your Lithic key lacks card-data access. Ask Lithic to enable it, or use the mock rail. |
| `401 unauthorized` on `/mcp` | Send `Authorization: Bearer $PURSESTRING_TOKEN`. |

Still stuck? Ask in [Discord](https://discord.gg/qBqgx2GB86) or [open an issue](https://github.com/suseendar1414/pursestring/issues/new/choose).
