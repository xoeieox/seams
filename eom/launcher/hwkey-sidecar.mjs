// Seams launcher — hardware-key ceremony sidecar. The ONLY place the launcher spawns python.
// Zero deps (node builtins only). Server-side by nature (child_process); the pure validation and
// view-modeling live in hwkey-core.mjs (browser-safe, shared with the UI and the test battery).
//
// Contract with server.mjs: runHwkey(action, built, opts) -> Promise<{http, body}>.
//   - `built` comes from validateHwkey() — argv already closed-set-validated, prod flag already
//     double-gated at the launcher edge (hwkey-core.mjs). This module injects the GLOBAL flags
//     (--keys-dir staging, --json, and only under the gate --i-understand-this-is-prod) so no
//     caller can ever steer the staging dir from the window.
//   - Amendment (a) (panel-fold, 2026-11-09): the child env is the STRICT ALLOWLIST
//     {PATH, HOME, ZEPHYR_HWKEY_PIN, ZEPHYR_PKCS11_MODULE} — never a spread of the server env.
//     The PIN reaches the CLI through env and nothing else; every unrelated server variable
//     (credentials, gate flags, proxy config) is structurally absent from the child.
//   - Amendment (b) (panel-fold): every spawn is detached into its own PROCESS GROUP, and every
//     kill is kill(-pid) on that group — a vendor tool that left a child of its own must not
//     survive as an orphan. Live children are registered; reapHwkeySidecars() runs the sweep
//     (server exit / SIGINT / SIGTERM) with a pkill belt for `python -m zephyr.hwkey` strays.
//     MAC FORGE round 2: the registry is ALSO persisted (durable jsonl, ops dir), so a SIGKILLed
//     server - which loses the in-memory set - replays the same sweep at next boot.
//   - Amendment (c) (panel-fold): child exit 20 is the CONSENT class — the CLI's consent copy
//     rides VERBATIM as consent_copy, through the consent render path (hwkey-core.mjs's
//     hwkeyResultView), NEVER laundered through the error classifier or a system-error banner.
//   - Every other non-zero exit is classified through hwkey-core's honest vocabulary (the rv
//     0x101 touch truth outranks the CLI's own misleading "not logged in" wording). Verbatim
//     stderr always rides along — the window shows the tool's words, never a paraphrase alone.
//   - NOTHING here retries. A ceremony mutation either happened or it did not; a timeout kills
//     the child and says so.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyHwkeyError } from './hwkey-core.mjs';
export { classifyHwkeyError };

const here = path.dirname(fileURLToPath(import.meta.url));

// Layout doctrine (same shape as server.mjs's keys.mjs candidates): bundle-flat, repo-sibling,
// and the build-tree sibling (seams/ and zephyr/ under one parent). An explicit zephyrDir always wins.
const ZEPHYR_CANDIDATES = [
  path.join(here, 'zephyr'),                          // bundle layout (flat tree)
  path.join(here, '..', 'zephyr'),                    // eom/zephyr
  path.join(here, '..', '..', 'zephyr'),              // repo root sibling
  path.join(here, '..', '..', '..', 'zephyr'),        // build/sibling layout (seams/ + zephyr/)
];

// Amendment (a): the ceremony child's env, closed set. PATH/HOME let the interpreter boot;
// ZEPHYR_HWKEY_PIN / ZEPHYR_PKCS11_MODULE are exactly the names the CLI reads from the
// environment (leg-1 contract). Anything else the server happens to carry stays with the server.
// ZEPHYR_HUMAN_ROOT_ANCHOR / _ANCHORS (registry.py) are the pinned software-root anchor IDS —
// public registry facts, not secrets (2026-11-10 hot-key ground truth: without them every
// ceremony child answers 'no root anchor is configured' and verify can never reach trusted:true).
export const CHILD_ENV_ALLOWLIST = ['PATH', 'HOME', 'ZEPHYR_HWKEY_PIN', 'ZEPHYR_PKCS11_MODULE', 'ZEPHYR_HUMAN_ROOT_ANCHOR', 'ZEPHYR_HUMAN_ROOT_ANCHORS'];

export function childEnv(srcEnv) {
  const src = srcEnv && typeof srcEnv === 'object' ? srcEnv : process.env;
  const env = {};
  for (const name of CHILD_ENV_ALLOWLIST) {
    const v = src[name];
    if (typeof v === 'string' && v !== '') env[name] = v;
  }
  return env;
}

// Amendment (b): live ceremony children, by pid (each detached child is its own group leader).
const liveSidecars = new Set();
const groupKill = (pid) => { try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ } };
const groupAlive = (pid) => { try { process.kill(-pid, 0); return true; } catch { return false; } };

export function reapHwkeySidecars() {
  for (const pid of liveSidecars) groupKill(pid);
  liveSidecars.clear();
  // belt-and-braces pkill sweep: the real CLI argv shape only (python* -m zephyr.hwkey), so it
  // can never reach an unrelated process; best effort on hosts without pkill.
  try { spawnSync('pkill', ['-f', 'python[0-9.]* -m zephyr\\.hwkey'], { stdio: 'ignore', timeout: 5000 }); } catch { /* no pkill: the registry kill above already ran */ }
}

// MAC FORGE round 2 (red-team R1): boot-time replay of the sidecar sweep. Unreleased registry
// entries older than the grace window get kill(-pid) - every spawn is detached into its own
// group - but ONLY after `ps` confirms the pid's command still names zephyr.hwkey: the identity
// guard that makes pid-reuse safe. The pkill belt stays at exit; boot replay never pkills, so
// the Y3 boot-silence rail (a supervised child spawns nothing at boot) keeps holding.
export function sweepHwkeyStrayRegistry(registryFile) {
  const swept = []; const spared = [];
  let lines;
  try { lines = fs.readFileSync(registryFile, 'utf8').split('\n').filter(Boolean); } catch { return { swept, spared }; }
  const open = new Map();
  for (const l of lines) {
    let j; try { j = JSON.parse(l); } catch { continue; }
    if (!j || !Number.isInteger(j.pid)) continue;
    if (j.released || j.swept) open.delete(j.pid); else open.set(j.pid, j);
  }
  if (open.size === 0) return { swept, spared };
  const now = Date.now();
  for (const [pid, rec] of open) {
    if (now - (rec.at || 0) < 60000) { spared.push(pid); continue; } // young = another live session's step, not ours
    let cmd = '';
    try { cmd = String(spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 2000 }).stdout || ''); } catch { /* gone */ }
    if (!/zephyr\.hwkey/.test(cmd)) { spared.push(pid); continue; }
    try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
    swept.push(pid);
    try { fs.appendFileSync(registryFile, JSON.stringify({ pid, swept: true, at: now }) + '\n'); } catch { /* belt path */ }
  }
  return { swept, spared };
}

export function resolveZephyr(opts = {}) {
  const cands = [opts.zephyrDir, ...ZEPHYR_CANDIDATES].filter(Boolean);
  return cands.find((d) => fs.existsSync(path.join(d, 'zephyr', 'hwkey.py'))) || null;
}

export function runHwkey(action, built, opts = {}) {
  if (!built || !Array.isArray(built.argv)) {
    return Promise.resolve({ http: 400, body: { error: 'bad_json', message: 'Unvalidated request reached the sidecar.', honesty: 'asserted' } });
  }
  const python = opts.python || 'python3';
  const zdir = resolveZephyr(opts);
  if (!zdir) {
    return Promise.resolve({
      http: 503,
      body: { error: 'hwkey_unavailable', honesty: 'asserted',
        message: 'The zephyr package (zephyr/hwkey.py) is not importable from this launcher. Point SEAMS_HWKEY_ZEPHYR at a zephyr checkout on the ceremony host. Nothing was modified.' },
    });
  }
  // global flags injected HERE, never accepted from the window:
  const global = ['--keys-dir', built.prod ? (opts.prodKeysDir || '/data/zephyr/keys') : opts.keysDir];
  if (built.prod) global.push('--i-understand-this-is-prod');
  if (opts.module) global.push('--module', String(opts.module));
  const argv = [...global, '--json', ...built.argv];

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(python, ['-m', 'zephyr.hwkey', ...argv], {
        cwd: zdir,
        env: childEnv(opts.env), // amendment (a): the strict allowlist — nothing else reaches the child
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,          // amendment (b): own process group so kill(-pid) takes the whole tree
      });
    } catch (e) {
      return resolve({ http: 503, body: { error: 'hwkey_unavailable', message: String(e && e.message || e), honesty: 'asserted' } });
    }
    const pid = child.pid;
    if (Number.isInteger(pid)) liveSidecars.add(pid);
    let out = ''; let err = ''; let settled = false;
    // MAC FORGE round 2 (R1): the in-memory liveSidecars set dies with a SIGKILLed server; each
    // spawn is ALSO appended to a durable registry (ops dir) and released on exit, so the next
    // boot can replay the sweep. A registry failure never fails the ceremony.
    const regFile = opts.registryFile || null;
    const regLine = (obj) => { if (!regFile) return; try { fs.appendFileSync(regFile, JSON.stringify(obj) + '\n'); } catch { /* belt path */ } };
    if (Number.isInteger(pid)) regLine({ pid, action, at: Date.now() });
    const forget = () => { liveSidecars.delete(pid); regLine({ pid, released: true }); };
    const to = setTimeout(() => {
      if (settled) return;
      settled = true;
      groupKill(pid);
      // poll-until-gone (bounded): a timeout that resolves while the group is still alive would
      // describe a ceremony that may keep working in the background. Verified zero strays, or 3s
      // of renewed SIGKILL to the group before answering.
      const deadline = Date.now() + 3000;
      const answer = () => {
        forget();
        resolve({ http: 504, body: { error: 'hwkey_timeout', plain: 'The step timed out — most likely the key was never touched. A vendor operation may still be in flight — re-read Detect before re-running. Nothing was retried; run it again deliberately.', verbatim: (out + err).trim().slice(0, 400), honesty: 'asserted' } });
      };
      const poll = () => {
        if (Number.isInteger(pid) && groupAlive(pid) && Date.now() < deadline) { groupKill(pid); return setTimeout(poll, 50); }
        answer();
      };
      poll();
    }, opts.timeoutMs || built.timeoutMs || 20000);
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('error', (e) => {
      if (settled) return; settled = true; clearTimeout(to); forget();
      const msg = e && e.code === 'ENOENT' ? `${python} not found — the ceremony host needs python3 (SEAMS_HWKEY_PYTHON overrides).` : String(e && e.message || e);
      resolve({ http: 503, body: { error: 'hwkey_unavailable', message: msg, honesty: 'asserted' } });
    });
    child.on('close', (rc) => {
      if (settled) return; settled = true; clearTimeout(to); forget();
      if (rc === 0) {
        try {
          const j = JSON.parse(out);
          return resolve({ http: 200, body: { ok: true, ...j, honesty: 'verified', honesty_note: 'fresh zephyr.hwkey run through this launcher session — the CLI read the device/registry itself' } });
        } catch {
          return resolve({ http: 502, body: { error: 'cli_error', plain: 'The ceremony CLI exited 0 without JSON.', verbatim: out.slice(0, 400), honesty: 'asserted' } });
        }
      }
      if (rc === 2) {
        return resolve({ http: 403, body: { error: 'prod_guard', plain: 'The CLI itself refused a PROD keys-dir write: --i-understand-this-is-prod is required and the launcher edge gate must hold. Nothing was written.', verbatim: (err || out).trim().slice(0, 400), honesty: 'asserted' } });
      }
      if (rc === 20) {
        // amendment (c): consent is decided by the EXIT CODE, before and outside the classifier.
        // The CLI's words are the consent copy, verbatim; the UI renders them in the consent path.
        return resolve({ http: 403, body: { error: 'consent_required', consent_copy: (err || out).trim(), plain: 'The ceremony CLI stopped for consent. Its consent words are shown verbatim - read them; re-run only with the agreement the tool names. Nothing was retried.', honesty: 'asserted' } });
      }
      const c = classifyHwkeyError(err || out);
      resolve({ http: c.code, body: { error: c.name, plain: c.plain, verbatim: c.verbatim, honesty: 'asserted' } });
    });
  });
}
