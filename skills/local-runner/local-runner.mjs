#!/usr/bin/env node
// Local self-hosted runners (Docker) for the AI review jobs of private repositories.
//
//   node local-runner.mjs status    what is running locally and what GitHub sees online
//   node local-runner.mjs up        start Docker if needed, build the image if needed, start /
//                                   register the runner containers from the config
//   node local-runner.mjs ensure    up, then wait until GitHub shows every repo's runners online
//   node local-runner.mjs down      stop the containers (registrations stay; GitHub shows offline)
//   node local-runner.mjs rebuild   rebuild the image and recreate every container
//   node local-runner.mjs remove    remove the containers and delete their registrations
//   node local-runner.mjs set-status-token <account>
//                                   store the route job's token (clipboard, or --stdin) as the
//                                   RUNNER_STATUS_TOKEN secret of that account's repos
//
// Config: %USERPROFILE%\.synchain-runner\runners.json (or $SYNCHAIN_RUNNER_CONFIG), see
// runners.example.json next to this file. It names private repositories, so it stays on this
// machine and never goes into this public repository.
//
// Needs: Docker (Docker Desktop on Windows / macOS), gh logged in to every account named in the
// config (gh auth login; gh auth token --user <account> must work), Node 18+.
// The script never prints a token: registration tokens go to docker through the environment.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(realpathSync(fileURLToPath(import.meta.url)));
const DOCKER_DIR = join(HERE, 'docker');
const CONFIG = process.env.SYNCHAIN_RUNNER_CONFIG || join(homedir(), '.synchain-runner', 'runners.json');
const PREFIX = 'slr';                      // container names: slr-<owner>-<repo>-<n>
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 << 20, ...opts });
  return { code: r.status ?? (r.error ? 127 : 1), out: (r.stdout || '').trim(), err: (r.stderr || '').trim() || (r.error ? String(r.error) : '') };
}
function die(msg, code = 1) { console.error(`local-runner: ${msg}`); process.exit(code); }

function loadConfig() {
  if (!existsSync(CONFIG)) {
    die(`no config at ${CONFIG}. Copy ${join(HERE, 'runners.example.json')} there and list your PRIVATE repos.`, 2);
  }
  const c = JSON.parse(readFileSync(CONFIG, 'utf8'));
  c.label ||= 'synchain-local';
  if (!/^[A-Za-z0-9._-]+$/.test(c.label)) die(`label "${c.label}" is not a plain label`, 2);
  if (!Array.isArray(c.repos) || !c.repos.length) die('config has no repos', 2);
  for (const r of c.repos) {
    if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(r.repo || '')) die(`bad repo "${r.repo}"`, 2);
    r.account ||= r.repo.split('/')[0];
    r.count = Math.max(1, Math.min(10, Number(r.count) || 1));
  }
  return c;
}

const tokens = new Map();
function ghToken(account) {
  if (!tokens.has(account)) {
    const r = run('gh', ['auth', 'token', '--user', account]);
    if (r.code !== 0 || !r.out) die(`gh has no token for account ${account}: run "gh auth login" for it (${r.err})`);
    tokens.set(account, r.out);
  }
  return tokens.get(account);
}
function gh(account, args) {
  return run('gh', args, { env: { ...process.env, GH_TOKEN: ghToken(account) } });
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

function imageTag() {
  const h = createHash('sha256');
  for (const f of ['Dockerfile', 'entrypoint.sh']) h.update(readFileSync(join(DOCKER_DIR, f)));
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

function containerName(repo, n) {
  return `${PREFIX}-${repo.replace('/', '-').toLowerCase().replace(/[^a-z0-9_.-]/g, '-')}-${n}`;
}

function containers() {
  const r = run('docker', ['ps', '-a', '--filter', 'label=synchain-runner=1',
    '--format', '{{.Names}}\t{{.State}}\t{{.Label "synchain-runner.repo"}}\t{{.Image}}']);
  if (r.code !== 0) return [];
  return r.out.split('\n').filter(Boolean).map((l) => {
    const [name, state, repo, image] = l.split('\t');
    return { name, state, repo, image };
  });
}

// --- GitHub -------------------------------------------------------------------------------
function githubRunners(r, label) {
  const q = gh(r.account, ['api', '--paginate', `repos/${r.repo}/actions/runners?per_page=100`,
    '--jq', '.runners[] | [.id, .name, .status, (.busy|tostring), ([.labels[].name | ascii_downcase] | join(","))] | @tsv']);
  if (q.code !== 0) return { error: q.err.split('\n')[0] };
  const list = q.out.split('\n').filter(Boolean).map((l) => {
    const [id, name, status, busy, labels] = l.split('\t');
    return { id, name, status, busy: busy === 'true', labels: labels.split(',') };
  }).filter((x) => x.labels.includes(label.toLowerCase()));
  return { list };
}

function registrationToken(r) {
  const q = gh(r.account, ['api', '-X', 'POST', `repos/${r.repo}/actions/runners/registration-token`, '--jq', '.token']);
  if (q.code !== 0 || !q.out) die(`cannot get a registration token for ${r.repo} as ${r.account} (needs admin on the repo): ${q.err}`);
  return q.out;
}

function checkPrivate(r) {
  const q = gh(r.account, ['api', `repos/${r.repo}`, '--jq', '.private']);
  if (q.code !== 0) die(`cannot read ${r.repo} as ${r.account}: ${q.err}`);
  if (q.out !== 'true') die(`${r.repo} is public. Self-hosted runners must never serve public repositories (fork PRs could run code on this machine).`, 2);
}

// --- commands -----------------------------------------------------------------------------
async function up({ wait = false } = {}) {
  const cfg = loadConfig();
  await ensureDocker();
  const tag = ensureImage();
  const have = new Map(containers().map((c) => [c.name, c]));
  const host = hostname().toLowerCase().replace(/[^a-z0-9-]/g, '-');
  let stale = 0;
  for (const r of cfg.repos) {
    checkPrivate(r);
    for (let n = 1; n <= r.count; n++) {
      const name = containerName(r.repo, n);
      const c = have.get(name);
      if (c) {
        if (c.image !== tag) stale++;
        if (c.state !== 'running') {
          const s = run('docker', ['start', name]);
          console.log(`${name}: ${s.code === 0 ? 'started' : 'start failed: ' + s.err}`);
        } else {
          console.log(`${name}: running`);
        }
        continue;
      }
      const token = registrationToken(r);
      const s = run('docker', ['run', '-d', '--restart', 'unless-stopped', '--name', name,
        '--label', 'synchain-runner=1', '--label', `synchain-runner.repo=${r.repo}`,
        '-v', '/var/run/docker.sock:/var/run/docker.sock',
        '-e', `RUNNER_URL=https://github.com/${r.repo}`,
        '-e', 'RUNNER_TOKEN',
        '-e', `RUNNER_NAME=${host}-${name}`,
        '-e', `RUNNER_LABELS=${cfg.label}`,
        tag], { env: { ...process.env, RUNNER_TOKEN: token } });
      console.log(`${name}: ${s.code === 0 ? 'created' : 'create failed: ' + s.err}`);
    }
  }
  if (stale) console.log(`note: ${stale} container(s) run an older image; "rebuild" recreates them.`);
  if (!wait) return;
  console.log('waiting for GitHub to show the runners online ...');
  for (let i = 0; i < 40; i++) {
    const missing = [];
    for (const r of cfg.repos) {
      const g = githubRunners(r, cfg.label);
      const online = g.list ? g.list.filter((x) => x.status === 'online').length : 0;
      if (!online) missing.push(r.repo);
    }
    if (!missing.length) { console.log('all repositories have an online local runner.'); return; }
    if (i === 39) die(`no online local runner yet for: ${missing.join(', ')} ("docker logs <container>" shows why)`);
    await sleep(3000);
  }
}

function status() {
  const cfg = loadConfig();
  const docker = dockerUp();
  console.log(`docker engine: ${docker ? 'running' : 'NOT running'}`);
  const tag = docker ? imageTag() : null;
  const cs = docker ? containers() : [];
  for (const r of cfg.repos) {
    const mine = cs.filter((c) => c.repo === r.repo);
    const running = mine.filter((c) => c.state === 'running').length;
    const g = githubRunners(r, cfg.label);
    const gsum = g.error ? `GitHub: error (${g.error})`
      : `GitHub: ${g.list.filter((x) => x.status === 'online').length} online` +
        ` (${g.list.filter((x) => x.busy).length} busy), ${g.list.filter((x) => x.status !== 'online').length} offline`;
    const old = mine.filter((c) => c.image !== tag).length;
    console.log(`${r.repo}: containers ${running}/${r.count} running${old ? `, ${old} on an older image` : ''}; ${gsum}`);
  }
}

function down() {
  const names = containers().filter((c) => c.state === 'running').map((c) => c.name);
  if (!names.length) { console.log('no running runner containers'); return; }
  const r = run('docker', ['stop', '-t', '60', ...names]);
  console.log(r.code === 0 ? `stopped ${names.length} container(s)` : `docker stop failed: ${r.err}`);
}

function removeAll({ deregister }) {
  const cfg = loadConfig();
  const names = containers().map((c) => c.name);
  if (names.length) {
    // Stop first: a runner that gets SIGTERM closes its session on GitHub. After `rm -f` the
    // session lingers for minutes and a re-registered runner of the same name sees
    // "A session for this runner already exists" until it expires. A busy runner finishes
    // or abandons its job within the 60 s.
    run('docker', ['stop', '-t', '60', ...names]);
    run('docker', ['rm', '-f', ...names]);
  }
  console.log(`removed ${names.length} container(s)`);
  if (!deregister) return;
  for (const r of cfg.repos) {
    const g = githubRunners(r, cfg.label);
    if (g.error) { console.log(`${r.repo}: cannot list runners: ${g.error}`); continue; }
    for (const x of g.list) {
      const d = gh(r.account, ['api', '-X', 'DELETE', `repos/${r.repo}/actions/runners/${x.id}`]);
      console.log(`${r.repo}: ${x.name} ${d.code === 0 ? 'deleted' : 'delete failed: ' + d.err}`);
    }
  }
}

// Stores the route job's token as RUNNER_STATUS_TOKEN in every configured repo of one account.
// The token is read from the Windows clipboard (or stdin with --stdin), checked against
// each repo's runner list, and handed to gh on stdin; it is never printed or put in argv.
async function setStatusToken(account) {
  const cfg = loadConfig();
  const repos = cfg.repos.filter((r) => r.account === account);
  if (!repos.length) die(`no repos for account ${account} in ${CONFIG}`, 2);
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
  token = token.trim();
  if (!/^(github_pat_|ghp_)[A-Za-z0-9_]+$/.test(token)) die('no token found: copy the new token to the clipboard first (or pipe it with --stdin)', 2);
  for (const r of repos) {
    const chk = run('gh', ['api', `repos/${r.repo}/actions/runners?per_page=1`, '--jq', '.total_count'],
      { env: { ...process.env, GH_TOKEN: token } });
    if (chk.code !== 0) { console.log(`${r.repo}: token cannot list runners (needs Administration read-only on this repo): ${chk.err.split('\n')[0]}`); continue; }
    const s = run('gh', ['secret', 'set', 'RUNNER_STATUS_TOKEN', '-R', r.repo],
      { input: token, env: { ...process.env, GH_TOKEN: ghToken(account) } });
    console.log(`${r.repo}: ${s.code === 0 ? 'RUNNER_STATUS_TOKEN set' : 'secret set failed: ' + s.err}`);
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
  case 'rebuild': {
    await ensureDocker();
    ensureImage(true);
    removeAll({ deregister: false });   // registrations are replaced by name (--replace)
    await up({ wait: true });
    break;
  }
  case 'remove': removeAll({ deregister: true }); break;
  default:
    console.log('usage: node local-runner.mjs status|up|ensure|down|rebuild|remove|set-status-token <account>');
    process.exit(cmd ? 2 : 0);
}
