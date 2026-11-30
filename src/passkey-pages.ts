/**
 * The two small pages passkey approvals need: register an approver's passkey (admin token), and approve one intent
 * by signing its terms hash. Plain HTML with inline script and no outside resources, so the page's origin is the only
 * thing the passkey is bound to. Everything the page shows comes from JSON the script fetches, written with
 * textContent, so nothing from an intent is ever parsed as HTML.
 */

const STYLE = `
:root { color-scheme: light dark; --bg:#fafaf9; --fg:#1c1917; --muted:#57534e; --line:#d6d3d1; --accent:#0f766e; --bad:#b91c1c; }
@media (prefers-color-scheme: dark) { :root { --bg:#1c1917; --fg:#fafaf9; --muted:#a8a29e; --line:#44403c; --accent:#2dd4bf; --bad:#f87171; } }
body { margin:0; background:var(--bg); color:var(--fg); font:16px/1.5 system-ui, sans-serif; }
main { max-width:560px; margin:0 auto; padding:32px 16px; }
h1 { font-size:1.4rem; margin:0 0 16px; }
dl { display:grid; grid-template-columns:max-content 1fr; gap:6px 16px; margin:0 0 20px; }
dt { color:var(--muted); } dd { margin:0; overflow-wrap:anywhere; }
code { font-size:.8rem; overflow-wrap:anywhere; }
button, input { font:inherit; padding:10px 14px; border-radius:8px; border:1px solid var(--line); }
button { background:var(--accent); color:var(--bg); border:0; cursor:pointer; margin-right:8px; }
button:disabled { opacity:.5; cursor:default; }
input { width:100%; box-sizing:border-box; margin:0 0 12px; background:transparent; color:inherit; }
#msg { margin-top:16px; } .bad { color:var(--bad); }
`;

const B64 = `
const b64 = {
  enc: (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, ""),
  dec: (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0)),
};
const msg = (text, bad) => { const m = document.getElementById("msg"); m.textContent = text; m.className = bad ? "bad" : ""; };
async function call(path, opts) {
  const r = await fetch(path, opts);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.message || j.error || ("HTTP " + r.status));
  return j;
}
`;

function page(title: string, body: string, script: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${title}</title><style>${STYLE}</style></head>
<body><main>${body}<p id="msg" role="status"></p></main><script>${B64}${script}</script></body></html>`;
}

export function approvalPage(intentId: string): string {
  // The id goes in as JSON inside the script, never as HTML. It is also checked against [\w-]+ by the router.
  return page(
    "Approve agent spend",
    `<h1>Approve agent spend</h1><dl id="facts"></dl>
<p>Your passkey signs this exact payment. If anything about it changes afterwards, the approval stops counting.</p>
<button id="ok" disabled>Approve with passkey</button>
<p><small>Terms hash <code id="hash"></code></small></p>`,
    `
const id = ${JSON.stringify(intentId)};
let opts;
(async () => {
  try {
    opts = await call("/approve/" + encodeURIComponent(id) + "/options");
    const s = opts.summary, dl = document.getElementById("facts");
    const rows = [["Amount", s.amount_text], ["Vendor", s.vendor], ["Pays to", s.pays_to], ["Agent", s.agent], ["Task", s.goal || s.task],
      ["Recurring", s.recurring ? "yes" : "no"], ["Why it needs you", s.why], ["Status", opts.status]];
    for (const [k, v] of rows) if (v !== undefined && v !== null && v !== "") {
      const dt = document.createElement("dt"); dt.textContent = k; const dd = document.createElement("dd"); dd.textContent = String(v);
      dl.append(dt, dd);
    }
    document.getElementById("hash").textContent = opts.terms_sha256;
    if (opts.status !== "pending_approval") return msg("This intent isn't waiting for approval.", true);
    if (!opts.publicKey.allowCredentials.length) return msg("No passkeys are registered yet. An admin registers one at /passkeys.", true);
    document.getElementById("ok").disabled = false;
  } catch (e) { msg(e.message, true); }
})();
document.getElementById("ok").onclick = async () => {
  const btn = document.getElementById("ok"); btn.disabled = true;
  try {
    const pk = opts.publicKey;
    const cred = await navigator.credentials.get({ publicKey: { ...pk, challenge: b64.dec(pk.challenge),
      allowCredentials: pk.allowCredentials.map((c) => ({ type: c.type, id: b64.dec(c.id) })) } });
    const r = cred.response;
    const out = await call("/approve/" + encodeURIComponent(id), { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: cred.id, authenticatorData: b64.enc(r.authenticatorData), clientDataJSON: b64.enc(r.clientDataJSON), signature: b64.enc(r.signature) }) });
    msg("Approved by " + out.approved_by + ". The agent can go ahead.");
  } catch (e) { btn.disabled = false; msg(e.message, true); }
};`,
  );
}

export function registrationPage(): string {
  return page(
    "Register a passkey",
    `<h1>Register an approver's passkey</h1>
<p>Approvers sign each payment with this passkey. Registering needs the server's admin token.</p>
<label>Admin token<input id="token" type="password" autocomplete="off"></label>
<label>Approver name<input id="name" placeholder="maya"></label>
<button id="go">Register passkey</button>`,
    `
document.getElementById("go").onclick = async () => {
  const token = document.getElementById("token").value, approver = document.getElementById("name").value.trim();
  if (!token || !approver) return msg("Enter the admin token and a name.", true);
  const headers = { "Content-Type": "application/json", Authorization: "Bearer " + token };
  try {
    const o = await call("/passkeys/options", { method: "POST", headers, body: JSON.stringify({ approver }) });
    const cred = await navigator.credentials.create({ publicKey: { ...o, challenge: b64.dec(o.challenge), user: { ...o.user, id: b64.dec(o.user.id) } } });
    const r = cred.response;
    const out = await call("/passkeys", { method: "POST", headers,
      body: JSON.stringify({ approver, id: cred.id, attestationObject: b64.enc(r.attestationObject), clientDataJSON: b64.enc(r.clientDataJSON) }) });
    msg("Registered a passkey for " + out.approver + ".");
  } catch (e) { msg(e.message, true); }
};`,
  );
}
