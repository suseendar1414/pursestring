import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Rails } from "../src/adapters/index.js";
import { MockAdapter } from "../src/adapters/mock.js";
import { parsePolicy, type Config } from "../src/config.js";
import { Governance, GovernanceError } from "../src/governance.js";
import { Store } from "../src/store.js";
import { intent, POLICY, setup } from "./helpers.js";

const BIG = { ...POLICY, hard_limits: { max_amount: 100_000, per_agent_daily_budget: 100_000 }, require_approval: { over_amount: 100_000 }, auto_approve: { max_amount: 100_000 } };

/** A governance whose Airwallex balance is whatever `balance.value` says (or throws). */
function withBalance(policy: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "pursestring-reserve-"));
  const config: Config = { policy: parsePolicy(policy), policyPath: null, homeDir: dir, env: {} };
  const balance = { value: 0 as number | Error, reads: 0 };
  const cards = new MockAdapter();
  const airwallex = {
    name: "airwallex",
    kind: "card" as const,
    issueCard: cards.issueCard.bind(cards),
    getCard: cards.getCard.bind(cards),
    getBalance: async (cur: string) => {
      balance.reads++;
      assert.equal(cur, "USD");
      if (balance.value instanceof Error) throw balance.value;
      return balance.value;
    },
  };
  const gov = new Governance(config, new Store(dir), new Rails(config, { mock: cards, airwallex }), { approvalRequested: async () => {} });
  return { gov, balance };
}

const FLOOR = { ...BIG, hard_limits: { ...BIG.hard_limits, reserve_floor: { amount: 20_000, currency: "USD" } } };

test("reserve floor: a spend that would take cash under the floor is denied", async () => {
  const { gov, balance } = withBalance(FLOOR);
  balance.value = 24_700;
  const ok = await gov.submitIntent(intent({ amount: 4_000, task_id: "a" }));
  assert.equal(ok.record.status, "approved");
  // 24,700 - 4,000 already committed - 1,000 = 19,700, under 20,000.
  const no = await gov.submitIntent(intent({ amount: 1_000, task_id: "b" }));
  assert.equal(no.record.status, "denied");
  const rule = no.record.evaluation.rules.find((r) => r.rule === "hard_limits.reserve_floor")!;
  assert.equal(rule.passed, false);
  assert.match(rule.detail, /4000\.00 USD already committed, this spend would leave 19700\.00 USD against a floor of 20000\.00 USD/);
});

test("reserve floor: the ring fence caps the cash agents may touch", async () => {
  const { gov, balance } = withBalance({ ...FLOOR, hard_limits: { ...FLOOR.hard_limits, reserve_floor: { amount: 20_000, ring_fence: 25_000 } } });
  balance.value = 9_996_411;
  const r = await gov.submitIntent(intent({ amount: 6_000 }));
  assert.equal(r.record.status, "denied");
  assert.match(r.record.evaluation.summary, /cash 25000\.00 USD \(ring-fenced\)/);
});

test("reserve floor: checked again at spend time, and the intent stays approved for later", async () => {
  const { gov, balance } = withBalance(FLOOR);
  balance.value = 30_000;
  const { record } = await gov.submitIntent(intent({ amount: 5_000 }));
  assert.equal(record.status, "approved");
  balance.value = 24_000; // money left the account in between
  await assert.rejects(gov.requestCard(record.intent_id), (e: GovernanceError) => e.code === "reserve_floor");
  assert.equal((await gov.getStatus(record.intent_id)).status, "approved");
  balance.value = 26_000; // a customer paid
  const { card } = await gov.requestCard(record.intent_id);
  assert.ok(card.token);
});

test("reserve floor: an unreadable balance fails closed; other currencies aren't checked", async () => {
  const { gov, balance } = withBalance(FLOOR);
  balance.value = new Error("Airwallex GET /api/v1/balances/current failed: 503");
  const r = await gov.submitIntent(intent({ amount: 5 }));
  assert.equal(r.record.status, "denied");
  assert.match(r.record.evaluation.summary, /couldn't read the airwallex balance.*503/);
  const reads = balance.reads;
  const eur = await gov.submitIntent(intent({ amount: 5, currency: "EUR", task_id: "eur" }));
  assert.equal(eur.record.evaluation.rules.some((r) => r.rule === "hard_limits.reserve_floor"), false);
  assert.equal(balance.reads, reads, "no balance read for another currency");
});

test("reserve floor: unused card limits count as committed, charged cards don't", async () => {
  const { gov, balance } = withBalance(FLOOR);
  balance.value = 25_000;
  const a = await gov.submitIntent(intent({ amount: 3_000, task_id: "a" }));
  await gov.requestCard(a.record.intent_id);
  // 25,000 - 3,000 unused card limit - 2,500 = 19,500: denied.
  assert.equal((await gov.submitIntent(intent({ amount: 2_500, task_id: "b" }))).record.status, "denied");
});

test("team pools: agents on one team share its budget", async () => {
  const policy = {
    ...BIG,
    teams: [{ name: "research", agents: ["research-1", "research-2", "research-3"], daily_budget: 500 }],
  };
  const { gov } = setup(policy);
  const one = await gov.submitIntent(intent({ agent_id: "research-1", amount: 180, task_id: "1" }));
  await gov.requestCard(one.record.intent_id);
  const two = await gov.submitIntent(intent({ agent_id: "research-2", amount: 300, task_id: "2" }));
  await gov.requestCard(two.record.intent_id);
  const three = await gov.submitIntent(intent({ agent_id: "research-3", amount: 250, task_id: "3" }));
  assert.equal(three.record.status, "denied");
  const rule = three.record.evaluation.rules.find((r) => r.rule === "teams.budget")!;
  assert.match(rule.detail, /team 'research' budget used up: 480\.00 spent or held today, this needs 250\.00, budget 500\.00/);
  // Room for the last $20, and agents off the team aren't affected.
  assert.equal((await gov.submitIntent(intent({ agent_id: "research-3", amount: 20, task_id: "4" }))).record.status, "approved");
  assert.equal((await gov.submitIntent(intent({ agent_id: "ops-1", amount: 250, task_id: "5" }))).record.status, "approved");
  // The dry run shows it too.
  assert.equal(gov.checkCompliance(intent({ agent_id: "research-1", amount: 50, task_id: "6" })).evaluation.decision, "deny");
});

test("team pools: monthly budgets, and on_exceed: require_approval lets a human approve past it", async () => {
  const policy = { ...BIG, teams: [{ name: "ops", agents: ["invoice-bot"], monthly_budget: 100, on_exceed: "require_approval" }] };
  const { gov } = setup(policy);
  const a = await gov.submitIntent(intent({ amount: 90, task_id: "a" }));
  await gov.requestCard(a.record.intent_id);
  const b = await gov.submitIntent(intent({ amount: 20, task_id: "b" }));
  assert.equal(b.record.status, "pending_approval");
  assert.match(b.record.evaluation.summary, /this month/);
});

test("team config is validated", () => {
  assert.throws(() => parsePolicy({ teams: [{ name: "x", agents: ["a"] }] }), /daily_budget, monthly_budget or both/);
  assert.throws(() => parsePolicy({ teams: [{ name: "x", agents: ["a"], daily_budget: 1 }, { name: "x", agents: ["b"], daily_budget: 1 }] }), /once/);
});
