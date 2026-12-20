import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const profiles = ["core", "plugin", "website", "tool"];
const exclusivePrefixes = ["type/", "prio/", "status/"];
const groupPrefixes = [...exclusivePrefixes, "source/", "flag/", "area/", "platform/", "ci/", "format/"];
const contributionLabels = ["good first issue", "help wanted"];
const key = (name) => name.toLowerCase();
const byName = (labels) => new Map(labels.map((label) => [key(label.name), label]));
const standardLabels = (standard) => standard.groups.flatMap((group) => group.labels);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const nonblank = (value) => typeof value === "string" && value.trim().length > 0;
const validName = (name) => nonblank(name) && name === name.trim() && name.length <= 50 && !/[\r\n\t]/.test(name);
const hasPrefix = (name, prefix) => key(name).startsWith(prefix) && name.length > prefix.length;
const isLocal = (name, prefixes) => prefixes.some((prefix) => hasPrefix(name, prefix));
const readJson = (file) => JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function validateLabel(label, at, errors) {
  if (!validName(label?.name)) errors.push(`${at}: name must be 1–50 characters without surrounding whitespace`);
  if (typeof label?.color !== "string" || !/^[0-9a-f]{6}$/.test(label.color)) {
    errors.push(`${at}: color must be six lowercase hex digits`);
  }
  if (typeof label?.description !== "string" || label.description.length > 100) {
    errors.push(`${at}: description must be a string of at most 100 characters`);
  }
}

function validateRenames(renames, names, isDestination, errors, standardLegacy = new Map()) {
  const legacy = new Map();
  if (!Array.isArray(renames)) {
    errors.push("renames must be an array");
    return legacy;
  }
  for (const rule of renames) {
    if (!Array.isArray(rule?.from) || !rule.from.length) {
      errors.push("Rename from must be a nonempty array");
      continue;
    }
    const { from, to, note, milestone } = rule;
    if (to !== null && !isDestination(to)) errors.push(`Unknown rename destination: ${to}`);
    if (!nonblank(note)) errors.push(`Missing rename note: ${from.join(", ")}`);
    if (milestone !== undefined && (!nonblank(milestone) || milestone !== milestone.trim() || to === null)) {
      errors.push(`Invalid rename milestone: ${milestone}`);
    }
    for (const name of from) {
      if (!validName(name) || names.has(key(name)) || legacy.has(key(name))) {
        errors.push(`Invalid or duplicate legacy label: ${name}`);
      } else if (standardLegacy.has(key(name))) {
        errors.push(`Legacy label appears in both standard and repository renames: ${name}`);
      } else {
        legacy.set(key(name), to);
      }
    }
  }
  for (const to of [...standardLegacy.values(), ...legacy.values()]) {
    if (typeof to === "string" && (legacy.has(key(to)) || standardLegacy.has(key(to)))) {
      errors.push(`Chained rename destination: ${to}`);
    }
  }
  return legacy;
}

export function validateStandard(standard) {
  if (!Array.isArray(standard?.groups)) return ["groups must be an array"];
  const errors = [];
  const names = new Map();
  const prefixes = new Set();
  const colors = new Map();
  for (const group of standard.groups) {
    const prefix = group?.prefix;
    if (!groupPrefixes.includes(prefix) || prefixes.has(prefix)) errors.push(`Invalid or duplicate group: ${prefix}`);
    prefixes.add(prefix);
    if (group?.exclusive !== exclusivePrefixes.includes(prefix)) errors.push(`Invalid exclusivity: ${prefix}`);
    if (!Array.isArray(group?.labels) || !group.labels.length) {
      errors.push(`Group ${prefix} must contain labels`);
      continue;
    }
    for (const label of group.labels) {
      const at = `Group ${prefix}, label ${label?.name}`;
      validateLabel(label, at, errors);
      if (validName(label?.name)) {
        if (names.has(key(label.name))) errors.push(`Duplicate standard label: ${label.name}`);
        names.set(key(label.name), label.name);
        const matchesGroup = typeof prefix === "string" && label.name.startsWith(prefix) && label.name.length > prefix.length;
        if (!matchesGroup && !(prefix === "flag/" && contributionLabels.includes(label.name))) {
          errors.push(`${at}: label belongs outside this group`);
        }
      }
      const [, zh, en] = /^(.+?) · (.+)$/.exec(label?.description ?? "") ?? [];
      if (!nonblank(zh) || !nonblank(en)) errors.push(`${at}: expected a bilingual description`);
      if (colors.has(label?.color) && colors.get(label.color) !== prefix) {
        errors.push(`${at}: color already used by ${colors.get(label.color)}`);
      }
      colors.set(label?.color, prefix);
    }
  }
  for (const prefix of groupPrefixes) {
    if (!prefixes.has(prefix)) errors.push(`Missing group: ${prefix}`);
  }

  const known = (name) => typeof name === "string" && names.get(key(name)) === name;
  function references(list, at) {
    const seen = new Set();
    if (!Array.isArray(list)) {
      errors.push(`${at} must be an array`);
      return seen;
    }
    for (const name of list) {
      if (!known(name)) errors.push(`${at}: unknown standard label ${name}`);
      if (seen.has(name)) errors.push(`${at}: duplicate label ${name}`);
      seen.add(name);
    }
    return seen;
  }
  if (!isObject(standard.profiles) || Object.keys(standard.profiles).some((name) => !profiles.includes(name))) {
    errors.push("Expected profiles core, plugin, website and tool");
  }
  const core = references(standard.profiles?.core, "profiles.core");
  const covered = new Set(core);
  for (const profile of profiles.slice(1)) {
    for (const name of references(standard.profiles?.[profile], `profiles.${profile}`)) {
      if (core.has(name)) errors.push(`profiles.${profile}: already part of core: ${name}`);
      covered.add(name);
    }
  }
  for (const name of references(standard.optional, "optional")) {
    if (core.has(name)) errors.push(`optional: already part of core: ${name}`);
    covered.add(name);
  }
  const localPrefixes = standard.localPrefixes;
  if (!Array.isArray(localPrefixes) || localPrefixes.length !== 1 || localPrefixes[0] !== "area/") {
    errors.push("localPrefixes must contain area/ only");
  }
  const local = (name) => typeof name === "string" && name.startsWith("area/") && name.length > 5 && name === key(name);
  for (const name of names.values()) {
    if (!covered.has(name)) errors.push(`Label missing from profiles and optional: ${name}`);
    if (exclusivePrefixes.some((prefix) => hasPrefix(name, prefix)) && !core.has(name)) {
      errors.push(`Exclusive group label missing from core: ${name}`);
    }
  }

  const legacy = validateRenames(standard.renames, names,
    (to) => known(to) || (validName(to) && local(to) && !names.has(key(to))), errors);
  const collisions = standard.collisions;
  if (collisions?.otherwise !== "manual") errors.push("Unresolved collisions must require manual decisions");
  if (!Array.isArray(collisions?.dropIfOther) || !collisions.dropIfOther.length ||
      new Set(collisions.dropIfOther).size !== collisions.dropIfOther.length ||
      collisions.dropIfOther.some((name) => !known(name) || !name.startsWith("status/"))) {
    errors.push("Invalid collisions.dropIfOther status labels");
  }
  if (!isObject(collisions?.moveIfOtherType) || !Object.keys(collisions.moveIfOtherType).length) {
    errors.push("collisions.moveIfOtherType must contain legacy topic mappings");
  } else {
    for (const [from, to] of Object.entries(collisions.moveIfOtherType)) {
      const target = legacy.get(key(from));
      if (!validName(from) || typeof target !== "string" || !target.startsWith("type/") ||
          !validName(to) || !local(to) || (names.has(key(to)) && !known(to))) {
        errors.push(`Invalid collision topic mapping: ${from} → ${to}`);
      }
    }
  }
  const auto = standard.prAgentAutoLabels;
  if (!Array.isArray(auto) || !auto.length || auto.some((name) => !validName(name) || legacy.get(key(name)) !== null) ||
      new Set(auto.map((name) => key(String(name)))).size !== auto.length) {
    errors.push("prAgentAutoLabels must be unique legacy labels with deletion rules");
  }
  return errors;
}

export function validateLabels(manifest, standard) {
  if (!Array.isArray(manifest?.labels) || !manifest.labels.length) return ["Expected a nonempty labels array"];
  const canonical = byName(standardLabels(standard));
  const registered = new Map(canonical);
  const errors = [];
  const seen = new Set();
  for (const [index, label] of manifest.labels.entries()) {
    const at = `labels[${index}]`;
    validateLabel(label, at, errors);
    if (!validName(label?.name)) continue;
    const name = key(label.name);
    if (seen.has(name)) errors.push(`Duplicate label: ${label.name}`);
    seen.add(name);
    const expected = canonical.get(name);
    if (expected) {
      for (const field of ["name", "color", "description"]) {
        if (label[field] !== expected[field]) errors.push(`${label.name}: standard ${field} must match exactly`);
      }
    } else if (!isLocal(label.name, standard.localPrefixes) || label.name !== name) {
      errors.push(`${label.name}: repository label must use an allowed local prefix and lowercase name`);
    } else {
      registered.set(name, label);
    }
  }
  if (manifest.renames !== undefined) {
    const standardLegacy = new Map(standard.renames.flatMap(({ from, to }) => from.map((name) => [key(name), to])));
    validateRenames(manifest.renames, registered,
      (to) => validName(to) && registered.get(key(to))?.name === to, errors, standardLegacy);
  }
  return errors;
}

function requireValid(errors) {
  if (errors.length) throw new Error(errors.join("\n"));
}

export function runGh(args, body, execute = spawnSync) {
  if (!process.env.GH_TOKEN && !process.env.GITHUB_TOKEN) {
    throw new Error("Set GH_TOKEN or GITHUB_TOKEN in the calling environment");
  }
  const result = execute("gh", args, {
    encoding: "utf8",
    input: body === undefined ? undefined : JSON.stringify(body),
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`gh exited with ${result.status ?? result.signal}: ${result.stderr.trim()}`);
  return result.stdout;
}

function api(repo, gh) {
  const path = (endpoint) => `repos/${repo}/${endpoint}`;
  function read(endpoint, query, paginate = false) {
    const args = ["api", "--method", "GET"];
    if (paginate) args.push("--paginate");
    args.push(path(endpoint), "--jq", query);
    return gh(args).split(/\r?\n/).filter((line) => line.trim()).map((line) => JSON.parse(line));
  }
  return {
    list(endpoint, query) {
      const separator = endpoint.includes("?") ? "&" : "?";
      return read(`${endpoint}${separator}per_page=100`, query, true);
    },
    get(endpoint, query) {
      const rows = read(endpoint, query);
      if (rows.length !== 1) throw new Error(`Expected one result from ${endpoint}`);
      return rows[0];
    },
    write(method, endpoint, body) {
      const args = ["api", "--method", method, path(endpoint)];
      if (body !== undefined) args.push("--input", "-");
      const output = gh(args, body);
      return output.trim() ? JSON.parse(output) : undefined;
    },
  };
}

// The issues endpoint includes PRs and returns the fields needed for both kinds.
const itemProjection = '{number, state, pull_request: has("pull_request"), labels: [.labels[].name], milestone: .milestone.number} | @json';
function listItems(client, state, label) {
  const query = label ? `&labels=${encodeURIComponent(label)}` : "";
  return client.list(`issues?state=${state}${query}`, `.[] | ${itemProjection}`);
}

const itemName = (item) => `${item.pull_request ? "PR" : "Issue"} #${item.number}`;
const labelPath = (name) => `labels/${encodeURIComponent(name)}`;
const itemPath = (item) => `issues/${item.number}`;
const labelProjection = "{id, name, color, description} | @json";
const listLabels = (client) => client.list("labels", `.[] | ${labelProjection}`);
const listMilestones = (client) => client.list("milestones?state=all", ".[] | {id, number, title, state} | @json");
const sortedItem = (item) => ({ ...item, labels: [...item.labels].sort() });

function readSnapshot(client) {
  return {
    labels: listLabels(client).sort((a, b) => a.name.localeCompare(b.name)),
    items: listItems(client, "all").map(sortedItem).sort((a, b) => a.number - b.number),
    milestones: listMilestones(client).sort((a, b) => a.number - b.number),
  };
}

function differences(before, after, id, describe) {
  const oldRows = new Map(before.map((row) => [id(row), row]));
  const newRows = new Map(after.map((row) => [id(row), row]));
  const changes = [];
  for (const key of new Set([...oldRows.keys(), ...newRows.keys()])) {
    const old = oldRows.get(key);
    const current = newRows.get(key);
    if (!isDeepStrictEqual(old, current)) {
      changes.push(`${describe(old ?? current)}: ${JSON.stringify(old) ?? "(absent)"} → ${JSON.stringify(current) ?? "(absent)"}`);
    }
  }
  return changes;
}

function planCollisions(standard, items, migrations, desired, deleted) {
  const existing = [];
  const automatic = [];
  const manual = [];
  const registered = byName(standardLabels(standard));
  const exclusive = standard.groups.filter((group) => group.exclusive);
  const dropIfOther = new Set(standard.collisions.dropIfOther.map(key));
  const moveIfOtherType = new Map(Object.entries(standard.collisions.moveIfOtherType).map(([from, to]) => [key(from), to]));
  for (const item of items) {
    const projected = item.labels.filter((name) => !deleted.has(key(name)))
      .map((from) => ({ from, to: migrations.get(key(from))?.to ?? from }));
    for (const { prefix } of exclusive) {
      const group = projected.filter(({ to }) => hasPrefix(to, prefix));
      const names = new Map(group.map(({ to }) => [key(to), to]));
      // Labels already in this group that migration keeps in it. Deleted or moved-out labels no longer conflict.
      const staying = group.filter(({ from }) => hasPrefix(from, prefix));
      const conflicts = (labels) => new Set(labels.map(({ to }) => key(to))).size > 1;
      const introduced = (labels) => conflicts(labels) && labels.some(({ from }) => !hasPrefix(from, prefix));
      if (conflicts(staying)) existing.push({ item, prefix, current: staying.map(({ from }) => from) });
      if (!introduced(group)) continue;

      const primaryTypes = group.filter(({ from, to }) => registered.has(key(to)) && !moveIfOtherType.has(key(from)));
      const unknown = prefix === "type/" ? [...names.values()].filter((name) => !registered.has(key(name))) : [];
      const actions = [];
      const remaining = [];
      for (const { from, to } of group) {
        if (dropIfOther.has(key(to)) && !(conflicts(staying) && hasPrefix(from, prefix)) &&
            group.some((label) => !dropIfOther.has(key(label.to)))) {
          actions.push({ from });
        } else if (prefix === "type/" && !unknown.length && moveIfOtherType.has(key(from)) &&
            primaryTypes.some((label) => key(label.to) !== key(to))) {
          const area = moveIfOtherType.get(key(from));
          actions.push({ from, to: desired.get(key(area))?.name ?? area });
        } else {
          remaining.push({ from, to });
        }
      }
      const collision = { item, prefix, proposed: [...names.values()], actions,
        remaining: [...new Map(remaining.map(({ to }) => [key(to), to])).values()] };
      if (introduced(remaining)) manual.push({ ...collision, unknown });
      else automatic.push(collision);
    }
  }
  return { existing, automatic, manual };
}

function buildPlan(snapshot, standard, labels, renames, prune) {
  const desired = byName(labels);
  const live = byName(snapshot.labels);
  const plan = {
    create: [], update: [], rename: [], merge: [], extra: [], delete: [], blocked: [], milestones: [],
  };
  const migrations = new Map();
  const reserved = new Set(live.keys());
  const prAgent = new Set(standard.prAgentAutoLabels.map(key));
  for (const { from, to, milestone } of renames) {
    for (const name of from) {
      const old = live.get(key(name));
      if (!old) continue;
      if (to === null) {
        plan.delete.push({ name: old.name, kind: prAgent.has(key(name)) ? "pr-agent" : "retired", items: [] });
        continue;
      }
      const targetKey = key(to);
      const target = desired.get(targetKey);
      if (!target) {
        plan.blocked.push(`Declare ${to} in the label file before migrating ${old.name}`);
        continue;
      }
      const migration = { from: old.name, before: old, to: target.name, label: target, milestone, items: [] };
      plan[reserved.has(targetKey) ? "merge" : "rename"].push(migration);
      migrations.set(key(name), migration);
      reserved.add(targetKey);
    }
  }
  for (const label of labels) {
    const existing = live.get(key(label.name));
    if (!reserved.has(key(label.name))) plan.create.push(label);
    if (existing && (existing.name !== label.name || existing.color.toLowerCase() !== label.color ||
        (existing.description ?? "") !== label.description)) {
      plan.update.push({ from: existing, to: label });
    }
  }
  const handled = new Set(renames.flatMap(({ from }) => from.map(key)));
  for (const [name, label] of live) {
    if (desired.has(name) || handled.has(name)) continue;
    if (prune) plan.delete.push({ name: label.name, kind: "extra", items: [] });
    else plan.extra.push(label);
  }

  const items = snapshot.items;
  const deletions = byName(plan.delete);
  for (const item of items) {
    for (const name of item.labels) {
      migrations.get(key(name))?.items.push(item);
      deletions.get(key(name))?.items.push(item);
    }
  }
  Object.assign(plan, planCollisions(standard, items, migrations, desired, deletions));
  for (const { actions } of plan.automatic) {
    for (const { to } of actions) {
      if (to && !desired.has(key(to))) plan.blocked.push(`Declare collision destination ${to} in the label file`);
    }
  }

  const batches = new Map();
  const assigned = new Map();
  for (const { milestone, items: affected } of migrations.values()) {
    if (!milestone) continue;
    if (!batches.has(milestone)) batches.set(milestone, new Map());
    for (const item of affected) {
      const other = assigned.get(item.number);
      if (other && other !== milestone) plan.blocked.push(`${itemName(item)} has two migration milestones: ${other}, ${milestone}`);
      assigned.set(item.number, milestone);
      batches.get(milestone).set(item.number, item);
    }
  }
  if (batches.size) {
    const existing = new Map();
    for (const milestone of snapshot.milestones) {
      if (batches.has(milestone.title) && existing.has(milestone.title)) {
        plan.blocked.push(`Multiple milestones named ${milestone.title}`);
      }
      existing.set(milestone.title, milestone.number);
    }
    for (const [title, affected] of batches) {
      const number = existing.get(title);
      plan.milestones.push({ title, number, items: [...affected.values()].filter((item) => item.milestone !== number || !number) });
    }
  }
  plan.blocked = [...new Set(plan.blocked)];
  return plan;
}

function printPlan(plan, log) {
  function usage(items) {
    const prs = items.filter((item) => item.pull_request).length;
    return `(${items.length - prs} issue(s), ${prs} PR(s))`;
  }
  for (const label of plan.create) log(`Create ${label.name} #${label.color} — ${label.description}`);
  for (const { from, to } of plan.update) {
    log(`Update ${from.name} → ${to.name}: #${from.color} → #${to.color}; ${from.description ?? ""} → ${to.description}`);
  }
  for (const { from, before, label } of plan.rename) {
    log(`Rename ${from} → ${label.name}: #${before.color} → #${label.color}; ${JSON.stringify(before.description)} → ${JSON.stringify(label.description)}`);
  }
  for (const { from, to, items } of plan.merge) {
    log(`Merge ${from} → ${to} ${usage(items)}`);
  }
  for (const label of plan.extra) log(`Extra ${label.name} (keep unless --prune)`);
  for (const { kind, name, items } of plan.delete) {
    log(`Delete ${kind} label ${name} ${usage(items)}`);
  }
  for (const { title, number, items } of plan.milestones) {
    log(`${number ? "Reuse" : "Create"} milestone ${title}`);
    for (const item of items) {
      log(`  Assign ${itemName(item)} to ${title}${item.milestone ? ` (replaces milestone #${item.milestone})` : ""}`);
    }
  }
  for (const { item, prefix, proposed, actions, remaining } of plan.automatic) {
    const fixes = actions.map(({ from, to }) => to ? `move ${from} → ${to}` : `drop ${from}`);
    log(`Automatic collision — ${itemName(item)} ${prefix} [${proposed.join(", ")}]: ${fixes.join(", ")}; keep ${remaining.join(", ")}`);
  }
  for (const { item, prefix, proposed, actions, remaining, unknown } of plan.manual) {
    const suggested = actions.map(({ from, to }) => to ? `move ${from} → ${to}` : `drop ${from}`);
    const context = suggested.length ? ` (available resolution: ${suggested.join(", ")})` : "";
    log(`Manual collision — ${itemName(item)} ${prefix} [${proposed.join(", ")}]: maintainer decision for ${remaining.join(", ")}${context}`);
    if (unknown.length) log(`  Unregistered type: ${unknown.join(", ")}. Choose a registered primary type.`);
  }
  for (const reason of plan.blocked) log(`Blocked: ${reason}`);
  if (plan.existing.length) log("Existing conflicts (non-blocking, resolve manually):");
  for (const { item, prefix, current } of plan.existing) log(`  ${itemName(item)} ${prefix} [${current.join(", ")}]`);
}

function plannedSteps(plan) {
  const steps = [];
  for (const { title, number, items } of plan.milestones) {
    if (number === undefined) steps.push({ kind: "create-milestone", title });
    for (const item of items) steps.push({ kind: "assign-milestone", item: item.number, title, milestone: number ?? null });
  }
  for (const label of plan.create) steps.push({ kind: "create-label", label });
  for (const { from, to } of plan.update) steps.push({ kind: "patch-label", before: from, label: to });
  for (const { name } of plan.delete) steps.push({ kind: "delete-label", name });

  const add = (item, name) => steps.push({ kind: "add-label", item: item.number, name });
  const remove = (item, name) => steps.push({ kind: "remove-label", item: item.number, name });
  const removed = new Map();
  // Collision destinations are area labels. Keep exclusive-group renames after source removals.
  const destinations = new Set(plan.automatic.flatMap(({ actions }) => actions.map(({ to }) => to)));
  const rename = ({ before, label }) => steps.push({ kind: "patch-label", before, label });
  for (const entry of plan.rename) if (destinations.has(entry.to)) rename(entry);
  for (const { item, actions } of plan.automatic) {
    const labels = removed.get(item.number) ?? new Set();
    for (const { from, to } of actions) {
      if (to) add(item, to);
      remove(item, from);
      labels.add(key(from));
    }
    removed.set(item.number, labels);
  }
  for (const entry of plan.rename) if (!destinations.has(entry.to)) rename(entry);
  for (const { from, to, items } of plan.merge) {
    for (const item of items) {
      if (removed.get(item.number)?.has(key(from))) continue;
      add(item, to);
      remove(item, from);
    }
    steps.push({ kind: "delete-label", name: from });
  }
  return steps;
}

const validRepo = (repo) => typeof repo === "string" &&
  /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/.test(repo) && !/\/\.{1,2}$/.test(repo);
const positiveNumber = (value) => Number.isSafeInteger(value) && value > 0;
const validMilestoneNumber = (value) => value === null || positiveNumber(value);
const validState = (value) => value === "open" || value === "closed";
const validLiveLabel = (label) => positiveNumber(label?.id) && nonblank(label.name) && typeof label.color === "string" &&
  (label.description === null || typeof label.description === "string");

function validatePlan(plan) {
  const snapshot = plan?.snapshot;
  if (plan?.version !== 1 || !validRepo(plan.repo) || typeof plan.blocked !== "boolean" || !Array.isArray(plan.steps) ||
      !Array.isArray(snapshot?.labels) || !snapshot.labels.every(validLiveLabel) ||
      !Array.isArray(snapshot.items) || !snapshot.items.every((item) => positiveNumber(item?.number) &&
        validState(item.state) && typeof item.pull_request === "boolean" && validMilestoneNumber(item.milestone) &&
        Array.isArray(item.labels) && item.labels.every(nonblank)) ||
      !Array.isArray(snapshot.milestones) || !snapshot.milestones.every((milestone) => positiveNumber(milestone?.number) &&
        nonblank(milestone.title) && validState(milestone.state))) {
    throw new Error("Invalid label plan; run plan --out again");
  }
  const itemNumbers = new Set(snapshot.items.map(({ number }) => number));
  for (const step of plan.steps) {
    const errors = [];
    switch (step?.kind) {
      case "patch-label":
      case "create-label":
        validateLabel(step.label, "plan step", errors);
        if (!errors.length && (step.kind === "create-label" || validLiveLabel(step.before))) continue;
        break;
      case "assign-milestone":
        if (itemNumbers.has(step.item) && nonblank(step.title) && validMilestoneNumber(step.milestone)) continue;
        break;
      case "create-milestone":
        if (nonblank(step.title)) continue;
        break;
      case "add-label":
      case "remove-label":
        if (itemNumbers.has(step.item) && nonblank(step.name)) continue;
        break;
      case "delete-label":
        if (nonblank(step.name)) continue;
        break;
    }
    throw new Error(`Invalid label plan step: ${JSON.stringify(step)}`);
  }
}

function requireUnchanged(changes) {
  if (changes.length) throw new Error(`Snapshot changed; run and review a fresh plan:\n${changes.join("\n")}`);
}

function applyPlan(client, plan, log) {
  if (plan.blocked) throw new Error("Resolve manual collisions and blockers before applying; no changes made");
  const live = readSnapshot(client);
  const number = (row) => row.number;
  requireUnchanged([
    ...differences(plan.snapshot.labels, live.labels, ({ name }) => key(name), ({ name }) => `Label ${name}`),
    ...differences(plan.snapshot.items, live.items, number, itemName),
    ...differences(plan.snapshot.milestones, live.milestones, number, ({ number }) => `Milestone #${number}`),
  ]);

  const expectedLabels = byName(live.labels);
  function verifyLabel(name) {
    const expected = expectedLabels.get(key(name));
    const current = client.get(labelPath(name), labelProjection);
    requireUnchanged(differences(expected ? [expected] : [], [current], (row) => key(row.name), (row) => `Label ${row.name}`));
    return expected;
  }
  const expectedItems = new Map(live.items.map((item) => [item.number, item]));
  const createdMilestones = new Map();
  const usesLabel = (item, name) => item.labels.some((label) => key(label) === key(name));
  function verifyItem(item) {
    const current = sortedItem(client.get(itemPath(item), itemProjection));
    requireUnchanged(differences([item], [current], number, itemName));
  }
  function verifyLabelUsers(name) {
    const expected = [...expectedItems.values()].filter((item) => usesLabel(item, name));
    // The API interprets commas as separators in the labels filter.
    const current = listItems(client, "all", name.includes(",") ? undefined : name)
      .filter((item) => usesLabel(item, name)).map(sortedItem);
    requireUnchanged(differences(expected, current, number, itemName));
    return expected;
  }

  let completed = 0;
  for (const { kind, item: itemNumber, name, before, label, title, milestone } of plan.steps) {
    const item = expectedItems.get(itemNumber);
    let message = kind;
    try {
      switch (kind) {
        case "create-milestone": {
          message = `create milestone ${title}`;
          requireUnchanged(differences([], listMilestones(client).filter((entry) => entry.title === title),
            (row) => row.number, (row) => `Milestone #${row.number}`));
          const result = client.write("POST", "milestones", { title });
          if (!positiveNumber(result?.number)) throw new Error("Missing milestone number in response");
          createdMilestones.set(title, result.number);
          break;
        }
        case "assign-milestone": {
          message = `assign ${itemName(item)} to ${title}`;
          const target = milestone ?? createdMilestones.get(title);
          if (!positiveNumber(target)) throw new Error(`No planned milestone number for ${title}`);
          verifyItem(item);
          client.write("PATCH", itemPath(item), { milestone: target });
          item.milestone = target;
          break;
        }
        case "create-label": {
          message = `create ${label.name}`;
          const created = client.write("POST", "labels", { name: label.name, color: label.color, description: label.description });
          expectedLabels.set(key(label.name), { ...label, id: created.id });
          break;
        }
        case "patch-label": {
          message = `patch ${before.name} → ${label.name}`;
          const users = before.name === label.name ? [] : verifyLabelUsers(before.name);
          const expected = verifyLabel(before.name);
          client.write("PATCH", labelPath(before.name), { new_name: label.name, color: label.color, description: label.description });
          expectedLabels.delete(key(before.name));
          expectedLabels.set(key(label.name), { ...label, id: expected.id });
          for (const user of users) {
            user.labels = user.labels.map((old) => key(old) === key(before.name) ? label.name : old).sort();
          }
          break;
        }
        case "add-label":
          message = `add ${name} to ${itemName(item)}`;
          verifyItem(item);
          client.write("POST", `${itemPath(item)}/labels`, { labels: [name] });
          if (!usesLabel(item, name)) item.labels = [...item.labels, name].sort();
          break;
        case "remove-label":
          message = `remove ${name} from ${itemName(item)}`;
          verifyItem(item);
          client.write("DELETE", `${itemPath(item)}/${labelPath(name)}`);
          item.labels = item.labels.filter((old) => key(old) !== key(name));
          break;
        case "delete-label":
          message = `delete ${name}`;
          const users = verifyLabelUsers(name);
          verifyLabel(name);
          client.write("DELETE", labelPath(name));
          expectedLabels.delete(key(name));
          for (const user of users) user.labels = user.labels.filter((old) => key(old) !== key(name));
          break;
      }
    } catch (error) {
      throw new Error(`Stopped after ${completed} completed step(s) at ${message}: ${error.message}`);
    }
    completed++;
    log(`Done: ${message}`);
  }
  log(`Apply complete: ${completed} step(s)`);
}

function itemProblems(item, standard, registered) {
  const labels = item.labels.map(key);
  const problems = [];
  const priorityOptional = ["type/question", "status/needs-info", "status/needs-decision"].some((label) => labels.includes(label)) ||
    (!item.pull_request && labels.includes("status/needs-triage"));
  for (const { prefix, exclusive } of standard.groups) {
    if (!exclusive) continue;
    const matching = labels.filter((name) => hasPrefix(name, prefix));
    if (matching.length > 1) problems.push(`multiple ${prefix} labels (${matching.join(", ")})`);
    if (!matching.some((name) => registered.has(name)) && (prefix === "type/" || (prefix === "prio/" && !priorityOptional))) {
      problems.push(`missing ${prefix}`);
    }
  }
  return problems;
}

const commandOptions = {
  "check-standard": [],
  check: ["--labels"],
  emit: ["--profile", "--extra"],
  plan: ["--repo", "--labels", "--prune", "--out"],
  apply: ["--plan", "--sha256"],
  "check-items": ["--repo", "--labels"],
};

export function main(argv, { gh = runGh, log = console.log,
  standard, load = readJson, read = readFileSync, save = writeFileSync } = {}) {
  const [command, ...args] = argv;
  if (!Object.hasOwn(commandOptions, command)) throw new Error(`Expected command: ${Object.keys(commandOptions).join(", ")}`);
  const options = new Map();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (!commandOptions[command].includes(flag) || options.has(flag)) throw new Error(`Unexpected option: ${flag}`);
    const value = flag === "--prune" ? true : args[++i];
    if (!value || (typeof value === "string" && value.startsWith("--"))) throw new Error(`Missing value for ${flag}`);
    options.set(flag, value);
  }

  if (command === "apply") {
    const file = options.get("--plan");
    if (!file) throw new Error("--plan is required");
    const approved = options.get("--sha256");
    if (!/^[0-9a-f]{64}$/i.test(approved)) throw new Error("--sha256 requires 64 hexadecimal digits");
    const bytes = read(file);
    if (sha256(bytes) !== approved.toLowerCase()) throw new Error("Plan SHA-256 differs from the approved checksum");
    const plan = JSON.parse(bytes.toString("utf8"));
    validatePlan(plan);
    applyPlan(api(plan.repo, gh), plan, log);
    return 0;
  }

  standard ??= readJson(new URL("./standard.json", import.meta.url));
  requireValid(validateStandard(standard));
  if (command === "check-standard") {
    log(`Standard valid: ${standardLabels(standard).length} labels in ${standard.groups.length} groups`);
    return 0;
  }
  if (command === "emit") {
    const profile = options.get("--profile");
    if (!profiles.includes(profile)) throw new Error(`--profile must be one of: ${profiles.join(", ")}`);
    const extraFile = options.get("--extra");
    const extra = extraFile ? load(extraFile) : { labels: [] };
    if (!Array.isArray(extra?.labels)) throw new Error("--extra must contain a labels array");
    const selected = new Set([...standard.profiles.core, ...standard.profiles[profile]]);
    const manifest = { labels: [...standardLabels(standard).filter(({ name }) => selected.has(name)), ...extra.labels] };
    if (extra.renames !== undefined) manifest.renames = extra.renames;
    requireValid(validateLabels(manifest, standard));
    log(JSON.stringify(manifest, null, 2));
    return 0;
  }
  const file = options.get("--labels");
  if (!file && command !== "check-items") throw new Error("--labels is required");
  const manifest = file ? load(file) : undefined;
  if (options.has("--prune") && Array.isArray(manifest?.labels)) {
    const desired = new Set(manifest.labels.map((label) => label?.name));
    const missing = standard.profiles.core.filter((name) => !desired.has(name));
    if (missing.length) throw new Error(`--prune requires all core labels. Missing: ${missing.join(", ")}`);
  }
  if (command !== "check-items") requireValid(validateLabels(manifest, standard));
  if (command === "check") {
    log(`Label file valid: ${manifest.labels.length} labels`);
    return 0;
  }
  const repo = options.get("--repo");
  if (!validRepo(repo)) throw new Error("--repo must be OWNER/REPO");
  const client = api(repo, gh);
  if (command === "check-items") {
    // This command checks current label usage and ignores migration rules.
    if (file && (!Array.isArray(manifest?.labels) || !manifest.labels.every((label) => validName(label?.name)))) {
      throw new Error("--labels must contain a labels array with valid names");
    }
    const registered = new Set([...standardLabels(standard), ...(manifest?.labels ?? [])].map(({ name }) => key(name)));
    let count = 0;
    for (const item of listItems(client, "open")) {
      const problems = itemProblems(item, standard, registered);
      if (!problems.length) continue;
      count++;
      log(`${itemName(item)}: ${problems.join("; ")}`);
    }
    log(`${count} open issue(s) or PR(s) need label changes`);
    return count ? 1 : 0;
  }
  const renames = [
    ...standard.renames.map((rule) => ({ ...rule, source: "standard" })),
    ...(manifest.renames ?? []).map((rule) => ({ ...rule, source: "repository" })),
  ];
  const snapshot = readSnapshot(client);
  const plan = buildPlan(snapshot, standard, manifest.labels, renames, options.has("--prune"));
  log(`Label plan for ${repo}`);
  printPlan(plan, log);
  const out = options.get("--out");
  if (out) {
    const saved = {
      version: 1, repo, renames, snapshot,
      blocked: Boolean(plan.blocked.length || plan.manual.length),
      steps: plannedSteps(plan),
    };
    const bytes = Buffer.from(`${JSON.stringify(saved, null, 2)}\n`);
    save(out, bytes);
    log(`Saved plan to ${out}`);
    log(`SHA-256: ${sha256(bytes)}`);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`sync-labels: ${error.message}`);
    process.exitCode = 1;
  }
}
