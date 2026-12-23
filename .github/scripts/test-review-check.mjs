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
method=GET; path=; input=; shift
while [ $# -gt 0 ]; do case "$1" in
  -X) method=$2; shift 2 ;; --input) input=$2; shift 2 ;; -*) shift ;; *) path=$1; shift ;;
esac; done
if [ "$method" != GET ]; then [ -e "$FAKE/deny-write" ] && exit 1; echo "$method $path" >> "$FAKE/writes"; cat "$input" >> "$FAKE/written"; exit 0; fi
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
  const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", body], {
    encoding: "utf8",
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
run("deepseek: action ended early", script("deepseek-review.yml", "Post review comment"), { EXECUTION_FILE: "", MODEL: "m", RUN_URL: "u" }, {}, 1, { says: "without running" });

rmSync(root, { recursive: true, force: true });
console.log(failed ? `${failed} check(s) failed` : `all ${n} checks passed`);
process.exit(failed ? 1 : 0);
