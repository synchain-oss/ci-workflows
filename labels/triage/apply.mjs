// Step two: no model, no model key. It trusts nothing from step one: names, groups, limits and
// the history of the issue are all checked again against freshly read data.
import { pathToFileURL } from "node:url";
import { createReader, createWriter } from "./github.mjs";
import { isHighImpact, isOffLimits, isRuleOnly, mayBeAutomatic } from "./high-impact.mjs";
import { SWEEP_LIMIT, readTrigger } from "./judge.mjs";
import { EXCLUSIVE, EXTERNAL, GROUPS, NEEDS_TRIAGE, groupOf, hasLabel, isOutsider, isTriaged,
  sameLabel, vocabularyNames, whyNotTriage } from "./rules.mjs";

const BOT = "github-actions[bot]";
const MARKER = "<!-- issue-triage:needs-human -->";
const TEMPLATE_WINDOW = 10_000;
const PER_GROUP = 2;
const PER_ISSUE = 6;
const REMINDERS_PER_DAY = 5;
// Outsiders' issues must not use up the day's reminders: two per author, and one of the five is never theirs.
const REMINDERS_PER_OUTSIDER = 2;
const REMINDERS_FOR_OUTSIDERS = REMINDERS_PER_DAY - 1;

// The only texts the tool can post. A: private vulnerability reporting is on. B: it is off.
export const COMMENTS = Object.freeze({
  A: `${MARKER}\n@DLsnows 这个 issue 需要维护者看一下。如果内容涉及安全，请不要在这里补充细节，改用仓库 Security 页面私下报告。`,
  B: `${MARKER}\n@DLsnows 这个 issue 需要维护者看一下。如果内容涉及安全，请先不要在这里补充细节，等维护者联系你。`,
  lastToday: `${MARKER}\n@DLsnows 今天不再单独提醒，请直接看所有没有类型、没有优先级或还带着 status/needs-triage 的未关闭 issue。`,
});
const isReminder = ({ user, body }) => user?.login === BOT && typeof body === "string" && body.startsWith(MARKER);

/** Who set or removed each label: "bot", "template" (came with the issue) or "human". */
function labelHistory({ issue, timeline, templates, migratedAt }) {
  const templateLabels = templates.flatMap(({ labels }) => labels);
  const events = [];
  for (const entry of timeline) {
    if (!["labeled", "unlabeled"].includes(entry?.event) || typeof entry.label?.name !== "string") continue;
    const { name } = entry.label;
    const added = entry.event === "labeled";
    const at = Date.parse(entry.created_at);
    // Migration used a person's account: ignore older removals, and older additions that are gone.
    if (migratedAt && at < migratedAt && !(added && hasLabel(issue.labels, name))) continue;
    const byAuthor = Boolean(entry.actor?.login) && entry.actor.login === issue.author.login;
    let by = "human";
    if (entry.actor?.login === BOT) by = "bot";
    else if (added && byAuthor && isOutsider(issue.author)) by = "template"; // outsiders cannot label
    else if (added && byAuthor && at - Date.parse(issue.createdAt) <= TEMPLATE_WINDOW && hasLabel(templateLabels, name)) {
      by = "template";
    }
    events.push({ name, added, by });
  }
  return events;
}

/** Keeps what step one may legitimately say; everything else is dropped without being echoed. */
function readSuggestion(suggestion, names) {
  const nothing = { labels: [], unsure: ["type", "prio"], needsHuman: false, modelFailed: true };
  if (suggestion === null || typeof suggestion !== "object") return { ...nothing, dropped: ["malformed"] };
  const labels = Array.isArray(suggestion.labels) ? suggestion.labels : [];
  if (suggestion.needsHuman === true || labels.some((name) => typeof name === "string" && isHighImpact(name))) {
    return { ...nothing, needsHuman: true, dropped: [] };
  }
  if (!Array.isArray(suggestion.labels) || !Array.isArray(suggestion.unsure)) return { ...nothing, dropped: ["malformed"] };
  const dropped = new Set();
  const unsure = new Set(suggestion.unsure.filter((group) => GROUPS.includes(group)));
  let kept = [...new Set(labels)].filter((name) => {
    if (!names.includes(name)) { dropped.add("unknown-label"); return false; }
    if (isOffLimits(name) || !groupOf(name)) { dropped.add("off-limits"); return false; }
    return name !== NEEDS_TRIAGE; // decided below
  });
  for (const group of EXCLUSIVE) {
    const inGroup = kept.filter((name) => groupOf(name) === group);
    if (inGroup.length > 1 || (inGroup.length && unsure.has(group))) {
      dropped.add(`conflict:${group}`);
      unsure.add(group);
      kept = kept.filter((name) => groupOf(name) !== group);
    }
  }
  return { labels: kept, unsure: [...unsure], needsHuman: false, modelFailed: suggestion.modelFailed === true, dropped: [...dropped] };
}

/**
 * Pure. `config`: { mode: "suggest"|"auto", autoLabels: [names], privateReporting: bool, migratedAt?: ISO date,
 * keepNeedsTriage?: bool }. With keepNeedsTriage a person checks everything the tool sets: needs-triage is never
 * removed, and in "auto" it is added next to a type or priority, whether or not `autoLabels` lists it.
 * Anything but mode "auto" only suggests; in "auto" only names in `autoLabels` are ever written.
 */
export function planWrites({ issueNow, timeline, vocabulary, suggestion, config = {}, templates = [], trigger }) {
  const issue = issueNow;
  const stop = (reason) => ({ add: [], remove: [], comment: null, logLine: `#${issue.number} 跳过：${reason}`, skipped: [reason] });
  if (issue.isPullRequest) return stop("pull-request");
  if (issue.state === "closed") return stop("closed");
  if (!Array.isArray(timeline)) return stop("no-history");
  const migratedAt = config.migratedAt ? Date.parse(config.migratedAt) : null;
  if (Number.isNaN(migratedAt)) return stop("bad-migration-date");

  const names = vocabularyNames(vocabulary);
  // Once a person was asked, it stays with that person: a later, milder answer (after an edit, say) must not
  // take the issue off the list, or reveal by comparison what the first one was about.
  const reminded = timeline.some((entry) => entry?.event === "commented" && isReminder(entry));
  const { labels: suggested, unsure, needsHuman, modelFailed, dropped } =
    readSuggestion(reminded ? { needsHuman: true } : suggestion, names);
  const skipped = new Set(dropped);
  const events = labelHistory({ issue, timeline, templates, migratedAt });
  const keep = config.keepNeedsTriage === true;
  const automatic = (name) => config.mode === "auto" && names.includes(name) && mayBeAutomatic(name) &&
    ((keep && name === NEEDS_TRIAGE) || (Array.isArray(config.autoLabels) && config.autoLabels.includes(name)));
  const locked = (group) => events.some(({ name, by }) => by === "human" && groupOf(name) === group);
  const removedByHuman = (name) => events.some((event) => !event.added && event.by !== "bot" && sameLabel(event.name, name));
  const lastSetBy = (name) => events.findLast((event) => event.added && sameLabel(event.name, name))?.by;

  const botAdds = events.filter(({ added, by }) => added && by === "bot").map(({ name }) => name);
  const outsiderDone = isOutsider(issue.author) && botAdds.some((name) => !isRuleOnly(name));
  // It has had its turn and only waits for a person to check it; a first reminder is still possible.
  if (keep && trigger === "sweep" && !needsHuman && botAdds.some((name) => !isRuleOnly(name))) return stop("waits-for-person");
  const add = [];
  const after = [...issue.labels];
  const consider = (name) => {
    const group = groupOf(name);
    const refuse = (reason) => { skipped.add(reason); return false; };
    if (hasLabel(after, name)) return false;
    if (!automatic(name)) return refuse("suggest-only");
    if (removedByHuman(name)) return refuse("removed-by-human");
    if (EXCLUSIVE.includes(group)) {
      if (after.some((label) => groupOf(label) === group)) return refuse(`already-set:${group}`);
      if (locked(group)) return refuse(`locked:${group}`);
    }
    if (outsiderDone && !isRuleOnly(name)) return refuse("outsider-once");
    if (["area", "platform", "format"].includes(group) &&
        [...botAdds, ...add].filter((label) => groupOf(label) === group).length >= PER_GROUP) return refuse(`limit:${group}`);
    // needs-triage is outside the limit: an issue that is not sorted yet must stay on the list.
    if (name !== NEEDS_TRIAGE && [...botAdds, ...add].filter((label) => !sameLabel(label, NEEDS_TRIAGE)).length >= PER_ISSUE) {
      return refuse("limit:issue");
    }
    add.push(name);
    after.push(name);
    return true;
  };

  if (suggested.includes(EXTERNAL)) {
    if (isOutsider(issue.author)) consider(EXTERNAL);
    else skipped.add("not-external");
  }
  const order = (name) => (groupOf(name) === "type" ? 0 : groupOf(name) === "prio" ? 1 : 2);
  for (const name of suggested.filter((label) => label !== EXTERNAL).sort((a, b) => order(a) - order(b))) consider(name);

  // A type that only came with the template and that step one does not confirm is left for a person.
  const type = after.find((name) => groupOf(name) === "type");
  const typeOpen = Boolean(type) && lastSetBy(type) === "template" && !locked("type") &&
    (unsure.includes("type") || suggested.some((name) => groupOf(name) === "type" && !sameLabel(name, type)));
  if (typeOpen) skipped.add("type-not-confirmed");
  // When the model was asked and failed, labels from the rules alone do not finish the triage.
  const waiting = !isTriaged(after) || (modelFailed && !isTriaged(issue.labels));
  const remove = [];
  if (hasLabel(after, NEEDS_TRIAGE)) {
    if (!keep && !modelFailed && !typeOpen && !waiting) {
      if (!automatic(NEEDS_TRIAGE)) skipped.add("suggest-only");
      else if (locked("status") || !["bot", "template"].includes(lastSetBy(NEEDS_TRIAGE))) skipped.add("locked:status");
      else remove.push(issue.labels.find((name) => sameLabel(name, NEEDS_TRIAGE)));
    }
  } else if ((waiting || (keep && add.some((name) => ["type", "prio"].includes(groupOf(name))))) && !after.some((name) => groupOf(name) === "status")) {
    consider(NEEDS_TRIAGE);
  }

  if (needsHuman) {
    // Public logs must not hint at which high-impact label it was, so nothing else is reported.
    return { add, remove: [], comment: reminded ? null : config.privateReporting === true ? "A" : "B",
      logLine: `#${issue.number} 需要人看`, skipped: [] };
  }
  const list = (items) => (items.length ? items.join("、") : "无");
  return { add, remove, comment: null, skipped: [...skipped],
    logLine: `#${issue.number} 建议：${list(suggested)}；不确定：${list(unsure)}；加：${list(add)}；去掉：${list(remove)}` };
}

/** After writing: when an exclusive group now has two labels, the ones this run added go again. */
export function planUndo({ added, labelsAfter, timelineAfter }) {
  return added.filter((name) => EXCLUSIVE.includes(groupOf(name)) && hasLabel(labelsAfter, name) &&
    labelsAfter.filter((label) => groupOf(label) === groupOf(name)).length > 1 &&
    timelineAfter.findLast((entry) => entry?.event === "labeled" && sameLabel(entry.label?.name ?? "", name))?.actor?.login === BOT);
}

/** Which reminder text to post, given the number of today's reminders in this repository. null = none. */
export function reminderText(kind, postedToday) {
  if (!Object.hasOwn(COMMENTS, kind ?? "") || postedToday >= REMINDERS_PER_DAY) return null;
  return postedToday === REMINDERS_PER_DAY - 1 ? COMMENTS.lastToday : COMMENTS[kind];
}

export function readConfig(env) {
  if (!["suggest", "auto"].includes(env.MODE)) throw new Error("mode must be suggest or auto");
  const migratedAt = env.MIGRATED_AT || undefined;
  if (migratedAt && Number.isNaN(Date.parse(migratedAt))) throw new Error("migrated_at must be a date");
  return { mode: env.MODE, migratedAt, privateReporting: env.PRIVATE_REPORTING === "true",
    keepNeedsTriage: env.KEEP_NEEDS_TRIAGE === "true",
    autoLabels: (env.AUTO_LABELS ?? "").split(/[\n,]/).map((name) => name.trim()).filter(Boolean) };
}

const sameSet = (a, b) => a.length === b.length && a.every((name) => b.includes(name));

/** Plans on data that did not change while it was being read. null = kept changing, so nothing is written. */
async function planFresh({ reader, number, trigger, now, log, ...rest }) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const issue = await reader.issue(number);
    const reason = whyNotTriage({ issue, trigger, now, keepNeedsTriage: rest.config.keepNeedsTriage });
    if (reason) { log(`#${number} 跳过：${reason}`); return null; }
    const timeline = await reader.timeline(number);
    const plan = planWrites({ issueNow: issue, timeline, trigger, ...rest });
    if (sameSet(issue.labels, (await reader.issue(number)).labels)) return { ...plan, author: issue.author };
  }
  log(`#${number} 跳过：busy`);
  return null;
}

/** Whether today's reminders leave none for another issue of this outside author. */
async function outsidersUsedUp(reader, today, author) {
  const authors = [];
  for (const { issue_url: url } of today) {
    const number = Number(/\/issues\/(\d+)$/.exec(url)?.[1]);
    if (number) authors.push((await reader.issue(number)).author);
  }
  const outside = authors.filter(isOutsider);
  return outside.length >= REMINDERS_FOR_OUTSIDERS ||
    outside.filter(({ login }) => sameLabel(login, author.login)).length >= REMINDERS_PER_OUTSIDER;
}

export async function runApply({ env, reader, writer, log = console.log, now = Date.now() }) {
  const request = readTrigger(env);
  if (!request) { log("issue-triage: off"); return true; }
  const { trigger, number: wanted } = request;
  const config = readConfig(env);
  const parsed = JSON.parse(env.SUGGESTIONS || "[]");
  let entries = (Array.isArray(parsed) ? parsed : []).filter((entry) => Number.isSafeInteger(entry?.number) && entry.number > 0);
  // Only the sweep may name its own issues; otherwise the number is the event's or the input's.
  entries = trigger === "sweep" ? entries.slice(0, SWEEP_LIMIT) : entries.filter(({ number }) => number === wanted).slice(0, 1);
  if (!entries.length) { log("没有建议"); return true; }

  const [vocabulary, templates] = await Promise.all([reader.vocabulary(), reader.templates()]);
  let ok = true;
  for (const { number, suggestion } of entries) {
    try {
      const plan = await planFresh({ reader, number, trigger, now, log, vocabulary, templates, suggestion, config });
      if (!plan) continue;
      log(plan.skipped.length ? `${plan.logLine}（${plan.skipped.join("，")}）` : plan.logLine);
      const add = [];
      // Adding an unknown label would create it, so labels missing from the repository are left out.
      for (const name of plan.add) if (await reader.labelExists(name)) add.push(name);
      if (add.length) await writer.addLabels(number, add);
      // needs-triage may only go when everything that justified it is really there.
      if (add.length === plan.add.length) for (const name of plan.remove) await writer.removeLabel(number, name);
      if (add.some((name) => EXCLUSIVE.includes(groupOf(name)))) {
        const labelsAfter = (await reader.issue(number)).labels;
        const timelineAfter = await reader.timeline(number);
        for (const name of planUndo({ added: add, labelsAfter, timelineAfter })) {
          await writer.removeLabel(number, name);
          log(`#${number} 撞车，撤掉自己加的 ${name}`);
        }
      }
      if (plan.comment) {
        const since = now - 24 * 60 * 60 * 1000;
        const today = (await reader.commentsSince(since)).filter((row) => isReminder(row) && Date.parse(row.created_at) >= since);
        const text = reminderText(plan.comment, today.length);
        if (text && !(isOutsider(plan.author) && await outsidersUsedUp(reader, today, plan.author))) await writer.comment(number, text);
      }
    } catch (error) {
      ok = false;
      log(`::error::#${number}: ${error.message}`);
    }
  }
  return ok;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = { token: process.env.GH_TOKEN, repo: process.env.REPO };
    if (!await runApply({ env: process.env, reader: createReader(options), writer: createWriter(options) })) process.exitCode = 1;
  } catch (error) {
    console.log(`::error::issue-triage: ${error.message}`);
    process.exitCode = 1;
  }
}
