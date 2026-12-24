#!/usr/bin/env node
// Runs the real `run:` scripts of pr-agent.yml, claude-review.yml and deepseek-review.yml
// against a fake `gh` and a fake `docker`: no network, no model call. Each case says which exit
// code the job step must have, so a check that stops failing (or starts failing good runs)
// turns this test red. Usage: node .github/scripts/test-review-check.mjs
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const WF = ".github/workflows/";
/** The text of the `run: |` block of the step called `name`. */
function script(file, name) {
  const lines = readFileSync(WF + file, "utf8").split("\n");
  const at = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  if (at < 0) throw new Error(`${file}: no step "${name}"`);
  const run = lines.findIndex((l, i) => i > at && l.trim() === "run: |");
  const pad = lines[run].indexOf("run:") + 2;
  const out = [];
  for (let i = run + 1; i < lines.length; i++) {
    if (lines[i].trim() !== "" && lines[i].search(/\S/) < pad) break;
    out.push(lines[i].slice(pad));
  }
  return out.join("\n");
}

const root = mkdtempSync(join(tmpdir(), "review-check-"));
const bin = join(root, "bin");
mkdirSync(bin);
// Fake gh: GET <path> prints $FAKE/<key>.json (missing = API error); writes are recorded.
writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
case "$1 $2" in
  "pr diff") cat "$FAKE/pr.diff"; exit 0 ;;
  "pr view") echo x >> "$FAKE/views"; f="$FAKE/pr.$(wc -l < "$FAKE/views" | tr -d ' ').json"; [ -e "$f" ] || f="$FAKE/pr.json"; cat "$f"; exit 0 ;;
esac
method=GET; path=; input=; shift
while [ $# -gt 0 ]; do case "$1" in
  -X) method=$2; shift 2 ;; --input) input=$2; shift 2 ;; -*) shift ;; *) path=$1; shift ;;
esac; done
if [ "$method" != GET ]; then [ -e "$FAKE/deny-write" ] && exit 1; if [ -e "$FAKE/deny-once" ]; then rm "$FAKE/deny-once"; exit 1; fi; echo "$method $path" >> "$FAKE/writes"; cat "$input" >> "$FAKE/written"; echo '{"html_url":"https://x/posted"}'; exit 0; fi
case "$path" in
  rate_limit) printf 'HTTP/2.0 200 OK\\r\\nDate: Wed, 23 Dec 2026 10:00:00 GMT\\r\\n\\r\\n{}' ;;
  *issues/comments/*) cat "$FAKE/comment.json" ;;
  *issues/*/comments*) cat "$FAKE/comments.json" ;;
  *) echo "unexpected gh path $path" >&2; exit 1 ;;
esac
`);
writeFileSync(join(bin, "docker"), `#!/usr/bin/env bash
case "$1" in create) echo cid1 ;; start) cat "$FAKE/container.log"; exit "$(cat "$FAKE/container.code")" ;; esac
`);
chmodSync(join(bin, "gh"), 0o755);
chmodSync(join(bin, "docker"), 0o755);

let failed = 0;
let n = 0;
function run(name, body, env, files, want, expect = {}) {
  const dir = join(root, `case${++n}`);
  mkdirSync(dir);
  for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
  for (const f of ["out", "summary"]) writeFileSync(join(dir, f), "");
  expect.before?.(dir);
  const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", body], {
    encoding: "utf8",
    cwd: expect.cwd ? join(dir, expect.cwd) : undefined,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE: dir, RUNNER_TEMP: dir, CHECK_SLEEP: "0",
      GITHUB_OUTPUT: join(dir, "out"), GITHUB_STEP_SUMMARY: join(dir, "summary"), GITHUB_RUN_ID: "777",
      GITHUB_RUN_ATTEMPT: "1", GITHUB_SERVER_URL: "https://github.com", REPO: "o/r", PR_NUMBER: "5",
      HEAD_SHA: "abc", GH_TOKEN: "x", ...Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v.replaceAll("$DIR", dir)])) },
  });
  const read = (f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : "");
  const res = { out: r.stdout + r.stderr, written: read("written"), writes: read("writes"), outputs: read("out"), dir };
  const bad = [];
  if (r.status !== want) bad.push(`exit ${r.status}, want ${want}`);
  if (expect.says && !res.out.includes(expect.says)) bad.push(`output lacks "${expect.says}"`);
  if (expect.lacks && (res.out + res.written).includes(expect.lacks)) bad.push(`output has "${expect.lacks}"`);
  if (expect.posts && !res.written.includes(expect.posts)) bad.push(`posted text lacks "${expect.posts}"`);
  if (expect.writes !== undefined && res.writes.trim() !== expect.writes) bad.push(`writes "${res.writes.trim()}", want "${expect.writes}"`);
  if (expect.sums && !read("summary").includes(expect.sums)) bad.push(`summary lacks "${expect.sums}"`);
  if (expect.silent && res.writes) bad.push(`unexpected write: ${res.writes}`);
  if (existsSync(join(dir, "PWNED"))) bad.push("untrusted text was executed");
  console.log(`${bad.length ? "FAIL" : "ok  "} ${name}${bad.length ? ": " + bad.join("; ") + "\n" + res.out : ""}`);
  failed += bad.length ? 1 : 0;
  return res;
}

// ---- pr-agent ----
const start = script("pr-agent.yml", "PR-Agent");
const check = script("pr-agent.yml", "Check that the review was delivered");
const E = "\x1b[";
const line = (lvl, fn, msg) => `${E}32m2026-12-22 23:49:05.712 +00:00${E}0m | ${E}1m${lvl.padEnd(8)}${E}0m | ${E}36mpr_agent.commands.pr_reviewer${E}0m:${E}36m${fn}${E}0m:${E}36m1647${E}0m - ${E}1m${msg}${E}0m\n`;
const mark = "<!-- review-run:opencode-go:777.1 -->";
const R = "<!-- pr-agent:review:full -->\n## PR Reviewer Guide\nfindings\n";
const bot = (body, o = {}) => ({ id: 1, html_url: "https://x/c1", user: { login: "github-actions[bot]" }, updated_at: "2026-12-23T10:05:00Z", body, ...o });
function pr(name, { log = "", code = 0, comments = [], api = true, deny = false }, want, expect) {
  const files = { "container.log": log, "container.code": String(code), "event.json": "{}" };
  const s = run(`pr-agent step stays green (${name})`, start, { PR_AGENT_IMAGE: "img", GITHUB_EVENT_PATH: "$DIR/event.json" }, files, 0);
  const o = Object.fromEntries(s.outputs.trim().split("\n").map((l) => l.split("=")));
  const f = deny ? { "deny-write": "" } : {};
  if (api) f["comments.json"] = comments.map((p) => JSON.stringify(p)).join("\n") || "[]";
  run(`pr-agent: ${name}`, check, { PROVIDER: "opencode-go", MARK: mark, STARTED: "2026-12-23T10:00:00Z", EXIT_CODE: o.exit_code, LOG: o.log }, f, want, expect);
}
const timeout = line("ERROR", "_run_review", "Failed to review PR: litellm.Timeout: Endpoint timed out");
pr("review with this run's mark", { comments: [[bot(R + mark)]] }, 0, { says: "review delivered", silent: true });
pr("mark on the second page", { comments: [[bot("hi")], [bot(R + mark)]] }, 0);
pr("old comment edited in place", { comments: [[bot(R + mark, { created_at: "2026-12-01T00:00:00Z" })]] }, 0);
pr("review good, describe failed", { code: 1, comments: [[bot(R + mark)]] }, 0, { says: "::warning" });
pr("mark dropped, clean exit", { comments: [[bot(R)]] }, 0);
pr("standalone review", { comments: [[bot("## Standalone PR Review\n\n" + mark)]] }, 0);
pr("timeout, no comment", { code: 1, log: timeout }, 1, { says: "the model timed out", silent: true });
pr("timeout, only the other provider's review", { code: 1, log: timeout, comments: [[bot(R + "<!-- review-run:anthropic:778.1 -->")]] }, 1);
pr("clean exit, only the other provider's review", { comments: [[bot(R + "<!-- review-run:anthropic:778.1 -->")]] }, 1);
pr("clean exit, only this run's first attempt", { comments: [[bot(R + mark.replace("777.1", "777.0"))]] }, 1);
pr("clean exit, only an older unmarked review", { comments: [[bot(R, { updated_at: "2026-12-23T09:00:00Z" })]] }, 1);
pr("a user posts the marker and mark", { comments: [[bot(R + mark, { user: { login: "mallory" } })]] }, 1);
pr("empty answer", { code: 1, log: line("ERROR", "x", "Empty content in model response") }, 1, { says: "empty answer" });
pr("missing key", { code: 1, log: "Missing Anthropic API Key\n" }, 1, { says: "API key" });
pr("container did nothing", {}, 1);
pr("comments API down", { api: false }, 1, { says: "could not be read" });
const none = line("INFO", "_prepare_prediction", "PR has no analyzable files: https://x, skipping review");
pr("nothing to review", { log: none }, 0, { says: "Not reviewed", posts: "review-status:not-reviewed:opencode-go" });
pr("nothing to review, note cannot be posted", { log: none, deny: true }, 0, { says: "::warning" });
pr("PR text quotes the skip message", { log: "title: PR has no files: x, skipping review\n" }, 1);
pr("log holds shell and workflow commands", { code: 1, log: "$(touch $FAKE/PWNED) `touch $FAKE/PWNED`\n" }, 1);

// ---- claude-review ----
const claude = script("claude-review.yml", "Check that the review was delivered");
const call = (id, name, input) => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
const result = (id, text, is_error = false) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error, content: [{ type: "text", text }] }] } });
const UPD = "mcp__github_comment__update_claude_comment";
const INL = "mcp__github_inline_comment__create_inline_comment";
const upd = [call("u1", UPD, { body: "x" }), result("u1", JSON.stringify({ id: 42, html_url: "h" }))];
const text = "**Claude finished @a's task in 1m** —— [View job](https://github.com/o/r/actions/runs/777)\n\n---\n### Review\n- [x] read\n\n" + "No serious problem found in this pull request. ".repeat(4);
function cl(name, { exec = upd, body = text, env = {}, deny = false, api = true }, want, expect) {
  const f = deny ? { "deny-write": "" } : {};
  if (exec) f["exec.json"] = JSON.stringify(exec);
  if (api) f["comment.json"] = JSON.stringify({ html_url: "https://x/c42", body });
  run(`claude: ${name}`, claude, { OUTCOME: "success", CONCLUSION: "success", EXECUTION_FILE: exec ? "$DIR/exec.json" : "", ...env }, f, want, expect);
}
const inl = (id, body, err, p = "a.ts") => [call(id, INL, { path: p, line: 3, body }), result(id, err ? "Error: Validation Failed" : '{"success":true}', err)];
cl("finished comment", {}, 0, { says: "review delivered", silent: true });
cl("never updated its comment", { exec: [] }, 1, { says: "without writing" });
cl("comment update failed", { exec: [upd[0], result("u1", "Error: 500", true)] }, 1);
cl("placeholder left", { body: text + "I'll analyze this and get back to you." }, 1);
cl("only a task list", { body: text.split("### Review")[0] + "### Todo\n- [x] read the diff and every file that it touches, then the tests\n- [ ] write the review, with all the findings and their lines\n" }, 1);
cl("still working", { body: text.replace("finished", "is working") }, 1);
cl("another run's comment", { body: text.replace("runs/777", "runs/776") }, 1);
cl("early return, no conclusion", { exec: null, env: { CONCLUSION: "" } }, 1);
cl("action failed", { env: { OUTCOME: "failure", CONCLUSION: "failure" } }, 1);
cl("comment cannot be read", { api: false }, 1);
cl("refused inline comment is posted", { exec: [...inl("i1", "bug here @bob <!-- x --> ghp_" + "a".repeat(36), true), ...upd] }, 0, { posts: "bug here @\u200bbob", lacks: "ghp_a" });
cl("refused, then accepted: nothing extra", { exec: [...inl("i1", "bug", true), ...inl("i2", "bug", false), ...upd] }, 0, { silent: true });
cl("refused and cannot be posted", { exec: [...inl("i1", "bug", true), ...upd], deny: true }, 1);
cl("refused inline comment survives a failed session", { exec: inl("i1", "bug", true), env: { OUTCOME: "failure" } }, 1, { posts: "bug" });
cl("shell text in a comment", { exec: [...inl("i1", "$(touch $FAKE/PWNED) `touch $FAKE/PWNED`", true, "$(touch $FAKE/PWNED)"), ...upd] }, 0, { posts: "touch" });

// ---- deepseek-review ----
const dsPost = script("deepseek-review.yml", "Post review comment");
const MARK = "<!-- deepseek-review:automatic -->";
const SHA = "a".repeat(40);
const models = { "deepseek-v4.1-flash": { inputTokens: 40000, cacheCreationInputTokens: 5200, cacheReadInputTokens: 1500000, outputTokens: 9000 } };
const done = (o = {}) => ({ type: "result", subtype: "success", is_error: false, num_turns: 12, total_cost_usd: 9.87, modelUsage: models, result: "Findings: `a.ts:3` is wrong.", ...o });
function ds(name, { res = done(), exec, comments = [], files = {}, env = {} }, want, expect) {
  const f = { "comments.json": comments.map((p) => JSON.stringify(p)).join("\n") || "[]", "exec.json": exec ?? JSON.stringify([{ type: "system" }, res]), ...files };
  return run(`deepseek: ${name}`, dsPost, { EVENT: "pull_request", OUTCOME: "success", EXECUTION_FILE: "$DIR/exec.json", HEAD_SHA: SHA, PROVIDER: "opencode-go",
    MODEL: "deepseek-v4.1-flash", RUN_URL: "https://run/777", MARK, NOW: "2026-12-26T02:00:00Z", ...env }, f, want, expect);
}
const POST = "POST repos/o/r/issues/5/comments";
ds("first review creates the comment", {}, 0, { writes: POST, posts: `"body": "${MARK}\\n### DeepSeek PR review`, sums: "Findings: `a.ts:3` is wrong." });
ds("the comment names the reviewed commit", {}, 0, { posts: `Reviewed commit: ${SHA}` });
ds("a later push edits it, also on the second page", { comments: [[bot("hi")], [bot(MARK + "\nold", { id: 42 })]] }, 0, { writes: "PATCH repos/o/r/issues/comments/42" });
ds("a user's comment with the mark is not touched", { comments: [[bot(MARK + "\nx", { user: { login: "mallory" } })]] }, 0, { writes: POST });
ds("a comment that only quotes the mark is not touched", { comments: [[bot("see " + MARK)]] }, 0, { writes: POST });
ds("pr-agent's comments are not touched", { comments: [[bot(R + mark), bot("<!-- review-status:not-reviewed:opencode-go -->")]] }, 0, { writes: POST });
ds("a manual run always posts a new comment", { env: { EVENT: "workflow_dispatch" }, comments: [[bot(MARK + "\nold", { id: 42 })]] }, 0, { writes: POST, posts: "manual run", lacks: MARK });
ds("a refused write is tried again, still one comment", { files: { "deny-once": "" } }, 0, { writes: POST });
ds("a refused manual write is not repeated", { env: { EVENT: "workflow_dispatch" }, files: { "deny-once": "" } }, 1, { silent: true });
ds("the write stays refused: red, text kept in the summary", { files: { "deny-write": "" } }, 1, { says: "did not accept", sums: "is wrong" });
ds("comments cannot be read: red, no second comment", { files: { "comments.json": "not json" } }, 1, { silent: true });

ds("usage line, weekend", {}, 0, { posts: "[run](https://run/777) · 12 turns · input 45.2k · cached 1.5M · output 9k · about $0.0167 of the plan</sub>", sums: "Usage: 12 turns", lacks: "9.87" });
for (const [now, peak] of [["2026-12-24T01:00:00Z", 1], ["2026-12-24T03:59:59Z", 1], ["2026-12-24T04:00:00Z", 0], ["2026-12-24T06:00:00Z", 1], ["2026-12-24T09:59:59Z", 1], ["2026-12-24T10:00:00Z", 0], ["2026-12-24T00:59:59Z", 0], ["2026-12-27T08:00:00Z", 0]])
  ds(`price at ${now}`, { env: { NOW: now } }, 0, { posts: peak ? "about $0.0334 of the plan (peak price)" : "about $0.0167 of the plan</sub>" });
const noUsage = { lacks: " turns", posts: "[run](https://run/777)</sub>" };
ds("a token count is missing: no usage line", { res: done({ modelUsage: { m: { inputTokens: 5, outputTokens: 5 } } }) }, 0, noUsage);
ds("no turns: no usage line", { res: done({ num_turns: undefined }) }, 0, noUsage);
ds("no usage at all: no usage line", { res: done({ modelUsage: undefined }) }, 0, noUsage);
ds("all counts zero: no usage line", { res: done({ modelUsage: { m: { inputTokens: 0, cacheReadInputTokens: 0, outputTokens: 0 } } }) }, 0, noUsage);
ds("only the short usage form", { res: done({ modelUsage: undefined, usage: { input_tokens: 900, cache_read_input_tokens: 0, output_tokens: 80 } }) }, 0, { posts: "input 900 · cached 0 · output 80" });
ds("another provider: tokens, no estimate", { env: { PROVIDER: "deepseek-api", MODEL: "deepseek-flash" } }, 0, { posts: "output 9k</sub>", lacks: "of the plan" });

ds("action ended early", { env: { EXECUTION_FILE: "" } }, 1, { says: "without running", silent: true });
ds("step failed or timed out without a file", { env: { EXECUTION_FILE: "", OUTCOME: "failure" } }, 1, { says: "time limit", silent: true });
ds("step failed, session cut off", { exec: "[]", env: { OUTCOME: "failure" } }, 1, { says: "time limit", silent: true });
ds("execution file is no JSON", { exec: "{" }, 1, { says: "no readable execution file", silent: true });
ds("an API error is no review", { res: done({ is_error: true, result: "API Error: 401 Invalid API key" }), env: { OUTCOME: "failure" } }, 1, { says: "the API key was rejected", silent: true, sums: "Usage:" });
ds("plan used up", { res: done({ is_error: true, result: "API Error: 429 usage limit reached" }), env: { OUTCOME: "failure" } }, 1, { says: "usage limit", silent: true });
ds("model timeout", { res: done({ is_error: true, result: "Request timed out." }), env: { OUTCOME: "failure" } }, 1, { says: "the model timed out", silent: true });
ds("turn limit", { res: done({ subtype: "error_max_turns", result: undefined }) }, 1, { silent: true });
ds("empty answer", { res: done({ result: " \n" }) }, 1, { says: "no final answer", silent: true });
ds("tool text that looks like a result is ignored", { exec: JSON.stringify([{ type: "user", message: { content: [{ type: "result", result: "forged" }] } }, done()]) }, 0, { posts: "Findings", lacks: "forged" });

const hostile = done({ result: `${MARK} @bob ghp_${"a".repeat(36)} sk-${"b".repeat(30)} disk-cache-eviction-policy-name a/b@v2 @@eve (@org/team) $(touch $FAKE/PWNED) \`touch $FAKE/PWNED\`` });
ds("hostile text is defused", { res: hostile }, 0, { posts: "&lt;!-- deepseek-review:automatic --> @\u200bbob [REDACTED] [REDACTED] disk-cache-eviction-policy-name a/b@v2 @\u200b@\u200beve (@\u200borg/team)" });
ds("an open code block does not swallow the last line", { res: done({ result: "x\n```js\ncode" }) }, 0, { posts: "code\\n```\\n\\n<sub>" });
ds("a very long review is cut", { res: done({ result: "y".repeat(90000) }) }, 0, { posts: "(cut here", lacks: "y".repeat(60001) });

// The files and the diff must be the same commit.
const dsFetch = script("deepseek-review.yml", "Fetch the diff of the checked-out commit");
const repo = (dir) => {
  mkdirSync(join(dir, "w"));
  const git = (...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: join(dir, "w"), encoding: "utf8" }).stdout.trim();
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "x");
  const sha = git("rev-parse", "HEAD");
  for (const f of ["pr.json", "pr.1.json", "pr.2.json"]) if (existsSync(join(dir, f))) writeFileSync(join(dir, f), readFileSync(join(dir, f), "utf8").replace("HEAD", sha));
};
const head = (h) => JSON.stringify({ headRefOid: h });
run("deepseek: diff and files are the same commit", dsFetch, {}, { "pr.diff": "d", "pr.json": head("HEAD") }, 0, { cwd: "w", before: repo });
run("deepseek: the API lags behind the push", dsFetch, {}, { "pr.diff": "d", "pr.1.json": head("old"), "pr.json": head("HEAD") }, 0, { cwd: "w", before: repo });
run("deepseek: re-run of an old commit is refused", dsFetch, {}, { "pr.diff": "d", "pr.json": head("newer") }, 1, { cwd: "w", before: repo, says: "the head of the PR is newer" });

// A local runner keeps files between jobs.
const buffer = "/tmp/inline-comments-buffer.jsonl";
const old = run("deepseek: leftovers of an earlier run are removed", script("deepseek-review.yml", "Remove leftovers of earlier runs"), {}, { "claude-execution-output.json": "[]" }, 0,
  { before: (dir) => { mkdirSync(join(dir, "claude-prompts")); writeFileSync(buffer, "old"); } });
for (const f of [join(old.dir, "claude-execution-output.json"), join(old.dir, "claude-prompts"), buffer])
  if (existsSync(f)) { failed++; console.log(`FAIL leftover still there: ${f}`); }

// ---- route ----
const picks = ["pr-agent.yml", "claude-review.yml", "deepseek-review.yml"].map((f) => script(f, "Pick the runner").trimEnd());
if (new Set(picks).size !== 1) { failed++; console.log("FAIL the three copies of the route script differ"); }

rmSync(root, { recursive: true, force: true });
console.log(failed ? `${failed} check(s) failed` : `all ${n} checks passed`);
process.exit(failed ? 1 : 0);
