// Fixed rules: no network, no model. Issue texts are data; they are only matched, never run.
import { HIGH_IMPACT, isHighImpact, isOffLimits } from "./high-impact.mjs";

export const GROUPS = Object.freeze(["type", "prio", "status", "source", "area", "platform", "format", "flag"]);
export const EXCLUSIVE = Object.freeze(["type", "prio", "status"]);
export const NEEDS_TRIAGE = "status/needs-triage";
export const EXTERNAL = "source/external";

const key = (name) => name.toLowerCase();
export const sameLabel = (a, b) => key(a) === key(b);
export const hasLabel = (labels, name) => labels.some((label) => sameLabel(label, name));

export function groupOf(name) {
  if (["good first issue", "help wanted"].includes(key(name))) return "flag";
  const prefix = key(name).split("/")[0];
  return name.includes("/") && GROUPS.includes(prefix) ? prefix : null;
}

/** Accepts a labels.json manifest, its `labels` array, or plain names. */
export function vocabularyLabels(vocabulary) {
  const list = Array.isArray(vocabulary) ? vocabulary : vocabulary?.labels;
  if (!Array.isArray(list)) throw new Error("vocabulary must contain a labels array");
  return list.map((label) => (typeof label === "string" ? { name: label, description: "" } : label))
    .filter((label) => typeof label?.name === "string" && /^[^\p{C}]{1,50}$/u.test(label.name))
    .map(({ name, description }) => ({ name, description: typeof description === "string" ? description : "" }));
}
export const vocabularyNames = (vocabulary) => vocabularyLabels(vocabulary).map(({ name }) => name);

const INSIDE = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
export const isBot = (author) => author?.type === "Bot";
export const isInsider = (author) => !isBot(author) && INSIDE.has(author?.association);
/** CONTRIBUTOR only means "had a PR merged once", so it counts as outside. */
export const isOutsider = (author) => !isBot(author) && !isInsider(author);

/** Has a type, and a priority unless the label standard lets it wait. */
export function isTriaged(labels) {
  const groups = new Set(labels.map(groupOf));
  return groups.has("type") && (groups.has("prio") ||
    ["type/question", "status/needs-info", "status/needs-decision"].some((name) => hasLabel(labels, name)));
}

/**
 * null = go on, otherwise the reason to stop. Both steps ask this about a freshly read issue.
 * `keepNeedsTriage`: needs-triage also stays on sorted issues, so there it does not make the sweep judge them again.
 */
export function whyNotTriage({ issue, trigger, now = Date.now(), keepNeedsTriage = false }) {
  if (!["opened", "edited", "sweep", "manual"].includes(trigger)) return "unknown-trigger";
  if (issue.isPullRequest) return "pull-request";
  if (issue.state === "closed") return "closed";
  if (trigger === "manual") return null;
  const waiting = hasLabel(issue.labels, NEEDS_TRIAGE);
  if (trigger === "edited" && !(isInsider(issue.author) && waiting)) return "edit-not-eligible";
  if (isTriaged(issue.labels) && (!waiting || (keepNeedsTriage && trigger === "sweep"))) return "already-triaged";
  // In the first hour its own run may still be going, or a person may be sorting it right now.
  // Not updatedAt: any comment would then put the issue off by a month.
  if (trigger === "sweep" && !(now - Date.parse(issue.createdAt) >= 60 * 60 * 1000)) return "just-opened";
  return null;
}

/** Reads what the rules need from an issue form (.yml) or a markdown template, without a YAML parser. */
export function parseTemplate(text) {
  const source = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const head = /^---\n([\s\S]*?)\n---/.exec(source)?.[1] ?? source;
  const unquote = (value) => value.trim().replace(/^(["'])(.*)\1$/, "$2").trim();
  const inline = /^labels:[ \t]*([^\n]*)$/m.exec(head)?.[1].replace(/\s+#.*$/, "").trim() ?? "";
  const items = inline
    ? inline.replace(/^(["'])(.*)\1$/, "$2").replace(/^\[|\]$/g, "").split(",")
    : (/^labels:[ \t]*(?:#[^\n]*)?\n((?:[ \t]*-[^\n]*\n?)+)/m.exec(head)?.[1] ?? "").split("\n")
      .map((line) => line.replace(/^\s*-\s*/, "").replace(/\s+#.*$/, ""));
  return {
    labels: items.map(unquote).filter(Boolean),
    // A form field's heading in the issue body. Checkbox options start with a dash, so they do not match.
    headings: [...source.matchAll(/^[ \t]+label:[ \t]*(\S[^\n]*)$/gm)].map((match) => unquote(match[1])),
  };
}

/** The type of the only template whose field headings are all in the body. */
function templateType(body, templates) {
  const found = new Set([...body.matchAll(/^###[ \t]+(\S[^\n]*)$/gm)].map((match) => match[1].trim()));
  const matching = templates.filter(({ headings = [] }) => headings.length && headings.every((item) => found.has(item)));
  if (matching.length !== 1) return null;
  const types = matching[0].labels.filter((name) => groupOf(name) === "type");
  return types.length === 1 ? types[0] : null;
}

const TITLE_TYPES = {
  bug: "bug", fix: "bug", "bug report": "bug",
  feat: "feature", feature: "feature", "feature request": "feature",
  ux: "ux", docs: "docs", doc: "docs", perf: "perf", security: "security", test: "test", tests: "test",
  chore: "chore", refactor: "chore", build: "chore", ci: "chore", deps: "deps",
  question: "question", spike: "spike",
};

/** Leading "[x][y]" tags, then "word(scope):". "tech-debt:" is left out on purpose: it misled the rules. */
function titleTokens(title) {
  let rest = title.slice(0, 256).replace(/\r/g, "");
  const words = [];
  for (let match; (match = /^\s*[[【]([^\]】]{1,40})[\]】]/.exec(rest));) {
    words.push(match[1]);
    rest = rest.slice(match[0].length);
  }
  const scopes = [];
  const prefix = /^\s*[:：]?\s*([a-z][a-z -]{0,20})(?:\(([^)]{1,40})\))?!?[:：]/i.exec(rest);
  if (prefix) {
    words.push(prefix[1]);
    scopes.push(...(prefix[2] ?? "").split(/[,/\s]+/));
  }
  const clean = (list) => list.map((word) => word.trim().toLowerCase()).filter(Boolean);
  return { words: clean(words), scopes: clean(scopes) };
}

export function decideByRules({ issue, vocabulary, templates = [] }) {
  const names = vocabularyNames(vocabulary);
  const registered = (name) => names.find((known) => sameLabel(known, name));
  const labels = [];
  const unsure = [];
  const add = (name, by) => {
    // High-impact names count even when labels.json lacks them: they are never written, they ask for a person.
    const known = name && (registered(name) ?? HIGH_IMPACT.find((high) => sameLabel(high, name)));
    if (known && !isOffLimits(known) && !labels.some((label) => label.name === known)) labels.push({ name: known, by });
  };

  if (isOutsider(issue.author)) add(EXTERNAL, "author");

  const { words, scopes } = titleTokens(issue.title ?? "");
  const types = new Map();
  const template = templateType((issue.body ?? "").replace(/\r\n/g, "\n"), templates);
  if (template) types.set(key(template), "template");
  for (const word of words) {
    const type = Object.hasOwn(TITLE_TYPES, word) ? `type/${TITLE_TYPES[word]}` : null;
    if (type && !types.has(type)) types.set(type, "title");
  }
  if (scopes.includes("deps") && types.delete("type/chore")) types.set("type/deps", "title");
  // A high-impact hint always counts, even when another rule disagrees.
  for (const [name, by] of types) if (types.size === 1 || isHighImpact(name)) add(name, by);
  if (types.size > 1) unsure.push("type");

  for (const token of [...words, ...scopes]) {
    for (const group of ["area", "platform", "format"]) add(`${group}/${token}`, "title");
  }

  const current = issue.labels ?? [];
  if (!isTriaged(current) && !current.some((name) => groupOf(name) === "status")) add(NEEDS_TRIAGE, "state");
  return { labels, unsure };
}
