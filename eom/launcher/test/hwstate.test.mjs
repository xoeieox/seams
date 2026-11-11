// HW ceremony state-loss regression (2026-11-10): typed-but-not-yet-committed HW_F fields MUST
// survive an intervening render(), Provision must post the typed serial, placeholders must never
// bake a real hot/cold serial, and render() must preserve scroll + focus/caret.
// HARNESS HONESTY: the repo has no DOM shim (e2e fetches app.js as text only). This suite builds a
// minimal DOM shim and EVALS THE REAL CODE of public/app.js extracted by source markers (el/h/btn/
// tag/claimRow + HW_F..renderHardware), so it exercises the shipped hwField/hwSelect/handler wiring
// itself, not a copy. Limit: render()/scroll/focus is asserted statically (render() needs the full
// browser pipeline); final scroll/focus feel is human-verified in Safari.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.join(HERE, '..', 'public', 'app.js'), 'utf8');

const cut = (from, to) => { const a = SRC.indexOf(from); const b = SRC.indexOf(to, a); if (a < 0 || b <= a) throw new Error('extraction markers missing: ' + from); return SRC.slice(a, b); };
const HELPERS = cut('const el = (tag, cls, text)', '\nconst store = {');
const HWCHUNK = cut('const HW_F = {', '\nfunction render() {');

class El {
  constructor(tag) { this.tagName = String(tag).toUpperCase(); this.children = []; this._text = null; this.attrs = {}; }
  set className(v) { this._cls = v; } get className() { return this._cls || ''; }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text != null ? this._text : this.children.map((c) => c.textContent).join(''); }
  append(...kids) { for (const k of kids) if (k !== null && k !== undefined) this.children.push(k); } // shim: hwResult's empty branches append null
  replaceChildren(...kids) { this.children = [...kids]; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  focus() { globalThis.document.activeElement = this; }
  contains(n) { if (n === this) return true; return this.children.some((c) => c && (c === n || (c.children && c.contains(n)))); }
  querySelectorAll(sel) { const tags = sel.split(',').map((s) => s.trim().toUpperCase()); const out = []; walk(this, (n) => { if (n !== this && tags.includes(n.tagName)) out.push(n); }); return out; }
  querySelector(sel) { const cls = sel.startsWith('.') ? sel.slice(1) : null; const tag = cls ? null : sel.toUpperCase(); let f = null; walk(this, (n) => { if (!f && n !== this && ((cls && (n.className || '').split(/\s+/).includes(cls)) || (tag && n.tagName === tag))) f = n; }); return f; }
}
function walk(n, f) { if (!n) return; f(n); for (const c of n.children || []) walk(c, f); }
const findAll = (root, pred) => { const out = []; walk(root, (n) => { if (pred(n)) out.push(n); }); return out; };
const byAria = (root, label) => findAll(root, (n) => n.tagName === 'INPUT' && n.getAttribute('aria-label') === label);
const byBtnText = (root, t) => findAll(root, (n) => n.tagName === 'BUTTON' && n._text === t);
globalThis.Node = El;

function seed() {
  const POSTS = []; const RENDERS = { n: 0 };
  const S = { hwBusy: null, hwProd: false, hwLast: {}, hwModel: null, theme: 'dark' };
  globalThis.document = { createElement: (t) => new El(t), activeElement: null };
  globalThis.S = S;
  globalThis.post = async (p, body) => { POSTS.push({ path: p, body }); return { ok: true, status: 200, body: {} }; };
  globalThis.hhmm = () => '00:00';
  globalThis.render = () => { RENDERS.n++; };
  globalThis.statusModel = () => ({ devices: [], proofs: [], anchors: [] });
  globalThis.hwkeyResultView = () => ({ kind: 'ok', name: 'ok', copy: '' });
  globalThis.flowSteps = () => [];
  globalThis.PROVISION_ROUTES = ['generate', 'import'];
  globalThis.REVOKE_REASONS = ['rotated', 'compromised'];
  (0, eval)(HELPERS + '\n' + HWCHUNK + '\n;globalThis.__HW = { HW_F, renderHardware };');
  return { S, POSTS, RENDERS, HW: globalThis.__HW };
}

test('RED-1 the incident: a serial typed in Provision survives an intervening render()', () => {
  const { HW } = seed();
  let box = HW.renderHardware();
  const pSer = byAria(box, 'serial (from Detect)')[0];
  assert.ok(pSer, 'provision serial input exists');
  pSer.value = '37878463';
  if (pSer.oninput) pSer.oninput();
  box = HW.renderHardware(); // intervening action (theme toggle / tab switch / Detect+status) rebuilds the cards
  const again = byAria(box, 'serial (from Detect)')[0];
  assert.equal(HW.HW_F.serial, '37878463', 'typed serial captured into HW_F at input time');
  assert.equal(again.value, '37878463', 'rebuilt serial box carries the typed serial (no wipe)');
});

test('RED-2 the bad_serial incident: Provision posts the typed serial across a re-render', async () => {
  const { POSTS, HW } = seed();
  let box = HW.renderHardware();
  const pSer = byAria(box, 'serial (from Detect)')[0];
  pSer.value = '37878463';
  if (pSer.oninput) pSer.oninput();
  box = HW.renderHardware();
  const again = byAria(box, 'serial (from Detect)')[0];
  const route = findAll(box, (n) => n.tagName === 'SELECT')[0];
  route.value = 'generate';
  const prov = byBtnText(box, 'Provision 9a')[0];
  await prov.onclick();
  assert.equal(POSTS[0].path, '/api/hwkey/provision');
  assert.equal(POSTS[0].body.serial, '37878463', 'server receives the typed serial, never the empty string');
  assert.equal(again.value, '37878463', 'box still shows the serial after the run');
});

test('RED-3 route select commits at change time', () => {
  const { HW } = seed();
  const box = HW.renderHardware();
  const route = findAll(box, (n) => n.tagName === 'SELECT')[0];
  route.value = 'import';
  assert.ok(route.onchange, 'select has an onchange commit handler');
  route.onchange();
  assert.equal(HW.HW_F.route, 'import');
});

test('RED-4 placeholders never bake the hot/cold serials; they hint the last DETECTED serial', () => {
  const { S, HW } = seed();
  S.hwModel = { devices: [{ serial: '12345678', slot_9a: 'key-no-cert' }], proofs: [], anchors: [] };
  const box = HW.renderHardware();
  const phs = findAll(box, (n) => n.tagName === 'INPUT').map((n) => n.placeholder || '');
  assert.ok(!phs.includes('28604731'), 'hot-key serial is nowhere a placeholder');
  assert.ok(!phs.includes('37878463'), 'cold-key serial is nowhere a placeholder');
  assert.equal(byAria(box, 'serial (from Detect)')[0].placeholder, '12345678', 'provision hints the last detected serial');
  assert.equal(byAria(box, 'serial (from Detect)')[1].placeholder, '12345678', 'mint hints the last detected serial');
  const q = byAria(box, 'serial of second key')[0];
  assert.ok(!/^\d{6,}$/.test(q.placeholder), 'pair-second-key has a neutral hint when only one token detected');
});

test('RED-5 render() preserves scroll + focus/caret (static - honest proxy, see header)', () => {
  assert.match(SRC, /const uiSnapshot = \(\) =>/, 'render pipeline snapshots view state');
  assert.match(SRC, /const uiRestore = \(snap\) =>/, 'render pipeline restores view state');
  assert.match(SRC, /function render\(\) \{\n\s*const ui = uiSnapshot\(\);\n\s*win\.replaceChildren\(\);/, 'render snapshots before the rebuild');
  assert.match(SRC, /document\.documentElement\.dataset\.theme = S\.theme;\n\s*uiRestore\(ui\);\n\}/, 'render restores after the rebuild');
  const snap = cut('const uiSnapshot = () => {', 'const uiRestore');
  assert.match(snap, /scrollTop/); assert.match(snap, /activeElement/); assert.match(snap, /selectionStart/);
});

test('GREEN-guard: button handlers keep their click-time reads (belt and braces)', () => {
  assert.match(SRC, /HW_F\.serial = pSer\.input\.value;/);
  assert.match(SRC, /HW_F\.serial = mSer\.input\.value;/);
  assert.match(SRC, /HW_F\.serial = qSer\.input\.value;/);
  assert.match(SRC, /HW_F\.pubkey_id = xId\.input\.value;/);
});
