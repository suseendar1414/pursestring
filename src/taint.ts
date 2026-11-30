import type { Policy } from "./config.js";
import type { IntentRecord, RuleResult } from "./types.js";

/**
 * A mark that an agent read content PurseString can't trust: a page or API answer that may carry instructions written
 * by someone else (a prompt injection). Writ's lesson: a spend decided after reading such content is no longer the
 * spend the human had in mind, so it needs a human again.
 */
export interface TaintRecord {
  agent_id: string;
  /** Set when the content belongs to one task. Under taint.scope: agent (the default) the mark covers every task. */
  task_id?: string;
  /** x402_fetch when PurseString fetched it itself; otherwise what the reporter says (e.g. "web_page", "email"). */
  source: string;
  /** SHA-256 of the URL, when there is one: the log shows which content without storing it. */
  url_sha256?: string;
  /** The URL's host, for x402_fetch marks: further x402 payments to the same host aren't held up by its own answers. */
  host?: string;
  /** Who reported it: "pursestring" for content PurseString fetched, "agent", or the admin API caller. */
  reported_by: string;
  at: string;
}

export const TAINT_RULE = "taint";

/**
 * The newest taint in force for this agent (and task, under scope: task), or undefined. An x402 payment to a host
 * isn't held up by that same host's earlier x402 answers: pay-per-call data would otherwise need a human for every
 * call after the first. Content from anywhere else still holds it up.
 */
export function activeTaint(
  policy: Policy,
  taints: TaintRecord[],
  agentId: string,
  taskId: string,
  now: Date,
  x402Host?: string,
): TaintRecord | undefined {
  const t = policy.taint;
  if (!t.enabled) return undefined;
  const since = now.getTime() - t.window_minutes * 60_000;
  const agent = agentId.trim();
  return taints
    .filter((x) => x.agent_id === agent && new Date(x.at).getTime() >= since)
    .filter((x) => t.scope === "agent" || !x.task_id || x.task_id === taskId.trim())
    .filter((x) => !(x402Host && x.source === "x402_fetch" && x.host === x402Host))
    .sort((a, b) => b.at.localeCompare(a.at))[0];
}

export function taintRule(policy: Policy, taint: TaintRecord): RuleResult {
  return {
    rule: TAINT_RULE,
    passed: false,
    effect: policy.taint.mode,
    detail:
      `${taint.agent_id} read untrusted content (${taint.source}${taint.url_sha256 ? `, url sha256 ${taint.url_sha256.slice(0, 16)}` : ""}) ` +
      `at ${taint.at}; for ${policy.taint.window_minutes} minutes after that its spends ${policy.taint.mode === "deny" ? "are refused" : "need a human"}`,
  };
}

/** When an intent's current approval was given. Records from before approved_at existed fall back to their creation. */
export function approvedAt(rec: IntentRecord): string {
  return rec.approved_at ?? rec.created_at;
}
