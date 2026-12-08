#!/usr/bin/env node
// Local self-hosted runners (Docker) for the AI review jobs of private repositories.
//
//   node local-runner.mjs status    what is running locally and what GitHub sees online, plus
//                                   warnings (RUNNER_STATUS_TOKEN, older image, containers of
//                                   repos not in the config)
//   node local-runner.mjs up        start Docker if needed, build the image if needed, start /
//                                   register the runner containers from the config
//   node local-runner.mjs ensure    up, then wait (up to 2 minutes) until GitHub shows every
//                                   repo's runners online; also prints RUNNER_STATUS_TOKEN warnings
//   node local-runner.mjs down      stop the containers (registrations stay; GitHub shows offline)
//   node local-runner.mjs rebuild   rebuild the image and recreate the configured repos' containers
//   node local-runner.mjs remove    remove every runner container and delete this machine's
//                                   registrations (uninstall)
//   node local-runner.mjs prune     remove the containers and registrations of repos that are no
//                                   longer in the config (e.g. a repo about to go public)
//   node local-runner.mjs set-status-token <account>
//                                   store the route job's token (clipboard, or --stdin) as the
//                                   RUNNER_STATUS_TOKEN secret of that account's repos and record
//                                   its expiry (status-token.json next to the config)
//
// up / ensure also repair and clean up: a container whose GitHub registration is gone (GitHub
// deletes runners that were offline for 14 days) is recreated; containers beyond `count` or
// with an old name are removed; a configured repo that turned public loses its runners.
// Only this machine's runners are touched: their names start with `<hostname>-slr-`.
// A problem with one repo or container does not stop up / ensure / prune / remove: they end with
// the problems they met and exit 1 when there were any; the success line is printed only when
// there were none. Warnings never change the exit code. Docker not starting, docker ps or the
// image build failing, and config errors (exit 2) stop a command at once.
//
// Config: %USERPROFILE%\.synchain-runner\runners.json (or $SYNCHAIN_RUNNER_CONFIG), see
// runners.example.json next to this file. It names private repositories, so it stays on this
// machine and never goes into this public repository.
//
// Needs: Docker (Docker Desktop on Windows / macOS), gh logged in to every account named in the
// config (gh auth login; gh auth token --user <account> must work), Node 18+.
// The script never prints a token. A registration token goes into its container on docker
// exec's stdin, never into argv, the container's config or a file on this machine.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(realpathSync(fileURLToPath(import.meta.url)));
const DOCKER_DIR = join(HERE, 'docker');
const CONFIG = process.env.SYNCHAIN_RUNNER_CONFIG || join(homedir(), '.synchain-runner', 'runners.json');
// Per account: when its RUNNER_STATUS_TOKEN expires and which repos it was checked against.
// Never a token value.
const TOKEN_RECORD = join(dirname(CONFIG), 'status-token.json');
const PUBLIC_HOWTO = `see "仓库要改成 public 之前" in ${join(HERE, 'SKILL.md')}`;
const PREFIX = 'slr';                      // container names: slr-<owner>--<repo>-<n>
// GitHub runner name = `${HOST}-${container name}`, so a runner of this machine is recognisable.
const HOST = hostname().toLowerCase().replace(/[^a-z0-9-]/g, '-');
const isMine = (runner) => runner.name.startsWith(`${HOST}-${PREFIX}-`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DAY = 24 * 3600 * 1000;
const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const first = (s) => s.split('\n')[0];

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 << 20, ...opts });
  return { code: r.status ?? (r.error ? 127 : 1), out: (r.stdout || '').trim(), err: (r.stderr || '').trim() || (r.error ? String(r.error) : '') };
}
function die(msg, code = 1) { console.error(`local-runner: ${msg}`); process.exit(code); }

// allowEmpty: status, prune and remove also work with `"repos": []` (e.g. the last repo was
// deleted from the config before it goes public).
function loadConfig({ allowEmpty = false } = {}) {
  if (!existsSync(CONFIG)) {
    die(`no config at ${CONFIG}. Copy ${join(HERE, 'runners.example.json')} there and list your PRIVATE repos.`, 2);
  }
  let c;
  try { c = JSON.parse(readFileSync(CONFIG, 'utf8')); } catch (e) { die(`cannot read ${CONFIG}: ${e.message}`, 2); }
  if (!c || typeof c !== 'object' || Array.isArray(c)) die(`${CONFIG} must hold a JSON object`, 2);
  c.label ||= 'synchain-local';
  if (!/^[A-Za-z0-9._-]+$/.test(c.label)) die(`label "${c.label}" is not a plain label`, 2);
  if (!Array.isArray(c.repos) || (!c.repos.length && !allowEmpty)) die('config has no repos', 2);
  for (const r of c.repos) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) die(`each entry of "repos" must be an object, got ${JSON.stringify(r)}`, 2);
    if (!REPO_RE.test(r.repo || '')) die(`bad repo "${r.repo}"`, 2);
    r.account ||= r.repo.split('/')[0];
    r.count = Math.max(1, Math.min(10, Number(r.count) || 1));
  }
  return c;
}

// The last lines of up / ensure / prune / remove: the warnings, then the success line, or the
// problems and exit code 1.
function finish(problems, warnings, success) {
  if (warnings.length) {
    console.log('\nwarnings:');
    for (const w of warnings) console.log(`  - ${w}`);
  }
  if (!problems.length) { console.log(success); return; }
  console.log('\nproblems:');
  for (const p of problems) console.log(`  - ${p}`);
  console.error(`local-runner: ${problems.length} problem(s), listed above`);
  process.exitCode = 1;
}

// gh's token for an account, or { error } when gh has none. It never dies: the caller reports
// the error for that repository and goes on with the others.
const logins = new Map();
function ghLogin(account) {
  if (!logins.has(account)) {
    const r = run('gh', ['auth', 'token', '--user', account]);
    logins.set(account, r.code === 0 && r.out ? { token: r.out }
      : { error: `gh has no token for account ${account}: run "gh auth login" for it (${first(r.err)})` });
  }
  return logins.get(account);
}
function gh(account, args, opts = {}) {
  const login = ghLogin(account);
  if (login.error) return { code: 1, out: '', err: login.error };
  return run('gh', args, { ...opts, env: { ...process.env, GH_TOKEN: login.token } });
}

// --- Docker -------------------------------------------------------------------------------
function dockerUp() { return run('docker', ['version', '--format', '{{.Server.Version}}']).code === 0; }

function dockerDesktopExe() {
  if (process.platform !== 'win32') return null;
  const cands = [
    join(process.env.LOCALAPPDATA || '', 'Programs', 'DockerDesktop', 'Docker Desktop.exe'),
    join(process.env.ProgramFiles || 'C:\\Program Files', 'Docker', 'Docker', 'Docker Desktop.exe'),
  ];
  return cands.find((p) => existsSync(p)) || null;
}

async function ensureDocker() {
  if (dockerUp()) return;
  console.log('Docker engine is not running; starting Docker Desktop ...');
  if (process.platform === 'win32') {
    const exe = dockerDesktopExe();
    if (!exe) die('Docker Desktop not found; start Docker yourself and run this again');
    // Detached so Docker Desktop outlives this script.
    spawnSync('powershell.exe', ['-NoProfile', '-Command', `Start-Process -FilePath '${exe.replace(/'/g, "''")}'`]);
  } else if (process.platform === 'darwin') {
    run('open', ['-a', 'Docker']);
  } else {
    die('Docker engine is not running; start it (e.g. sudo systemctl start docker) and run this again');
  }
  for (let i = 0; i < 90; i++) {           // up to 3 minutes
    await sleep(2000);
    if (dockerUp()) { console.log('Docker engine is up.'); return; }
  }
  die('Docker did not come up within 3 minutes');
}

// Every file of the build context (name and content), so any change to what goes into the
// image (Dockerfile, entrypoint.sh, job-started.sh, ...) gives a new tag.
function imageTag() {
  const h = createHash('sha256');
  const files = readdirSync(DOCKER_DIR, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name).sort();
  for (const f of files) {
    h.update(`${f}\0${createHash('sha256').update(readFileSync(join(DOCKER_DIR, f))).digest('hex')}\n`);
  }
  return `synchain-local-runner:${h.digest('hex').slice(0, 12)}`;
}

function ensureImage(force = false) {
  const tag = imageTag();
  if (!force && run('docker', ['image', 'inspect', tag]).code === 0) return tag;
  console.log(`building ${tag} ...`);
  const r = spawnSync('docker', ['build', '-t', tag, DOCKER_DIR], { stdio: 'inherit' });
  if (r.status !== 0) die('docker build failed');
  return tag;
}

// GitHub owner names cannot contain `--`, so owner and repo stay apart and names cannot collide.
function containerName(repo, n) {
  const slug = (s) => s.toLowerCase().replace(/[^a-z0-9_.-]/g, '-');
  const [owner, name] = repo.split('/');
  return `${PREFIX}-${slug(owner)}--${slug(name)}-${n}`;
}

// Dies when docker cannot list them: "no containers" must never be guessed from an error.
function containers() {
  const r = run('docker', ['ps', '-a', '--filter', 'label=synchain-runner=1', '--format',
    '{{.Names}}\t{{.State}}\t{{.Label "synchain-runner.repo"}}\t{{.Image}}\t{{.Label "synchain-runner.account"}}']);
  if (r.code !== 0) die(`cannot list the runner containers (docker ps failed): ${first(r.err)}`);
  return r.out.split('\n').filter(Boolean).map((l) => {
    const [name, state, repo, image, account] = l.split('\t');
    return { name, state, repo, image, account };
  });
}

// Seconds since the container was created (a fresh container may not have registered yet).
function containerAge(name) {
  const r = run('docker', ['inspect', '-f', '{{.Created}}', name]);
  const t = Date.parse(r.out);
  return r.code === 0 && !Number.isNaN(t) ? (Date.now() - t) / 1000 : 0;
}

// Stop first: a runner that gets SIGTERM closes its session on GitHub. After `rm -f` alone the
// session lingers for minutes and a re-registered runner of the same name sees "A session for
// this runner already exists" until it expires. A busy runner finishes or abandons its job
// within the 60 s. Returns the problems.
function stopAndRemove(list) {
  if (!list.length) return [];
  const names = list.map((c) => c.name);
  run('docker', ['stop', '-t', '60', ...names]);
  const rm = run('docker', ['rm', '-f', ...names]);
  if (rm.code !== 0) {
    const p = `docker rm failed for ${names.join(', ')}: ${first(rm.err)}`;
    console.log(p);
    return [p];
  }
  for (const name of names) console.log(`${name}: removed`);
  return [];
}

// Deletes this machine's GitHub registrations of a repo: those of the named containers, or all
// of them when names is null. `g` is githubRunners() of the repo. Returns the problems.
function deregister(r, g, names = null) {
  if (names && !names.length) return [];
  if (g.error) {
    const p = `${r.repo}: cannot list its runners as ${r.account} (${g.error}); delete this machine's ` +
      'registrations by hand: Settings > Actions > Runners';
    console.log(p);
    return [p];
  }
  const want = names && new Set(names.map((n) => `${HOST}-${n}`));
  const problems = [];
  for (const x of g.list.filter((x) => isMine(x) && (!want || want.has(x.name)))) {
    const d = gh(r.account, ['api', '-X', 'DELETE', `repos/${r.repo}/actions/runners/${x.id}`]);
    const msg = `${r.repo}: registration ${x.name} ${d.code === 0 ? 'deleted' : 'delete failed: ' + first(d.err)}`;
    console.log(msg);
    if (d.code !== 0) problems.push(msg);
  }
  return problems;
}

// Registrations of containers whose repo is no longer in the config. The gh account is the one
// recorded on the container, else that of a configured repo with the same owner, else the owner.
// Call after the containers are removed. Returns the problems.
function deregisterOrphans(cfg, orphans) {
  const byRepo = new Map();
  for (const c of orphans) byRepo.set(c.repo, [...(byRepo.get(c.repo) || []), c]);
  const problems = [];
  for (const [repo, list] of byRepo) {
    if (!REPO_RE.test(repo || '')) {
      const p = `${list.map((c) => c.name).join(', ')}: no repository label; delete their registrations by hand (Settings > Actions > Runners)`;
      console.log(p);
      problems.push(p);
      continue;
    }
    const owner = repo.split('/')[0];
    const account = list.find((c) => c.account)?.account
      || cfg.repos.find((x) => x.repo.split('/')[0].toLowerCase() === owner.toLowerCase())?.account
      || owner;
    const r = { repo, account };
    problems.push(...deregister(r, githubRunners(r, cfg.label)));
  }
  return problems;
}

// --- GitHub -------------------------------------------------------------------------------
function githubRunners(r, label) {
  const q = gh(r.account, ['api', '--paginate', `repos/${r.repo}/actions/runners?per_page=100`,
    '--jq', '.runners[] | [.id, .name, .status, (.busy|tostring), ([.labels[].name | ascii_downcase] | join(","))] | @tsv']);
  if (q.code !== 0) return { error: first(q.err) };
  const list = q.out.split('\n').filter(Boolean).map((l) => {
    const [id, name, status, busy, labels] = l.split('\t');
    return { id, name, status, busy: busy === 'true', labels: labels.split(',') };
  }).filter((x) => x.labels.includes(label.toLowerCase()));
  return { list };
}

// { token } or { error }; a failure costs only this container.
function registrationToken(r) {
  const q = gh(r.account, ['api', '-X', 'POST', `repos/${r.repo}/actions/runners/registration-token`, '--jq', '.token']);
  if (q.code !== 0 || !q.out) return { error: `${first(q.err) || 'empty answer'}; ${r.account} needs admin on ${r.repo}` };
  return { token: q.out };
}

// true = private, false = public, null = could not tell (API error): never act on null.
function checkPrivate(r) {
  const q = gh(r.account, ['api', `repos/${r.repo}`, '--jq', '.private']);
  if (q.code !== 0) { console.log(`${r.repo}: cannot read the repository as ${r.account}: ${first(q.err)}`); return null; }
  return q.out === 'true';
}

// --- RUNNER_STATUS_TOKEN record and health ---------------------------------------------------
function readTokenRecord() {
  if (!existsSync(TOKEN_RECORD)) return {};
  try {
    const rec = JSON.parse(readFileSync(TOKEN_RECORD, 'utf8'));
    return rec && typeof rec === 'object' && !Array.isArray(rec) ? rec : {};
  } catch {
    return {};
  }
}

// GitHub sends a fine-grained token's expiry as e.g. "2027-01-31 23:59:59 UTC". ISO when it can
// be read, else the raw text (status then says it is unreadable).
function isoExpiry(raw) {
  const s = raw.trim();
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)\s*(UTC|GMT|Z|[+-]\d{2}:?\d{2})?$/i.exec(s);
  const zone = !m || !m[3] || /^(utc|gmt|z)$/i.test(m[3]) ? 'Z' : m[3].replace(/^([+-]\d{2}):?(\d{2})$/, '$1:$2');
  const t = m ? Date.parse(`${m[1]}T${m[2]}${zone}`) : Date.parse(s);
  return Number.isNaN(t) ? s : new Date(t).toISOString();
}

// Warnings only: route needs RUNNER_STATUS_TOKEN to see the local runners, and without it every
// review of the repo runs on GitHub-hosted runners (billed).
function tokenWarnings(privateRepos) {
  const warnings = [];
  const record = readTokenRecord();
  const now = Date.now();
  for (const account of [...new Set(privateRepos.map((r) => r.account))]) {
    // A hand-edited record of another shape counts as no record (warnings must never crash).
    const rec = record[account] && typeof record[account] === 'object' && !Array.isArray(record[account]) ? record[account] : null;
    const renew = `create a new token and run "set-status-token ${account}"`;
    if (!rec) {
      warnings.push(`${account}: no RUNNER_STATUS_TOKEN record, so its expiry is unknown; run "set-status-token ${account}" next time the token is renewed`);
    } else {
      const exp = rec.expires ?? null;
      const t = exp === null ? null : typeof exp === 'string' ? Date.parse(exp) : NaN;
      if (Number.isNaN(t)) {
        warnings.push(`${account}: the recorded RUNNER_STATUS_TOKEN expiry ${JSON.stringify(exp)} is unreadable`);
      } else if (t !== null && t <= now) {
        warnings.push(`${account}: RUNNER_STATUS_TOKEN expired on ${exp.slice(0, 10)}; route cannot see the local runners, so its reviews run on GitHub-hosted runners; ${renew}`);
      } else if (t !== null && t - now < 14 * DAY) {
        warnings.push(`${account}: RUNNER_STATUS_TOKEN expires on ${exp.slice(0, 10)} (in ${Math.ceil((t - now) / DAY)} day(s)); ${renew}`);
      }
      const covered = new Set((Array.isArray(rec.repos) ? rec.repos : []).map((x) => String(x).toLowerCase()));
      for (const r of privateRepos.filter((x) => x.account === account && !covered.has(x.repo.toLowerCase()))) {
        warnings.push(`${r.repo}: not among the repos the ${account} RUNNER_STATUS_TOKEN was checked against and stored in` +
          ` (set ${String(rec.set_at || '?').slice(0, 10)}); give the token access to it and run "set-status-token ${account}"`);
      }
    }
  }
  for (const r of privateRepos) {
    const q = gh(r.account, ['api', '--paginate', `repos/${r.repo}/actions/secrets?per_page=100`, '--jq', '.secrets[].name']);
    if (q.code !== 0) {
      warnings.push(`${r.repo}: could not check its RUNNER_STATUS_TOKEN secret (${first(q.err)})`);
    } else if (!q.out.split('\n').includes('RUNNER_STATUS_TOKEN')) {
      warnings.push(`${r.repo}: no RUNNER_STATUS_TOKEN secret, so route cannot see the local runners; run "set-status-token ${r.account}"`);
    }
  }
  return warnings;
}

// A container on an older image lacks the later changes to docker/ (security fixes included)
// until it is recreated; containers of repos no longer in the config still serve their repos.
const staleWarning = (n) => `${n} container(s) run an older image, without the current docker/ files; run "rebuild" to recreate them`;
// Jobs the job-started hook refused. GitHub shows such a job only as failed, without a log or
// annotation (the worker is killed before it uploads anything), so the hook also appends the
// reason to a file in the container (docker/entrypoint.sh creates it), read back here.
const REFUSED = 'synchain local runner refused a job:';
const REFUSED_LOG = '/var/log/synchain-runner/refused.log';
function refusalWarnings(list) {
  const out = [];
  const since = Date.now() - 7 * DAY;
  for (const c of list) {
    const r = run('docker', ['exec', c.name, 'cat', REFUSED_LOG]);
    if (r.code !== 0) continue;
    const lines = r.out.split('\n').filter((l) => l.includes(REFUSED) && Date.parse(l.split(' ')[0]) >= since);
    if (lines.length) {
      out.push(`${c.name} refused ${lines.length} job(s) in the last 7 days (GitHub shows them only as failed jobs without a log; all of them: docker exec ${c.name} cat ${REFUSED_LOG}); latest: ${lines.at(-1).trim()}`);
    }
  }
  return out;
}
const orphanWarning = (list) => `not in the config: ${list.map((c) => c.name).join(', ')}; these containers can still take` +
  ' their repos\' jobs: run "prune" to remove them and their registrations';

// --- commands -----------------------------------------------------------------------------
// Creates and starts the container, then hands it the registration token on docker exec's
// stdin; entrypoint.sh waits for it (up to 120 s), registers, and deletes it. Returns a problem
// or null.
function create(r, name, tag, label) {
  const t = registrationToken(r);
  if (t.error) return `${name}: create failed (no registration token: ${t.error})`;
  const s = run('docker', ['run', '-d', '--restart', 'unless-stopped', '--name', name,
    '--label', 'synchain-runner=1', '--label', `synchain-runner.repo=${r.repo}`,
    '--label', `synchain-runner.account=${r.account}`,
    '-v', '/var/run/docker.sock:/var/run/docker.sock',
    '-e', `RUNNER_URL=https://github.com/${r.repo}`,
    '-e', `RUNNER_NAME=${HOST}-${name}`,
    '-e', `RUNNER_LABELS=${label}`,
    tag]);
  if (s.code !== 0) return `${name}: create failed: ${first(s.err)}`;
  const h = run('docker', ['exec', '-i', '-u', 'root', name, 'sh', '-c',
    'umask 077; cat > /run/synchain-reg-token.tmp && mv /run/synchain-reg-token.tmp /run/synchain-reg-token'],
  { input: t.token });
  if (h.code !== 0) {
    run('docker', ['rm', '-f', name]);
    return `${name}: create failed (could not hand the registration token over: ${first(h.err)}); container removed`;
  }
  console.log(`${name}: created`);
  return null;
}

async function up({ wait = false } = {}) {
  const cfg = loadConfig();
  await ensureDocker();
  const tag = ensureImage();
  const all = containers();
  const problems = [];
  const turnedPublic = [];
  const served = [];                       // private repos
  const waitFor = [];                      // private repos with at least one container
  let stale = 0;
  const problem = (p) => { console.log(p); problems.push(p); };
  for (const r of cfg.repos) {
    const priv = checkPrivate(r);
    if (priv === null) { problem(`${r.repo}: skipped, its visibility could not be read`); continue; }
    const g = githubRunners(r, cfg.label);
    const own = all.filter((c) => c.repo === r.repo);
    if (!priv) {
      // Fork PRs of a public repository could run code on this machine. (The job-started hook
      // refuses them too; this removes the runners themselves.)
      problems.push(...stopAndRemove(own), ...deregister(r, g));
      turnedPublic.push(r.repo);
      console.log(`\n!!! ${r.repo} is PUBLIC: its local runners were removed. Delete it from ${CONFIG}; ${PUBLIC_HOWTO}.\n`);
      continue;
    }
    served.push(r);
    const want = Array.from({ length: r.count }, (_, i) => containerName(r.repo, i + 1));
    // Containers of this repo with an old-style name or beyond `count`.
    const extra = own.filter((c) => !want.includes(c.name));
    problems.push(...stopAndRemove(extra), ...deregister(r, g, extra.map((c) => c.name)));
    let alive = 0;
    for (const name of want) {
      let c = all.find((x) => x.name === name);
      if (c && c.repo !== r.repo) {
        problem(`${name}: belongs to ${c.repo || 'no repository'}, not ${r.repo}; skipped (remove it by hand)`);
        continue;
      }
      if (c && !g.error && !g.list.some((x) => x.name === `${HOST}-${name}`) && containerAge(name) > 120) {
        // The registration is gone (deleted after 14 days offline, or by hand): the stored
        // credentials no longer work, so start over with a new registration.
        console.log(`${name}: no registration on GitHub any more; recreating`);
        run('docker', ['rm', '-f', name]);
        c = null;
      }
      if (c) {
        if (c.image !== tag) stale++;
        if (c.state === 'running') {
          console.log(`${name}: running`);
          alive++;
        } else {
          const s = run('docker', ['start', name]);
          if (s.code === 0) { console.log(`${name}: started`); alive++; } else problem(`${name}: start failed: ${first(s.err)}`);
        }
        continue;
      }
      const p = create(r, name, tag, cfg.label);
      if (p) problem(p); else alive++;
    }
    if (alive) waitFor.push(r);
  }
  const warnings = [];
  if (stale) warnings.push(staleWarning(stale));
  const known = new Set(cfg.repos.map((r) => r.repo));
  const orphans = all.filter((c) => !known.has(c.repo));
  if (orphans.length) warnings.push(orphanWarning(orphans));
  warnings.push(...refusalWarnings(containers().filter((c) => c.state === 'running')));
  const pubNote = turnedPublic.length ? ` ${turnedPublic.join(', ')} turned public: see the !!! lines above.` : '';
  if (!wait) {
    finish(problems, warnings, `all runner containers are up ("ensure" also waits until GitHub shows them online).${pubNote}`);
    return;
  }
  warnings.push(...tokenWarnings(served));
  console.log('waiting for GitHub to show the runners online ...');
  // A wall-clock limit, so the documented 2 minutes hold whatever the number of repos.
  const deadline = Date.now() + 120000;
  let missing = waitFor;
  for (;;) {
    missing = missing.filter((r) => {
      const g = githubRunners(r, cfg.label);
      return !(g.list && g.list.some((x) => isMine(x) && x.status === 'online'));
    });
    if (!missing.length || Date.now() >= deadline) break;
    await sleep(Math.min(3000, deadline - Date.now()));
  }
  for (const r of missing) problems.push(`${r.repo}: no online local runner after 2 minutes ("docker logs <container>" shows why)`);
  finish(problems, warnings, `all repositories have an online local runner.${pubNote}`);
}

function status() {
  const cfg = loadConfig({ allowEmpty: true });
  const docker = dockerUp();
  console.log(`docker engine: ${docker ? 'running' : 'NOT running'}`);
  const tag = docker ? imageTag() : null;
  const cs = docker ? containers() : [];
  const priv = [];
  let stale = 0;
  for (const r of cfg.repos) {
    const mine = cs.filter((c) => c.repo === r.repo);
    const running = mine.filter((c) => c.state === 'running').length;
    const g = githubRunners(r, cfg.label);
    const ours = g.error ? [] : g.list.filter(isMine);
    const gsum = g.error ? `GitHub: error (${g.error})`
      : `GitHub: ${ours.filter((x) => x.status === 'online').length} online` +
        ` (${ours.filter((x) => x.busy).length} busy), ${ours.filter((x) => x.status !== 'online').length} offline`;
    const old = mine.filter((c) => c.image !== tag).length;
    stale += old;
    const p = checkPrivate(r);
    if (p) priv.push(r);
    const pub = p === false ? `  PUBLIC! run "up" to remove its runners; ${PUBLIC_HOWTO}` : '';
    console.log(`${r.repo}: containers ${running}/${r.count} running${old ? `, ${old} on an older image` : ''}; ${gsum}${pub}`);
  }
  const known = new Set(cfg.repos.map((r) => r.repo));
  const orphans = cs.filter((c) => !known.has(c.repo));
  const warnings = [];
  if (stale) warnings.push(staleWarning(stale));
  if (orphans.length) warnings.push(orphanWarning(orphans));
  warnings.push(...refusalWarnings(cs.filter((c) => c.state === 'running')));
  warnings.push(...tokenWarnings(priv));
  if (warnings.length) {
    console.log('\nwarnings:');
    for (const w of warnings) console.log(`  - ${w}`);
  }
}

function down() {
  if (!dockerUp()) { console.log('Docker is not running, so no runner container is running.'); return; }
  // Everything that may run or come back: running, restarting, paused.
  const names = containers().filter((c) => c.state !== 'exited' && c.state !== 'created').map((c) => c.name);
  if (!names.length) { console.log('no running runner containers'); return; }
  const r = run('docker', ['stop', '-t', '60', ...names]);
  if (r.code === 0) console.log(`stopped ${names.length} container(s)`);
  else { console.error(`local-runner: docker stop failed: ${first(r.err)}`); process.exitCode = 1; }
}

// Uninstall: every runner container, including those of repos no longer in the config, and
// this machine's registrations of all of them. Containers go first.
function removeAll() {
  const cfg = loadConfig({ allowEmpty: true });
  const known = new Set(cfg.repos.map((r) => r.repo));
  const cs = containers();
  const problems = stopAndRemove(cs);
  if (!problems.length) console.log(`removed ${cs.length} container(s)`);
  for (const r of cfg.repos) problems.push(...deregister(r, githubRunners(r, cfg.label)));
  problems.push(...deregisterOrphans(cfg, cs.filter((c) => !known.has(c.repo))));
  finish(problems, [], "removed every runner container and this machine's registrations.");
}

// Containers whose repo is no longer in the config: stop and remove them, then delete their
// registrations. The containers go first, so a GitHub error cannot keep the runner of a repo
// about to go public alive.
function prune() {
  const cfg = loadConfig({ allowEmpty: true });
  const known = new Set(cfg.repos.map((r) => r.repo));
  const orphans = containers().filter((c) => !known.has(c.repo));
  if (!orphans.length) { console.log('nothing to prune'); return; }
  const problems = stopAndRemove(orphans);
  problems.push(...deregisterOrphans(cfg, orphans));
  finish(problems, [], `pruned ${orphans.length} container(s) and their registrations.`);
}

// Recreates the containers of the configured repos on a freshly built image. Nothing is removed
// unless every configured repo can be served again afterwards.
async function rebuild() {
  const cfg = loadConfig();
  await ensureDocker();
  const bad = [];
  for (const r of cfg.repos) {
    const priv = checkPrivate(r);
    if (priv === null) { bad.push(`${r.repo}: its visibility could not be read`); continue; }
    if (!priv) { bad.push(`${r.repo}: is PUBLIC; run "up" (it removes its runners) and delete it from the config`); continue; }
    const g = githubRunners(r, cfg.label);
    if (g.error) bad.push(`${r.repo}: cannot list its runners as ${r.account} (${g.error})`);
  }
  if (bad.length) {
    console.log('rebuild preflight failed:');
    for (const b of bad) console.log(`  - ${b}`);
    die('rebuild: nothing was changed');
  }
  ensureImage(true);
  const known = new Set(cfg.repos.map((r) => r.repo));
  const cs = containers();
  // Registrations are replaced by name (config.sh --replace), so they are not deleted here.
  const problems = stopAndRemove(cs.filter((c) => known.has(c.repo)));
  if (problems.length) { for (const p of problems) console.log(p); die('rebuild: could not remove the old containers'); }
  const orphans = cs.filter((c) => !known.has(c.repo));
  if (orphans.length) console.log(`note: not in the config, left for "prune": ${orphans.map((c) => c.name).join(', ')}`);
  await up({ wait: true });
}

// Stores the route job's token as RUNNER_STATUS_TOKEN in every configured repo of one account.
// The token is read from the Windows clipboard (or stdin with --stdin), checked against
// each repo's runner list, and handed to gh on stdin; it is never printed or put in argv.
// The check's response tells when the token expires; that date and the repos it was stored in
// are recorded in status-token.json next to the config, for status / ensure to warn about.
// Exit code 1 when any repo failed the check or the secret write.
async function setStatusToken(account) {
  const cfg = loadConfig();
  const repos = cfg.repos.filter((r) => r.account === account);
  if (!repos.length) die(`no repos for account ${account} in ${CONFIG}`, 2);
  // Before the token is read, so a missing login leaves it in the clipboard for the next try.
  const login = ghLogin(account);
  if (login.error) die(login.error);
  // Default: the clipboard (Windows). --stdin reads a piped token instead; it is opt-in because
  // shells that run commands for an agent hand the script a stdin that is neither a TTY nor
  // the token.
  let token = '';
  if (process.argv.includes('--stdin')) {
    for await (const chunk of process.stdin) token += chunk;
  } else if (process.platform === 'win32') {
    token = run('powershell.exe', ['-NoProfile', '-Command', 'Get-Clipboard -Raw']).out;
  } else {
    die('pipe the token in with --stdin (clipboard reading is Windows-only)', 2);
  }
  const fromClipboard = !process.argv.includes('--stdin');
  token = token.trim();
  if (/^(ghp_|gho_|ghu_|ghs_)/.test(token)) die('that is not a fine-grained token: create one with only Administration: Read-only (see SKILL.md)', 2);
  if (!/^github_pat_[A-Za-z0-9_]+$/.test(token)) die('no token found: copy the new fine-grained token to the clipboard first (or pipe it with --stdin)', 2);
  let expires = null;
  const stored = [];                       // passed the check and the secret now holds this token
  const failed = [];
  for (const r of repos) {
    // -i: the response headers carry the token's expiry (no header = the token does not expire).
    const chk = run('gh', ['api', '-i', `repos/${r.repo}/actions/runners?per_page=1`],
      { env: { ...process.env, GH_TOKEN: token } });
    if (chk.code !== 0) {
      console.log(`${r.repo}: token cannot list runners (needs Administration read-only on this repo): ${first(chk.err)}`);
      failed.push(r.repo);
      continue;
    }
    const m = /^github-authentication-token-expiration:[ \t]*([^\r\n]*)/im.exec(chk.out);
    expires = m ? isoExpiry(m[1]) : null;
    const s = run('gh', ['secret', 'set', 'RUNNER_STATUS_TOKEN', '-R', r.repo],
      { input: token, env: { ...process.env, GH_TOKEN: login.token } });
    console.log(`${r.repo}: ${s.code === 0 ? 'RUNNER_STATUS_TOKEN set' : 'secret set failed: ' + first(s.err)}`);
    if (s.code === 0) stored.push(r.repo); else failed.push(r.repo);
  }
  if (fromClipboard) {
    run('powershell.exe', ['-NoProfile', '-Command', 'Set-Clipboard -Value $null']);
    console.log('clipboard cleared');
  }
  // Only repos whose secret now holds this token are recorded, so status / ensure keep warning
  // about the others (their secret is missing or holds an older token).
  if (stored.length) {
    const record = readTokenRecord();
    record[account] = { expires, repos: stored, set_at: new Date().toISOString() };
    writeFileSync(TOKEN_RECORD, `${JSON.stringify(record, null, 2)}\n`);
    console.log(`recorded in ${TOKEN_RECORD}: ${expires ? `expires ${expires}` : 'no expiry'}, stored in ${stored.length} of ${repos.length} repo(s)`);
  } else {
    console.log(`the token was stored in none of the repos; ${TOKEN_RECORD} left unchanged`);
  }
  if (failed.length) {
    console.error(`local-runner: ${failed.length} repo(s) not updated: ${failed.join(', ')} (see above); fix that and run this again`);
    process.exitCode = 1;
  }
}

const cmd = process.argv[2];
switch (cmd) {
  case 'set-status-token': {
    const account = process.argv[3];
    if (!account) die('usage: node local-runner.mjs set-status-token <account>', 2);
    await setStatusToken(account);
    break;
  }
  case 'status': status(); break;
  case 'up': await up(); break;
  case 'ensure': await up({ wait: true }); break;
  case 'down': down(); break;
  case 'rebuild': await rebuild(); break;
  case 'remove': loadConfig({ allowEmpty: true }); await ensureDocker(); removeAll(); break;
  case 'prune': loadConfig({ allowEmpty: true }); await ensureDocker(); prune(); break;
  default:
    console.log('usage: node local-runner.mjs status|up|ensure|down|rebuild|remove|prune|set-status-token <account>');
    process.exit(cmd ? 2 : 0);
}
