// Runner for step one (read-only token, model key). Writes nothing to GitHub.
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { classify, createCallModel } from "./classify.mjs";
import { createReader } from "./github.mjs";
import { isHighImpact } from "./high-impact.mjs";
import { DEFAULT_MODEL } from "./prompt.mjs";
import { decideByRules, isOutsider, sameLabel, whyNotTriage } from "./rules.mjs";

export const SWEEP_LIMIT = 50;
const TIME_LIMIT = 10 * 60 * 1000; // the job stops at 14 minutes and would lose every result
const DAY = 24 * 60 * 60 * 1000;
const PER_AUTHOR = 3;
const PER_REPO = 20;

/**
 * The issue number comes from the event or the manual input only. The inputs count only for the events they
 * are meant for: a manual run skips the daily limits, so an outsider's event must never become one.
 */
export function readTrigger(env) {
  if (env.ISSUE_TRIAGE_ON !== "true") return null;
  const byHand = env.EVENT_NAME === "workflow_dispatch";
  if (env.INPUT_NUMBER) {
    if (!byHand) throw new Error("issue_number is for workflow_dispatch only");
    if (!/^[1-9]\d{0,9}$/.test(env.INPUT_NUMBER)) throw new Error("issue_number must be a positive number");
    return { trigger: "manual", number: Number(env.INPUT_NUMBER) };
  }
  if (env.INPUT_SWEEP === "true") {
    if (!byHand && env.EVENT_NAME !== "schedule") throw new Error("sweep is for schedule and workflow_dispatch only");
    return { trigger: "sweep" };
  }
  if (env.EVENT_NAME === "issues" && ["opened", "edited"].includes(env.EVENT_ACTION) && /^[1-9]\d{0,9}$/.test(env.EVENT_NUMBER)) {
    return { trigger: env.EVENT_ACTION, number: Number(env.EVENT_NUMBER) };
  }
  throw new Error("Nothing to do: expected an opened or edited issue, issue_number, or sweep");
}

/** Limits outsiders only: 3 issues per author and 20 per repository in 24 hours. */
export function overDailyLimit(issue, recent) {
  const earlier = recent.filter((other) => !other.isPullRequest && isOutsider(other.author) && other.number < issue.number);
  return isOutsider(issue.author) && (earlier.length >= PER_REPO ||
    earlier.filter(({ author }) => sameLabel(author.login, issue.author.login)).length >= PER_AUTHOR);
}

/**
 * Up to SWEEP_LIMIT issues. Issues whose title already looks high-impact go first, but take no more than half
 * the places while others wait, since anyone can write such a title. Each month the window moves by half its size,
 * so new issues cannot keep old ones out.
 */
export function pickForSweep(issues, { urgent, now }) {
  const half = SWEEP_LIMIT / 2;
  const date = new Date(now);
  const month = date.getUTCFullYear() * 12 + date.getUTCMonth();
  const turn = (list, size) => {
    const start = list.length > size ? (month * half) % list.length : 0;
    return [...list.slice(start), ...list.slice(0, start)].slice(0, size);
  };
  const oldestFirst = [...issues].sort((a, b) => a.number - b.number);
  const others = oldestFirst.filter((issue) => !urgent(issue));
  const first = turn(oldestFirst.filter(urgent), Math.max(half, SWEEP_LIMIT - others.length));
  return [...first, ...turn(others, SWEEP_LIMIT - first.length)];
}

/** Counts the calls that failed. The reason is reduced to the HTTP status: anything else could quote an issue. */
function countCalls(callModel) {
  const calls = { asked: 0, failed: 0, reasons: new Set() };
  const call = async (request) => {
    calls.asked += 1;
    try { return await callModel(request); } catch (error) {
      calls.failed += 1;
      calls.reasons.add(Number.isInteger(error?.status) ? `HTTP ${error.status}` : "没有可用的回应");
      throw error;
    }
  };
  return { calls, call: callModel && call };
}

/** `modelDown`: the model was asked and every call failed. The run then ends red, after the rules' result is applied. */
export async function runJudge({ env, reader, callModel, log = console.log, now = Date.now() }) {
  const request = readTrigger(env);
  if (!request) { log("issue-triage: off"); return { results: [], modelDown: false }; }
  const { trigger, number } = request;
  let issues = trigger === "sweep" ? await reader.openIssues() : [await reader.issue(number)];
  issues = issues.filter((issue) => {
    const reason = whyNotTriage({ issue, trigger, now, keepNeedsTriage: env.KEEP_NEEDS_TRIAGE === "true" });
    if (reason && trigger !== "sweep") log(`#${issue.number} 跳过：${reason}`);
    return !reason;
  });
  if (issues.length > SWEEP_LIMIT) log(`还有 ${issues.length - SWEEP_LIMIT} 个没扫，每次最多 ${SWEEP_LIMIT} 个`);
  if (!issues.length) return { results: [], modelDown: false };

  const [vocabulary, templates] = await Promise.all([reader.vocabulary(), reader.templates()]);
  if (issues.length > SWEEP_LIMIT) {
    const urgent = (issue) => decideByRules({ issue, vocabulary, templates }).labels.some(({ name }) => isHighImpact(name));
    const urgentOnes = new Set(issues.filter(urgent));
    issues = pickForSweep(issues, { urgent: (issue) => urgentOnes.has(issue), now });
  }
  const results = [];
  const { calls, call } = countCalls(callModel);
  const unusable = [];
  const started = Date.now();
  for (const issue of issues) {
    if (Date.now() - started > TIME_LIMIT) break;
    let suggestion;
    if (trigger === "opened" && isOutsider(issue.author) &&
        overDailyLimit(issue, await reader.issuesCreatedSince(Date.parse(issue.createdAt) - DAY))) {
      // The rules are free, so a title like "security: ..." still asks for a person. The rest waits for the sweep.
      log(`#${issue.number} 超过外部 issue 的每日上限，不问模型`);
      const { needsHuman } = await classify({ issue, vocabulary, templates });
      suggestion = needsHuman ? { needsHuman } : { labels: [], unsure: ["type", "prio"] };
    } else {
      suggestion = await classify({ issue, vocabulary, templates, callModel: call, model: env.MODEL || DEFAULT_MODEL,
        onUnusable: (reason) => unusable.push(reason) });
    }
    results.push({ number: issue.number, suggestion });
  }
  log(`已判断 ${results.length} 个`);
  if (calls.failed) log(`::warning::${calls.failed} 个 issue 的模型调用失败，共问了 ${calls.asked} 个（${[...calls.reasons].join("，")}）`);
  if (unusable.length) log(`::warning::${unusable.length} 个 issue 的模型回答用不了（${[...new Set(unusable)].join("，")}）`);
  return { results, modelDown: calls.asked > 0 && calls.failed === calls.asked };
}

/** What the job hands over. The workflow compares model_down with the text "true". */
export const outputLines = ({ results, modelDown }) => `suggestions=${JSON.stringify(results)}\nmodel_down=${modelDown}\n`;

/** A private issue leaves GitHub only when the caller allows it. No key: rules only. */
export async function modelFor(env, reader, options = {}) {
  if (env.ISSUE_TRIAGE_ON !== "true" || !env.ANTHROPIC_API_KEY) return undefined;
  if (env.PRIVATE_CONTENT_TO_MODEL !== "true" && await reader.isPrivate()) return undefined;
  return createCallModel({ apiKey: env.ANTHROPIC_API_KEY, workspaceId: env.ANTHROPIC_WORKSPACE_ID, ...options });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { env } = process;
    const reader = createReader({ token: env.GH_TOKEN, repo: env.REPO });
    const outcome = await runJudge({ env, reader, callModel: await modelFor(env, reader) });
    appendFileSync(env.GITHUB_OUTPUT, outputLines(outcome));
  } catch (error) {
    console.log(`::error::issue-triage: ${error.message}`);
    process.exitCode = 1;
  }
}
