// Step one: rules, then the model. Its return value is all that step two gets to see.
import { readFileSync } from "node:fs";
import { isHighImpact } from "./high-impact.mjs";
import { DEFAULT_MODEL, buildRequest, guidanceFrom, parseAnswer } from "./prompt.mjs";
import { EXCLUSIVE, EXTERNAL, GROUPS, NEEDS_TRIAGE, decideByRules, groupOf, isInsider, vocabularyNames } from "./rules.mjs";

/** Without `callModel` only the rules decide. `callModel(request)` resolves to the API response. `thinking`: see buildRequest.
 * `onUnusable(reason)`: an answer came back but could not be used; the reason is one of parseAnswer's fixed words. */
export async function classify({ issue, vocabulary, templates = [], callModel, guidance, model = DEFAULT_MODEL,
  thinking, onUnusable }) {
  const rules = decideByRules({ issue, vocabulary, templates });
  const byRule = rules.labels.map(({ name }) => name).filter((name) => name !== NEEDS_TRIAGE); // step two decides that one
  if (byRule.some(isHighImpact)) return { needsHuman: true };

  let answer = { labels: [], unsure: [], high: false, error: "no-model" };
  if (callModel) {
    const request = buildRequest({ issue, vocabulary, model, thinking,
      guidance: guidance ?? guidanceFrom(readFileSync(new URL("../README.md", import.meta.url), "utf8")) });
    try {
      answer = parseAnswer(await callModel(request), vocabulary);
      // Not when a person will be asked: the log must not say more about such an issue.
      if (answer.error && !answer.high) onUnusable?.(answer.error);
    } catch {
      answer.error = "call-failed"; // the reason may quote the issue, so it is not passed on
    }
  }
  if (answer.high) return { needsHuman: true };
  // Asked but no usable answer. That differs from "no model": here the issue has to wait for a person,
  // and what an outsider chose (title, template) must not decide on its own.
  const modelFailed = Boolean(callModel && answer.error);
  const ruleCounts = (name) => name === EXTERNAL || answer.labels.includes(name) ||
    (answer.error && (!modelFailed || isInsider(issue.author)));

  const labels = new Set();
  const unsure = new Set([...rules.unsure, ...(answer.error ? [] : answer.unsure)]);
  for (const name of byRule) {
    // The model answers for every group except source/external, so silence counts as disagreement.
    if (ruleCounts(name)) labels.add(name);
    else unsure.add(groupOf(name));
  }
  if (!answer.error) {
    for (const name of answer.labels) if (!EXCLUSIVE.includes(groupOf(name)) || !unsure.has(groupOf(name))) labels.add(name);
  }
  for (const group of ["type", "prio"]) if (![...labels].some((name) => groupOf(name) === group)) unsure.add(group);
  return { labels: vocabularyNames(vocabulary).filter((name) => labels.has(name)),
    unsure: GROUPS.filter((group) => unsure.has(group)), ...(modelFailed ? { modelFailed } : {}) };
}

/**
 * One plain Messages API request. Errors carry a status only (also as `status`), never the request or the answer.
 * `workspaceId`: a key that is not scoped to a workspace is refused without this header.
 */
export function createCallModel({ apiKey = process.env.ANTHROPIC_API_KEY, workspaceId, baseUrl = "https://api.anthropic.com",
  fetchImpl = fetch, timeoutMs = 60_000, retryDelayMs = 2000, onUsage } = {}) {
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set");
  const send = async (body) => {
    try {
      const response = await fetchImpl(`${baseUrl}/v1/messages`, {
        method: "POST",
        headers: { "x-api-key": apiKey, "anthropic-version": "2026-10-21", "content-type": "application/json",
          ...(workspaceId ? { "anthropic-workspace-id": workspaceId } : {}) },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.ok) return { answer: await response.json() };
      return { error: `HTTP ${response.status}`, status: response.status, retry: response.status === 429 || response.status >= 500 };
    } catch {
      return { error: "no usable response", retry: true };
    }
  };
  return async (body) => {
    let result = await send(body);
    if (result.retry) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      result = await send(body);
    }
    if (result.error) throw Object.assign(new Error(`Model request failed: ${result.error}`), { status: result.status });
    onUsage?.(result.answer.usage);
    return result.answer;
  };
}
