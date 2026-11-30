import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { verifySlackSignature } from "./approvals.js";
import { Governance, GovernanceError, type AuthorizationCode, type SettlementInput } from "./governance.js";
import { AGENT_KEY_HEADER, agentKeysFor } from "./identity.js";
import { formatMoney, toMajor } from "./money.js";
import { OAuthServer } from "./oauth.js";
import { verifyStandardWebhook } from "./webhooks.js";
import { handleDemo, type Demo } from "./demo.js";
import { decideRemoteAuth, NonceGuard, remoteAuthAnswer, type AirwallexRemoteAuthPayload } from "./airwallex-remote-auth.js";
import { approvalPage, registrationPage } from "./passkey-pages.js";
import type { AssertionResponse, RegistrationResponse } from "./webauthn.js";
import type { Upstream } from "./paypal-mcp.js";
import { createMcpServer, VERSION } from "./server.js";

async function readRaw(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 1_000_000) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const raw = await readRaw(req);
  return raw ? JSON.parse(raw) : undefined;
}

/** Map our decision codes onto Lithic's ASA result values. Anything but APPROVED declines. */
const LITHIC_RESULT: Record<AuthorizationCode, string> = {
  approved: "APPROVED",
  over_amount: "INSUFFICIENT_FUNDS",
  already_used: "VELOCITY_EXCEEDED",
  merchant_mismatch: "UNAUTHORIZED_MERCHANT",
  category_not_allowed: "UNAUTHORIZED_MERCHANT",
  currency_not_allowed: "UNAUTHORIZED_MERCHANT",
  card_expired: "CARD_PAUSED",
  intent_not_active: "CARD_PAUSED",
  unknown_card: "CARD_PAUSED",
  halted: "CARD_PAUSED",
};

interface LithicAsaRequest {
  token?: string;
  card_token?: string;
  card?: { token?: string };
  amount?: number;
  merchant_amount?: number;
  merchant?: { descriptor?: string; mcc?: string; acceptor_id?: string };
}

/** The parts of a Lithic transaction event we read. Lithic amounts are in cents; return amounts may be negative. */
interface LithicTransaction {
  token?: string;
  card_token?: string;
  currency?: string;
  merchant_currency?: string;
  merchant?: { descriptor?: string };
  events?: { token?: string; type?: string; amount?: number; result?: string }[];
}

/** Lithic event types that mean money came back to the card. Settled returns only: a credit authorization can still fall through. */
const LITHIC_REFUND_EVENTS = new Set(["RETURN"]);

/** Lithic event types that settle a hold: the merchant took the money. */
const LITHIC_CAPTURE_EVENTS = new Set(["CLEARING", "FINANCIAL_AUTHORIZATION"]);
/** Lithic event types that release a hold without capturing it. Expiry and an amountless event release all that's left. */
const LITHIC_RELEASE_EVENTS = new Set(["AUTHORIZATION_REVERSAL", "AUTHORIZATION_EXPIRY", "VOID"]);

/**
 * Pull capture and release events out of a Lithic transaction webhook. The transaction token is the same `token` the
 * ASA request carried, which is how a capture finds the hold PurseString approved.
 */
export function lithicSettlements(body: Record<string, unknown>): SettlementInput[] {
  const tx = (body.payload ?? body.data ?? body) as LithicTransaction;
  const currency = tx.currency ?? tx.merchant_currency ?? "USD";
  const out: SettlementInput[] = [];
  for (const e of tx.events ?? []) {
    if (!e.type || !e.token || (e.result ?? "APPROVED") !== "APPROVED") continue;
    const amount = typeof e.amount === "number" ? toMajor(Math.abs(e.amount), currency) : undefined;
    const base = { event_id: e.token, transaction_id: tx.token, card_token: tx.card_token, currency, type: e.type, source: "lithic" };
    if (LITHIC_CAPTURE_EVENTS.has(e.type) && amount !== undefined) out.push({ ...base, kind: "capture", amount });
    else if (LITHIC_RELEASE_EVENTS.has(e.type)) {
      out.push({ ...base, kind: "release", ...(e.type === "AUTHORIZATION_EXPIRY" || amount === undefined ? {} : { amount }) });
    }
  }
  return out;
}

/** Pull refund events out of a Lithic webhook, whatever the envelope (payload, data, or the transaction itself). */
export function lithicRefunds(body: Record<string, unknown>) {
  const tx = (body.payload ?? body.data ?? body) as LithicTransaction;
  return (tx.events ?? [])
    .filter((e) => e.type && LITHIC_REFUND_EVENTS.has(e.type) && (e.result ?? "APPROVED") === "APPROVED" && e.token && e.amount)
    .map((e) => ({
      refund_id: e.token!,
      amount: Math.abs(e.amount!) / 100,
      currency: tx.currency ?? tx.merchant_currency,
      card_token: tx.card_token,
      merchant: tx.merchant?.descriptor,
      source: "lithic",
    }));
}

interface SlackActionPayload {
  type?: string;
  user?: { id?: string; username?: string; name?: string };
  actions?: { action_id?: string; value?: string }[];
  response_url?: string;
}

/** Tell Slack what happened, replacing the buttons on success. Failures only cost the message update. */
function slackRespond(responseUrl: string | undefined, body: Record<string, unknown>) {
  if (!responseUrl?.startsWith("https://hooks.slack.com/")) return;
  void fetch(responseUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).catch(
    (err) => console.error(`[pursestring] Slack response failed: ${err}`),
  );
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
}

function sendHtml(res: ServerResponse, html: string) {
  res
    .writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
    })
    .end(html);
}

function bearerOf(req: IncomingMessage): string {
  return (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
}

function bearerOk(req: IncomingMessage, token: string | undefined): boolean {
  if (!token) return false;
  const got = Buffer.from(bearerOf(req));
  const want = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want);
}

/**
 * Streamable HTTP mode, for Docker and remote agents.
 *   POST /mcp                          MCP endpoint (stateless)
 *   GET  /healthz                      liveness
 *   GET  /demo, /demo/api/*            public demo with its own throwaway state (PURSESTRING_DEMO=1 only)
 *   GET  /intents?status=pending_approval   list intents          (admin token)
 *   POST /intents/:id/approve|deny     human decision             (admin token)
 *   POST /intents/:id/replace-payout   one replacement for a failed payout, by a person (admin token)
 *   POST /jit/lithic                   Lithic Auth Stream Access   (LITHIC_WEBHOOK_SECRET signature)
 *   POST /jit/airwallex                Airwallex Issuing remote authorization (AIRWALLEX_REMOTE_AUTH_SECRET signature)
 *   POST /webhooks/lithic              Lithic events: refunds, captures, reversals (LITHIC_EVENTS_SECRET signature)
 *   POST /refunds                      record a refund by hand or from another rail (admin token)
 *   POST /settlements                  record a capture or released hold from another rail (admin token)
 *   POST /slack/actions                Slack Approve/Deny buttons  (SLACK_SIGNING_SECRET signature)
 *   POST /jit/authorize                generic real-time authorization for other rails (admin token)
 *   POST /taint                        mark an agent as having read untrusted content (admin token)
 *   GET  /approve/:id                  passkey approval page; POST /approve/:id takes the signature (approvals.passkeys)
 *   GET  /passkeys                     register an approver's passkey; POST /passkeys/options, /passkeys (admin token)
 *   /.well-known/*, /oauth/*           OAuth sign-in for remote MCP clients (when PURSESTRING_PUBLIC_URL is set)
 * With agents.keys in policies.yaml, a caller proves its agent_id with X-PurseString-Agent-Key: <key>, or by sending
 * the agent key as the bearer token, which also counts as signed in.
 * Set PURSESTRING_TOKEN to require a bearer token on /mcp, and PURSESTRING_ADMIN_TOKEN for the approval API.
 * Set PURSESTRING_PUBLIC_URL (the public https address) to let OAuth clients such as ChatGPT sign in; /mcp then
 * always requires a token, either PURSESTRING_TOKEN or an OAuth access token.
 */
export function startHttp(
  gov: Governance,
  port: number,
  host: string,
  opts: { quiet?: boolean; publicUrl?: string; upstream?: Upstream; demo?: Demo } = {},
) {
  const mcpToken = process.env.PURSESTRING_TOKEN;
  const adminToken = process.env.PURSESTRING_ADMIN_TOKEN;
  const publicUrl = opts.publicUrl ?? process.env.PURSESTRING_PUBLIC_URL;
  let oauth: OAuthServer | undefined;
  if (publicUrl) {
    if (!/^https:\/\//.test(publicUrl) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/.test(publicUrl)) {
      throw new Error("PURSESTRING_PUBLIC_URL must be an https address, for example https://pursestring.example.com");
    }
    if (!adminToken) throw new Error("OAuth sign-in needs PURSESTRING_ADMIN_TOKEN: it's the password on the consent page.");
    oauth = new OAuthServer(publicUrl, adminToken, gov.config.homeDir);
  }

  const keys = agentKeysFor(gov.config);
  const awxNonces = new NonceGuard();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      if (url.pathname === "/healthz") return send(res, 200, { ok: true, version: VERSION, rail: gov.rails.default });

      if (opts.demo && (await handleDemo(opts.demo, req, res, url))) return;

      if (oauth && (await oauth.handle(req, res, url))) return;

      if (url.pathname === "/mcp") {
        // An agent key (agents.keys in policies.yaml) both signs the caller in and proves which agent it is.
        const header = req.headers[AGENT_KEY_HEADER];
        const headerKey = Array.isArray(header) ? header[0] : header;
        const agent = headerKey ? keys.resolve(headerKey) : keys.resolve(bearerOf(req) || undefined);
        if (headerKey && !agent) return send(res, 401, { error: "unknown agent key" });
        const authed = Boolean(agent) || bearerOk(req, mcpToken) || (oauth?.verifyAccessToken(bearerOf(req)) ?? false);
        if ((mcpToken || oauth) && !authed) {
          res.writeHead(401, { "Content-Type": "application/json", ...(oauth ? { "WWW-Authenticate": oauth.challenge } : {}) });
          return void res.end(JSON.stringify({ error: "unauthorized" }));
        }
        if (req.method !== "POST") return send(res, 405, { error: "method not allowed; stateless server accepts POST only" });
        const body = await readJson(req);
        const mcp = createMcpServer(gov, opts.upstream, { agent_id: agent });
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.on("close", () => {
          void transport.close();
          void mcp.close();
        });
        await mcp.connect(transport);
        await transport.handleRequest(req, res, body);
        return;
      }

      if (url.pathname === "/jit/lithic" && req.method === "POST") {
        if (!gov.config.policy.jit.enabled) return send(res, 404, { error: "jit disabled in policy" });
        const secret = gov.config.env.lithicWebhookSecret;
        if (!secret) return send(res, 503, { error: "set LITHIC_WEBHOOK_SECRET (your ASA HMAC key) to enable /jit/lithic" });
        const raw = await readRaw(req);
        if (!verifyStandardWebhook(secret, req.headers, raw)) return send(res, 401, { error: "bad signature" });
        const body = JSON.parse(raw) as LithicAsaRequest;
        const cents = body.amount ?? body.merchant_amount ?? 0;
        const decision = gov.authorize({
          card_token: body.card_token ?? body.card?.token ?? "",
          amount: cents / 100,
          merchant: body.merchant?.descriptor ?? "",
          merchant_id: body.merchant?.acceptor_id,
          mcc: body.merchant?.mcc,
          // Lithic's ASA token is the transaction token; its capture and reversal events carry it too.
          transaction_id: body.token,
        });
        return send(res, 200, { token: body.token, result: LITHIC_RESULT[decision.code] });
      }

      // Airwallex asks before every charge on a PurseString card. Anything that isn't a genuine, readable request is
      // declined; set default_action DECLINED in Airwallex too, so a timeout fails closed as well.
      if (url.pathname === "/jit/airwallex" && req.method === "POST") {
        if (!gov.config.policy.jit.enabled) return send(res, 404, { error: "jit disabled in policy" });
        const secret = gov.config.env.airwallexRemoteAuthSecret;
        if (!secret) return send(res, 503, { error: "set AIRWALLEX_REMOTE_AUTH_SECRET (the remote auth shared secret) to enable /jit/airwallex" });
        const raw = await readRaw(req);
        const problem = awxNonces.check(secret, req.headers);
        if (problem) {
          gov.audit("remote_auth_refused", { rail: "airwallex", error: problem });
          return send(res, 401, { response_status: "DECLINED", status_reason: problem });
        }
        let payload: AirwallexRemoteAuthPayload = {};
        try {
          payload = JSON.parse(raw) as AirwallexRemoteAuthPayload;
        } catch {
          return send(res, 200, remoteAuthAnswer({}, false, "Unreadable request: not JSON."));
        }
        const { answer } = decideRemoteAuth(payload, (r) => gov.authorize(r));
        return send(res, 200, answer);
      }

      if (url.pathname === "/webhooks/lithic" && req.method === "POST") {
        const secret = gov.config.env.lithicEventsSecret;
        if (!secret) return send(res, 503, { error: "set LITHIC_EVENTS_SECRET (your Lithic event subscription secret) to enable /webhooks/lithic" });
        const raw = await readRaw(req);
        if (!verifyStandardWebhook(secret, req.headers, raw)) return send(res, 401, { error: "bad signature" });
        const event = JSON.parse(raw) as Record<string, unknown>;
        const results = [];
        for (const r of lithicRefunds(event)) results.push(await gov.recordRefund(r));
        // Captures and releases are applied in the order Lithic lists them, so a clearing after a partial reversal sees the right hold.
        const settlements = lithicSettlements(event).map((s) => gov.recordSettlement(s));
        // Always 200 on a verified event: an unmatched refund is for a human, and a retry wouldn't change the answer.
        return send(res, 200, {
          received: true,
          refunds: results.map(({ outcome, intent_id, credited }) => ({ outcome, intent_id, credited })),
          settlements: settlements.map(({ outcome, intent_id, hold_status }) => ({ outcome, intent_id, hold_status })),
        });
      }

      if (url.pathname === "/refunds" && req.method === "POST") {
        if (!bearerOk(req, adminToken)) {
          return send(res, 401, { error: adminToken ? "unauthorized" : "set PURSESTRING_ADMIN_TOKEN to enable the refunds API" });
        }
        const body = ((await readJson(req)) ?? {}) as {
          refund_id?: string;
          amount?: number;
          currency?: string;
          intent_id?: string;
          card_token?: string;
          merchant?: string;
        };
        if (!body.refund_id || typeof body.amount !== "number" || (!body.intent_id && !body.card_token)) {
          return send(res, 400, { error: "refund_id, amount (major units) and intent_id or card_token are required" });
        }
        const result = await gov.recordRefund({
          refund_id: body.refund_id,
          amount: body.amount,
          currency: body.currency,
          intent_id: body.intent_id,
          card_token: body.card_token,
          merchant: body.merchant,
          source: "http",
        });
        return send(res, 200, result);
      }

      if (url.pathname === "/settlements" && req.method === "POST") {
        if (!bearerOk(req, adminToken)) {
          return send(res, 401, { error: adminToken ? "unauthorized" : "set PURSESTRING_ADMIN_TOKEN to enable the settlements API" });
        }
        const body = ((await readJson(req)) ?? {}) as Partial<SettlementInput>;
        if (!body.event_id || (body.kind !== "capture" && body.kind !== "release") || (!body.transaction_id && !body.card_token)) {
          return send(res, 400, { error: "event_id, kind (capture or release) and transaction_id or card_token are required" });
        }
        const result = gov.recordSettlement({
          event_id: body.event_id,
          kind: body.kind,
          transaction_id: body.transaction_id,
          card_token: body.card_token,
          amount: body.amount,
          currency: body.currency,
          ...(body.final === true ? { final: true } : {}),
          type: body.type,
          source: "http",
        });
        return send(res, 200, result);
      }

      if (url.pathname === "/slack/actions" && req.method === "POST") {
        const secret = gov.config.env.slackSigningSecret;
        if (!secret) return send(res, 503, { error: "set SLACK_SIGNING_SECRET to enable Slack buttons" });
        const raw = await readRaw(req);
        if (!verifySlackSignature(secret, req.headers, raw)) return send(res, 401, { error: "bad signature" });
        const payload = JSON.parse(new URLSearchParams(raw).get("payload") ?? "{}") as SlackActionPayload;
        const action = payload.actions?.[0];
        const approve = action?.action_id === "pursestring_approve";
        if (payload.type !== "block_actions" || !action?.value || (!approve && action.action_id !== "pursestring_deny")) {
          return void res.writeHead(200).end();
        }
        // "<intent_id>|<terms hash>" on buttons from messages that showed the hash; a bare intent ID on older ones.
        const [intentId, termsSha256] = action.value.split("|");
        const userId = payload.user?.id ?? "unknown";
        const who = `slack:${payload.user?.username ?? payload.user?.name ?? userId} (${userId})`;
        const allowed = gov.config.policy.approvals.slack_approvers;
        res.writeHead(200).end();
        if (allowed.length && !allowed.includes(userId)) {
          gov.audit("slack_decision_refused", { intent_id: intentId, by: who, reason: "not in approvals.slack_approvers" });
          return slackRespond(payload.response_url, {
            response_type: "ephemeral",
            replace_original: false,
            text: "You're not on this server's list of Slack approvers (approvals.slack_approvers).",
          });
        }
        try {
          const rec = gov.decide(intentId, approve, who, undefined, { via: "slack", ...(termsSha256 ? { terms_sha256: termsSha256 } : {}) });
          slackRespond(payload.response_url, {
            replace_original: true,
            text: `${approve ? ":white_check_mark: Approved" : ":no_entry: Denied"} by <@${userId}>: ${formatMoney(rec.intent.amount, rec.intent.currency)} at ${rec.intent.vendor_domain} (${rec.intent_id})`,
          });
        } catch (err) {
          slackRespond(payload.response_url, { response_type: "ephemeral", replace_original: false, text: (err as Error).message });
        }
        return;
      }

      if (url.pathname === "/jit/authorize" && req.method === "POST") {
        if (!gov.config.policy.jit.enabled) return send(res, 404, { error: "jit disabled in policy" });
        if (!bearerOk(req, adminToken)) return send(res, 401, { error: "unauthorized" });
        const body = ((await readJson(req)) ?? {}) as {
          card_token?: string;
          amount?: number;
          merchant?: string;
          merchant_id?: string;
          mcc?: string;
          transaction_id?: string;
        };
        if (!body.card_token || typeof body.amount !== "number") {
          return send(res, 400, { error: "card_token and amount (major units) are required" });
        }
        const decision = gov.authorize({
          card_token: body.card_token,
          amount: body.amount,
          merchant: body.merchant ?? "",
          merchant_id: body.merchant_id,
          mcc: body.mcc,
          transaction_id: body.transaction_id,
        });
        return send(res, 200, decision);
      }

      if (url.pathname === "/audit/verify" && req.method === "GET") {
        if (!bearerOk(req, adminToken)) {
          return send(res, 401, { error: adminToken ? "unauthorized" : "set PURSESTRING_ADMIN_TOKEN to enable the audit API" });
        }
        const r = gov.store.verifyAudit();
        return send(res, r.ok ? 200 : 409, r);
      }

      if ((url.pathname === "/halt" || url.pathname === "/resume") && req.method === "POST") {
        if (!bearerOk(req, adminToken)) {
          return send(res, 401, { error: adminToken ? "unauthorized" : "set PURSESTRING_ADMIN_TOKEN to enable the kill-switch API" });
        }
        const body = ((await readJson(req)) ?? {}) as { agent_id?: string; reason?: string; by?: string };
        if (url.pathname === "/halt") {
          const halt = await gov.halt({ agent_id: body.agent_id, reason: body.reason ?? "halted over HTTP", by: body.by ?? "http-admin", via: "http" });
          return send(res, 200, halt);
        }
        return send(res, 200, await gov.resume({ agent_id: body.agent_id, by: body.by ?? "http-admin", via: "http" }));
      }

      // For gateways that see what an agent reads (a browsing proxy, an email tool): mark the agent before the content
      // reaches it. Admin token, since the caller vouches for the agent_id.
      if (url.pathname === "/taint" && req.method === "POST") {
        if (!bearerOk(req, adminToken)) {
          return send(res, 401, { error: adminToken ? "unauthorized" : "set PURSESTRING_ADMIN_TOKEN to enable the taint API" });
        }
        const body = ((await readJson(req)) ?? {}) as { agent_id?: string; task_id?: string; source?: string; url?: string; by?: string };
        if (!body.agent_id || !body.source) return send(res, 400, { error: "agent_id and source are required" });
        return send(res, 200, gov.reportTaint({ agent_id: body.agent_id, task_id: body.task_id, source: body.source, url: body.url, reported_by: body.by ?? "http-admin" }));
      }

      // Passkey approvals. The approval routes need no token: the passkey signature over the terms hash is the
      // credential, and the page only shows an intent to someone who already has its id.
      const ap = url.pathname.match(/^\/approve\/([\w-]+)(\/options)?$/);
      if (ap && gov.config.policy.approvals.passkeys.enabled) {
        if (req.method === "GET" && !ap[2]) return sendHtml(res, approvalPage(ap[1]));
        if (req.method === "GET") return send(res, 200, gov.passkeyApprovalOptions(ap[1]));
        if (req.method === "POST" && !ap[2]) {
          const body = ((await readJson(req)) ?? {}) as Partial<AssertionResponse>;
          if (!body.id || !body.authenticatorData || !body.clientDataJSON || !body.signature) {
            return send(res, 400, { error: "id, authenticatorData, clientDataJSON and signature are required" });
          }
          const rec = gov.approveWithPasskey(ap[1], body as AssertionResponse);
          return send(res, 200, { intent_id: rec.intent_id, status: rec.status, approved_by: rec.approved_by, approval_sha256: rec.approval_sha256 });
        }
      }
      if (url.pathname.startsWith("/passkeys") && gov.config.policy.approvals.passkeys.enabled) {
        if (url.pathname === "/passkeys" && req.method === "GET") return sendHtml(res, registrationPage());
        if (req.method === "POST" && (url.pathname === "/passkeys" || url.pathname === "/passkeys/options")) {
          if (!bearerOk(req, adminToken)) {
            return send(res, 401, { error: adminToken ? "unauthorized" : "set PURSESTRING_ADMIN_TOKEN to register passkeys" });
          }
          const body = ((await readJson(req)) ?? {}) as { approver?: string } & Partial<RegistrationResponse>;
          if (!body.approver) return send(res, 400, { error: "approver is required" });
          if (url.pathname === "/passkeys/options") return send(res, 200, gov.passkeyRegistrationOptions(body.approver));
          if (!body.id || !body.attestationObject || !body.clientDataJSON) {
            return send(res, 400, { error: "id, attestationObject and clientDataJSON are required" });
          }
          return send(res, 200, gov.registerPasskey(body.approver, body as RegistrationResponse));
        }
      }

      if (url.pathname === "/halts" && req.method === "GET") {
        if (!bearerOk(req, adminToken)) {
          return send(res, 401, { error: adminToken ? "unauthorized" : "set PURSESTRING_ADMIN_TOKEN to enable the kill-switch API" });
        }
        return send(res, 200, gov.activeHalts());
      }

      if (url.pathname.startsWith("/intents")) {
        if (!bearerOk(req, adminToken)) {
          return send(res, 401, { error: adminToken ? "unauthorized" : "set PURSESTRING_ADMIN_TOKEN to enable the approval API" });
        }
        const rp = url.pathname.match(/^\/intents\/([\w-]+)\/replace-payout$/);
        if (rp && req.method === "POST") {
          // A person may waive the safe-failure rule; never the others (nothing in flight or paid, one replacement).
          const body = ((await readJson(req)) ?? {}) as { by?: string; reason?: string };
          const { payment } = await gov.replacePayout(rp[1], { reason: body.reason ?? "replaced by a person", by: body.by ?? "http-admin", override: true });
          return send(res, 200, { intent_id: rp[1], payment });
        }
        const m = url.pathname.match(/^\/intents\/([\w-]+)\/(approve|deny)$/);
        if (m && req.method === "POST") {
          const body = ((await readJson(req)) ?? {}) as { by?: string; note?: string; terms_sha256?: string };
          const rec = gov.decide(m[1], m[2] === "approve", body.by ?? "http-admin", body.note, {
            via: "http",
            ...(body.terms_sha256 ? { terms_sha256: body.terms_sha256 } : {}),
          });
          return send(res, 200, { intent_id: rec.intent_id, status: rec.status, ...(rec.approval_sha256 ? { approval_sha256: rec.approval_sha256 } : {}) });
        }
        if (url.pathname === "/intents" && req.method === "GET") {
          const status = url.searchParams.get("status");
          const rows = gov.store.list((r) => !status || r.status === status);
          return send(res, 200, rows.map(({ approval_code: _hash, ...r }) => r));
        }
      }
      send(res, 404, { error: "not found" });
    } catch (err) {
      if (err instanceof GovernanceError) return send(res, err.code === "not_found" ? 404 : 409, { error: err.code, message: err.message });
      if (!res.headersSent) send(res, 500, { error: "internal", message: String(err) });
    }
  });

  server.listen(port, host, () => {
    if (opts.quiet) return;
    console.error(`[pursestring] HTTP MCP server on http://${host}:${port}/mcp (rail: ${gov.rails.default})`);
    if (opts.demo) console.error(`[pursestring] public demo on http://${host}:${port}/demo`);
    if (oauth) console.error(`[pursestring] OAuth sign-in on: add ${oauth.resource} as a connector in ChatGPT or Claude`);
    else if (!mcpToken && !keys.required) console.error("[pursestring] warning: PURSESTRING_TOKEN is not set, /mcp is unauthenticated. Keep it on a private network.");
  });
  return server;
}
