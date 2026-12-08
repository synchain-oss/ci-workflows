#!/usr/bin/env node
// Read-only checklist for turning a private repository public (SKILL.md next to this file).
//
//   node check-public.mjs <owner/repo> [--account <gh account>] [--clone <local clone>] [--scan-history]
//
//   --account       gh account that queries GitHub. Default: the owner; when gh has no account of
//                   that name (an organization, say) and --account is not given, gh's active account.
//   --clone         read the workflow files from this local clone (its checked-out branch) instead
//                   of the default branch on GitHub, and list sensitive file names in its history.
//   --scan-history  mirror-clone the repository into a temporary directory, run gitleaks on its whole
//                   history (with --redact), list sensitive file names, then delete the directory.
//
// One PASS / INFO / WARN / FAIL line per item, then a summary. Exit code 1 when anything FAILs,
// 2 on bad usage.
//
// The script changes nothing: every GitHub request is a GET (gh() refuses -X, -f, -F, --input),
// Docker is only asked for version / ps plus one throwaway gitleaks container, and git only clones
// into the temporary directory and reads logs. It never prints a token: gh gets it through the
// environment, and gitleaks findings are reported as counts, rule ids and locations only.
//
// Needs: Node 18+, gh logged in (gh auth token --user <account> must work); Docker for the
// container check and --scan-history; git for the history file-name check.

import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const CONFIG = process.env.SYNCHAIN_RUNNER_CONFIG || join(homedir(), '.synchain-runner', 'runners.json');
const CENTRAL = /Synchain-oss\/ci-workflows\/\.github\/workflows\//i;
const GITLEAKS = 'zricethezav/gitleaks:latest';
const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
// gh api arguments that turn a request into a write (or give it a body). gh() refuses them.
const WRITE_ARG = /^(?:-X.*|--method(?:=.*)?|-[fF].*|--(?:raw-)?field(?:=.*)?|--input(?:=.*)?)$/;
// File names that usually hold credentials; *.example / *.sample / ... are templates.
const SENSITIVE = /(^|\/)(\.env(\.[^/]+)?|\.envrc|[^/]+\.(pem|key|p12|pfx|jks|keystore|ppk|kdbx|ovpn)|id_(rsa|dsa|ecdsa|ed25519)|[^/]*credentials[^/]*\.json|service[-_]?account[^/]*\.json|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.htpasswd)$/i;
const TEMPLATE = /\.(example|sample|template|dist|defaults?)$/i;

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 256 << 20, ...opts });
  return {
    code: r.status ?? (r.error ? 127 : 1),
    raw: r.stdout || '',
    out: (r.stdout || '').trim(),
    err: (r.stderr || '').trim() || (r.error ? String(r.error) : ''),
  };
}
const firstLine = (s) => String(s || '').split('\n')[0].trim();
const lastLine = (s) => String(s || '').trim().split('\n').pop().trim();
const short = (s, n = 110) => (s.length > n ? `${s.slice(0, n - 3)}...` : s);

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
// Every check runs inside guard(): an unexpected error becomes a WARN, never a crash.
function guard(item, fn) {
  try { fn(); } catch (e) { report('WARN', item, `检查出错：${firstLine(e?.message || e)}`); }
}

// --- GitHub (read-only) -------------------------------------------------------------------
let token = null;
let account = null;

// Returns a note for the report, or null when the requested account just worked.
function setupAuth(wanted, explicit) {
  const t = run('gh', ['auth', 'token', '--user', wanted]);
  if (t.code === 0 && t.out) { token = t.out; account = wanted; return null; }
  if (explicit) return { level: 'WARN', msg: `gh 里没有账号 ${wanted}（先 gh auth login 登录它）；GitHub 上的检查全部跳过` };
  const a = run('gh', ['auth', 'token']);
  if (a.code !== 0 || !a.out) return { level: 'WARN', msg: `gh 里没有账号 ${wanted}，也没有登录的账号（gh auth login）；GitHub 上的检查全部跳过` };
  token = a.out;
  const who = gh(['api', 'user', '--jq', '.login']);
  account = who.code === 0 && who.out ? who.out : 'gh 当前账号';
  return { level: 'INFO', msg: `gh 里没有账号 ${wanted}，改用当前账号 ${account}（要换就加 --account）` };
}

function gh(args, opts = {}) {
  if (args[0] === 'api' && args.some((a) => WRITE_ARG.test(a))) {
    throw new Error(`refusing a non-GET request (gh ${args.slice(0, 3).join(' ')})`);
  }
  if (!token) return { code: 1, raw: '', out: '', err: 'no gh token' };
  return run('gh', args, {
    ...opts,
    env: { ...process.env, GH_TOKEN: token, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' },
  });
}

function api(path, { jq, paginate = false, raw = false } = {}) {
  const args = ['api'];
  if (paginate) args.push('--paginate');
  if (raw) args.push('-H', 'Accept: application/vnd.github.raw+json');
  args.push(path);
  if (jq) args.push('--jq', jq);
  const r = gh(args);
  if (r.code === 0) return { ok: true, out: r.out, raw: r.raw };
  const m = /HTTP (\d{3})/.exec(r.err);
  return { ok: false, status: m ? Number(m[1]) : 0, err: firstLine(r.err) || `gh exit ${r.code}` };
}
const lines = (s) => s.split('\n').map((x) => x.trim()).filter(Boolean);

// --- state shared by the checks -----------------------------------------------------------
const opts = parseArgs(process.argv.slice(2));
const owner = opts.repo.split('/')[0];
let repo = null;          // { full, private, ownerType, admin, branch } once the repository was read
const names = new Set([opts.repo.toLowerCase()]);   // input name and GitHub's current name

// --- 1. visibility ------------------------------------------------------------------------
function checkVisibility(authNote) {
  const item = '可见性';
  if (!token) return report('WARN', item, authNote?.msg || 'gh 没有可用的 token；GitHub 上的检查全部跳过');
  if (authNote) report(authNote.level, 'gh 账号', authNote.msg);
  const r = api(`repos/${opts.repo}`, {
    jq: '[.full_name, (.private|tostring), .owner.type, ((.permissions.admin // false)|tostring), .default_branch] | @tsv',
  });
  if (!r.ok) return report('WARN', item, `${account} 读不到 ${opts.repo}（${r.err}）；GitHub 上的检查全部跳过`);
  const [full, priv, ownerType, admin, branch] = r.out.split('\t');
  repo = { full, private: priv === 'true', ownerType, admin: admin === 'true', branch };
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
  if (!repo) return report('WARN', item, '跳过，读不到仓库');
  const r = api(`repos/${repo.full}/actions/runners?per_page=100`, {
    paginate: true, jq: '.runners[] | [.name, .status, ([.labels[].name] | join(","))] | @tsv',
  });
  if (!r.ok) {
    const why = r.status === 403 || r.status === 404
      ? `${account} 没有权限列 runner（要仓库 admin；fine-grained token 要 Administration: read）`
      : r.err;
    return report('WARN', item, `查不了。${why}`);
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
  if (!r.ok) return report('WARN', item, `查不了 ${org} 的 runner group。要组织 admin，gh 的 token 还要带 admin:org scope（gh auth refresh -s admin:org）。${r.err}`);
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

function checkContainers() {
  const item = '本机容器';
  const v = dockerUp();
  if (v.code !== 0) return report('WARN', item, `Docker 没运行或没装，查不了本机的 runner 容器（${short(lastLine(v.err), 90)}）。开了 Docker 再跑一次`);
  // Same label local-runner.mjs sets; compared case-insensitively against both repository names.
  const r = run('docker', ['ps', '-a', '--filter', 'label=synchain-runner.repo',
    '--format', '{{.Names}}\t{{.State}}\t{{.Label "synchain-runner.repo"}}']);
  if (r.code !== 0) return report('WARN', item, `docker ps 失败：${firstLine(r.err)}`);
  const mine = lines(r.out).map((l) => l.split('\t')).filter(([, , rp]) => names.has(String(rp || '').toLowerCase()));
  if (!mine.length) return report('PASS', item, '本机没有这个仓库的 runner 容器');
  report('FAIL', item, `本机有 ${mine.length} 个这个仓库的 runner 容器。从 runners.json 删掉这个仓库，再跑 local-runner.mjs prune`,
    mine.map(([n, s]) => `${n}（${s}）`));
}

// --- 4. local runner config ---------------------------------------------------------------
function checkConfig() {
  const item = 'runners.json';
  if (!existsSync(CONFIG)) return report('PASS', item, `没有 ${CONFIG}，本机没装 local-runner`);
  let c;
  try { c = JSON.parse(readFileSync(CONFIG, 'utf8').replace(/^﻿/, '')); } catch (e) {
    return report('WARN', item, `读不了 ${CONFIG}：${firstLine(e.message)}`);
  }
  const hit = (Array.isArray(c?.repos) ? c.repos : []).some((r) => names.has(String(r?.repo || '').toLowerCase()));
  if (!hit) return report('PASS', item, `${CONFIG} 里没有这个仓库`);
  report('FAIL', item, `${CONFIG} 里还有这个仓库。从 repos 里删掉它，再跑 local-runner.mjs prune（它是唯一的仓库时见 SKILL.md）`);
}

// --- 5. workflow files --------------------------------------------------------------------
function loadWorkflows() {
  if (opts.clone) {
    if (!existsSync(opts.clone)) {
      report('WARN', 'workflow', `--clone 目录不存在：${opts.clone}。改读 GitHub 上的默认分支`);
    } else {
      const dir = join(opts.clone, '.github', 'workflows');
      const b = run('git', ['-C', opts.clone, 'rev-parse', '--abbrev-ref', 'HEAD']);
      const source = `本地克隆 ${opts.clone}${b.code === 0 ? `，分支 ${b.out}` : ''}`;
      if (!existsSync(dir)) return { files: [], source };
      const files = readdirSync(dir).filter((n) => /\.ya?ml$/i.test(n))
        .map((n) => ({ name: `.github/workflows/${n}`, text: readFileSync(join(dir, n), 'utf8') }));
      return { files, source };
    }
  }
  if (!repo) return { error: '读不到仓库' };
  const source = `GitHub 上的默认分支 ${repo.branch}`;
  const l = api(`repos/${repo.full}/contents/.github/workflows`, { jq: '.[] | select(.type == "file") | .path' });
  if (!l.ok) return l.status === 404 ? { files: [], source } : { error: l.err };
  const files = [];
  const missed = [];
  for (const p of lines(l.out).filter((x) => /\.ya?ml$/i.test(x))) {
    const c = api(`repos/${repo.full}/contents/${p.split('/').map(encodeURIComponent).join('/')}`, { raw: true });
    if (c.ok) files.push({ name: p, text: c.raw }); else missed.push(`${p}：${c.err}`);
  }
  return { files, missed, source };
}

// Event names under the top-level `on:` (block map, list, flow list or a single name).
function triggers(ls) {
  const out = new Set();
  for (let i = 0; i < ls.length; i++) {
    const m = /^(?:on|"on"|'on'|true):\s*(.*)$/.exec(ls[i]);
    if (!m) continue;
    const rest = m[1].replace(/#.*$/, '').trim();
    if (rest) {
      for (const t of rest.replace(/[[\]{}]/g, '').split(',')) {
        const k = t.split(':')[0].trim();
        if (k) out.add(k);
      }
      return out;
    }
    let ind = null;
    for (let j = i + 1; j < ls.length; j++) {
      const l = ls[j];
      if (!l.trim() || /^\s*#/.test(l)) continue;
      if (!/^\s/.test(l)) break;
      const k = /^(\s+)(?:-\s*)?([A-Za-z_]+)\s*(?::|$)/.exec(l);
      if (!k) continue;
      ind ??= k[1].length;
      if (k[1].length === ind) out.add(k[2]);
    }
    return out;
  }
  return out;
}

const PR_CHECKOUT = [
  /^\s*-?\s*(ref|repository)\s*:.*(pull_request\.head\.|github\.head_ref|refs\/pull\/|merge_commit_sha)/,
  /\bgh\s+pr\s+checkout\b/,
  /\bgit\s+(fetch|checkout|pull|switch)\b.*(pull\/|head_ref|pull_request\.head\.)/,
];

function checkWorkflows() {
  const item = 'workflow';
  const wf = loadWorkflows();
  if (wf.error) return report('WARN', item, `读不到 workflow 文件：${wf.error}`);
  if (wf.missed?.length) report('WARN', item, `${wf.missed.length} 个文件没读到`, wf.missed);
  if (!wf.files.length) return report('INFO', item, `没有 workflow 文件（${wf.source}）`);
  report('INFO', item, `读了 ${wf.files.length} 个文件（${wf.source}）`);

  const caller = [], callerOther = [], runsOn = [], selfHosted = [], prtOnly = [], prtCheckout = [];
  const comment = [], wfRun = [], aiDirect = [], debug = [], slim = [];
  const uses = new Map();   // owner/repo -> first place it is used
  for (const f of wf.files) {
    const ls = f.text.split(/\r?\n/);
    const at = (i) => `${f.name}:${i + 1}`;
    const live = (l) => l.trim() && !l.trim().startsWith('#');
    const central = CENTRAL.test(f.text);
    const trig = triggers(ls);
    const inRunsOn = new Set();
    const checkouts = [];
    ls.forEach((l, i) => {
      if (!live(l)) return;
      const t = l.trim();
      if (/^-?\s*runner:\s*['"]?(auto|local)\b/.test(t) || /^-?\s*fallback\s*:/.test(t)) {
        (central ? caller : callerOther).push(`${at(i)}  ${short(t)}`);
      }
      if (/runner_status_token/i.test(t)) caller.push(`${at(i)}  ${short(t)}`);
      const ro = /^(\s*)(?:-\s*)?runs-on\s*:(.*)$/.exec(l);
      if (ro) {
        let block = ro[2];
        inRunsOn.add(i);
        for (let j = i + 1; j < ls.length; j++) {
          const n = ls[j];
          if (n.trim() && !n.trim().startsWith('#') && n.search(/\S/) <= ro[1].length) break;
          block += `\n${n}`;
          inRunsOn.add(j);
        }
        if (/self-hosted/i.test(block.replace(/#.*$/gm, ''))) runsOn.push(`${at(i)}  ${short(t)}`);
      }
      if (/self-hosted/i.test(t.replace(/#.*$/, '')) && !inRunsOn.has(i)) selfHosted.push(`${at(i)}  ${short(t)}`);
      if (PR_CHECKOUT.some((re) => re.test(l))) checkouts.push(`${at(i)}  ${short(t)}`);
      if (/ACTIONS_(STEP|RUNNER)_DEBUG/.test(t)) debug.push(`${at(i)}  ${short(t)}`);
      if (/ubuntu-slim/.test(t)) slim.push(`${at(i)}  ${short(t)}`);
      const u = /^-?\s*uses\s*:\s*['"]?([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)[^@'"\s]*@/.exec(t);
      if (u && !uses.has(u[1].toLowerCase())) uses.set(u[1].toLowerCase(), { name: u[1], at: at(i) });
    });
    if (trig.has('pull_request_target')) {
      if (checkouts.length) prtCheckout.push(...checkouts); else prtOnly.push(f.name);
    }
    const anyone = ['issue_comment', 'issues', 'discussion', 'discussion_comment'].filter((e) => trig.has(e));
    if (anyone.length && !/author_association/.test(f.text)) comment.push(`${f.name}（${anyone.join(', ')}）`);
    if (trig.has('workflow_run') && /download-artifact/.test(f.text)) wfRun.push(f.name);
    // AI review outside the central workflows, on an event an outsider can cause while secrets
    // are available (a fork's pull_request gets no secrets, workflow_dispatch needs write access).
    const ai = /uses\s*:\s*['"]?[^\s'"]*(claude-code-action|pr-agent)|pragent\/pr-agent/i.test(f.text);
    const outside = ['pull_request_target', 'workflow_run', ...anyone].filter((e) => trig.has(e));
    const gated = /head\.repo\.full_name\s*==\s*github\.repository|author_association/.test(f.text);
    if (ai && outside.length && !central && !gated) {
      aiDirect.push(`${f.name}（${outside.join(', ')}）`);
    }
  }

  // WARN, not FAIL: the central route job sends a public repository to GitHub-hosted runners
  // whatever runner / fallback say, so these lines no longer do anything.
  if (caller.length) report('WARN', '调用方', '还写着本机 runner 的参数 runner、fallback、runner_status_token。中央 workflow 对 public 仓库一律走 GitHub runner，这几项已无作用，删掉保持整洁', caller);
  else report('PASS', '调用方', '没有 runner: auto|local、fallback、runner_status_token');
  if (callerOther.length) report('WARN', '调用方', '不调中央 workflow 的文件里有 runner: / fallback:，确认它们和本机 runner 无关', callerOther);
  if (runsOn.length) report('FAIL', 'runs-on', 'runs-on 里有 self-hosted。public 仓库不能用自托管 runner，改成 GitHub 的 runner', runsOn);
  else report('PASS', 'runs-on', 'runs-on 里没有 self-hosted');
  if (selfHosted.length) report('WARN', 'runs-on', 'runs-on 以外出现了 self-hosted（比如 matrix），确认没有 job 会跑到自托管 runner 上', selfHosted);
  if (prtCheckout.length) report('FAIL', 'pull_request_target', 'pull_request_target 的 workflow 里 checkout 了 PR 的代码。fork 作者能借它拿到 secret 和写权限，改成 pull_request 或不碰 PR 代码', prtCheckout);
  if (prtOnly.length) report('WARN', 'pull_request_target', '这些 workflow 用 pull_request_target（带 secret 和写权限跑）。确认它们不 checkout、不执行 PR 的代码', prtOnly);
  if (!prtCheckout.length && !prtOnly.length) report('PASS', 'pull_request_target', '没有 pull_request_target');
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

function gitleaks(mirror, outDir) {
  const item = 'gitleaks';
  if (dockerUp().code !== 0) return report('WARN', item, 'Docker 没运行，跑不了 gitleaks。开了 Docker 再加 --scan-history 跑一次');
  mkdirSync(outDir);
  try { chmodSync(outDir, 0o777); } catch { /* Windows: not needed */ }
  console.log('        （gitleaks 扫描全部历史，可能要几分钟）');
  const g = run('docker', ['run', '--rm', '-v', `${mirror}:/repo`, '-v', `${outDir}:/out`, GITLEAKS,
    'detect', '--source', '/repo', '--no-banner', '--redact', '--exit-code', '0',
    '--report-format', 'json', '--report-path', '/out/gitleaks.json'], { timeout: 30 * 60e3 });
  const file = join(outDir, 'gitleaks.json');
  if (g.code !== 0 || !existsSync(file)) return report('WARN', item, `gitleaks 没跑完：${short(lastLine(g.err) || `exit ${g.code}`, 160)}`);
  let found;
  try { found = JSON.parse(readFileSync(file, 'utf8') || '[]'); } catch (e) {
    return report('WARN', item, `读不了 gitleaks 的报告：${firstLine(e.message)}`);
  }
  if (!Array.isArray(found)) return report('WARN', item, 'gitleaks 的报告格式不对');
  if (!found.length) return report('PASS', item, '全部历史（所有分支、tag、PR refs）里没有发现密钥');
  const byRule = new Map();
  for (const f of found) byRule.set(f.RuleID, (byRule.get(f.RuleID) || 0) + 1);
  // Rule, file, line and commit only. Secret / Match are redacted anyway and never printed.
  const where = found.map((f) => `${f.RuleID}  ${f.File}:${f.StartLine}  ${String(f.Commit || '').slice(0, 10)}`);
  report('FAIL', item, `全部历史里有 ${found.length} 处疑似密钥（${[...byRule].map(([k, n]) => `${k} ×${n}`).join('，')}）。真密钥一律先轮换；改写历史由用户决定`, where);
}

function checkHistory() {
  if (!opts.scan) {
    if (opts.clone && existsSync(opts.clone)) {
      sensitiveFiles(opts.clone, '本地克隆的历史（只含这个克隆有的分支）');
    }
    return report('INFO', '历史', '没扫全部历史里的密钥。转之前加 --scan-history 跑一次');
  }
  if (!token) return report('WARN', '历史', '没有 gh token，clone 不了；跳过 --scan-history');
  const tmp = mkdtempSync(join(tmpdir(), 'check-public-'));
  const mirror = join(tmp, 'repo.git');
  try {
    console.log(`        （mirror clone ${repo?.full || opts.repo} 到临时目录）`);
    const c = gh(['repo', 'clone', repo?.full || opts.repo, mirror, '--', '--mirror', '--quiet'], { timeout: 30 * 60e3 });
    if (c.code !== 0) return report('WARN', '历史', `mirror clone 失败：${short(lastLine(c.err), 160)}`);
    sensitiveFiles(mirror, '全部历史（所有分支、tag、PR refs）');
    gitleaks(mirror, join(tmp, 'out'));
  } finally {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch { /* reported below */ }
    if (existsSync(tmp)) report('WARN', '历史', `临时目录没删掉，手动删：${tmp}`);
  }
}

// --- main ---------------------------------------------------------------------------------
console.log(`check-public: ${opts.repo}\n`);
const authNote = setupAuth(opts.account || owner, Boolean(opts.account));
guard('可见性', () => checkVisibility(authNote));
guard('runner 注册', checkRunners);
guard('组织 runner group', checkOrgRunnerGroups);
guard('本机容器', checkContainers);
guard('runners.json', checkConfig);
guard('workflow', checkWorkflows);
guard('secret', checkSecrets);
guard('Actions 设置', checkActionsSettings);
guard('历史', checkHistory);

console.log(`\n汇总：FAIL ${counts.FAIL}，WARN ${counts.WARN}，INFO ${counts.INFO}，PASS ${counts.PASS}`);
if (counts.FAIL) console.log('FAIL 的项照 SKILL.md 处理完，再跑一次。');
process.exitCode = counts.FAIL ? 1 : 0;
