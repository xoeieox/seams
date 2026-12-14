// Leg 4 (batched origin verify, 2026-12-14): server-level tests for POST /api/ingest-batch.
// The batch is N single ingests with per-row receipts - same gate, same idempotence, same rate
// honesty (peek per request, charge per deposited ROW). REQ-BATCH-1..5 in requirements.yaml.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WIRE_VERSION } from '../lib.mjs';
import * as K from '../keys.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const PAIR_A = K.generateKeyPair();
const emit = (over = {}) => {
  const b = { op: 'emit', kind: 'session-log', node_key: PAIR_A.nodeKey, text: 'a unique sentence', ...over };
  return { ...b, sig: K.signBody(PAIR_A.privB64, b) };
};

function startServer(env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eom-batch-'));
  const child = spawn(process.execPath, [path.join(root, 'server.mjs')], {
    cwd: root, env: { ...process.env, PORT: '0', BIND_HOST: '127.0.0.1', DATA_DIR: dir, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  const ready = new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('server did not bind within 8s: ' + out)), 8000);
    child.stdout.on('data', (c) => {
      out += c.toString();
      const m = out.match(/listening on http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) { clearTimeout(to); resolve({ base: `http://127.0.0.1:${m[1]}` }); }
    });
    child.on('error', reject);
  });
  return { ready, stop: () => { try { child.kill('SIGKILL'); } catch { /* gone */ } } };
}
const post = (base, p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('batch: mixed-success run keeps per-row verdicts, index-aligned (REQ-BATCH-1/2)', async () => {
  const srv = startServer(); const { base } = await srv.ready;
  try {
    const a = emit({ text: 'batch row one' });
    const b = emit({ text: 'batch row two' });
    const dup = { ...a }; // replay of row one -> duplicate, original receipt
    const bad = { op: 'emit', kind: 'character', node_key: PAIR_A.nodeKey, text: 'batch row four' };
    const r = await post(base, '/api/ingest-batch', { rows: [a, b, dup, bad] });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.wire, WIRE_VERSION, 'REQ-BATCH-5: wire echo on the batch response');
    assert.deepEqual(j.batch, { n: 4, deposited: 2, duplicates: 1, rejected: 1 });
    assert.equal(j.receipts.length, 4, 'one verdict per input row, index-aligned');
    assert.equal(j.receipts[0].ok, true); assert.equal(j.receipts[0].status, 'deposited'); assert.equal(j.receipts[0].duplicate, false);
    assert.equal(j.receipts[1].ok, true); assert.equal(j.receipts[1].status, 'deposited');
    assert.equal(j.receipts[2].ok, true); assert.equal(j.receipts[2].duplicate, true, 'replay acks duplicate:true');
    assert.equal(j.receipts[2].receipt, j.receipts[0].receipt, 'duplicate acks the ORIGINAL receipt');
    assert.equal(j.receipts[3].ok, false); assert.equal(j.receipts[3].code, 'unknown_kind', 'a refused row is a verdict, never an abort');
    // the refused row deposited nothing; the two accepted rows are in the log
    const ex = await (await fetch(base + '/api/export')).json();
    const ing = ex.entries.filter((e) => e.provenance && e.provenance.via === 'ingest');
    assert.equal(ing.length, 2);
  } finally { srv.stop(); }
});

test('batch: rate honesty - peek per request, charge per deposited ROW (REQ-BATCH-3)', async () => {
  const srv = startServer({ INGEST_LIMIT: '2', GLOBAL_LIMIT: '500' }); const { base } = await srv.ready;
  try {
    // one request, two fresh deposits: charges 2 of the 2-budget in a single round-trip
    const r = await post(base, '/api/ingest-batch', { rows: [emit({ text: 'rate row one' }), emit({ text: 'rate row two' })] });
    assert.equal(r.status, 200, 'peek happens before processing; the batch itself is not limited mid-run');
    const j = await r.json();
    assert.equal(j.batch.deposited, 2);
    // the window is now full: the NEXT single ingest 429s with retry-after
    const r2 = await post(base, '/api/ingest', emit({ text: 'rate row three' }));
    assert.equal(r2.status, 429);
    assert.ok(r2.headers.get('retry-after'), '429 carries retry-after');
    // a refused row burns nothing: fresh server, batch of [fresh, refused] charges only the fresh one
    const srv2 = startServer({ INGEST_LIMIT: '1', GLOBAL_LIMIT: '500' }); const { base: base2 } = await srv2.ready;
    try {
      const rb = await post(base2, '/api/ingest-batch', { rows: [emit({ text: 'burn row one' }), { op: 'emit', kind: 'character', node_key: PAIR_A.nodeKey, text: 'burn row two' }] });
      assert.equal(rb.status, 200);
      const after = await post(base2, '/api/ingest', emit({ text: 'burn row three' }));
      assert.equal(after.status, 429, 'the refused row burned nothing: 1 deposit filled the 1-budget');
    } finally { srv2.stop(); }
  } finally { srv.stop(); }
});

test('batch: caps fail closed - empty, non-array, over MAX_BATCH (REQ-BATCH-4)', async () => {
  const srv = startServer({ MAX_BATCH: '3' }); const { base } = await srv.ready;
  try {
    const e1 = await post(base, '/api/ingest-batch', { rows: [] });
    assert.equal(e1.status, 400);
    assert.equal((await e1.json()).error, 'bad_request');
    const e2 = await post(base, '/api/ingest-batch', { rows: emit({}) }); // not an array
    assert.equal(e2.status, 400);
    assert.equal((await e2.json()).error, 'bad_request');
    const e3 = await post(base, '/api/ingest-batch', { rows: [emit({ text: 'cap one' }), emit({ text: 'cap two' }), emit({ text: 'cap three' }), emit({ text: 'cap four' })] });
    assert.equal(e3.status, 400);
    const e3j = await e3.json();
    assert.equal(e3j.error, 'too_many_rows');
    assert.equal(e3j.wire, WIRE_VERSION, 'REQ-BATCH-5: refusals echo wire too');
    // nothing was deposited by the refused batch
    const ex = await (await fetch(base + '/api/export')).json();
    assert.equal(ex.entries.filter((e) => e.provenance && e.provenance.via === 'ingest').length, 0);
  } finally { srv.stop(); }
});

test('batch: a run of 10 rows is ONE round-trip with 10 verdicts (the leg-4 claim)', async () => {
  const srv = startServer({ INGEST_LIMIT: '50', GLOBAL_LIMIT: '500' }); const { base } = await srv.ready;
  try {
    const rows = Array.from({ length: 10 }, (_, i) => emit({ text: `ten-row run sentence ${i}` }));
    const r = await post(base, '/api/ingest-batch', { rows });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.batch.n, 10); assert.equal(j.batch.deposited, 10);
    assert.equal(j.receipts.length, 10);
    assert.ok(j.receipts.every((x) => x.ok && x.status === 'deposited' && !x.duplicate));
  } finally { srv.stop(); }
});
