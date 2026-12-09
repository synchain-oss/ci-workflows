#!/usr/bin/env node
// Read-only checklist for turning a private repository public (SKILL.md next to this file).
//
//   node check-public.mjs <owner/repo> [--account <gh account>] [--clone <local clone>] [--scan-history]
//
//   --account       gh account that queries GitHub. Default: the owner; when gh has no account of
//                   that name (an organization, say) and --account is not given, gh's active account.
//   --clone         read the workflow files from this local clone (its working tree) instead of
//                   the default branch on GitHub, warn when that tree differs from GitHub, and list
//                   sensitive file names in its history.
//   --scan-history  mirror-clone the repository into a temporary directory, fetch the commits that
//                   force pushes and branch deletions left in no ref (GitHub still serves them by
//                   SHA), run gitleaks on all of it (with --redact), list sensitive file names, then
//                   delete the directory.
//
// The pull_request_target rules also run on every other branch, read through the API: a fork PR
// may pick any branch as its base, and pull_request_target runs the base branch's file.
//
// One PASS / INFO / WARN / FAIL line per item, then a summary. Exit codes:
//   0  no FAIL
//   1  at least one FAIL. A key item that could not be checked is a FAIL too: no usable gh
//      account, repository unreadable, runner registrations unreadable, organization runner
//      groups unreadable, and with --scan-history a history scan that did not run to the end.
//   2  bad usage
//
// The script changes nothing outside its temporary directory: every GitHub request is a GET
// (gh() refuses -X, -f, -F, --input), Docker is only asked for version / ps plus one throwaway
// gitleaks container (pinned image, no network, repository mounted read-only), and git writes
// only into the temporary mirror. It never prints a token: gh and git get it through the
// environment, and gitleaks findings are reported as counts, rule ids and locations only.
//
// Needs: Node 18+, gh logged in (gh auth token --user <account> must work); Docker for the
// container check and --scan-history; git for --clone and the history checks.

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const CONFIG = process.env.SYNCHAIN_RUNNER_CONFIG || join(homedir(), '.synchain-runner', 'runners.json');
const CENTRAL = /Synchain-oss\/ci-workflows\/\.github\/workflows\//i;
// Pinned like every third-party reference in this repository (README "Pinning").
const GITLEAKS = 'zricethezav/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f';
const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
// gh api arguments that turn a request into a write (or give it a body). gh() refuses them.
const WRITE_ARG = /^(?:-X.*|--method(?:=.*)?|-[fF].*|--(?:raw-)?field(?:=.*)?|--input(?:=.*)?)$/;
// File names that usually hold credentials; *.example / *.sample / ... are templates.
const SENSITIVE = /(^|\/)(\.env(\.[^/]+)?|\.envrc|[^/]+\.(pem|key|p12|pfx|jks|keystore|ppk|kdbx|ovpn)|id_(rsa|dsa|ecdsa|ed25519)|[^/]*credentials[^/]*\.json|service[-_]?account[^/]*\.json|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.htpasswd)$/i;
const TEMPLATE = /\.(example|sample|template|dist|defaults?)$/i;
// Labels of GitHub's own images, larger runners included (ubuntu-latest, ubuntu-24.04-arm,
// windows-2025, macos-15-xlarge, ...).
const HOSTED_LABEL = /^(ubuntu|windows|macos)-[a-z0-9][a-z0-9._-]*$/i;
// Labels every self-hosted runner gets. A job that asks only for these can run on any of them.
const SELF_DEFAULT = ['self-hosted', 'linux', 'windows', 'macos', 'x64', 'arm', 'arm64'];
// Events whose name alone, anywhere in a file's code, counts as a trigger when the on: parser
// missed it. Not `issues`: `permissions: issues: write` names it in most files.
const EVENT_WORDS = ['pull_request_target', 'workflow_run', 'issue_comment'];

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 256 << 20, ...opts });
  return {
    code: r.status ?? (r.error ? 127 : 1),
    raw: r.stdout || '',
    out: (r.stdout || '').trim(),
    err: (r.stderr || '').trim() || (r.error ? String(r.error) : ''),
  };
}
function runAsync(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    const p = spawn(cmd, args, { ...opts, windowsHide: true });
    p.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
    p.stderr.setEncoding('utf8').on('data', (d) => { err += d; });
    p.on('error', (e) => resolve({ code: 127, raw: '', out: '', err: String(e) }));
    p.on('close', (code) => resolve({ code: code ?? 1, raw: out, out: out.trim(), err: err.trim() }));
  });
}
const firstLine = (s) => String(s || '').split('\n')[0].trim();
const lastLine = (s) => String(s || '').trim().split('\n').pop().trim();
const short = (s, n = 110) => (s.length > n ? `${s.slice(0, n - 3)}...` : s);
const lines = (s) => s.split('\n').map((x) => x.trim()).filter(Boolean);

function usage(code, msg) {
  if (msg) console.error(`check-public: ${msg}`);
  console.error('usage: node check-public.mjs <owner/repo> [--account <gh account>] [--clone <local clone>] [--scan-history]');
  process.exit(code);
}

function parseArgs(argv) {
  const o = { repo: null, account: null, clone: null, scan: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--account' || a === '--clone') {
      const v = argv[++i];
      if (!v || v.startsWith('-')) usage(2, `${a} needs a value`);
      o[a.slice(2)] = v;
    } else if (a === '--scan-history') o.scan = true;
    else if (a === '-h' || a === '--help') usage(0);
    else if (!a.startsWith('-') && !o.repo) o.repo = a;
    else usage(2, `unknown argument ${a}`);
  }
  if (!o.repo) usage(2);
  if (!REPO_RE.test(o.repo)) usage(2, `"${o.repo}" is not owner/repo`);
  return o;
}

// --- output -------------------------------------------------------------------------------
const counts = { FAIL: 0, WARN: 0, INFO: 0, PASS: 0 };
function report(level, item, msg, details = []) {
  counts[level]++;
  console.log(`${level.padEnd(4)}  [${item}] ${msg}`);
  for (const d of details.slice(0, 20)) console.log(`        ${d}`);
  if (details.length > 20) console.log(`        ... 另外 ${details.length - 20} 条`);
}
// Every check runs inside guard(): an unexpected error becomes a WARN (a FAIL for the key items),
// never a crash.
async function guard(item, fn, level = 'WARN') {
  try { await fn(); } catch (e) {
    report(level, item, `检查出错：${firstLine(e?.message || e)}${level === 'FAIL' ? '。查不了，不能确认' : ''}`);
  }
}

// --- GitHub (read-only) -------------------------------------------------------------------
let token = null;
let account = null;

// Returns a note for the report, or null when the requested account just worked.
function setupAuth(wanted, explicit) {
  const t = run('gh', ['auth', 'token', '--user', wanted]);
  if (t.code === 0 && t.out) { token = t.out; account = wanted; return null; }
  if (explicit) return { level: 'FAIL', msg: `gh 里没有账号 ${wanted}（先 gh auth login 登录它）` };
  const a = run('gh', ['auth', 'token']);
  if (a.code !== 0 || !a.out) return { level: 'FAIL', msg: `gh 里没有账号 ${wanted}，也没有登录的账号（gh auth login）` };
  token = a.out;
  const who = gh(['api', 'user', '--jq', '.login']);
  account = who.code === 0 && who.out ? who.out : 'gh 当前账号';
  return { level: 'INFO', msg: `gh 里没有账号 ${wanted}，改用当前账号 ${account}（要换就加 --account）` };
}

const ghEnv = () => ({ ...process.env, GH_TOKEN: token, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' });
function readOnly(args) {
  if (args[0] === 'api' && args.some((a) => WRITE_ARG.test(a))) {
    throw new Error(`refusing a non-GET request (gh ${args.slice(0, 3).join(' ')})`);
  }
}
function gh(args, opts = {}) {
  readOnly(args);
  if (!token) return { code: 1, raw: '', out: '', err: 'no gh token' };
  return run('gh', args, { ...opts, env: ghEnv() });
}

function apiArgs(path, { jq, paginate = false, raw = false } = {}) {
  const args = ['api'];
  if (paginate) args.push('--paginate');
  if (raw) args.push('-H', 'Accept: application/vnd.github.raw+json');
  args.push(path);
  if (jq) args.push('--jq', jq);
  return args;
}
function apiResult(r) {
  if (r.code === 0) return { ok: true, out: r.out, raw: r.raw };
  const m = /HTTP (\d{3})/.exec(r.err);
  return { ok: false, status: m ? Number(m[1]) : 0, err: firstLine(r.err) || `gh exit ${r.code}` };
}
const api = (path, o) => apiResult(gh(apiArgs(path, o)));
// The same GET for many paths, a few at a time. Results come back in the order of `paths`.
async function apiAll(paths, o, limit = 8) {
  const res = new Array(paths.length);
  let next = 0;
  async function worker() {
    while (next < paths.length) {
      const i = next++;
      const args = apiArgs(paths[i], o);
      readOnly(args);
      res[i] = apiResult(token ? await runAsync('gh', args, { env: ghEnv() }) : { code: 1, err: 'no gh token' });
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, paths.length) }, worker));
  return res;
}

// --- state shared by the checks -----------------------------------------------------------
const opts = parseArgs(process.argv.slice(2));
const owner = opts.repo.split('/')[0];
let repo = null;          // { id, full, private, ownerType, admin, branch } once the repository was read
const names = new Set([opts.repo.toLowerCase()]);   // input name and GitHub's current name

let config;
function readConfig() {
  if (config) return config;
  if (!existsSync(CONFIG)) return (config = { missing: true });
  try {
    return (config = { c: JSON.parse(readFileSync(CONFIG, 'utf8').replace(/^\uFEFF/, '')) });
  } catch (e) {
    return (config = { error: firstLine(e.message) });
  }
}
// The label local-runner registers its runners with (runners.json "label", default synchain-local).
const localLabels = () => new Set(['synchain-local', String(readConfig().c?.label || 'synchain-local').toLowerCase()]);

// Container labels, runners.json entries and a clone's origin name a repository as it was when
// they were set up. After a transfer or rename that is an old name; GitHub follows the redirect,
// so each unknown name is resolved and its id compared with this repository's.
const resolved = new Map();   // lower-case name -> { id, full } | { error }
async function resolveNames(list) {
  const todo = [...new Set(list.filter((n) => REPO_RE.test(n)).map((n) => n.toLowerCase()))]
    .filter((n) => !names.has(n) && !resolved.has(n));
  if (!repo || !todo.length) return;
  const rs = await apiAll(todo.map((n) => `repos/${n}`), { jq: '[(.id|tostring), .full_name] | @tsv' });
  rs.forEach((r, k) => {
    const [id, full] = r.ok ? r.out.split('\t') : [];
    resolved.set(todo[k], r.ok ? { id, full } : { error: r.err });
  });
}
// true / false, or null when the name could not be resolved.
function sameRepo(name) {
  const n = String(name || '').toLowerCase();
  if (names.has(n)) return true;
  if (!repo || !REPO_RE.test(n)) return false;
  const r = resolved.get(n);
  if (!r || r.error) return null;
  return r.id === repo.id;
}

// --- 1. visibility ------------------------------------------------------------------------
function checkVisibility(authNote) {
  const item = '可见性';
  if (!token) {
    return report('FAIL', item, `${authNote?.msg || 'gh 没有可用的 token'}。GitHub 上的检查全部做不了，不能确认仓库上没有 self-hosted runner`);
  }
  if (authNote) report(authNote.level, 'gh 账号', authNote.msg);
  const r = api(`repos/${opts.repo}`, {
    jq: '[(.id|tostring), .full_name, (.private|tostring), .owner.type, ((.permissions.admin // false)|tostring), .default_branch] | @tsv',
  });
  if (!r.ok) {
    return report('FAIL', item, `查不了：${account} 读不到 ${opts.repo}（${r.err}）。GitHub 上的检查全部做不了，不能确认仓库上没有 self-hosted runner。仓库名对不对（转移前别用新名字）？换有 admin 的账号（--account）再跑`);
  }
  const [id, full, priv, ownerType, admin, branch] = r.out.split('\t');
  repo = { id, full, private: priv === 'true', ownerType, admin: admin === 'true', branch };
  names.add(full.toLowerCase());
  report('INFO', item, repo.private
    ? `${full} 现在是 private。下面的 FAIL 都要在改 public 之前清掉`
    : `${full} 现在是 public。下面的 FAIL 要马上处理`);
  if (full.toLowerCase() !== opts.repo.toLowerCase()) report('INFO', '仓库名', `GitHub 上现在叫 ${full}，${opts.repo} 是重定向`);
  if (!repo.admin) report('WARN', '权限', `${account} 不是这个仓库的 admin，runner、secret 和 Actions 设置可能读不到；用 --account 换有 admin 的账号`);
}

// --- 2. self-hosted runners registered on the repository ---------------------------------
function checkRunners() {
  const item = 'runner 注册';
  if (!repo) return report('FAIL', item, '查不了：读不到仓库，不能确认仓库上没有 self-hosted runner');
  const r = api(`repos/${repo.full}/actions/runners?per_page=100`, {
    paginate: true, jq: '.runners[] | [.name, .status, ([.labels[].name] | join(","))] | @tsv',
  });
  if (!r.ok) {
    const why = r.status === 403 || r.status === 404
      ? `${account} 没有权限列 runner（要仓库 admin；fine-grained token 要 Administration: read）。换有 admin 的账号（--account）再跑`
      : r.err;
    return report('FAIL', item, `查不了，不能确认仓库上没有 self-hosted runner。${why}`);
  }
  const list = lines(r.out).map((l) => { const [n, s, lb] = l.split('\t'); return `${n}（${s}；${lb}）`; });
  if (!list.length) return report('PASS', item, '仓库上没有 self-hosted runner');
  report('FAIL', item, `仓库上挂着 ${list.length} 个 self-hosted runner。从 runners.json 删掉这个仓库，再跑 local-runner.mjs prune；剩下的在 Settings → Actions → Runners 删`, list);
}

// Organization runner groups that public repositories may use (the repo-level list above does
// not show organization runners).
function checkOrgRunnerGroups() {
  if (!repo || repo.ownerType !== 'Organization') return;
  const item = '组织 runner group';
  const org = repo.full.split('/')[0];
  const r = api(`orgs/${org}/actions/runner-groups?per_page=100`, {
    jq: '.runner_groups[] | select(.allows_public_repositories) | [.id, .name, .visibility] | @tsv',
  });
  // Fails closed like the runner list: an organization runner group open to public repositories
  // is a self-hosted runner this repository could use.
  if (!r.ok) return report('FAIL', item, `查不了 ${org} 的 runner group，不能确认没有给 public 仓库用的 self-hosted runner。要组织 admin 的账号（--account），它的 gh token 还要带 admin:org：请用户自己运行 gh auth refresh -h github.com -s admin:org，查完再用 gh auth refresh -h github.com -r admin:org 去掉。${r.err}`);
  const risky = [];
  for (const l of lines(r.out)) {
    const [id, name, vis] = l.split('\t');
    const n = api(`orgs/${org}/actions/runner-groups/${id}/runners?per_page=1`, { jq: '.total_count' });
    if (!n.ok || n.out !== '0') risky.push(`${name}（visibility ${vis}，runner ${n.ok ? n.out : '数目未知'} 个）`);
  }
  if (!risky.length) return report('PASS', item, `${org} 没有让 public 仓库用的 self-hosted runner`);
  report('WARN', item, `${org} 有允许 public 仓库使用、而且有 runner 的 runner group；确认它们不覆盖这个仓库`, risky);
}

// --- 3. local runner containers -----------------------------------------------------------
function dockerUp() { return run('docker', ['version', '--format', '{{.Server.Version}}']); }

const byNameOnly = () => (repo ? '' : `（读不到仓库，只按名字 ${opts.repo} 比较）`);

async function checkContainers() {
  const item = '本机容器';
  const v = dockerUp();
  if (v.code !== 0) return report('WARN', item, `Docker 没运行或没装，查不了本机的 runner 容器（${short(lastLine(v.err), 90)}）。开了 Docker 再跑一次`);
  // Same label local-runner.mjs sets.
  const r = run('docker', ['ps', '-a', '--filter', 'label=synchain-runner.repo',
    '--format', '{{.Names}}\t{{.State}}\t{{.Label "synchain-runner.repo"}}']);
  if (r.code !== 0) return report('WARN', item, `docker ps 失败：${firstLine(r.err)}`);
  const all = lines(r.out).map((l) => l.split('\t'));
  await resolveNames(all.map(([, , rp]) => rp || ''));
  const mine = [];
  const unsure = [];
  for (const [n, s, rp] of all) {
    const same = sameRepo(rp);
    if (same) mine.push(`${n}（${s}${names.has(rp.toLowerCase()) ? '' : `；标签上是旧名 ${rp}`}）`);
    else if (same === null) unsure.push(`${n}（${rp}：${resolved.get(rp.toLowerCase())?.error || '解析不了'}）`);
  }
  if (unsure.length) report('WARN', item, `${unsure.length} 个容器的仓库名用 ${account} 解析不了，不能确认它们不是这个仓库转移或改名前的旧名`, unsure);
  if (!mine.length) return report('PASS', item, `本机没有这个仓库的 runner 容器${byNameOnly()}`);
  report('FAIL', item, `本机有 ${mine.length} 个这个仓库的 runner 容器。从 runners.json 删掉这个仓库，再跑 local-runner.mjs prune`, mine);
}

// --- 4. local runner config ---------------------------------------------------------------
async function checkConfig() {
  const item = 'runners.json';
  const cfg = readConfig();
  if (cfg.missing) return report('PASS', item, `没有 ${CONFIG}，本机没装 local-runner`);
  if (cfg.error) return report('WARN', item, `读不了 ${CONFIG}：${cfg.error}`);
  const list = (Array.isArray(cfg.c?.repos) ? cfg.c.repos : []).map((r) => String(r?.repo || ''));
  await resolveNames(list);
  const hits = list.filter((n) => sameRepo(n));
  const unsure = list.filter((n) => sameRepo(n) === null);
  if (unsure.length) {
    report('WARN', item, `${unsure.length} 个仓库名用 ${account} 解析不了，不能确认它们不是这个仓库转移或改名前的旧名`,
      unsure.map((n) => `${n}：${resolved.get(n.toLowerCase())?.error || '解析不了'}`));
  }
  if (!hits.length) return report('PASS', item, `${CONFIG} 里没有这个仓库${byNameOnly()}`);
  const old = hits.filter((n) => !names.has(n.toLowerCase()));
  report('FAIL', item, `${CONFIG} 里还有这个仓库${old.length ? `（写的是旧名 ${old.join('、')}）` : ''}。从 repos 里删掉它（最后一个时留下 "repos": []），再跑 local-runner.mjs prune`);
}

// --- 5. workflow files --------------------------------------------------------------------
// Line-based YAML reading: workflow files are small and regular. `#` starts a comment at the
// start of a line or after whitespace.
const isLive = (l) => l.trim() !== '' && !l.trim().startsWith('#');
const indentOf = (l) => l.search(/\S/);
const uncomment = (s) => s.replace(/(^|\s)#.*$/, '$1');
const unquote = (s) => s.trim().replace(/^(['"])(.*)\1$/, '$2').trim();
// The items of a flow sequence or mapping body, split at its top-level commas; quoted strings,
// nested brackets and ${{ }} stay whole.
function splitFlow(s) {
  const out = [];
  let cur = '';
  let depth = 0;
  let q = null;
  for (const c of s) {
    if (q) { if (c === q) q = null; } else if (c === '"' || c === "'") q = c;
    else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') depth--;
    else if (c === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
// A scalar or flow sequence as a list of strings.
function values(v) {
  v = v.trim();
  if (!v.startsWith('[')) return [unquote(v)].filter(Boolean);
  const end = v.lastIndexOf(']');
  return splitFlow(v.slice(1, end > 0 ? end : undefined)).map(unquote).filter(Boolean);
}
const blobSha = (buf) => createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');

// What --clone reads can differ from GitHub: edits not committed or not pushed, a branch behind
// GitHub, or a clone of another repository.
function cloneNotes(dir, branch) {
  const notes = [];
  const st = run('git', ['-C', dir, 'status', '--porcelain', '--', '.github/workflows']);
  if (st.code !== 0) notes.push(`git status 失败：${firstLine(st.err)}`);
  else if (st.out) notes.push(`.github/workflows 有没提交的改动：${lines(st.out).join('；')}`);
  const url = run('git', ['-C', dir, 'remote', 'get-url', 'origin']);
  const m = /github\.com[:/]+([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(url.out);
  const same = m && sameRepo(m[1]);
  if (!m) notes.push(`origin 不是 GitHub 上的仓库（${url.out || firstLine(url.err)}）`);
  else if (same === false && repo) notes.push(`origin 是 ${m[1]}，不是 ${repo.full}`);
  else if (same !== true) notes.push(`origin 是 ${m[1]}，核对不了它是不是 ${repo?.full || opts.repo}`);
  if (!branch || branch === 'HEAD') {
    notes.push('克隆不在分支上（detached HEAD），没法和 GitHub 上的分支比较');
  } else if (!repo) {
    notes.push('读不到仓库，没法和 GitHub 上的分支比较');
  } else {
    const head = run('git', ['-C', dir, 'rev-parse', 'HEAD']);
    const gb = api(`repos/${repo.full}/branches/${encodeURIComponent(branch)}`, { jq: '.commit.sha' });
    if (!gb.ok) notes.push(`GitHub 上读不到分支 ${branch}（${gb.err}）`);
    else if (gb.out !== head.out) notes.push(`HEAD ${head.out.slice(0, 10)} 不是 GitHub 上 ${branch} 的 ${gb.out.slice(0, 10)}（没推送，或没拉取）`);
  }
  return notes;
}

async function loadWorkflows() {
  if (opts.clone) {
    if (!existsSync(opts.clone)) {
      report('WARN', 'workflow', `--clone 目录不存在：${opts.clone}。改读 GitHub 上的默认分支`);
    } else {
      const dir = join(opts.clone, '.github', 'workflows');
      const b = run('git', ['-C', opts.clone, 'rev-parse', '--abbrev-ref', 'HEAD']);
      const branch = b.code === 0 ? b.out : null;
      const source = `本地克隆 ${opts.clone}${branch ? `，分支 ${branch}` : ''}`;
      const o = run('git', ['-C', opts.clone, 'remote', 'get-url', 'origin']);
      const om = /github\.com[:/]+([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(o.out);
      if (om) await resolveNames([om[1]]);
      const notes = cloneNotes(opts.clone, branch);
      if (notes.length) report('WARN', '--clone', '本地克隆和 GitHub 上的不一样，下面的结果不代表 GitHub 上的文件。提交、推送（或拉取）以后再跑', notes);
      if (!existsSync(dir)) return { files: [], source, shas: new Set() };
      const files = readdirSync(dir).filter((n) => /\.ya?ml$/i.test(n)).map((n) => {
        const buf = readFileSync(join(dir, n));
        return { name: `.github/workflows/${n}`, text: buf.toString('utf8'), sha: blobSha(buf) };
      });
      return { files, source, shas: new Set(files.map((f) => f.sha)) };
    }
  }
  if (!repo) return { error: '读不到仓库' };
  const source = `GitHub 上的默认分支 ${repo.branch}`;
  const l = api(`repos/${repo.full}/contents/.github/workflows`, { jq: '.[] | select(.type == "file") | [.sha, .path] | @tsv' });
  if (!l.ok) return l.status === 404 ? { files: [], source, shas: new Set() } : { error: l.err };
  const files = [];
  const missed = [];
  for (const [sha, p] of lines(l.out).map((x) => x.split('\t')).filter(([, p]) => /\.ya?ml$/i.test(p))) {
    const c = api(`repos/${repo.full}/contents/${p.split('/').map(encodeURIComponent).join('/')}`, { raw: true });
    if (c.ok) files.push({ name: p, text: c.raw, sha }); else missed.push(`${p}：${c.err}`);
  }
  return { files, missed, source, shas: new Set(files.map((f) => f.sha)) };
}

// Event names under the top-level `on:` (block map, block list, flow list or a single name), or
// null when the file has no top-level on:.
function triggers(ls) {
  const out = new Set();
  const add = (k) => { k = unquote(k); if (/^[A-Za-z_]+$/.test(k)) out.add(k); };
  for (let i = 0; i < ls.length; i++) {
    const m = /^(?:on|"on"|'on'|true)\s*:(.*)$/.exec(ls[i]);
    if (!m) continue;
    const rest = uncomment(m[1]).trim();
    if (rest) {
      const end = rest.lastIndexOf(rest[0] === '[' ? ']' : '}');
      const body = /^[[{]/.test(rest) ? rest.slice(1, end > 0 ? end : undefined) : rest;
      for (const t of splitFlow(body)) add(t.split(':')[0]);
      return out;
    }
    let ind = null;
    for (let j = i + 1; j < ls.length; j++) {
      const l = ls[j];
      if (!isLive(l)) continue;
      if (indentOf(l) === 0 && !l.startsWith('-')) break;   // the next top-level key
      const k = /^(\s*)(?:-\s*)?(['"]?)([A-Za-z_]+)\2\s*(?::|$)/.exec(uncomment(l).trimEnd());
      if (!k) continue;
      ind ??= k[1].length;
      if (k[1].length === ind) out.add(k[3]);
    }
    return out;
  }
  return null;
}

// Triggers plus the EVENT_WORDS the parser missed but the code names (guessed): better a false
// alarm than a pull_request_target that slips through.
function fileTriggers(ls) {
  const parsed = triggers(ls);
  const trig = new Set(parsed || []);
  const code = ls.map(uncomment).join('\n');
  const guessed = EVENT_WORDS.filter((e) => !trig.has(e) && new RegExp(`\\b${e}\\b`).test(code));
  for (const e of guessed) trig.add(e);
  return { trig, guessed, noOn: !parsed };
}

const PR_CHECKOUT = [
  /^\s*-?\s*(ref|repository)\s*:.*(pull_request\.head\.|github\.head_ref|refs\/pull\/|merge_commit_sha)/,
  /\bgh\s+pr\s+checkout\b/,
  /\bgit\s+(fetch|checkout|pull|switch)\b.*(pull\/|head_ref|pull_request\.head\.)/,
];
// [index, trimmed line] of every live line that checks out PR code.
const prCheckouts = (ls) => ls.map((l, i) => [i, l]).filter(([, l]) => isLive(l) && PR_CHECKOUT.some((re) => re.test(l)))
  .map(([i, l]) => [i, l.trim()]);

// runs-on as labels and runner groups: a scalar, a flow or block list, or a group / labels
// mapping (block or flow). `first` is the value on the runs-on line, `cont` the lines of its block.
function runsOnValue(first, cont) {
  const labels = [];
  const groups = [];
  const add = (key, v) => (key === 'group' ? groups : labels).push(...values(v));
  const entry = (s) => /^(['"]?)(group|labels)\1\s*:\s*(.*)$/.exec(s.trim());
  if (first.startsWith('{')) {
    const body = [first, ...cont].join(' ');
    for (const e of splitFlow(body.slice(1, body.lastIndexOf('}')))) {
      const m = entry(e);
      if (m) add(m[2], m[3]);
    }
  } else if (first) {
    add('labels', [first, ...cont].join(' '));
  } else {
    let key = 'labels';
    for (const s of cont) {
      const m = entry(s);
      if (m) { key = m[2]; if (m[3]) add(key, m[3]); continue; }
      const item = /^-\s*(.*)$/.exec(s);
      if (item) add(key, item[1]);
    }
  }
  return { labels, groups };
}

// Values of matrix.<name> in the strategy of the job that holds the runs-on on line i (key at
// column col): the key's list or scalar, plus every include / exclude entry that sets it. null
// when the matrix is an expression or the key is missing; values that are expressions are
// returned as they are, for the caller to judge. The lines read are added to `used`.
function matrixValues(ls, i, col, name, used) {
  let s = i - 1;
  while (s >= 0 && !(isLive(ls[s]) && indentOf(ls[s]) < col)) s--;
  if (s < 0) return null;
  const jobCol = indentOf(ls[s]);
  let e = s + 1;
  while (e < ls.length && !(isLive(ls[e]) && indentOf(ls[e]) <= jobCol)) e++;
  let mi = -1;
  for (let k = s + 1; k < e && mi < 0; k++) if (/^\s*matrix\s*:/.test(ls[k])) mi = k;
  if (mi < 0 || uncomment(ls[mi].replace(/^\s*matrix\s*:/, '')).trim()) return null;
  const mCol = indentOf(ls[mi]);
  const keyRe = new RegExp(`^(\\s*)(-\\s*)?(['"]?)${name}\\3\\s*:(.*)$`);
  const raw = [];
  for (let k = mi + 1; k < e; k++) {
    if (!isLive(ls[k])) continue;
    if (indentOf(ls[k]) <= mCol) break;
    const m = keyRe.exec(ls[k]);
    if (!m) continue;
    used.add(k);
    const kCol = m[1].length + (m[2] || '').length;
    const rest = uncomment(m[4]).trim();
    if (rest) { raw.push(...values(rest)); continue; }
    for (let j = k + 1; j < e; j++) {
      if (!isLive(ls[j])) continue;
      const t = uncomment(ls[j]).trim();
      const c = indentOf(ls[j]);
      if (!(c > kCol || (c === kCol && t.startsWith('-')))) break;
      const it = /^-\s*(.*)$/.exec(t);
      if (it) { raw.push(...values(it[1])); used.add(j); }
    }
  }
  return raw.length ? raw : null;
}

// FAIL: the job can land on a self-hosted runner (self-hosted, the local runner's label, or only
// labels every self-hosted runner has). WARN: a runner group, a label that is not a GitHub image
// name (larger runners have custom names, so not a FAIL), or an expression whose values cannot be
// worked out.
function runsOnVerdict(ls, r, used) {
  const { labels, groups } = runsOnValue(r.first, r.cont);
  const local = localLabels();
  const warn = groups.map((g) => `runner group ${g}`);
  const fail = new Set();
  let unresolved = false;
  // A self-hosted or local label written as a quoted literal inside an expression (a ternary,
  // fromJSON('["self-hosted"]')) can be chosen, whatever the rest of the expression does.
  const quoted = new RegExp(`['"](${['self-hosted', ...local].map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})['"]`, 'i');
  const literalIn = (s) => { const q = quoted.exec(s); if (q) fail.add(q[1].toLowerCase()); };
  // A matrix value may itself be a list ([[self-hosted, linux]]): it is one label set.
  const asLabels = (x) => (x.startsWith('[') ? values(x) : [x]).map((y) => y.toLowerCase());
  let alts = [[]];   // the label sets the job may ask for
  for (const lb of labels) {
    let vals = [lb];
    if (lb.includes('${{')) {
      const m = /^\$\{\{\s*matrix\.([A-Za-z_][\w-]*)\s*\}\}$/.exec(lb);
      const mv = m ? matrixValues(ls, r.i, r.col, m[1], used) : null;
      const lit = (mv || []).filter((x) => !x.includes('${{'));
      if (!mv || lit.length < mv.length) {
        unresolved = true;
        warn.push(`表达式 ${short(lb, 70)} 的值看不出来`);
        [lb, ...(mv || [])].forEach(literalIn);
      }
      if (!lit.length) continue;
      vals = lit;   // the literal values are still judged
    }
    alts = alts.flatMap((a) => vals.map((x) => [...a, ...asLabels(x)])).slice(0, 200);
  }
  if (!labels.length && !groups.length) warn.push('runs-on 的值没解析出来');
  for (const set of alts.filter((a) => a.length)) {
    const bad = set.filter((x) => x === 'self-hosted' || local.has(x));
    if (bad.length) bad.forEach((x) => fail.add(x));
    else if (!unresolved && set.every((x) => SELF_DEFAULT.includes(x))) fail.add(`只有自托管 runner 都有的标签 ${set.join(', ')}`);
    else set.filter((x) => !HOSTED_LABEL.test(x)).forEach((x) => warn.push(`标签 ${x} 不是 GitHub 的镜像名`));
  }
  if (fail.size) return { level: 'FAIL', why: [...fail].join('；') };
  if (warn.length) return { level: 'WARN', why: [...new Set(warn)].join('；') };
  return { level: 'PASS' };
}

const branchList = (bs) => `分支 ${bs.slice(0, 3).join(', ')}${bs.length > 3 ? ` 等 ${bs.length} 个` : ''}`;

// pull_request_target runs the workflow file of the PR's base branch, and a fork PR may pick any
// branch as its base. pull_request runs the PR's own file, and the other events use the default
// branch's, so only the pull_request_target rules apply to the other branches. Each branch head
// is listed once, each file content (blob) read once; `seen` holds the blobs already checked.
async function otherBranches(seen) {
  const b = api(`repos/${repo.full}/branches?per_page=100`, { paginate: true, jq: '.[] | [.commit.sha, .name] | @tsv' });
  if (!b.ok) return { error: b.err };
  const byCommit = new Map();
  let count = 0;
  for (const l of lines(b.out)) {
    const [sha, name] = l.split('\t');
    count++;
    byCommit.set(sha, [...(byCommit.get(sha) || []), name]);
  }
  const commits = [...byCommit.keys()];
  const listed = await apiAll(commits.map((c) => `repos/${repo.full}/contents/.github/workflows?ref=${c}`),
    { jq: '.[] | select(.type == "file") | [.sha, .path] | @tsv' });
  const blobs = new Map();
  const missed = [];
  listed.forEach((r, k) => {
    const where = byCommit.get(commits[k]);
    if (!r.ok) { if (r.status !== 404) missed.push(`${branchList(where)}：${r.err}`); return; }
    for (const [sha, path] of lines(r.out).map((x) => x.split('\t'))) {
      if (!/\.ya?ml$/i.test(path) || seen.has(sha)) continue;
      const e = blobs.get(sha) || { path, branches: [] };
      e.branches.push(...where);
      blobs.set(sha, e);
    }
  });
  const shas = [...blobs.keys()];
  const texts = await apiAll(shas.map((s) => `repos/${repo.full}/git/blobs/${s}`), { raw: true });
  const prtCheckout = [];
  const prtOnly = [];
  const guessed = [];
  texts.forEach((r, k) => {
    const { path, branches } = blobs.get(shas[k]);
    const on = branchList(branches);
    if (!r.ok) { missed.push(`${path}（${on}）：${r.err}`); return; }
    const ls = r.raw.replace(/^\uFEFF/, '').split(/\r?\n/);
    const ft = fileTriggers(ls);
    if (!ft.trig.has('pull_request_target')) return;
    if (ft.guessed.length) guessed.push(`${path}（${on}；${ft.guessed.join(', ')}）`);
    const co = prCheckouts(ls).map(([i, t]) => `${on}  ${path}:${i + 1}  ${short(t)}`);
    if (co.length) prtCheckout.push(...co); else prtOnly.push(`${path}（${on}）`);
  });
  return { count, prtCheckout, prtOnly, guessed, missed };
}

async function checkWorkflows() {
  const item = 'workflow';
  const wf = await loadWorkflows();
  if (wf.error) return report('WARN', item, `读不到 workflow 文件：${wf.error}`);
  if (wf.missed?.length) report('WARN', item, `${wf.missed.length} 个文件没读到`, wf.missed);
  if (!wf.files.length) report('INFO', item, `没有 workflow 文件（${wf.source}）`);
  else report('INFO', item, `读了 ${wf.files.length} 个文件（${wf.source}）`);

  const caller = [], callerOther = [], runsOnFail = [], runsOnWarn = [], selfHosted = [], prtOnly = [], prtCheckout = [];
  const comment = [], wfRun = [], aiDirect = [], debug = [], slim = [], guessed = [], noOn = [];
  const uses = new Map();   // owner/repo -> first place it is used
  for (const f of wf.files) {
    const text = f.text.replace(/^\uFEFF/, '');
    const ls = text.split(/\r?\n/);
    const at = (i) => `${f.name}:${i + 1}`;
    const central = CENTRAL.test(text);
    const ft = fileTriggers(ls);
    const trig = ft.trig;
    if (ft.noOn) noOn.push(f.name);
    if (ft.guessed.length) guessed.push(`${f.name}（${ft.guessed.join(', ')}）`);
    const inRunsOn = new Set();
    const used = new Set();
    const runsOn = [];
    ls.forEach((l, i) => {
      if (!isLive(l)) return;
      const t = l.trim();
      if (/^-?\s*runner:\s*['"]?(auto|local)\b/.test(t) || /^-?\s*fallback\s*:/.test(t)) {
        (central ? caller : callerOther).push(`${at(i)}  ${short(t)}`);
      }
      if (/runner_status_token/i.test(t)) caller.push(`${at(i)}  ${short(t)}`);
      const ro = /^(\s*)(-\s*)?(['"]?)runs-on\3\s*:(.*)$/.exec(l);
      if (ro) {
        // The value's block: deeper lines, and `- ` items at the key's own column.
        const col = ro[1].length + (ro[2] || '').length;
        const first = uncomment(ro[4]).trim();
        const cont = [];
        inRunsOn.add(i);
        for (let j = i + 1; j < ls.length; j++) {
          const n = ls[j];
          if (!isLive(n)) continue;
          const c = indentOf(n);
          if (!(c > col || (c === col && !first && n.trim().startsWith('-')))) break;
          cont.push(uncomment(n).trim());
          inRunsOn.add(j);
        }
        runsOn.push({ i, col, first, cont, t });
      }
      if (/ACTIONS_(STEP|RUNNER)_DEBUG/.test(t)) debug.push(`${at(i)}  ${short(t)}`);
      if (/ubuntu-slim/.test(t)) slim.push(`${at(i)}  ${short(t)}`);
      const u = /^-?\s*uses\s*:\s*['"]?([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)[^@'"\s]*@/.exec(t);
      if (u && !uses.has(u[1].toLowerCase())) uses.set(u[1].toLowerCase(), { name: u[1], at: at(i) });
    });
    for (const r of runsOn) {
      const v = runsOnVerdict(ls, r, used);
      if (v.level === 'FAIL') runsOnFail.push(`${at(r.i)}  ${short(r.t)}（${v.why}）`);
      else if (v.level === 'WARN') runsOnWarn.push(`${at(r.i)}  ${short(r.t)}（${v.why}）`);
    }
    ls.forEach((l, i) => {
      if (isLive(l) && !inRunsOn.has(i) && !used.has(i) && /self-hosted/i.test(uncomment(l))) selfHosted.push(`${at(i)}  ${short(l.trim())}`);
    });
    if (trig.has('pull_request_target')) {
      const checkouts = prCheckouts(ls).map(([i, t]) => `${at(i)}  ${short(t)}`);
      if (checkouts.length) prtCheckout.push(...checkouts); else prtOnly.push(f.name);
    }
    const anyone = ['issue_comment', 'issues', 'discussion', 'discussion_comment'].filter((e) => trig.has(e));
    if (anyone.length && !/author_association/.test(text)) comment.push(`${f.name}（${anyone.join(', ')}）`);
    if (trig.has('workflow_run') && /download-artifact/.test(text)) wfRun.push(f.name);
    // AI review outside the central workflows, on an event an outsider can cause while secrets
    // are available (a fork's pull_request gets no secrets, workflow_dispatch needs write access).
    const ai = /uses\s*:\s*['"]?[^\s'"]*(claude-code-action|pr-agent)|pragent\/pr-agent/i.test(text);
    const outside = ['pull_request_target', 'workflow_run', ...anyone].filter((e) => trig.has(e));
    const gated = /head\.repo\.full_name\s*==\s*github\.repository|author_association/.test(text);
    if (ai && outside.length && !central && !gated) {
      aiDirect.push(`${f.name}（${outside.join(', ')}）`);
    }
  }

  // pull_request_target on every other branch.
  const other = repo ? await otherBranches(wf.shas) : { error: '读不到仓库' };
  if (other.error) {
    report('WARN', 'pull_request_target', `其它分支查不了（${other.error}），只查了 ${wf.source}。fork 的 PR 可以选任何分支当 base`);
  } else {
    if (other.missed.length) report('WARN', 'pull_request_target', `其它分支上有 ${other.missed.length} 处没读到`, other.missed);
    prtCheckout.push(...other.prtCheckout);
    prtOnly.push(...other.prtOnly);
    guessed.push(...other.guessed);
  }
  const scanned = other.error ? wf.source : `${wf.source}，以及 GitHub 上的全部 ${other.count} 个分支`;

  if (noOn.length) report('WARN', '触发事件', '这些文件找不到顶层的 on:，触发事件没解析出来。只按文本查了 pull_request_target、workflow_run、issue_comment；人工看一下', noOn);
  if (guessed.length) report('WARN', '触发事件', 'on: 里没解析出这些事件，但文件里出现了它们的名字，按触发事件处理。不是触发事件就忽略', guessed);
  // WARN, not FAIL: the central route job sends a public repository to GitHub-hosted runners
  // whatever runner / fallback say, so these lines no longer do anything.
  if (caller.length) report('WARN', '调用方', '还写着本机 runner 的参数 runner、fallback、runner_status_token。中央 workflow 对 public 仓库一律走 GitHub runner，这几项已无作用，删掉保持整洁', caller);
  else if (wf.files.length) report('PASS', '调用方', `没有 runner: auto|local、fallback、runner_status_token（${wf.source}）`);
  if (callerOther.length) report('WARN', '调用方', '不调中央 workflow 的文件里有 runner: / fallback:，确认它们和本机 runner 无关', callerOther);
  if (runsOnFail.length) report('FAIL', 'runs-on', '这些 job 会跑到自托管 runner 上。public 仓库不能用自托管 runner，改成 GitHub 的 runner（ubuntu-latest 之类）', runsOnFail);
  if (runsOnWarn.length) report('WARN', 'runs-on', '这些 runs-on 不是 GitHub 的镜像名（runner group、自定义标签，或看不出值的表达式）。确认它们只会落到 GitHub 托管的 runner 上', runsOnWarn);
  if (!runsOnFail.length && !runsOnWarn.length && wf.files.length) report('PASS', 'runs-on', `runs-on 都是 GitHub 的镜像 ubuntu-* / windows-* / macos-*（${wf.source}）`);
  if (selfHosted.length) report('WARN', 'runs-on', 'runs-on 以外出现了 self-hosted（比如 matrix），确认没有 job 会跑到自托管 runner 上', selfHosted);
  if (prtCheckout.length) report('FAIL', 'pull_request_target', 'pull_request_target 的 workflow 里 checkout 了 PR 的代码。fork 作者能借它拿到 secret 和写权限，改成 pull_request 或不碰 PR 代码（其它分支上的也要改或删掉分支）', prtCheckout);
  if (prtOnly.length) report('WARN', 'pull_request_target', '这些 workflow 用 pull_request_target（带 secret 和写权限跑）。确认它们不 checkout、不执行 PR 的代码', prtOnly);
  if (!prtCheckout.length && !prtOnly.length) report('PASS', 'pull_request_target', `没有 pull_request_target（${scanned}都查了）`);
  if (comment.length) report('WARN', '任何人可触发', '公开后任何人都能开 issue、写评论来触发这些 workflow，而文件里没有 author_association 检查。确认它们只为有写权限的人做事（claude-code-action 默认会查）', comment);
  if (wfRun.length) report('WARN', 'workflow_run', 'workflow_run 带 secret 跑，又下载了产物。确认不会执行 PR 构建出来的东西', wfRun);
  if (aiDirect.length) report('WARN', 'AI review', '这些文件不经中央 workflow 跑 AI review，外人能触发、运行时带 secret，文件里既没有 head.repo.full_name == github.repository 也没有 author_association 检查。确认外人触发不了', aiDirect);
  if (debug.length) report('WARN', '调试日志', 'workflow 里写着 ACTIONS_STEP_DEBUG / ACTIONS_RUNNER_DEBUG。公开仓库的日志任何人都能看，删掉', debug);
  if (slim.length) report('INFO', 'ubuntu-slim', `${slim.length} 处用 ubuntu-slim。公开后 ubuntu-latest 免费，而且是 4 核 16 GB；要不要改回由用户决定`, slim);

  const priv = [];
  for (const [key, u] of uses) {
    if (names.has(key)) continue;
    const q = api(`repos/${u.name}`, { jq: '.private' });
    if (q.ok && q.out === 'false') continue;
    priv.push(`${u.name}（${q.ok ? '私有' : `看不到：${q.err}`}）  ${u.at}`);
  }
  if (priv.length) report('WARN', 'uses', '引用了私有（或看不到的）仓库的 action / workflow。公开仓库调不了私有仓库的 action 和 reusable workflow', priv);
  else if (uses.size) report('PASS', 'uses', `引用的 ${uses.size} 个外部仓库都是公开的`);
}

// --- 6. secrets and variables -------------------------------------------------------------
function checkSecrets() {
  if (!repo) return report('WARN', 'secret', '跳过，读不到仓库');
  const found = [];
  const s = api(`repos/${repo.full}/actions/secrets?per_page=100`, { paginate: true, jq: '.secrets[].name' });
  if (!s.ok) {
    report('WARN', 'secret', `列不了仓库 secret（要仓库 admin）：${s.err}`);
  } else {
    const ns = lines(s.out);
    if (ns.includes('RUNNER_STATUS_TOKEN')) {
      report('FAIL', 'secret', `仓库 secret 里还有 RUNNER_STATUS_TOKEN。调用方改完合并以后 gh secret delete RUNNER_STATUS_TOKEN -R ${repo.full}，再把仓库从那个 PAT 的授权列表里移出`);
    } else {
      report('PASS', 'secret', '仓库 secret 里没有 RUNNER_STATUS_TOKEN');
    }
    found.push(...ns.filter((n) => /^ACTIONS_(STEP|RUNNER)_DEBUG$/.test(n)).map((n) => `secret ${n}`));
  }
  const v = api(`repos/${repo.full}/actions/variables?per_page=30`, { paginate: true, jq: '.variables[].name' });
  if (!v.ok) {
    report('WARN', '调试日志', `列不了仓库 variable：${v.err}`);
  } else {
    found.push(...lines(v.out).filter((n) => /^ACTIONS_(STEP|RUNNER)_DEBUG$/.test(n)).map((n) => `variable ${n}`));
  }
  if (found.length) report('WARN', '调试日志', '仓库的 secret / variable 里开着调试日志。公开仓库的日志任何人都能看，删掉', found);
  else if (s.ok && v.ok) report('PASS', '调试日志', '仓库的 secret 和 variable 里没有 ACTIONS_STEP_DEBUG / ACTIONS_RUNNER_DEBUG');
}

// --- 7. Actions settings ------------------------------------------------------------------
function checkActionsSettings() {
  if (!repo) return report('WARN', 'Actions 设置', '跳过，读不到仓库');
  const fa = api(`repos/${repo.full}/actions/permissions/fork-pr-contributor-approval`, { jq: '.approval_policy' });
  if (!fa.ok && repo.private && (fa.status === 422 || /Validation Failed|private repositories/i.test(fa.err))) {
    report('INFO', 'fork PR 批准', '私有仓库没有这个设置。改 public 后再跑一次检查，按建议设成 all_external_contributors');
  } else if (!fa.ok) {
    report('WARN', 'fork PR 批准', `读不到：${fa.err}`);
  } else if (fa.out === 'all_external_contributors') {
    report('PASS', 'fork PR 批准', '外部贡献者的 workflow 都要批准（all_external_contributors）');
  } else {
    report('WARN', 'fork PR 批准', `现在是 ${fa.out || '(空)'}，建议 all_external_contributors：gh api -X PUT repos/${repo.full}/actions/permissions/fork-pr-contributor-approval -f approval_policy=all_external_contributors`);
  }
  const wp = api(`repos/${repo.full}/actions/permissions/workflow`, {
    jq: '[.default_workflow_permissions, (.can_approve_pull_request_reviews|tostring)] | @tsv',
  });
  if (!wp.ok) return report('WARN', '默认 token 权限', `读不到：${wp.err}`);
  const [perm, approve] = wp.out.split('\t');
  if (perm === 'read' && approve === 'false') return report('PASS', '默认 token 权限', 'GITHUB_TOKEN 默认只读，不能批准 PR');
  report('WARN', '默认 token 权限', `现在是 default_workflow_permissions=${perm}、can_approve_pull_request_reviews=${approve}，建议 read / false（先确认没写 permissions: 的 workflow 不靠默认写权限）：gh api -X PUT repos/${repo.full}/actions/permissions/workflow -f default_workflow_permissions=read -F can_approve_pull_request_reviews=false`);
}

// --- 8. history ---------------------------------------------------------------------------
function sensitiveFiles(dir, what) {
  const item = '历史里的敏感文件';
  const r = run('git', ['-c', 'core.quotePath=false', '-C', dir, 'log', '--all', '--name-only', '--format='], { timeout: 10 * 60e3 });
  if (r.code !== 0) return report('WARN', item, `git log 失败：${firstLine(r.err)}`);
  const hits = [...new Set(lines(r.out))].filter((f) => SENSITIVE.test(f) && !TEMPLATE.test(f));
  if (!hits.length) return report('PASS', item, `${what}里没有出现过 .env、*.pem、*.key、id_rsa 之类的文件`);
  report('WARN', item, `${what}里出现过 ${hits.length} 个可能含密钥的文件。用 git log --all -p -- <文件> 看历史内容；是真密钥就先轮换`, hits);
}

// Commits that a force push replaced, or that only a deleted branch held, are in no ref, so a
// mirror clone lacks them. GitHub still serves them by SHA, and once the repository is public its
// activity (GET /activity, the Activity view) lists their SHAs to anyone. Fetch them into
// refs/scan/<sha>, which `git log --all` (both scans) covers. The activity may not reach back to
// the repository's creation.
function recoverDangling(full, mirror) {
  const item = '历史';
  const shas = new Set();
  for (const t of ['force_push', 'branch_deletion']) {
    const a = api(`repos/${full}/activity?activity_type=${t}&per_page=100`, { paginate: true, jq: '.[].before' });
    if (!a.ok) {
      report('WARN', item, `读不到 ${t} 的 activity（${a.err}）。force push 前的旧提交和删掉的分支上的提交没扫，公开后它们仍能按 SHA 打开`);
      return { error: true, fetched: 0 };
    }
    for (const s of lines(a.out)) if (/^[0-9a-f]{40}$/.test(s) && !/^0+$/.test(s)) shas.add(s);
  }
  if (!shas.size) {
    report('INFO', item, 'activity 里没有 force push 和删分支的记录（activity 不一定记到建仓之初）');
    return { fetched: 0 };
  }
  const have = run('git', ['-C', mirror, 'cat-file', '--batch-check'], { input: `${[...shas].join('\n')}\n` });
  const present = new Set(lines(have.out).filter((l) => !/ missing$/.test(l)).map((l) => l.split(' ')[0]));
  const missing = [...shas].filter((s) => !present.has(s));
  // gh is git's credential helper for these fetches, as for gh repo clone; the token stays in the
  // environment.
  const fetch = (list) => run('git', ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential',
    '-C', mirror, 'fetch', '--quiet', '--no-tags', 'origin', ...list.map((s) => `${s}:refs/scan/${s}`)],
  { env: ghEnv(), timeout: 30 * 60e3 });
  const fetched = [];
  const failed = [];
  for (let k = 0; k < missing.length; k += 50) {
    const chunk = missing.slice(k, k + 50);
    if (fetch(chunk).code === 0) { fetched.push(...chunk); continue; }
    for (const s of chunk) (fetch([s]).code === 0 ? fetched : failed).push(s);
  }
  report('INFO', item, `activity 里有 ${shas.size} 个 force push 或删分支之前的提交，其中 ${missing.length} 个不在任何 ref 上；找回 ${fetched.length} 个，一起扫（activity 不一定记到建仓之初）`);
  if (failed.length) {
    report('WARN', item, `${failed.length} 个提交 fetch 不下来，没扫。公开后它们仍能按 SHA 打开；逐个看：gh api repos/${full}/commits/<sha>`, failed);
  }
  return { fetched: fetched.length, failed: failed.length };
}

function gitleaks(mirror, outDir, what) {
  const item = 'gitleaks';
  if (dockerUp().code !== 0) return report('FAIL', item, '查不了，历史没扫完：Docker 没运行，跑不了 gitleaks。开了 Docker 再加 --scan-history 跑一次');
  mkdirSync(outDir);
  try { chmodSync(outDir, 0o777); } catch { /* Windows: not needed */ }
  console.log('        （gitleaks 扫描全部历史，可能要几分钟）');
  // No network and a read-only repository: the container sees the whole private history.
  const g = run('docker', ['run', '--rm', '--network', 'none', '-v', `${mirror}:/repo:ro`, '-v', `${outDir}:/out`, GITLEAKS,
    'detect', '--source', '/repo', '--no-banner', '--redact', '--exit-code', '0',
    '--report-format', 'json', '--report-path', '/out/gitleaks.json'], { timeout: 30 * 60e3 });
  const file = join(outDir, 'gitleaks.json');
  if (g.code !== 0 || !existsSync(file)) return report('FAIL', item, `查不了，历史没扫完：gitleaks 没跑完：${short(lastLine(g.err) || `exit ${g.code}`, 160)}`);
  let found;
  try { found = JSON.parse(readFileSync(file, 'utf8') || '[]'); } catch (e) {
    return report('FAIL', item, `查不了，历史没扫完：读不了 gitleaks 的报告：${firstLine(e.message)}`);
  }
  if (!Array.isArray(found)) return report('FAIL', item, '查不了，历史没扫完：gitleaks 的报告格式不对');
  if (!found.length) return report('PASS', item, `${what}里没有发现密钥`);
  const byRule = new Map();
  for (const f of found) byRule.set(f.RuleID, (byRule.get(f.RuleID) || 0) + 1);
  // Rule, file, line and commit only. Secret / Match are redacted anyway and never printed.
  const where = found.map((f) => `${f.RuleID}  ${f.File}:${f.StartLine}  ${String(f.Commit || '').slice(0, 10)}`);
  report('FAIL', item, `${what}里有 ${found.length} 处疑似密钥（${[...byRule].map(([k, n]) => `${k} ×${n}`).join('，')}）。真密钥一律先轮换；改写历史由用户决定`, where);
}

function checkHistory() {
  if (!opts.scan) {
    if (opts.clone && existsSync(opts.clone)) {
      sensitiveFiles(opts.clone, '本地克隆的历史（只含这个克隆有的分支）');
    }
    return report('INFO', '历史', '没扫全部历史里的密钥。转之前加 --scan-history 跑一次');
  }
  if (!token) return report('FAIL', '历史', '查不了，历史没扫完：没有 gh token，clone 不了；跳过 --scan-history');
  const full = repo?.full || opts.repo;
  const tmp = mkdtempSync(join(tmpdir(), 'check-public-'));
  const mirror = join(tmp, 'repo.git');
  try {
    console.log(`        （mirror clone ${full} 到临时目录）`);
    const c = gh(['repo', 'clone', full, mirror, '--', '--mirror', '--quiet'], { timeout: 30 * 60e3 });
    if (c.code !== 0) return report('FAIL', '历史', `查不了，历史没扫完：mirror clone 失败：${short(lastLine(c.err), 160)}`);
    const extra = recoverDangling(full, mirror);
    const what = extra.error
      ? '所有分支、tag、PR refs（不含 force push 前的旧提交和删掉的分支）'
      : `所有分支、tag、PR refs，加上找回的 ${extra.fetched} 个旧提交${extra.failed ? `（另有 ${extra.failed} 个没找回）` : ''}`;
    sensitiveFiles(mirror, what);
    gitleaks(mirror, join(tmp, 'out'), what);
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch { /* reported below */ }
    if (existsSync(tmp)) report('WARN', '历史', `临时目录没删掉，手动删：${tmp}`);
  }
}

// --- main ---------------------------------------------------------------------------------
console.log(`check-public: ${opts.repo}\n`);
const authNote = setupAuth(opts.account || owner, Boolean(opts.account));
await guard('可见性', () => checkVisibility(authNote), 'FAIL');
await guard('runner 注册', checkRunners, 'FAIL');
await guard('组织 runner group', checkOrgRunnerGroups);
await guard('本机容器', checkContainers);
await guard('runners.json', checkConfig);
await guard('workflow', checkWorkflows);
await guard('secret', checkSecrets);
await guard('Actions 设置', checkActionsSettings);
await guard('历史', checkHistory);

console.log(`\n汇总：FAIL ${counts.FAIL}，WARN ${counts.WARN}，INFO ${counts.INFO}，PASS ${counts.PASS}`);
if (counts.FAIL) console.log('FAIL 的项照 SKILL.md 处理完，再跑一次。「查不了」的 FAIL 要换账号或修好环境再跑，不能当作通过。');
process.exitCode = counts.FAIL ? 1 : 0;
