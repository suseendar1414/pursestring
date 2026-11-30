import type { Policy } from "./config.js";
import { cardDone, usedMinor } from "./holds.js";
import { formatMinor, toMinor } from "./money.js";
import { spentSince } from "./store.js";
import type { IntentRecord, PurchaseIntent, RuleResult } from "./types.js";

export const TEAM_RULE = "teams.budget";
export const RESERVE_RULE = "hard_limits.reserve_floor";

/** The teams an agent is on. */
export function teamsOf(policy: Policy, agentId: string) {
  const id = agentId.trim();
  return policy.teams.filter((t) => t.agents.includes(id));
}

/**
 * One rule per team the agent is on with a budget this spend would break, or a passing rule per team when there's
 * room. Counted like the per-agent budget (cards at cost, payouts, tool calls, money in flight), in the policy's
 * currency, across every agent on the team. Run it inside the store lock.
 */
export function teamRules(policy: Policy, intents: Record<string, IntentRecord>, intent: PurchaseIntent, now: Date): RuleResult[] {
  const cur = policy.currency;
  const fmt = (minor: number) => formatMinor(minor, cur);
  const amount = toMinor(intent.amount, cur);
  const out: RuleResult[] = [];
  for (const team of teamsOf(policy, intent.agent_id)) {
    const windows: { label: string; budget?: number; since: Date }[] = [
      { label: "today", budget: team.daily_budget, since: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())) },
      { label: "this month", budget: team.monthly_budget, since: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)) },
    ];
    const problems: string[] = [];
    const notes: string[] = [];
    for (const w of windows) {
      if (w.budget === undefined) continue;
      const spent = toMinor(spentSince(intents, team.agents, w.since, now, cur), cur);
      const budget = toMinor(w.budget, cur);
      const line = `${fmt(spent)} spent or held ${w.label}, this needs ${fmt(amount)}, budget ${fmt(budget)}`;
      if (spent + amount > budget) problems.push(line);
      else notes.push(line);
    }
    out.push({
      rule: TEAM_RULE,
      passed: problems.length === 0,
      effect: team.on_exceed,
      detail: problems.length
        ? `team '${team.name}' budget used up: ${problems.join("; ")}`
        : `team '${team.name}': ${notes.join("; ")}`,
    });
  }
  return out;
}

/**
 * Money PurseString has approved in this currency but not yet seen leave the balance, in minor units: approved
 * intents not yet spent, cards being issued, payouts being sent, and the unused part of every live card (a single-use
 * card's limit until it is charged; a recurring card's monthly cap less this month's charges). Charges already
 * captured or held have left the available balance, so they aren't counted again.
 */
export function committedMinor(intents: Record<string, IntentRecord>, currency: string, now: Date, except?: string): number {
  const cur = currency.toUpperCase();
  let sum = 0;
  for (const r of Object.values(intents)) {
    if (r.intent_id === except) continue;
    if (["approved", "issuing", "paying", "executing"].includes(r.status)) {
      if (r.intent.currency.toUpperCase() === cur && !r.payment) sum += toMinor(r.intent.amount, cur);
      continue;
    }
    const c = r.card;
    if (r.status !== "card_issued" || !c || c.currency.toUpperCase() !== cur || c.closed_at || cardDone(r, now)) continue;
    const limit = toMinor(c.spend_limit, cur);
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const used = (r.authorizations ?? [])
      .filter((a) => a.approved && (c.single_use || new Date(a.ts) >= monthStart))
      .reduce((s, a) => s + usedMinor(a, cur, now), 0);
    if (c.single_use && (r.authorizations ?? []).some((a) => a.approved)) continue;
    sum += Math.max(0, limit - used);
  }
  return sum;
}

/** A balance read for the reserve check: the amount, or why it couldn't be read. */
export type BalanceRead = { available: number } | { error: string };

/**
 * The reserve-floor rule for a spend, or undefined when no floor is set or the spend is in another currency.
 * available = min(live balance, ring fence) - money already committed - this spend; it must stay at or above the floor.
 * An unreadable balance fails closed.
 */
export function reserveRule(
  policy: Policy,
  intents: Record<string, IntentRecord>,
  intent: PurchaseIntent,
  now: Date,
  balance: BalanceRead | undefined,
  except?: string,
): RuleResult | undefined {
  const rf = policy.hard_limits.reserve_floor;
  if (!rf || intent.currency.toUpperCase() !== rf.currency.toUpperCase()) return undefined;
  const cur = rf.currency.toUpperCase();
  const fmt = (minor: number) => `${formatMinor(minor, cur)} ${cur}`;
  if (!balance || "error" in balance) {
    return {
      rule: RESERVE_RULE,
      passed: false,
      effect: "deny",
      detail: `couldn't read the ${rf.source} balance to check the cash reserve, so nothing is spent: ${balance && "error" in balance ? balance.error : "no balance"}`,
    };
  }
  let cash = toMinor(balance.available, cur);
  if (rf.ring_fence !== undefined) cash = Math.min(cash, toMinor(rf.ring_fence, cur));
  const committed = committedMinor(intents, cur, now, except);
  const after = cash - committed - toMinor(intent.amount, cur);
  const floor = toMinor(rf.amount, cur);
  const passed = after >= floor;
  return {
    rule: RESERVE_RULE,
    passed,
    effect: "deny",
    detail:
      `cash ${fmt(cash)}${rf.ring_fence !== undefined ? " (ring-fenced)" : ""}, ${fmt(committed)} already committed, ` +
      `this spend would leave ${fmt(after)} against a floor of ${fmt(floor)}`,
  };
}
