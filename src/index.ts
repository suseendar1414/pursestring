#!/usr/bin/env node
import { copyFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Rails } from "./adapters/index.js";
import { loadConfig, policyHash } from "./config.js";
import { Governance, GovernanceError } from "./governance.js";
import { startHttp } from "./http.js";
import { agentKeysFor } from "./identity.js";
import { formatMoney } from "./money.js";
import { WebhookNotifier } from "./notify.js";
import { revokeAllOAuth } from "./oauth.js";
import { PayPalAdapter } from "./adapters/paypal.js";
import { PayPalMcpUpstream } from "./paypal-mcp.js";
import { Demo } from "./demo.js";
import { createMcpServer, VERSION } from "./server.js";
import { Store } from "./store.js";

const HELP = `pursestring ${VERSION}: spend policy for AI agents (MCP server)

Usage:
  pursestring                      Run the MCP server over stdio (for Claude Desktop, Cursor, etc.)
  pursestring serve --http [--port 8787] [--host 0.0.0.0]
                                Run the MCP server over Streamable HTTP (for Docker / remote agents)
  pursestring init                 Write an example policies.yaml in the current directory
  pursestring pending              List intents waiting for a human
  pursestring approve <intent_id> [--code XXXXX-XXXXX] [--terms <sha256>] [--by name] [--note text]
                                --code is the one-time code from the Slack or Discord message,
                                required when approvals.require_code is on
  pursestring deny <intent_id> [--by name] [--note text]
  pursestring halt [--agent id] [--reason text] [--by name]
                                Kill switch: stop one agent's spending, or every agent's without --agent
  pursestring resume [--agent id] [--code XXXXX-XXXXX] [--by name]
                                Lift a halt; --code is the one-time code from the Slack or Discord message,
                                required when approvals.require_code is on
  pursestring halts                List halts in force
  pursestring log [-n 20]          Show the latest decision-log entries
  pursestring verify-log           Check the decision log's hash chain; exits 1 and names the first
                                bad line if an entry was edited, deleted, inserted or reordered
  pursestring simulate-charge <intent_id> <amount> [--merchant "PDFOCR.IO"]
                                Pretend the merchant charged the intent's card and show the
                                real-time authorization decision (works with the mock rail)
  pursestring verify-approval <intent_id>
                                Check an approval: the terms still match the hash that was approved,
                                and a passkey approval's signature verifies with the approver's key
  pursestring policy               Print the active policy, where it was loaded from, and its policy_hash
  pursestring oauth revoke         Sign out every app connected with OAuth (ChatGPT, claude.ai)

Environment:
  PURSESTRING_HOME        State + decision log directory (default ~/.pursestring)
  PURSESTRING_POLICY      Path to policies.yaml (default ./policies.yaml, then $PURSESTRING_HOME/policies.yaml)
  SLACK_WEBHOOK_URL    Slack incoming webhook for approval requests
  SLACK_SIGNING_SECRET Slack app signing secret; adds Approve/Deny buttons answered at POST /slack/actions
  DISCORD_WEBHOOK_URL  Discord webhook for approval requests
  LITHIC_API_KEY       Use Lithic virtual cards (sandbox by default) instead of the mock rail
  LITHIC_WEBHOOK_SECRET  Lithic ASA HMAC key; enables real-time authorization at POST /jit/lithic
  PRIVACY_API_KEY      Enables the privacy rail (Privacy.com cards, real money, route to it in policies.yaml)
  AIRWALLEX_CLIENT_ID, AIRWALLEX_API_KEY, AIRWALLEX_CARDHOLDER_ID
                       Enable the airwallex rail (Airwallex Issuing cards outside the US too; sandbox by default).
                       The client ID and key alone enable airwallex_payouts (transfers to a saved beneficiary)
  AIRWALLEX_ACCOUNT_ID Account to act as when one Airwallex API key covers several (x-login-as)
  PAYPAL_CLIENT_ID, PAYPAL_CLIENT_SECRET
                       Enable the paypal rail (pays vendors' PayPal or Venmo accounts on file; sandbox by default)
  STRIPE_SECRET_KEY    Enables the stripe_connect rail (transfers to a vendor's connected account; test keys only by default)
  RAZORPAYX_KEY_ID, RAZORPAYX_KEY_SECRET, RAZORPAYX_ACCOUNT_NUMBER
                       Enable the razorpayx rail (INR payouts to a vendor's fund account; test keys only by default)
  MODERN_TREASURY_ORGANIZATION_ID, MODERN_TREASURY_API_KEY, MODERN_TREASURY_ORIGINATING_ACCOUNT_ID
                       Enable the modern_treasury rail (ACH payment orders to a vendor's external account)
  X402_PRIVATE_KEY     Wallet key that signs x402 USDC payments (with x402.enabled in policies.yaml)
  PURSESTRING_DEMO=1      In HTTP mode, serve the public demo at /demo (its own throwaway state; payouts hit the
                          PayPal sandbox when PAYPAL_CLIENT_ID / SECRET are set). DEMO_PAYEE_EMAIL sets the payee.
  PURSESTRING_AGENT_KEY   Agent key for this stdio server (agents.keys in policies.yaml): every call runs as that agent
  PURSESTRING_TOKEN       Bearer token required on /mcp in HTTP mode
  PURSESTRING_AUDIT_KEY   Secret that turns the decision log's hash chain into an HMAC chain, so someone who can
                          edit the file can't recompute the hashes. Needed again to verify.
  PURSESTRING_ADMIN_TOKEN Bearer token for the HTTP approval API and GET /audit/verify, and the password on the OAuth consent page
  PURSESTRING_PUBLIC_URL  Public https address of this server; turns on OAuth sign-in for ChatGPT and claude.ai
`;

function build() {
  const config = loadConfig();
  const store = new Store(config.homeDir);
  const gov = new Governance(config, store, new Rails(config), new WebhookNotifier(config));
  return { config, store, gov };
}

/** Start PayPal's own MCP server behind PurseString when paypal_tools.enabled is set. */
async function startPayPalTools(config: ReturnType<typeof loadConfig>) {
  const t = config.policy.paypal_tools;
  if (!t.enabled) return undefined;
  const { paypalClientId: clientId, paypalClientSecret: clientSecret } = config.env;
  if (!clientId || !clientSecret) {
    throw new Error("paypal_tools.enabled is set but PAYPAL_CLIENT_ID and PAYPAL_CLIENT_SECRET are not both set.");
  }
  const environment = config.policy.adapter.paypal.environment;
  const auth = new PayPalAdapter({ clientId, clientSecret, environment });
  const upstream = await PayPalMcpUpstream.spawn(t.command, environment, () => auth.accessToken()).start();
  console.error(`[pursestring] governing ${upstream.tools.length} PayPal MCP tools (${environment})`);
  return upstream;
}

/** Close expired single-use cards in the background while the server runs. */
function startSweeper(gov: Governance) {
  const tick = () => void gov.sweepExpiredCards().catch((err) => console.error(`[pursestring] card sweep failed: ${err}`));
  tick();
  setInterval(tick, 30_000).unref();
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      http: { type: "boolean" },
      port: { type: "string" },
      host: { type: "string" },
      by: { type: "string" },
      note: { type: "string" },
      code: { type: "string" },
      terms: { type: "string" },
      merchant: { type: "string" },
      agent: { type: "string" },
      reason: { type: "string" },
      n: { type: "string", short: "n" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  const [cmd = "serve", arg, arg2] = positionals;

  if (values.help || cmd === "help") return void process.stdout.write(HELP);
  if (values.version) return void console.log(VERSION);

  switch (cmd) {
    case "serve": {
      const { config, gov } = build();
      startSweeper(gov);
      if (!gov.requireCode) {
        console.error(
          "[pursestring] warning: approval codes are off, so anything on this machine that can run `pursestring approve`, " +
            "including an agent with a shell, can approve purchases. " +
            (config.policy.approvals.require_code === false
              ? "Remove approvals.require_code: false from policies.yaml to turn them back on."
              : "Set SLACK_WEBHOOK_URL or DISCORD_WEBHOOK_URL to turn them on."),
        );
      }
      const missingKeys = agentKeysFor(config).missing;
      if (missingKeys.length) {
        console.error(`[pursestring] warning: no key in the environment for ${missingKeys.join(", ")} (agents.keys key_env); calls as them will be refused.`);
      }
      const upstream = await startPayPalTools(config);
      if (values.http || process.env.PURSESTRING_TRANSPORT === "http") {
        const demo = process.env.PURSESTRING_DEMO === "1" ? await new Demo(config.env).reset() : undefined;
        startHttp(gov, Number(values.port ?? process.env.PORT ?? 8787), values.host ?? process.env.HOST ?? "127.0.0.1", {
          upstream,
          demo,
        });
        return;
      }
      // stdio: one process per agent, so the key in its environment names the agent for every call.
      const keys = agentKeysFor(config);
      const agentKey = process.env.PURSESTRING_AGENT_KEY;
      const agent = keys.resolve(agentKey);
      if (agentKey && !agent) throw new Error("PURSESTRING_AGENT_KEY doesn't match any key in agents.keys of policies.yaml.");
      if (keys.required && !agent) {
        console.error("[pursestring] warning: agents.require_key is on but PURSESTRING_AGENT_KEY is not set, so every spend call will be refused.");
      }
      const server = createMcpServer(gov, upstream, { agent_id: agent });
      await server.connect(new StdioServerTransport());
      console.error(
        `[pursestring] stdio server ready (rail: ${gov.rails.default}, policy: ${config.policyPath ?? "built-in defaults"}, home: ${config.homeDir})`,
      );
      return;
    }
    case "init": {
      const target = resolve("policies.yaml");
      if (existsSync(target)) throw new Error(`${target} already exists`);
      const here = dirname(fileURLToPath(import.meta.url));
      copyFileSync(join(here, "..", "examples", "policies.yaml"), target);
      console.log(`Wrote ${target}. Edit the allowlist, then restart your MCP client.`);
      return;
    }
    case "pending": {
      const { store } = build();
      const rows = store.list((r) => r.status === "pending_approval");
      if (!rows.length) return void console.log("Nothing waiting for approval.");
      for (const r of rows) {
        const i = r.intent;
        console.log(`${r.intent_id}  ${formatMoney(i.amount, i.currency)}  ${i.vendor_domain}${i.is_recurring ? " (recurring)" : ""}  agent=${i.agent_id} task=${i.task_id}`);
        console.log(`    goal: ${i.task_goal}`);
        console.log(`    why:  ${r.evaluation.summary}`);
        if (r.terms_sha256) console.log(`    terms: ${r.terms_sha256}`);
      }
      return;
    }
    case "approve":
    case "deny": {
      if (!arg) throw new Error(`usage: pursestring ${cmd} <intent_id>`);
      const { gov } = build();
      const rec = gov.decide(arg, cmd === "approve", values.by ?? process.env.USER ?? "cli", values.note, {
        via: "cli",
        code: values.code,
        ...(values.terms ? { terms_sha256: values.terms } : {}),
      });
      console.log(`${rec.intent_id} is now ${rec.status}.`);
      if (rec.approval_sha256 && rec.status === "approved") console.log(`approval_sha256: ${rec.approval_sha256}`);
      return;
    }
    case "verify-approval": {
      if (!arg) throw new Error("usage: pursestring verify-approval <intent_id>");
      const { gov } = build();
      const r = gov.verifyApproval(arg);
      if (r.ok) {
        console.log(`OK: approved by ${r.approver ?? "unknown"}; the terms still hash to ${r.approval_sha256}.`);
        return;
      }
      for (const p of r.problems) console.error(`- ${p}`);
      process.exit(1);
    }
    case "halt": {
      const { gov } = build();
      const h = await gov.halt({ agent_id: values.agent, reason: values.reason ?? "halted from the terminal", by: values.by ?? process.env.USER ?? "cli", via: "cli" });
      console.log(`Spending halted for ${h.scope === "all" ? "all agents" : h.agent_id} since ${h.tripped_at}: ${h.reason}`);
      if (h.frozen_cards?.length) console.log(`Froze ${h.frozen_cards.length} card(s) at the rail.`);
      if (h.freeze_failed?.length) console.log(`Couldn't freeze the cards of ${h.freeze_failed.join(", ")} (see the audit log); the halt still declines their charges.`);
      if (h.cancelled_intents?.length) console.log(`Cancelled ${h.cancelled_intents.length} approval(s) still waiting.`);
      return;
    }
    case "resume": {
      const { gov } = build();
      const h = await gov.resume({ agent_id: values.agent, by: values.by ?? process.env.USER ?? "cli", via: "cli", code: values.code });
      console.log(`Spending resumed for ${h.scope === "all" ? "all agents" : h.agent_id}.`);
      return;
    }
    case "halts": {
      const { gov } = build();
      const rows = gov.activeHalts();
      if (!rows.length) return void console.log("No halts in force.");
      for (const h of rows) console.log(`${h.scope === "all" ? "ALL AGENTS" : h.agent_id}  since ${h.tripped_at}  by ${h.by}: ${h.reason}`);
      return;
    }
    case "simulate-charge": {
      if (!arg || !arg2) throw new Error("usage: pursestring simulate-charge <intent_id> <amount> [--merchant NAME]");
      const { gov } = build();
      const rec = gov.store.get(arg);
      if (!rec?.card) throw new Error(`${arg} has no card yet. Call request_ephemeral_card first.`);
      const d = gov.authorize({
        card_token: rec.card.token,
        amount: Number(arg2),
        merchant: values.merchant ?? rec.intent.vendor_domain,
      });
      console.log(`${d.approved ? "APPROVED" : "DECLINED"} (${d.code}) in ${d.latency_ms} ms: ${d.reason}`);
      return;
    }
    case "log": {
      const { store } = build();
      for (const e of store.readAudit(Number(values.n ?? 20))) console.log(JSON.stringify(e));
      return;
    }
    case "verify-log": {
      const { store } = build();
      const r = store.verifyAudit();
      const signed = r.mode === "hmac" ? " (HMAC)" : "";
      if (r.ok) {
        const legacy = r.legacy_entries ? `, plus ${r.legacy_entries} older unchained entries` : "";
        console.log(`OK: ${r.entries - r.legacy_entries} chained entries${signed}${legacy}. Head: ${r.head ?? "(empty)"}`);
        return;
      }
      console.error(`BROKEN at line ${r.broken_at!.line}${r.broken_at!.seq ? ` (seq ${r.broken_at!.seq})` : ""}: ${r.broken_at!.reason}`);
      process.exit(1);
    }
    case "policy": {
      const { config } = build();
      console.log(`# loaded from: ${config.policyPath ?? "built-in defaults"}  (rail: ${config.policy.adapter.type})`);
      console.log(`# policy_hash: ${policyHash(config.policy)}  (matches policy_hash on decision-log entries made under it)`);
      console.log(JSON.stringify(config.policy, null, 2));
      return;
    }
    case "oauth": {
      if (arg !== "revoke") throw new Error("usage: pursestring oauth revoke");
      const { config } = build();
      const n = revokeAllOAuth(config.homeDir);
      console.log(`Signed out ${n} connected app${n === 1 ? "" : "s"}. They'll need to sign in again.`);
      return;
    }
    default:
      process.stderr.write(HELP);
      process.exit(2);
  }
}

main().catch((err) => {
  console.error(err instanceof GovernanceError ? `error (${err.code}): ${err.message}` : `error: ${err.message ?? err}`);
  process.exit(1);
});
