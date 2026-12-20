import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { main, runGh, validateLabels, validateStandard } from "../sync-labels.mjs";

const standard = JSON.parse(readFileSync(new URL("../standard.json", import.meta.url), "utf8"));
const canonical = new Map(standard.groups.flatMap(({ labels }) => labels.map((label) => [label.name, label])));
const repo = "synchain-oss/ci-workflows";
const slug = `repos/${repo}/`;
const label = (name, color = "bfd4f2", description = "模块 · Module") => ({ name, color, description });
const item = (number, labels, { pr = false, state = "open", milestone = null } = {}) =>
  ({ number, labels, pull_request: pr, state, milestone });
const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();

function fakeGitHub({ labels = [], items = [], milestones = [], fail } = {}) {
  const state = structuredClone({ labels, items, milestones });
  let nextId = 1;
  for (const row of [...state.labels, ...state.milestones]) row.id ??= nextId++;
  const calls = [];
  const hasLabel = (name) => state.labels.some((entry) => sameName(entry.name, name));
  const findItem = (number) => state.items.find((entry) => entry.number === Number(number));
  function gh(args, body) {
    const [command, methodFlag, method, ...rest] = args;
    assert.equal(command, "api");
    assert.equal(methodFlag, "--method");
    const paginate = rest[0] === "--paginate";
    const endpoint = rest[paginate ? 1 : 0];
    assert.ok(endpoint.startsWith(slug));
    const url = new URL(endpoint, "https://api.github.com/");
    const parts = url.pathname.slice(slug.length + 1).split("/").map(decodeURIComponent);
    const path = parts.join("/");
    function record(page) {
      const call = { method, path, endpoint, body, page };
      calls.push(call);
      if (fail?.(call)) throw new Error("simulated API failure");
    }
    if (method === "GET") {
      const [jqFlag, query] = rest.slice(paginate ? 2 : 1);
      assert.equal(jqFlag, "--jq");
      assert.equal(paginate, parts.length === 1);
      const projectItem = ({ number, state, pull_request, labels, milestone }) => {
        assert.match(query, /has\("pull_request"\)/);
        assert.match(query, /\[\.labels\[\]\.name\]/);
        const projection = query.match(/milestone: (\.milestone\.number|null)(?=})/)?.[1];
        assert.ok(projection, query);
        return { number, state, pull_request, labels, milestone: projection === "null" ? null : milestone };
      };
      if (!paginate) {
        assert.equal(parts.length, 2);
        record();
        if (parts[0] === "labels") {
          assert.equal(query, "{id, name, color, description} | @json");
          return JSON.stringify(state.labels.find((entry) => sameName(entry.name, parts[1])));
        }
        assert.equal(parts[0], "issues");
        return JSON.stringify(projectItem(findItem(parts[1])));
      }
      assert.equal(url.searchParams.get("per_page"), "100");
      let values;
      let project = (entry) => entry;
      if (path === "labels") {
        assert.equal(query, ".[] | {id, name, color, description} | @json");
        values = state.labels;
      }
      if (path === "milestones") {
        assert.equal(query, ".[] | {id, number, title, state} | @json");
        assert.equal(url.searchParams.get("state"), "all");
        values = state.milestones;
      }
      if (path === "issues") {
        project = projectItem;
        const stateFilter = url.searchParams.get("state");
        assert.ok(["all", "open"].includes(stateFilter));
        values = state.items.filter((entry) => stateFilter === "all" || entry.state === "open");
        const labelFilter = url.searchParams.get("labels");
        if (labelFilter) {
          assert.ok(!labelFilter.includes(","), "commas split the API filter into multiple labels");
          values = values.filter((entry) => entry.labels.some((name) => sameName(name, labelFilter)));
        }
      }
      assert.ok(values, `unexpected GET ${path}`);
      const output = [];
      for (let offset = 0; offset < values.length || offset === 0; offset += 100) {
        record(offset / 100 + 1);
        output.push(...values.slice(offset, offset + 100).map((entry) => JSON.stringify(project(entry))));
      }
      return output.join("\n");
    }
    record();
    assert.deepEqual(rest.slice(1), body === undefined ? [] : ["--input", "-"]);
    const [resource, id, subresource, ...nameParts] = parts;
    if (resource === "labels" && method === "POST") {
      assert.ok(!hasLabel(body.name));
      const created = { ...body, id: nextId++ };
      state.labels.push(created);
      return JSON.stringify(created);
    } else if (resource === "labels" && method === "PATCH") {
      assert.equal(parts.length, 2);
      const old = id;
      assert.ok(endpoint.endsWith(encodeURIComponent(old)));
      assert.ok(hasLabel(old));
      assert.ok(sameName(old, body.new_name) || !hasLabel(body.new_name));
      Object.assign(state.labels.find((entry) => sameName(entry.name, old)), label(body.new_name, body.color, body.description));
      for (const entry of state.items) entry.labels = entry.labels.map((name) => sameName(name, old) ? body.new_name : name);
    } else if (resource === "labels" && method === "DELETE") {
      assert.equal(parts.length, 2);
      const old = id;
      assert.ok(endpoint.endsWith(encodeURIComponent(old)));
      assert.ok(hasLabel(old));
      state.labels = state.labels.filter((entry) => !sameName(entry.name, old));
      for (const entry of state.items) entry.labels = entry.labels.filter((name) => !sameName(name, old));
    } else if (resource === "issues" && subresource === "labels" && method === "POST") {
      const entry = findItem(id);
      for (const name of body.labels) {
        assert.ok(hasLabel(name), `missing destination ${name}`);
        if (!entry.labels.some((old) => sameName(name, old))) entry.labels.push(name);
      }
    } else if (resource === "issues" && subresource === "labels" && method === "DELETE") {
      const entry = findItem(id);
      const name = nameParts.join("/");
      assert.ok(entry.labels.some((old) => sameName(name, old)));
      entry.labels = entry.labels.filter((old) => !sameName(name, old));
      assert.ok(endpoint.endsWith(encodeURIComponent(name)));
    } else if (resource === "milestones" && method === "POST") {
      const milestone = { id: nextId++, title: body.title, number: 91, state: "open" };
      state.milestones.push(milestone);
      return JSON.stringify(milestone);
    } else if (resource === "issues" && method === "PATCH") {
      assert.ok(state.milestones.some(({ number }) => number === body.milestone));
      findItem(id).milestone = body.milestone;
    } else {
      assert.fail(`unexpected write: ${method} ${path}`);
    }
    return "";
  }
  return { gh, calls, state, writes: () => calls.filter(({ method }) => method !== "GET") };
}

const getLabels = (...names) => ({
  labels: names.map((name) => {
    assert.ok(canonical.has(name), name);
    return canonical.get(name);
  }),
});

const reviewBatch = {
  from: ["review-batch-1"],
  to: "source/review",
  note: "保留历史评审批次 · Preserve the historical review batch",
  milestone: "review-batch-1",
};
const reviewManifest = () => ({ ...getLabels("source/review"), renames: [reviewBatch] });

function cli(command, { github, manifest, flags = [], extra, logs = [], saved } = {}) {
  const args = [command];
  if (["plan", "check-items"].includes(command)) args.push("--repo", repo);
  if (["plan", "check"].includes(command) || (command === "check-items" && manifest)) args.push("--labels", "labels.json");
  if (command === "apply") args.push("--plan", "plan.json", "--sha256", saved.sha256);
  const code = main([...args, ...flags], {
    gh: github?.gh ?? (() => assert.fail("unexpected gh call")),
    load: (file) => file === "labels.json" ? manifest : extra,
    read: () => Buffer.from(saved.text),
    save: (file, content) => {
      assert.equal(file, "plan.json");
      saved.text = content.toString("utf8");
    },
    log: (line) => logs.push(line),
  });
  return { code, output: logs.join("\n") };
}

function savePlan(fixture) {
  const saved = {};
  const { output } = cli("plan", { ...fixture, flags: [...(fixture.flags ?? []), "--out", "plan.json"], saved });
  saved.sha256 = output.match(/^SHA-256: ([a-f0-9]{64})$/m)?.[1];
  assert.equal(saved.sha256, createHash("sha256").update(saved.text).digest("hex"));
  return saved;
}

function approveAndApply(fixture) {
  const logs = fixture.logs ?? [];
  const saved = savePlan({ ...fixture, logs });
  return cli("apply", { github: fixture.github, logs, saved });
}

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`ok - ${name}`);
  } catch (error) {
    console.error(`not ok - ${name}\n${error.stack}`);
    process.exitCode = 1;
  }
}

function migrationFixture(fail) {
  const manifest = getLabels("type/bug", "type/feature", "type/ux", "status/needs-triage", "status/needs-decision",
    "source/review", "prio/P2", "flag/release-blocker");
  manifest.labels.push(label("area/a11y", "bfd4f2", "可访问性 · Accessibility"));
  manifest.renames = [reviewBatch];
  const github = fakeGitHub({
    labels: [
      label("bug"), label("enhancement"), label("type/feature", "000000", "older"),
      label("ux-a11y"), label("needs-triage"), label("needs-decision"),
      label("review-batch-1"), canonical.get("source/review"), label("obsolete"),
      label("Review effort 1/5"), label("prIO/P2", canonical.get("prio/P2").color.toUpperCase(), canonical.get("prio/P2").description),
      label("flag/release-blocker", canonical.get("flag/release-blocker").color, null),
    ],
    items: [
      item(1, ["bug", "ux-a11y", "needs-triage", "needs-decision"]),
      item(2, ["enhancement", "review-batch-1"], { pr: true, state: "closed" }),
      item(3, ["review-batch-1", "type/feature"], { state: "closed", milestone: 17 }),
      item(4, ["ux-a11y"]),
    ],
    fail,
  });
  return { github, manifest };
}

test("runGh rejects nonzero exits, partial output, signals and process errors", () => {
  const token = process.env.GH_TOKEN;
  process.env.GH_TOKEN = "test";
  try {
    for (const [result, pattern] of [
      [{ status: 1, stdout: "", stderr: "HTTP 403" }, /exited with 1: HTTP 403/],
      [{ status: 2, stdout: '{"id":1}\n', stderr: "rate limit" }, /exited with 2: rate limit/],
      [{ status: null, signal: "SIGTERM", stderr: "" }, /exited with SIGTERM/],
      [{ error: new Error("spawn failed") }, /spawn failed/],
    ]) assert.throws(() => runGh(["api"], undefined, () => result), pattern);
  } finally {
    if (token === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = token;
  }
});

test("plan rejects invalid repository names before reading GitHub", () => {
  const github = fakeGitHub();
  for (const invalid of ["repo", "owner/..", "owner/.", "owner/name/other", "owner/name?x", "bad owner/name"]) {
    assert.throws(() => main(["plan", "--repo", invalid, "--labels", "labels.json"], {
      gh: github.gh, load: () => getLabels("type/bug"),
    }), /--repo must be OWNER\/REPO/);
  }
  assert.deepEqual(github.calls, []);
});

test("plan reports creation, metadata and case updates, rename, merge counts, extras, pr-agent, collisions and milestones", () => {
  const fixture = migrationFixture();
  const { code, output } = cli("plan", fixture);
  assert.equal(code, 0);
  for (const pattern of [
    /Create area\/a11y/, /Update type\/feature.*#000000 → #1d76db.*older/,
    /Update prIO\/P2 → prio\/P2/, /Update flag\/release-blocker/,
    /Rename bug → type\/bug: #bfd4f2 → #[0-9a-f]{6}; "模块 · Module" → "/,
    /Merge enhancement → type\/feature \(0 issue\(s\), 1 PR\(s\)\)/,
    /Merge review-batch-1 → source\/review \(1 issue\(s\), 1 PR\(s\)\)/,
    /Extra obsolete \(keep unless --prune\)/, /Delete pr-agent label Review effort 1\/5/,
    /Automatic collision — Issue #1 type\/.*move ux-a11y → area\/a11y; keep type\/bug/,
    /Automatic collision — Issue #1 status\/.*drop needs-triage; keep status\/needs-decision/,
    /Create milestone review-batch-1/, /Assign PR #2 to review-batch-1/,
    /Assign Issue #3 to review-batch-1 \(replaces milestone #17\)/,
  ]) assert.match(output, pattern);
  assert.deepEqual(fixture.github.writes(), []);
});

test("saved plans record the source of standard and repository rename rules", () => {
  const { renames } = JSON.parse(savePlan(migrationFixture()).text);
  const standardRule = standard.renames.find(({ from }) => from.includes("bug"));
  assert.deepEqual(renames.find(({ from }) => from.includes("bug")), { ...standardRule, source: "standard" });
  assert.deepEqual(renames.find(({ from }) => from.includes("review-batch-1")), { ...reviewBatch, source: "repository" });
});

test("apply assigns milestones before migration, patches in place, and adds then removes then deletes", () => {
  const fixture = migrationFixture();
  assert.match(approveAndApply(fixture).output, /Apply complete/);
  const { github } = fixture;
  const writes = github.writes();
  const completed = writes.map(({ method, path }) => `${method} ${path}`);
  const before = (first, second) => {
    assert.ok(completed.includes(first), first);
    assert.ok(completed.includes(second), second);
    assert.ok(completed.indexOf(first) < completed.indexOf(second), `${first} must precede ${second}`);
  };
  before("POST milestones", "PATCH issues/2");
  before("PATCH issues/3", "DELETE issues/2/labels/review-batch-1");
  before("PATCH issues/3", "POST issues/3/labels");
  before("POST issues/3/labels", "DELETE issues/3/labels/review-batch-1");
  before("POST issues/2/labels", "DELETE issues/2/labels/enhancement");
  before("DELETE issues/2/labels/enhancement", "DELETE labels/enhancement");
  before("DELETE issues/2/labels/review-batch-1", "DELETE labels/review-batch-1");
  before("DELETE issues/3/labels/review-batch-1", "DELETE labels/review-batch-1");
  before("POST issues/1/labels", "DELETE issues/1/labels/ux-a11y");
  before("DELETE issues/1/labels/ux-a11y", "PATCH labels/ux-a11y");
  assert.deepEqual(github.state.items.map(({ labels, milestone }) => [labels, milestone]), [
    [["type/bug", "status/needs-decision", "area/a11y"], null],
    [["type/feature", "source/review"], 91],
    [["type/feature", "source/review"], 91],
    [["type/ux"], null],
  ]);
  assert.ok(completed.includes("PATCH labels/bug"));
  assert.ok(!completed.includes("DELETE labels/obsolete"));
  assert.ok(completed.includes("DELETE labels/Review effort 1/5"));
  assert.equal(cli("plan", fixture).output, `Label plan for ${repo}\nExtra obsolete (keep unless --prune)`);
});

test("--prune lists every missing core label before reading GitHub", () => {
  const github = fakeGitHub();
  for (const names of [[], ["type/bug"]]) {
    const missing = standard.profiles.core.filter((name) => !names.includes(name));
    assert.throws(() => cli("plan", { github, manifest: getLabels(...names), flags: ["--prune"] }),
      { message: `--prune requires all core labels. Missing: ${missing.join(", ")}` });
  }
  assert.deepEqual(github.calls, []);
});

test("--prune previews and deletes extra labels only when explicitly enabled", () => {
  const manifest = getLabels(...standard.profiles.core);
  const github = fakeGitHub({
    labels: [...manifest.labels, label("obsolete"), label("Review effort 1/5"), label("retired")],
    items: [item(1, ["obsolete", "retired"]), item(2, ["obsolete", "Review effort 1/5"], { pr: true, state: "closed" })],
  });
  manifest.renames = [{ from: ["retired"], to: null, note: "Retire label" }];
  const fixture = { github, manifest };
  const { output } = cli("plan", { ...fixture, flags: ["--prune"] });
  assert.ok(output.includes("Delete extra label obsolete (1 issue(s), 1 PR(s))"));
  assert.ok(output.includes("Delete pr-agent label Review effort 1/5 (0 issue(s), 1 PR(s))"));
  assert.ok(output.includes("Delete retired label retired (1 issue(s), 0 PR(s))"));
  assert.equal(fixture.github.writes().length, 0);
  approveAndApply({ ...fixture, flags: ["--prune"] });
  assert.ok(fixture.github.writes().some(({ path, method }) => path === "labels/obsolete" && method === "DELETE"));
});

test("apply requires a saved plan and reads its steps without a manifest or standard", () => {
  const github = fakeGitHub({ labels: [label("bug", "123456", "old")] });
  const saved = savePlan({ github, manifest: getLabels("type/bug") });
  const plan = JSON.parse(saved.text);
  assert.equal(plan.repo, repo);
  assert.deepEqual(plan.snapshot.labels, github.state.labels);
  assert.deepEqual(plan.steps, [
    { kind: "patch-label", before: github.state.labels[0], label: canonical.get("type/bug") },
  ]);
  assert.throws(() => main(["apply"], { gh: github.gh }), /--plan is required/);
  assert.throws(() => cli("apply", { github, saved, flags: ["--prune"] }), /Unexpected option: --prune/);
  const corrupt = { text: JSON.stringify({ ...plan, steps: [...plan.steps, { kind: "bad" }] }) };
  corrupt.sha256 = createHash("sha256").update(corrupt.text).digest("hex");
  assert.throws(() => cli("apply", { github, saved: corrupt }), /Invalid label plan step/);
  assert.deepEqual(github.writes(), []);

  const files = [];
  assert.equal(main(["apply", "--plan", "reviewed.json", "--sha256", saved.sha256.toUpperCase()], {
    gh: github.gh,
    standard: {},
    read: (file) => {
      files.push(file);
      assert.equal(file, "reviewed.json");
      return Buffer.from(saved.text);
    },
    log: () => {},
  }), 0);
  assert.deepEqual(files, ["reviewed.json"]);
  assert.deepEqual(github.state.labels, [{ ...canonical.get("type/bug"), id: 1 }]);
});

test("apply checks the approved digest of the exact bytes before any GitHub call", () => {
  const manifest = getLabels(...standard.profiles.core);
  const github = fakeGitHub({ labels: manifest.labels, items: [item(2, ["type/bug", "prio/P0"])] });
  const saved = savePlan({ github, manifest });
  const plan = JSON.parse(saved.text);
  github.calls.length = 0;
  for (const args of [[], ["--sha256", "a".repeat(63)], ["--sha256", "z".repeat(64)]]) {
    assert.throws(() => main(["apply", "--plan", "plan.json", ...args], { gh: github.gh }), /--sha256/);
  }
  for (const text of [
    saved.text.trimEnd(), saved.text.replaceAll("\n", "\r\n"), "invalid JSON",
    JSON.stringify({ ...plan, steps: [{ kind: "delete-label", name: "prio/P0" }] }),
    JSON.stringify({ ...plan, steps: [{ kind: "patch-label", before: plan.snapshot.labels[0], label: label("area/new") }] }),
    JSON.stringify({ ...plan, blocked: true }),
  ]) assert.throws(() => cli("apply", { github, saved: { ...saved, text } }), /SHA-256 differs/);
  assert.deepEqual(github.calls, []);
});

test("apply prints every snapshot difference and writes nothing when the plan is stale", () => {
  const github = fakeGitHub({
    labels: [label("bug"), label("obsolete"), canonical.get("type/question")],
    items: [item(1, ["bug"]), item(2, [], { pr: true })],
    milestones: [{ number: 17, title: "Review", state: "open" }],
  });
  const saved = savePlan({ github, manifest: getLabels(...standard.profiles.core), flags: ["--prune"] });
  github.state.labels.push(label("new extra"));
  github.state.items[0].labels.push("type/question");
  github.state.items[1].milestone = 17;
  github.state.milestones[0].state = "closed";
  assert.throws(() => cli("apply", { github, saved }), (error) => {
    assert.match(error.message, /Snapshot changed/);
    assert.match(error.message, /Label new extra: \(absent\) →/);
    assert.match(error.message, /Issue #1: .*"labels":\["bug"\].* → .*"labels":\["bug","type\/question"\]/);
    assert.match(error.message, /PR #2: .*"milestone":null.* → .*"milestone":17/);
    assert.match(error.message, /Milestone #17: .*"state":"open".* → .*"state":"closed"/);
    return true;
  });
  assert.deepEqual(github.writes(), []);
});

test("snapshot comparison accepts changes in API row order and item label order", () => {
  const github = fakeGitHub({
    labels: [label("bug"), canonical.get("prio/P3")],
    items: [item(1, ["bug", "prio/P3"]), item(2, [])],
    milestones: [{ number: 17, title: "A", state: "open" }, { number: 18, title: "B", state: "closed" }],
  });
  const saved = savePlan({ github, manifest: getLabels("type/bug", "prio/P3") });
  github.state.labels.reverse();
  github.state.items[0].labels.reverse();
  github.state.items.reverse();
  github.state.milestones.reverse();
  assert.equal(cli("apply", { github, saved }).code, 0);
});

test("prune removes competing status labels from the collision projection", () => {
  const manifest = getLabels(...standard.profiles.core);
  const github = fakeGitHub({
    labels: [...manifest.labels.filter(({ name }) => name !== "status/needs-triage"), label("needs-triage"), label("status/old")],
    items: [item(1, ["needs-triage", "status/old"])],
  });
  const fixture = { github, manifest };
  assert.match(cli("plan", fixture).output, /drop needs-triage; keep status\/old/);
  const { output } = approveAndApply({ ...fixture, flags: ["--prune"] });
  assert.match(output, /Delete extra label status\/old/);
  assert.doesNotMatch(output, /keep status\/old/);
  assert.deepEqual(github.state.items[0].labels, ["status/needs-triage"]);
  assert.deepEqual(github.writes().map(({ method, path }) => [method, path]), [
    ["DELETE", "labels/status/old"], ["PATCH", "labels/needs-triage"],
  ]);
});

test("metadata patches, renames and deletes recheck label identity and metadata after preflight", () => {
  for (const name of ["type/bug", "bug", "keep"]) {
    for (const [field, value] of [["id", 999], ["name", name.toUpperCase()], ["color", "fedcba"], ["description", "edited"]]) {
      const manifest = getLabels(...standard.profiles.core);
      manifest.labels.push(label("area/test"));
      const github = fakeGitHub({
        labels: [...manifest.labels.filter((entry) => entry.name !== "area/test" &&
          (name === "keep" || entry.name !== "type/bug")), label(name)],
        items: [item(1, [name])],
        fail: ({ method, path }) => {
          if (method === "POST" && path === "labels") github.state.labels.find((entry) => entry.name === name)[field] = value;
          return false;
        },
      });
      assert.throws(() => approveAndApply({ github, manifest, flags: ["--prune"] }), (error) => {
        assert.match(error.message, /Stopped after 1 completed.*Snapshot changed.*\nLabel .* → /);
        assert.ok(error.message.includes(JSON.stringify(value)));
        return true;
      });
      assert.deepEqual(github.writes().map(({ method }) => method), ["POST"]);
    }
  }
});

test("live item milestone is rechecked before assignment even after a successful preflight", () => {
  const github = fakeGitHub({
    labels: [label("review-batch-1")],
    items: [item(1, ["review-batch-1"], { pr: true })],
    milestones: [{ number: 17, title: "Other batch", state: "open" }],
    fail: ({ method, path }) => {
      if (method === "GET" && path === "issues/1") github.state.items[0].milestone = 17;
      return false;
    },
  });
  const saved = savePlan({ github, manifest: reviewManifest() });
  assert.throws(() => cli("apply", { github, saved }), /at assign PR #1.*Snapshot changed[\s\S]*"milestone":null.* → .*"milestone":17/);
  assert.equal(github.state.items[0].milestone, 17);
  assert.deepEqual(github.writes().map(({ path }) => path), ["milestones"]);
});

test("a collision introduced after preflight stops the repository rename", () => {
  const github = fakeGitHub({
    labels: [label("bug"), canonical.get("type/question")],
    items: [item(1, ["bug"])],
    fail: ({ method, endpoint }) => {
      if (method === "GET" && endpoint.includes("&labels=bug")) github.state.items[0].labels.push("type/question");
      return false;
    },
  });
  const saved = savePlan({ github, manifest: getLabels("type/bug", "type/question") });
  assert.throws(() => cli("apply", { github, saved }), /at patch bug → type\/bug: Snapshot changed[\s\S]*Issue #1.*type\/question/);
  assert.deepEqual(github.writes(), []);
});

test("a collision introduced after preflight stops the per-item merge", () => {
  const github = fakeGitHub({
    labels: [label("bug"), canonical.get("type/bug"), canonical.get("type/question")],
    items: [item(1, ["bug"], { pr: true })],
    fail: ({ method, path }) => {
      if (method === "GET" && path === "issues/1") github.state.items[0].labels.push("type/question");
      return false;
    },
  });
  const saved = savePlan({ github, manifest: getLabels("type/bug", "type/question") });
  assert.throws(() => cli("apply", { github, saved }), /at add type\/bug to PR #1: Snapshot changed[\s\S]*type\/question/);
  assert.deepEqual(github.writes(), []);
});

test("merge rechecks the item before removing the old label", () => {
  const github = fakeGitHub({
    labels: [label("bug"), canonical.get("type/bug"), canonical.get("type/question")],
    items: [item(1, ["bug"])],
    fail: ({ method, path }) => {
      if (method === "POST" && path === "issues/1/labels") github.state.items[0].labels.push("type/question");
      return false;
    },
  });
  const saved = savePlan({ github, manifest: getLabels("type/bug", "type/question") });
  assert.throws(() => cli("apply", { github, saved }), /at remove bug from Issue #1: Snapshot changed[\s\S]*type\/question/);
  assert.deepEqual(github.writes().map(({ method }) => method), ["POST"]);
  assert.ok(github.state.items[0].labels.includes("bug"));
});

test("plan and apply read every page of labels, milestones, issues and PRs", () => {
  const github = fakeGitHub({
    labels: [...Array.from({ length: 100 }, (_, i) => label(`area/module-${i}`)), label("bug")],
    milestones: Array.from({ length: 101 }, (_, i) => ({ number: i + 1, title: `Batch ${i + 1}`, state: "closed" })),
    items: [
      ...Array.from({ length: 101 }, (_, i) => item(i + 1, ["bug"], { state: "closed" })),
      ...Array.from({ length: 101 }, (_, i) => item(i + 102, ["bug"], { pr: true })),
    ],
  });
  const saved = savePlan({ github, manifest: getLabels("type/bug") });
  const { snapshot, steps } = JSON.parse(saved.text);
  assert.equal(snapshot.labels.length, 101);
  assert.deepEqual(snapshot.labels.find(({ name }) => name === "bug"), github.state.labels.at(-1));
  assert.deepEqual(snapshot.milestones, github.state.milestones);
  assert.equal(snapshot.items.filter(({ pull_request }) => !pull_request).length, 101);
  assert.equal(snapshot.items.filter(({ pull_request }) => pull_request).length, 101);
  assert.equal(steps[0].before.name, "bug");
  assert.equal(cli("apply", { github, saved }).code, 0);
  assert.ok(github.calls.some(({ path, page }) => path === "labels" && page === 2));
  assert.ok(github.calls.some(({ path, page }) => path === "milestones" && page === 2));
  assert.ok(github.calls.some(({ endpoint, page }) => endpoint.includes("&labels=bug") && page === 3));
  assert.ok(github.state.items.every(({ labels }) => labels.length === 1 && labels[0] === "type/bug"));
});

test("a second-page read failure aborts planning and preflight without any writes", () => {
  let broken;
  const github = fakeGitHub({
    labels: [...Array.from({ length: 100 }, (_, i) => label(`area/module-${i}`)), label("bug")],
    items: Array.from({ length: 101 }, (_, i) => item(i + 1, ["bug"], { pr: i > 50 })),
    fail: ({ path, page }) => path === broken && page === 2,
  });
  const fixture = { github, manifest: getLabels("type/bug") };
  const saved = savePlan(fixture);
  for (broken of ["labels", "issues"]) {
    const partial = {};
    assert.throws(() => cli("plan", { ...fixture, saved: partial, flags: ["--out", "plan.json"] }), /simulated API failure/);
    assert.equal(partial.text, undefined);
    assert.throws(() => cli("apply", { github, saved }), /simulated API failure/);
    assert.deepEqual(github.writes(), []);
  }
});

test("comma labels use unfiltered item reads and an encoded label path", () => {
  const name = "old,topic";
  const github = fakeGitHub({ labels: [label(name)], items: [item(1, [name]), item(2, [])] });
  const manifest = { ...getLabels("type/bug"), renames: [{ from: [name], to: "type/bug", note: "Old name" }] };
  approveAndApply({ github, manifest });
  assert.equal(github.calls.filter(({ path }) => path === "issues").length, 3);
  assert.ok(github.writes()[0].endpoint.endsWith("/labels/old%2Ctopic"));
  assert.deepEqual(github.state.items.map(({ labels }) => labels), [["type/bug"], []]);
});

test("label path segments and search filters encode both spaces and slashes", () => {
  const name = "Review effort 1/5";
  const github = fakeGitHub({ labels: [label(name)], items: [item(1, [name])] });
  approveAndApply({ github, manifest: getLabels("type/bug") });
  assert.ok(github.calls.some(({ method, endpoint }) => method === "GET" && endpoint.includes("labels=Review%20effort%201%2F5")));
  assert.ok(github.writes().some(({ method, endpoint }) => method === "DELETE" && endpoint.endsWith("/labels/Review%20effort%201%2F5")));
  assert.deepEqual(github.state.items[0].labels, []);
});

test("an API failure stops immediately, logs completed writes and allows replanning", () => {
  let broken = true;
  const fixture = migrationFixture(({ method, path }) => broken && method === "DELETE" && path === "issues/2/labels/enhancement");
  const logs = [];
  const saved = savePlan(fixture);
  assert.throws(() => cli("apply", { github: fixture.github, saved, logs }), /Stopped after \d+ completed step\(s\) at remove enhancement from PR #2: simulated API failure/);
  assert.match(logs.join("\n"), /Done: add type\/feature to PR #2/);
  assert.doesNotMatch(logs.join("\n"), /Done: remove enhancement|Apply complete/);
  assert.equal(fixture.github.writes().at(-1).path, "issues/2/labels/enhancement");
  assert.ok(fixture.github.state.items[1].labels.includes("enhancement"));
  broken = false;
  assert.throws(() => cli("apply", { github: fixture.github, saved }), /Snapshot changed/);
  approveAndApply(fixture);
  assert.ok(!fixture.github.state.items[1].labels.includes("enhancement"));
  assert.equal(fixture.github.state.milestones.length, 1);
});

test("apply retains a merge source if another item acquired it during the migration", () => {
  const fixture = migrationFixture(({ method, path }) => {
    if (method === "DELETE" && path === "issues/2/labels/enhancement") {
      fixture.github.state.items.push(item(10, ["enhancement"], { pr: true, state: "closed" }));
    }
    return false;
  });
  assert.throws(() => approveAndApply(fixture), /at delete enhancement: Snapshot changed[\s\S]*PR #10: \(absent\) →/);
  assert.ok(fixture.github.state.labels.some(({ name }) => name === "enhancement"));
  assert.ok(!fixture.github.writes().some(({ path }) => path === "labels/enhancement"));
});

test("multiple legacy names share the same new label without a false collision", () => {
  const manifest = getLabels("type/question");
  const github = fakeGitHub({
    labels: [label("question"), label("discussion")],
    items: [item(1, ["discussion", "question"])],
  });
  const { output } = approveAndApply({ github, manifest });
  assert.match(output, /Rename question → type\/question/);
  assert.match(output, /Merge discussion → type\/question \(1 issue\(s\), 0 PR\(s\)\)/);
  assert.doesNotMatch(output, /[Mm]anual collision/);
  assert.deepEqual(github.state.items[0].labels, ["type/question"]);
});

test("a rename supplies the collision destination on the first run and replanning is empty", () => {
  const manifest = getLabels(...standard.profiles.core);
  const github = fakeGitHub({
    labels: [...manifest.labels, label("perf"), label("slow"), label("Review effort 1/5")],
    items: [item(1, ["type/bug", "perf", "Review effort 1/5"])],
  });
  manifest.labels.push(label("area/perf"));
  manifest.renames = [{ from: ["slow"], to: "area/perf", note: "Performance module" }];
  approveAndApply({ github, manifest });
  assert.deepEqual(github.state.items[0].labels, ["type/bug", "area/perf"]);
  assert.deepEqual(JSON.parse(savePlan({ github, manifest }).text).steps, []);
});

test("an unregistered type with a legacy topic requires a maintainer decision", () => {
  const manifest = getLabels(...standard.profiles.core);
  manifest.labels.push(label("area/perf"));
  const github = fakeGitHub({
    labels: [...manifest.labels, label("perf"), label("type/old")],
    items: [item(1, ["type/old", "perf", "prio/P1"])],
  });
  const logs = [];
  const saved = savePlan({ github, manifest, logs });
  assert.match(logs.join("\n"), /Manual collision — Issue #1.*\n  Unregistered type: type\/old/);
  assert.equal(JSON.parse(saved.text).blocked, true);
  assert.throws(() => cli("apply", { github, saved }), /Resolve manual collisions/);
  assert.deepEqual(github.writes(), []);
});

test("existing exclusive conflicts are listed separately without blocking or changing them", () => {
  const manifest = getLabels(...standard.profiles.core);
  const github = fakeGitHub({ labels: manifest.labels, items: [
    item(1, ["type/bug", "type/ux", "prio/P3"]),
    item(2, ["type/bug", "prio/P3", "status/needs-triage", "status/blocked"], { pr: true, state: "closed" }),
  ] });
  const logs = [];
  const saved = savePlan({ github, manifest, logs });
  assert.match(logs.join("\n"), /Existing conflicts .*non-blocking.*\n  Issue #1 type\/ .*type\/bug, type\/ux.*\n  PR #2 status\/ .*status\/blocked, status\/needs-triage/);
  assert.deepEqual(JSON.parse(saved.text).steps, []);
  assert.equal(cli("apply", { github, saved }).code, 0);
  assert.deepEqual(github.writes(), []);
});

test("labels that migration deletes or moves out of a group do not count as existing conflicts", () => {
  const manifest = getLabels(...new Set([...standard.profiles.core, "flag/frozen-contract", "status/needs-decision"]));
  const github = fakeGitHub({
    labels: [...manifest.labels.filter(({ name }) => !["flag/frozen-contract", "status/needs-decision"].includes(name)),
      label("status/frozen-contract"), label("status/old"), label("needs-decision")],
    items: [
      item(1, ["status/frozen-contract", "status/needs-triage", "needs-decision"]),
      item(2, ["status/old", "status/needs-triage", "needs-decision"]),
      item(3, ["status/old", "status/needs-triage"]),
    ],
  });
  const logs = [];
  const saved = savePlan({ github, manifest, logs, flags: ["--prune"] });
  assert.equal(JSON.parse(saved.text).blocked, false, logs.join("\n"));
  assert.doesNotMatch(logs.join("\n"), /Existing conflicts|Manual collision/);
  assert.equal(cli("apply", { github, saved }).code, 0);
  assert.deepEqual(github.state.items.map(({ labels }) => [...labels].sort()),
    [["flag/frozen-contract", "status/needs-decision"], ["status/needs-decision"], ["status/needs-triage"]]);
});

test("a rename inside a group does not turn an existing conflict into a blocking collision", () => {
  const manifest = getLabels(...standard.profiles.core);
  const github = fakeGitHub({
    labels: [...manifest.labels.filter(({ name }) => name !== "type/feature"), label("type/feat"), label("status/needs-repro")],
    items: [
      item(1, ["type/bug", "type/feat"]),
      item(2, ["status/needs-triage", "status/needs-repro"], { state: "closed" }),
    ],
  });
  const logs = [];
  const saved = savePlan({ github, manifest, logs });
  assert.equal(JSON.parse(saved.text).blocked, false, logs.join("\n"));
  assert.match(logs.join("\n"), /Existing conflicts .*\n  Issue #1 type\/ .*type\/bug, type\/feat.*\n  Issue #2 status\//);
  assert.doesNotMatch(logs.join("\n"), /Manual collision|Automatic collision/);
});

test("every topic mapping preserves a primary type and topic-only conflicts stay manual", () => {
  const cases = [
    ["ux-a11y", "area/a11y"], ["accessibility", "area/a11y"], ["perf", "area/perf"],
    ["code-quality", "area/code-quality"], ["safety", "area/safety"],
  ];
  const manifest = getLabels("type/bug", "type/ux", "type/perf", "type/chore", "type/security");
  manifest.labels.push(...[...new Set(cases.map(([, area]) => area))].map((area) => label(area)));
  const github = fakeGitHub({
    labels: [canonical.get("type/bug"), ...cases.map(([topic]) => label(topic))],
    items: [
      ...cases.map(([topic], index) => item(index + 1, ["type/bug", topic], { pr: true })),
      item(6, ["perf", "safety"]),
    ],
  });
  const { output } = cli("plan", { manifest, github });
  for (const [index, [topic, area]] of cases.entries()) {
    const line = output.split("\n").find((entry) => entry.startsWith(`Automatic collision — PR #${index + 1} `));
    assert.ok(line?.includes(`move ${topic} → ${area}; keep type/bug`), line);
  }
  assert.match(output, /Manual collision — Issue #6 type\/.*type\/perf, type\/security/);
});

test("manual priority and status conflicts block apply before writes", () => {
  const manifest = getLabels("prio/P1", "prio/P3", "status/needs-decision", "status/needs-info", "status/needs-triage");
  const github = fakeGitHub({
    labels: ["P1-high", "backlog", "needs-triage", "needs-decision", "status/needs-info"].map((name) => label(name)),
    items: [item(1, ["P1-high", "backlog"], { pr: true }), item(2, ["needs-decision", "status/needs-info", "needs-triage"])],
  });
  const { output } = cli("plan", { manifest, github });
  assert.match(output, /Manual collision — PR #1 prio\/.*prio\/P1, prio\/P3/);
  assert.match(output, /Manual collision — Issue #2 status\/.*maintainer decision for status\/needs-decision, status\/needs-info/);
  assert.throws(() => approveAndApply({ manifest, github }), /Resolve manual collisions/);
  assert.deepEqual(github.writes(), []);
});

test("collision planning combines standard and repository renames and blocks apply", () => {
  const manifest = {
    ...getLabels("type/bug", "type/feature"),
    renames: [{ from: ["old-feature"], to: "type/feature", note: "旧功能标签 · Legacy feature label" }],
  };
  const github = fakeGitHub({
    labels: [label("bug"), label("old-feature")],
    items: [item(1, ["bug", "old-feature"], { pr: true, state: "closed" })],
  });
  const logs = [];
  const saved = savePlan({ github, manifest, logs });
  assert.match(logs.join("\n"), /Manual collision — PR #1 type\/ \[type\/bug, type\/feature\]/);
  assert.equal(JSON.parse(saved.text).blocked, true);
  assert.throws(() => cli("apply", { github, saved }), /Resolve manual collisions/);
  assert.deepEqual(github.writes(), []);
});

test("a missing local or optional migration target and missing collision area block writes", () => {
  const manifest = getLabels(...standard.profiles.core);
  const github = fakeGitHub({
    labels: ["auth", "preview-feedback", "bug", "perf"].map((name) => label(name)),
    items: [item(1, ["bug", "perf"])],
  });
  const { output } = cli("plan", { manifest, github, flags: ["--prune"] });
  assert.match(output, /Declare area\/auth.*before migrating auth/);
  assert.match(output, /Declare source\/preview.*before migrating preview-feedback/);
  assert.match(output, /Declare collision destination area\/perf/);
  assert.doesNotMatch(output, /Extra (auth|preview-feedback)/);
  assert.throws(() => approveAndApply({ manifest, github, flags: ["--prune"] }), /blockers before applying/);
  assert.deepEqual(github.writes(), []);
});

test("milestone reuse skips already assigned items and a rename preserves closed-item assignments", () => {
  const manifest = reviewManifest();
  const github = fakeGitHub({
    labels: [label("review-batch-1")],
    milestones: [{ title: "review-batch-1", number: 7, state: "closed" }],
    items: [item(1, ["review-batch-1"], { state: "closed" }), item(2, ["review-batch-1"], { pr: true, milestone: 7 })],
  });
  const { output } = approveAndApply({ manifest, github });
  assert.match(output, /Reuse milestone review-batch-1/);
  assert.deepEqual(github.writes().map(({ method, path }) => [method, path]), [
    ["PATCH", "issues/1"], ["PATCH", "labels/review-batch-1"],
  ]);
  assert.deepEqual(github.state.items.map(({ milestone }) => milestone), [7, 7]);
});

test("the milestone projection preserves existing assignments in the saved plan", () => {
  const github = fakeGitHub({
    labels: [label("review-batch-1")],
    milestones: [{ title: "review-batch-1", number: 7, state: "closed" }],
    items: [item(1, ["review-batch-1"], { milestone: 17 }), item(2, ["review-batch-1"], { pr: true, milestone: 7 })],
  });
  const saved = savePlan({ github, manifest: reviewManifest() });
  const { snapshot, steps } = JSON.parse(saved.text);
  assert.deepEqual(snapshot.items.map(({ milestone }) => milestone), [17, 7]);
  assert.deepEqual(steps.filter(({ kind }) => kind === "assign-milestone"), [
    { kind: "assign-milestone", item: 1, title: "review-batch-1", milestone: 7 },
  ]);
});

test("check-items identifies each required label and exclusive group with per-item exceptions", () => {
  const github = fakeGitHub({ items: [
    item(1, []),
    item(2, ["type/bug", "status/needs-triage"]),
    item(3, ["type/bug", "status/needs-triage"], { pr: true }),
    item(4, ["type/question"], { pr: true }),
    item(5, ["type/bug", "status/needs-info"], { pr: true }),
    item(6, ["type/bug", "status/needs-decision"]),
    item(7, ["type/bug", "type/ux", "prio/P1", "prio/P2", "status/blocked", "status/in-progress"]),
    item(8, ["TYPE/BUG", "PRIO/P3", "source/external", "source/review", "area/ci", "area/ui"], { pr: true }),
    item(9, [], { state: "closed" }),
    item(10, ["status/needs-triage"]),
    item(11, ["type/question", "prio/P1", "prio/P3"]),
    item(12, ["type/bug", "status/blocked"]),
  ] });
  const { code, output } = cli("check-items", { github });
  assert.equal(code, 1);
  assert.match(output, /^Issue #1: missing type\/; missing prio\/$/m);
  assert.match(output, /^PR #3: missing prio\/$/m);
  assert.match(output, /^Issue #7: multiple type\/.*multiple prio\/.*multiple status\//m);
  assert.match(output, /^Issue #10: missing type\/$/m);
  assert.match(output, /^Issue #11: multiple prio\//m);
  assert.match(output, /^Issue #12: missing prio\/$/m);
  assert.doesNotMatch(output, /#(?:2|4|5|6|8|9)\b/);
  assert.match(output, /6 open issue\(s\) or PR\(s\) need label changes/);
  assert.deepEqual(github.writes(), []);
  assert.equal(cli("check-items", { github: fakeGitHub() }).code, 0);
});

test("unregistered type and priority labels do not satisfy check-items", () => {
  const github = fakeGitHub({ items: [
    item(1, ["type/legacy", "prio/P9"]),
    item(2, ["type/bug", "prio/P9"], { pr: true }),
    item(3, ["type/legacy", "prio/P3"], { pr: true }),
    item(4, ["type/question", "prio/P3"]),
    item(5, ["type/repository", "prio/P42"], { pr: true }),
  ] });
  const manifest = { labels: [label("type/repository"), label("prio/P42")] };
  const { code, output } = cli("check-items", { github, manifest });
  assert.equal(code, 1);
  assert.match(output, /^Issue #1: missing type\/; missing prio\/$/m);
  assert.match(output, /^PR #2: missing prio\/$/m);
  assert.match(output, /^PR #3: missing type\/$/m);
  assert.doesNotMatch(output, /#(?:4|5)\b/);
  assert.throws(() => cli("check-items", { github, manifest: { labels: [{}] } }), /labels array with valid names/);
});

test("emit combines profiles, optional labels and local labels in reference manifest format", () => {
  for (const [profile, count] of [["core", 30], ["plugin", 42], ["website", 33], ["tool", 30]]) {
    const { output } = cli("emit", { flags: ["--profile", profile] });
    const manifest = JSON.parse(output);
    assert.deepEqual(Object.keys(manifest), ["labels"]);
    assert.equal(manifest.labels.length, count);
    assert.deepEqual(manifest.labels.map(({ name }) => name).sort(),
      [...new Set([...standard.profiles.core, ...standard.profiles[profile]])].sort());
  }
  const extra = { labels: [canonical.get("format/aax"), label("area/module")] };
  const manifest = JSON.parse(cli("emit", { flags: ["--profile", "plugin", "--extra", "extra.json"], extra }).output);
  assert.deepEqual(manifest.labels.slice(-2), extra.labels);
  assert.equal(cli("check", { manifest }).code, 0);
  assert.throws(() => cli("emit", { flags: ["--profile", "unknown"] }), /--profile must be/);
  assert.throws(() => cli("emit", { flags: ["--profile", "plugin", "--extra", "bad.json"], extra: [] }), /labels array/);
  assert.throws(() => cli("emit", { flags: ["--profile", "plugin", "--extra", "bad.json"],
    extra: getLabels("type/bug") }), /Duplicate label/);
});

test("emit preserves and validates repository renames, while check-items ignores them", () => {
  const extra = {
    labels: [label("area/module")],
    renames: [{ from: ["old-module"], to: "area/module", note: "旧模块标签 · Legacy module label" }],
  };
  const flags = ["--profile", "plugin", "--extra", "extra.json"];
  const manifest = JSON.parse(cli("emit", { flags, extra }).output);
  assert.deepEqual(manifest.renames, extra.renames);
  assert.equal(cli("check", { manifest }).code, 0);
  const invalid = { ...extra, renames: {} };
  assert.throws(() => cli("emit", { flags, extra: invalid }), /renames must be an array/);
  assert.equal(cli("check-items", { github: fakeGitHub(), manifest: invalid }).code, 0);
});

test("plan rejects a legacy label shared by standard and repository renames regardless of case", () => {
  const manifest = { ...reviewManifest(), renames: [{ ...reviewBatch, from: ["BUG"] }] };
  assert.throws(() => cli("plan", { manifest }), /both standard and repository renames: BUG/);
});

test("plan rejects a repository rename with an unregistered destination", () => {
  for (const to of ["source/unknown", "area/unregistered"]) {
    const manifest = { ...reviewManifest(), renames: [{ ...reviewBatch, to }] };
    assert.throws(() => cli("plan", { manifest }), { message: `Unknown rename destination: ${to}` });
  }
});

test("check shares rename validation and rejects chains across both files", () => {
  const cases = [
    [null, /renames must be an array/],
    [[{ ...reviewBatch, from: [] }], /Rename from must be a nonempty array/],
    [[{ ...reviewBatch, note: " " }], /Missing rename note/],
    [[{ ...reviewBatch, milestone: " batch " }], /Invalid rename milestone/],
    [[{ ...reviewBatch, to: null }], /Invalid rename milestone/],
    [[{ ...reviewBatch, from: ["review-batch-1", "REVIEW-BATCH-1"] }], /Invalid or duplicate legacy label/],
    [[{ ...reviewBatch, from: ["area/auth"] }], /Chained rename destination: area\/auth/],
  ];
  for (const [renames, pattern] of cases) {
    assert.throws(() => cli("check", { manifest: { ...reviewManifest(), renames } }), pattern);
  }
  assert.equal(cli("check", { manifest: { ...getLabels("type/bug"), renames: [reviewBatch] } }).code, 0);
});

test("check rejects bad structure, case-insensitive duplicates, limits, colors and changes to standard labels", () => {
  const valid = getLabels("type/bug");
  for (const [manifest, pattern] of [
    [[], /nonempty labels array/],
    [{ labels: [] }, /nonempty labels array/],
    [{ labels: [null] }, /name must be/],
    [{ labels: [label("area/one"), label("AREA/ONE")] }, /Duplicate label/],
    [{ labels: [label("area/Custom")] }, /lowercase name/],
    [{ labels: [label("area/")] }, /allowed local prefix/],
    [{ labels: [label("area/" + "x".repeat(46))] }, /name must be/],
    [{ labels: [label("area/trim ")] }, /name must be/],
    [{ labels: [label("area/control\tinside")] }, /name must be/],
    [{ labels: [label("area/color", "ABCDEF")] }, /six lowercase hex/],
    [{ labels: [label("area/color", 123456)] }, /six lowercase hex/],
    [{ labels: [label("area/description", "123abc", "x".repeat(101))] }, /at most 100/],
    [{ labels: [label("area/description", "123abc", null)] }, /description must be/],
    [{ labels: [label("type/private")] }, /allowed local prefix/],
    [{ labels: [{ ...valid.labels[0], name: "TYPE/BUG" }] }, /standard name must match/],
    [{ labels: [{ ...valid.labels[0], color: "000001" }] }, /standard color must match/],
    [{ labels: [{ ...valid.labels[0], description: "Changed" }] }, /standard description must match/],
  ]) assert.throws(() => cli("check", { manifest }), pattern);
  assert.deepEqual(validateLabels({ labels: [label("area/" + "x".repeat(45), "abcdef", "x".repeat(100))] }, standard), []);
});

test("check-standard validates independent schema and cross-reference constraints", () => {
  assert.match(cli("check-standard").output, /Standard valid: 47 labels in 9 groups/);
  for (const [edit, pattern] of [
    [(s) => { s.groups = {}; }, /groups must be an array/],
    [(s) => { s.groups.pop(); }, /Missing group: format\//],
    [(s) => { s.groups.push(s.groups[0]); }, /duplicate group/],
    [(s) => { s.groups[0].exclusive = false; }, /Invalid exclusivity: type\//],
    [(s) => { delete s.groups[3].exclusive; }, /Invalid exclusivity: source\//],
    [(s) => { s.groups[0].labels = []; }, /must contain labels/],
    [(s) => { s.groups[0].labels[1].name = "type/BUG"; }, /Duplicate standard label/],
    [(s) => { s.groups[0].labels[0].name = "type/" + "x".repeat(46); }, /name must be/],
    [(s) => { s.groups[0].labels[0].name = "misc/bug"; }, /belongs outside this group/],
    [(s) => { s.groups[0].labels[0].name = "TYPE/bug"; }, /belongs outside this group/],
    [(s) => { s.groups[0].labels[0].description = "x".repeat(101) + " · English"; }, /at most 100/],
    [(s) => { s.groups[0].labels[0].description = "English only"; }, /bilingual description/],
    [(s) => { s.groups[0].labels[0].description = "  ·  "; }, /bilingual description/],
    [(s) => { s.groups[0].labels[0].description = "  · English"; }, /bilingual description/],
    [(s) => { s.groups[0].labels[0].description = "中文 ·  "; }, /bilingual description/],
    [(s) => { s.groups[0].labels[0].color = "12345z"; }, /six lowercase hex/],
    [(s) => { s.groups[0].labels[0].color = s.groups[1].labels[0].color; }, /color already used/],
    [(s) => { s.profiles.unapproved = []; }, /Expected profiles/],
    [(s) => { delete s.profiles.tool; }, /profiles.tool must be an array/],
    [(s) => { s.profiles.website.push("source/imaginary"); }, /unknown standard label/],
    [(s) => { s.profiles.website.push("source/preview"); }, /duplicate label/],
    [(s) => { s.profiles.website.push("type/bug"); }, /already part of core/],
    [(s) => { s.optional.push("format/imaginary"); }, /optional: unknown standard label/],
    [(s) => { s.optional.push("type/bug"); }, /optional: already part of core/],
    [(s) => { s.optional = s.optional.filter((name) => name !== "format/aax"); }, /missing from profiles and optional/],
    [(s) => { s.profiles.core.shift(); s.optional.push("type/bug"); }, /Exclusive group label missing from core/],
    [(s) => { s.localPrefixes.push("type/"); }, /localPrefixes must contain area\/ only/],
    [(s) => { s.renames = {}; }, /renames must be an array/],
    [(s) => { s.renames[0].from = []; }, /Rename from must be a nonempty array/],
    [(s) => { s.renames[0].to = "type/unknown"; }, /Unknown rename destination/],
    [(s) => { s.renames[0].to = "area/CI"; }, /Unknown rename destination/],
    [(s) => { s.renames[0].to = "area/Custom"; }, /Unknown rename destination/],
    [(s) => { s.renames[0].from.push("type/bug"); }, /Invalid or duplicate legacy label/],
    [(s) => { s.renames[0].from.push("BUG"); }, /Invalid or duplicate legacy label/],
    [(s) => { s.renames[0].from.push("area/legacy"); s.renames[0].to = "area/legacy"; }, /Chained rename/],
    [(s) => { s.renames[0].note = ""; }, /Missing rename note/],
    [(s) => { s.renames[0].milestone = 0; }, /Invalid rename milestone/],
    [(s) => { s.renames.at(-1).milestone = "deletion"; }, /Invalid rename milestone/],
    [(s) => { s.collisions.otherwise = "automatic"; }, /manual decisions/],
    [(s) => { s.collisions.dropIfOther = ["status/unknown"]; }, /Invalid collisions.dropIfOther/],
    [(s) => { s.collisions.dropIfOther = ["type/bug"]; }, /Invalid collisions.dropIfOther/],
    [(s) => { s.collisions.dropIfOther.push(s.collisions.dropIfOther[0]); }, /Invalid collisions.dropIfOther/],
    [(s) => { s.collisions.moveIfOtherType = {}; }, /must contain legacy topic mappings/],
    [(s) => { s.collisions.moveIfOtherType.perf = "type/ux"; }, /Invalid collision topic mapping/],
    [(s) => { s.collisions.moveIfOtherType["ci:full"] = "area/ci"; }, /Invalid collision topic mapping/],
    [(s) => { s.prAgentAutoLabels.push("unregistered"); }, /unique legacy labels with deletion rules/],
    [(s) => { s.prAgentAutoLabels.push(s.prAgentAutoLabels[0].toLowerCase()); }, /unique legacy labels with deletion rules/],
  ]) {
    const invalid = structuredClone(standard);
    edit(invalid);
    assert.match(validateStandard(invalid).join("\n"), pattern);
    assert.throws(() => main(["check-standard"], { standard: invalid, log: () => {} }), pattern);
  }
});

if (!process.exitCode) console.log(`All ${passed} label tests passed`);
