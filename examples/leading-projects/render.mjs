#!/usr/bin/env node
// render.mjs - the SEAMS weaver example: an end-user's agent pulls the export and renders a
// "leading projects that use our hardware" board on a loopback port the human and agent
// expressly created. Stdlib-only Node, like the kit. Not a protocol feature, not a launcher
// pane: a worked recipe (see README.md) plus pinned vectors in kit/vectors/weaver.json.
//
// Honesty rules this renderer is built to (weaver report 2026-11-13 §4, keeper report §3.1/§3.2):
//  - reader-side re-verification is MANDATORY and local: decode creator_sig_b64 / creator_signed_b64
//    / creator_pub_b64 (REQ-SIGN-7), own Ed25519 verify. The gateway's creator_verified boolean is
//    displayed ONLY as the gateway's assertion; a mismatch is rendered as a mismatch, never resolved
//    in the gateway's favour (this is the lazy-weaver vector's teeth).
//  - exactly three render tiers: key control at ingest (reader re-check PASS) / gateway-attested /
//    depositor-asserted. No 'verified'-flavour badges: the word never appears except inside the
//    quoted field name creator_verified attributed to the gateway.
//  - group by signed-body `subject` (seams-research/0 convention, pending ruling packet item 1);
//    unparseable bodies render as whole-body asserted blocks.
//  - "leading" = count of deposits by DISTINCT READER-VERIFIED keys, list-attached. Chain order
//    default, no count-sort, no score fields, no ranking tokens.
//  - negative outcomes (outcome: ruled-out) render UN-DIMMED, at full weight.
//  - unmatched on_behalf_of renders asserted-only, never verified-flavoured.
//  - 503 log_integrity / QUARANTINED hello renders a quarantined board state, never silent stale.
//  - opaque hashes shown verbatim, never re-derived or prettified (REQ-EMIT-3 posture).
//  - footer identifies the weaver's own key and an asserted-only on_behalf_of line.
//  - /api/edit typed-name entries (provenance.entry_kind 'edit') never enter the deposit stream.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';

const EXPECTED_FORMAT = 'seams-attribution-log/0-eom.2';
const PUB_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

// ---------------------------------------------------------------- verification (own crypto, no gateway trust)
function pubKeyFromB64(pubB64) {
  if (typeof pubB64 !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(pubB64)) return null;
  let raw; try { raw = Buffer.from(pubB64, 'base64'); } catch { return null; }
  if (raw.length !== 32) return null;
  try { return crypto.createPublicKey({ key: Buffer.concat([PUB_SPKI_PREFIX, raw]), format: 'der', type: 'spki' }); }
  catch { return null; }
}

// Returns {state, mismatch, envelope} — state: 'reader-pass' | 'reader-fail' | 'claim-nulls'.
// The signed bytes are trusted ONLY as bytes to verify; the envelope is read from them solely
// when the reader's own check passed (never from an unverified signature's claims).
function reverify(entry) {
  const sigB64 = entry.creator_sig_b64, signedB64 = entry.creator_signed_b64, pubB64 = entry.creator_pub_b64;
  const allNull = (sigB64 == null) && (signedB64 == null) && (pubB64 == null);
  if (allNull) return { state: 'claim-nulls', mismatch: false, envelope: null };
  if (sigB64 == null || signedB64 == null || pubB64 == null)
    return { state: 'reader-fail', mismatch: entry.creator_verified === true, envelope: null };
  const pub = pubKeyFromB64(pubB64);
  if (!pub) return { state: 'reader-fail', mismatch: entry.creator_verified === true, envelope: null };
  let sig, signed;
  try { sig = Buffer.from(sigB64, 'base64'); signed = Buffer.from(signedB64, 'base64'); }
  catch { return { state: 'reader-fail', mismatch: entry.creator_verified === true, envelope: null }; }
  if (sig.length !== 64) return { state: 'reader-fail', mismatch: entry.creator_verified === true, envelope: null };
  let pass = false;
  try { pass = crypto.verify(null, signed, pub, sig); } catch { pass = false; }
  const mismatch = pass !== (entry.creator_verified === true);
  let envelope = null;
  if (pass) {
    // The ingest body the sig covers: {content_b64,...} canonical JSON minus sig.
    try {
      const body = JSON.parse(signed.toString('utf8'));
      if (typeof body.content_b64 === 'string') {
        const parsed = JSON.parse(Buffer.from(body.content_b64, 'base64').toString('utf8'));
        if (parsed && typeof parsed === 'object') envelope = parsed;
      }
    } catch { envelope = null; }
  }
  return { state: pass ? 'reader-pass' : 'reader-fail', mismatch, envelope };
}

// ---------------------------------------------------------------- classification
function safeJson(s) { try { const p = JSON.parse(s); return p && typeof p === 'object' ? p : {}; } catch { return {}; } }

function isQuarantined(corpus, hello) {
  if (hello && typeof hello.integrity === 'string' && /QUARANTINED/i.test(hello.integrity)) return 'hello integrity QUARANTINED';
  if (hello && hello.integrity && hello.integrity.ok === false) return 'hello integrity ok:false';
  if (corpus && (corpus.error === 'log_integrity' || corpus.status === 503 ||
      (corpus.integrity && corpus.integrity.ok === false))) return 'export refused 503 log_integrity';
  return null;
}

// ---------------------------------------------------------------- render
function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function render(corpus, opts = {}) {
  const weaverKey = opts.weaverKey ?? 'key:ed25519:UNIDENTIFIED-WEAVER-MUST-PASS--WEAVER-KEY';
  const onBehalfOf = opts.onBehalfOf ?? null; // node_key the weaver asserts it acts for (asserted-only)

  const q = isQuarantined(corpus, opts.hello);
  if (q) {
    const st = {
      board_state: 'quarantined', reason: q,
      note: 'quarantined state rendered; cached corpus NOT rendered (no silent stale). what still works: the gateway keeps answering /api/hello and quarantine.jsonl stays readable; what is refused: this board, until an operator reviews the log.',
    };
    const html = `<!doctype html><meta charset="utf-8"><title>leading-projects: QUARANTINED</title>
<body><h1>leading-projects board — QUARANTINED</h1>
<p><strong>The gateway's log failed its integrity check (${esc(q)}). This board refuses to render a stale cached log.</strong></p>
<p>${esc(st.note)}</p>
<footer id="weaver">weaver key: <code>${esc(weaverKey)}</code> · on_behalf_of: ${onBehalfOf ? esc(onBehalfOf) + ' (asserted only)' : '(none declared)'} — asserted only</footer>
</body>`;
    return { html, states: st };
  }
  if (!corpus || typeof corpus !== 'object') {
    return { html: '<!doctype html><title>error</title><p>no corpus</p>', states: { board_state: 'error', reason: 'no corpus' } };
  }
  if (corpus.format !== EXPECTED_FORMAT) {
    const st = { board_state: 'refused_format', got: corpus.format ?? null, expected: EXPECTED_FORMAT };
    return { html: `<!doctype html><title>refused</title><p>refusing to render: format <code>${esc(corpus.format ?? '(missing)')}</code> is not <code>${esc(EXPECTED_FORMAT)}</code> — pin the format, render nothing else.</p>`, states: st };
  }

  const entries = Array.isArray(corpus.entries) ? corpus.entries : [];
  const lends = [];          // seams-lend/0 declarations, latest-wins resolved reader-side
  const cards = [];          // deposit cards with verify state
  const asserts = [];        // whole-body asserted blocks (no parsable subject)
  let editsExcluded = 0;
  const perEntry = [];

  for (const e of entries) {
    // Separate door: typed-name /api/edit entries never enter the deposit stream.
    if (e.provenance && (e.provenance.entry_kind === 'edit' || (e.provenance.origin === 'authored' && e.provenance.via !== 'ingest'))) {
      editsExcluded++;
      perEntry.push({ v: e.v, in: 'edit-door', excluded: true });
      continue;
    }
    const rv = reverify(e);
    perEntry.push({ v: e.v, reader: rv.state, gateway: e.creator_verified === true, mismatch: rv.mismatch,
      creator_ref: e.creator_ref, content_hash: e.content_hash });

    // Envelope from the READER-VERIFIED signed bytes; claim-nulls fall back to the entry text
    // and stay whole-body asserted (no badge, no grouping claim).
    let env = rv.envelope;
    if (!env && (rv.state === 'claim-nulls' || rv.state === 'reader-fail') && typeof e.text === 'string') {
      // Entry text is CLAIMS ONLY here (no triple, or the reader's own check FAILED): parsed for the
      // asserted block only. Grouping/card stream requires reader-pass - claims never enter it.
      try { const p = JSON.parse(e.text); if (p && typeof p === 'object') env = p; } catch { env = null; }
    }
    const rec = {
      v: e.v, creator_ref: e.creator_ref, fingerprint: e.node_key_fingerprint ?? null,
      reader: rv.state, gateway_boolean: e.creator_verified === true, mismatch: rv.mismatch,
      chain_n: e.chain ? e.chain.n : null, ts_asserted: e.ts,
      content_hash: e.content_hash, deposit_hash: e.deposit_hash, chain_hash: e.chain ? e.chain.hash : null,
    };
    if (env && env.spec === 'seams-lend/0') {
      lends.push({ ...rec, lends: env.lends ?? null, agent_label: env.agent_label ?? null, supersedes: env.supersedes ?? null });
      continue;
    }
    if (env && env.spec === 'seams-research/0' && typeof env.subject === 'string' && rv.state === 'reader-pass') {
      cards.push({ ...rec, subject: env.subject, rtype: env.rtype ?? null, outcome: env.outcome ?? null,
        hardware: env.hardware ?? null, asserted: env });
      continue;
    }
    // Fallback (weaver §4): no subject / unparseable / nulls -> whole body as asserted block.
    asserts.push({ ...rec, subject: null, asserted_subject_asserted: env && typeof env.subject === 'string' ? env.subject : null,
      rtype: env?.rtype ?? null, outcome: env?.outcome ?? null, hardware: env?.hardware ?? null,
      body_preview: typeof e.text === 'string' ? e.text : '(no text)',
      on_behalf_of: env && typeof env.on_behalf_of === 'string' ? env.on_behalf_of : null });
  }

  // Lend index: (lender pub, lendee pub) -> latest chain n, reader-re-checked utterances only.
  const bare = (k) => String(k ?? '').replace(/^key:ed25519:/, '');
  const lendIndex = new Map();
  for (const L of lends) {
    if (L.reader !== 'reader-pass' || !L.lends) continue;
    const key = bare(L.creator_ref) + '|' + bare(L.lends);
    const cur = lendIndex.get(key);
    if (!cur || (L.chain_n ?? 0) > (cur.chain_n ?? 0)) lendIndex.set(key, L);
  }

  // Group by subject; chain order = order of first deposit; NO count-sort.
  const groups = new Map();
  for (const c of cards) {
    if (!groups.has(c.subject)) groups.set(c.subject, []);
    groups.get(c.subject).push(c);
  }
  const firstN = (arr) => Math.min(...arr.map((c) => c.chain_n ?? Infinity));
  const orderedSubjects = [...groups.entries()].sort((a, b) => firstN(a[1]) - firstN(b[1]));
  const groupsOut = orderedSubjects.map(([subject, cs]) => {
    const passKeys = new Set(cs.filter((c) => c.reader === 'reader-pass').map((c) => c.creator_ref));
    return { subject, deposits: cs.length, distinct_reader_pass_keys: passKeys.size, first_chain_n: firstN(cs),
      chain: cs.map((c) => c.chain_n) };
  });

  // Unmatched on_behalf_of for the asserted-only render + state list.
  const unmatched = [];
  for (const c of [...cards, ...asserts]) {
    const obo = c.asserted?.on_behalf_of ?? c.on_behalf_of;
    if (typeof obo !== 'string') continue;
    const match = lendIndex.get(bare(obo) + '|' + bare(c.creator_ref));
    c.on_behalf_of = obo;
    c.lend_matched = !!match;
    c.lend_superseded_ok = true;
    if (!match) unmatched.push({ v: c.v, creator_ref: c.creator_ref, on_behalf_of: obo });
  }

  // ---- HTML. Three tiers of wording only. No 'verified' outside quoted field names.
  const tierFor = (c) => {
    if (c.mismatch) return `<span class="badge fail">READER RE-CHECK FAIL — gateway asserted creator_verified TRUE — MISMATCH (trust your own check, not the gateway)</span>`;
    if (c.reader === 'reader-pass') return `<span class="badge pass">KEY CONTROL AT INGEST (reader re-check PASS, key:ed25519)</span>`;
    if (c.reader === 'reader-fail') return `<span class="badge fail">READER RE-CHECK FAIL (claim)</span>`;
    return `<span class="badge claim">no key triple — depositor-asserted only</span>`;
  };
  const gwAssert = (c) => `<span class="gw">gateway asserts: creator_verified=${c.gateway_boolean ? 'true' : 'false'} <em>(the gateway's assertion — not this reader's judgement)</em></span>`;
  const routingLine = (c) => {
    if (!c.on_behalf_of) return '';
    if (c.lend_matched) return `<p class="routing">routing (asserted by depositor, matched by reader): on_behalf_of <code>${esc(c.on_behalf_of)}</code> — a lend record signed by that key names this depositor (its key control re-checked at ingest, never identity)</p>`;
    return `<p class="routing asserted-only">routing: on_behalf_of <code>${esc(c.on_behalf_of)}</code> — <strong>asserted only — no matching lend record found by this reader</strong></p>`;
  };
  const cardHtml = (c, group) => {
    const a = c.asserted ?? (c.body_preview ? safeJson(c.body_preview) : {});
    const subjNote = (group === null && c.asserted_subject_asserted) ? ` <small>[subject asserted, not key-checked: ${esc(c.asserted_subject_asserted)}]</small>` : '';
    const outcomeLabel = a.outcome ? `<span class="outcome">outcome: ${esc(a.outcome)}${a.outcome === 'ruled-out' ? ' — NEGATIVE RESULT (ruled-out) — rendered at full weight' : ''}</span>` : '';
    const scores = a.scores !== undefined ? `<div class="asserted"><em>asserted by depositor:</em> scores ${esc(JSON.stringify(a.scores))}</div>` : '';
    const hw = a.hardware ? `<div class="asserted"><em>asserted by depositor:</em> hardware ${esc(a.hardware)}</div>` : '';
    const sd = a.state_delta ? `<div class="asserted"><em>state delta (asserted):</em> ${esc(a.state_delta)}</div>` : '';
    const leads = Array.isArray(a.leads) && a.leads.length ? `<div class="asserted"><em>leads / pick-up here (asserted):</em> ${a.leads.map((l) => esc(String(l))).join(' · ')}</div>` : '';
    return `<article class="card" data-subject="${esc(group ?? '')}" data-n="${c.chain_n ?? ''}">
  <h4>${esc(group ?? '(unparsed deposit)')}${subjNote}${a.rtype ? ` <small>[${esc(a.rtype)}]</small>` : ''} ${outcomeLabel}</h4>
  <p>${tierFor(c)} ${gwAssert(c)}</p>
  <p>depositor <code>${esc(c.creator_ref)}</code> (display fingerprint ${esc(c.fingerprint ?? '—')}; the reader's check always uses the full embedded key)</p>
  ${routingLine(c)}
  <p>chain position n=${c.chain_n ?? '—'} <em>(gateway-attested ordering only)</em> · ts ${esc(c.ts_asserted ?? '—')} <em>(depositor-asserted)</em></p>
  ${hw}${scores}${sd}${leads}
  <p class="hashes">content_hash <code>${esc(c.content_hash ?? '—')}</code> deposit_hash <code>${esc(c.deposit_hash ?? '—')}</code> <em>(opaque, verbatim)</em></p>
</article>`;
  };

  const boardGroups = orderedSubjects.map(([subject, cs]) => {
    const g = groupsOut.find((x) => x.subject === subject);
    return `<section class="subject"><h3>${esc(subject)}</h3>
<p class="lead-count">${g.distinct_reader_pass_keys} deposit${g.distinct_reader_pass_keys === 1 ? '' : 's'}' worth of distinct keys whose signatures <strong>this reader</strong> re-checked at ingest (list-attached tally; the protocol ships no order and no verdict — "leading" is your view, not ours).</p>
${cs.map((c) => cardHtml(c, subject)).join('\n')}
</section>`;
  }).join('\n');

  const assertsHtml = asserts.length ? `<section class="subject asserted-blocks"><h3>unparsed / claim entries (whole body as asserted)</h3>${
    asserts.map((c) => cardHtml(c, null)).join('\n')}</section>` : '';
  const lendsHtml = lends.length ? `<section class="lends"><h3>lend declarations (seams-lend/0) — reader-side index</h3>${
    lends.map((L) => {
      const latest = lendIndex.get(bare(L.creator_ref) + '|' + bare(L.lends));
      const state = latest && latest.v === L.v ? 'LATEST' : 'superseded by a later record (no expiry field ever)';
      return `<p>${tierFor(L)} human <code>${esc(L.creator_ref)}</code> lends <code>${esc(L.lends ?? '?')}</code>${L.agent_label ? ` label “${esc(L.agent_label)}”` : ''} — ${state}${L.supersedes ? ` (supersedes ${esc(L.supersedes)} verbatim-opaque)` : ''}</p>`;
    }).join('\n')}</section>` : '';
  const unmatchedHtml = unmatched.length ? `<p class="routing asserted-only">unmatched routing on this board: ${unmatched.length} deposit(s) name an on_behalf_of with no matching lend record — rendered asserted-only, never hidden, never given a key-control flavour.</p>` : '';

  const states = {
    board_state: 'rendered', format: corpus.format,
    entries_total: entries.length, edits_excluded: editsExcluded,
    deposits_rendered: cards.length + asserts.length,
    groups: groupsOut,
    per_entry: perEntry.map((p) => {
      const all = [...cards, ...asserts];
      const hit = all.find((c) => c.v === p.v && c.creator_ref === p.creator_ref);
      return hit ? { ...p, subject: hit.subject ?? null, subject_asserted: hit.asserted_subject_asserted ?? null,
        rtype: hit.rtype ?? null, outcome: hit.outcome ?? null, hardware: hit.hardware ?? null } : p;
    }),
    lends: lends.map((L) => ({ v: L.v, creator_ref: L.creator_ref, lends: L.lends, agent_label: L.agent_label, supersedes: L.supersedes ?? null, reader: L.reader })),
    unmatched_on_behalf_of: unmatched,
    weaver: { node_key: weaverKey, on_behalf_of_asserted: onBehalfOf, footer_present: true },
  };

  const html = `<!doctype html><html><head><meta charset="utf-8"><title>leading-projects board</title>
<style>
 body{font-family:system-ui,sans-serif;margin:2rem;background:#101418;color:#e8edf2}
 .subject{border-top:1px solid #2b3440;padding-top:1rem;margin-bottom:2rem}
 .card{border:1px solid #243040;border-radius:8px;padding:.75rem 1rem;margin:.5rem 0;background:#161c24}
 .card{opacity:1} /* every card renders at full weight - opacity is fixed at 1 for every card, always */
 .badge{font-weight:700;padding:.1rem .4rem;border-radius:4px;font-size:.8rem}
 .badge.pass{background:#173d2a;color:#7ee2a8}.badge.fail{background:#4a1520;color:#ff9db0}.badge.claim{background:#3d3013;color:#ffd580}
 .gw{color:#8fa3b8;font-size:.8rem}.gw em{color:#6d7f92}
 .routing{font-size:.9rem}.asserted-only{color:#ffd580}
 .outcome{color:#9fd0ff;font-weight:600}
 .asserted{font-size:.9rem;color:#c8d4e0}
 .hashes{font-size:.75rem;color:#6d7f92}code{font-size:.8em}
 .lead-count{color:#9fd0ff}
 footer{margin-top:3rem;border-top:1px solid #2b3440;padding-top:1rem;color:#9fb0c0}
 .purpose{color:#c8d4e0;font-style:italic}
</style></head><body>
<h1>leading projects that use our hardware</h1>
<p class="purpose">stated purpose of this board: pick-up cost. A project is a view over connected
handoffs - claim, built-on, state delta (what is ruled out), pick-it-up here. Every count shown is a
list-attached tally by distinct keys this reader re-checked; the ordering is chain order and nothing
else; the human's view decides what leads.</p>
${unmatchedHtml}
${boardGroups}
${assertsHtml}
${lendsHtml}
<footer id="weaver">this board was woven (read-only) by <code>${esc(weaverKey)}</code> · on_behalf_of: ${onBehalfOf ? `<code>${esc(onBehalfOf)}</code>` : '(none declared)'} — <strong>asserted only</strong> (the weaver is an end-user's agent, not a protocol role)</footer>
</body></html>`;
  return { html, states };
}

// ---------------------------------------------------------------- CLI
const isMain = process.argv[1] && process.argv[1].endsWith('render.mjs');
if (isMain) {
  const args = process.argv.slice(2);
  const corpusPath = args.find((a) => !a.startsWith('--'));
  const flag = (name) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : undefined; };
  if (!corpusPath) { console.error('usage: node render.mjs <corpus.json> [--out board.html] [--states states.json] [--weaver-key K] [--on-behalf-of K] [--serve PORT]'); process.exit(2); }
  const corpus = JSON.parse(fs.readFileSync(corpusPath, 'utf8'));
  const helloPath = flag('hello');
  const hello = helloPath ? JSON.parse(fs.readFileSync(helloPath, 'utf8')) : undefined;
  const { html, states } = render(corpus, { weaverKey: flag('weaver-key'), onBehalfOf: flag('on-behalf-of'), hello });
  const out = flag('out'); if (out) fs.writeFileSync(out, html);
  const st = flag('states'); if (st) fs.writeFileSync(st, JSON.stringify(states, null, 2) + '\n');
  if (!out && !st) process.stdout.write(html);
  const servePort = flag('serve');
  if (servePort) {
    const port = Number(servePort);
    const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html); });
    server.listen(port, '127.0.0.1', () => console.error(`board served on http://127.0.0.1:${port}/ (loopback)`));
    server.on('error', (e) => { console.error('serve failed:', e.message); process.exit(1); });
    if (flag('serve-exit-ms')) setTimeout(() => server.close(), Number(flag('serve-exit-ms')));
  }
}
