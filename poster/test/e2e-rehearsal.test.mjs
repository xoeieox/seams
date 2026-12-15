import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { BASE_DIR } from "../lib/config.mjs";

// The full rehearsal: one command, dry-run across all three venues, lands one
// deposit row with signature + tier on the TEST ledger. Run with generous timeout.
test("poster rehearsal --fresh exits 0 with VERDICT PASS and the required proofs", () => {
  const out = execFileSync("node", ["poster.mjs", "rehearsal", "--fresh"], {
    cwd: BASE_DIR, encoding: "utf8", timeout: 90000, stdio: ["ignore", "pipe", "pipe"],
  });
  assert.match(out, /REHEARSAL VERDICT: PASS/);
  for (const must of [
    "consent gate refuses publish without --confirm",
    "consent gate refuses a wrong --confirm prefix",
    "consent gate refuses an edited-after-stage file",
    "exactly ONE deposit row for content_id",
    "deposit row carries ed25519 signature",
    "deposit row carries signature tier (agent-affirmed for dry runs)",
    "signature verifies against pubkey over canonical payload (end-to-end)",
    "deposit artifact byte-identity re-hash verified",
    "result rows: reddit + fediverse + >=1 nostr relay, all simulated",
    "second identical publish is a no-op (ledger idempotency)",
    "live publish is refused fail-closed in this phase (live gate)",
    "live ledger.jsonl untouched by rehearsal",
    "A1: rendered-text drift between staging and publish is refused (nothing fires)",
    "A1: resume refuses a consent row with no persisted signed payload ('consent consumed')",
    "A5: post-verify.mjs (zero project imports) re-verifies the fresh ledger + artifacts",
    "WIRE CALLS THAT WOULD FIRE [reddit]",
    "WIRE CALLS THAT WOULD FIRE [fediverse]",
    "WIRE CALLS THAT WOULD FIRE [nostr]",
  ]) {
    assert.ok(out.includes(must), `rehearsal output missing: ${must}`);
  }
  const failLines = out.split("\n").filter((l) => l.startsWith("FAIL"));
  assert.equal(failLines.length, 0, `FAIL lines:\n${failLines.join("\n")}`);
});

test("poster doctor runs offline-clean and reports lint pending-enumeration", () => {
  const out = execFileSync("node", ["poster.mjs", "doctor"], { cwd: BASE_DIR, encoding: "utf8", timeout: 30000 });
  assert.match(out, /banned-words lint:.*pending Erah enumeration/);
  assert.match(out, /live_enabled=false/);
  assert.match(out, /network checks skipped/);
});

test("usage exits 0 with no args, 2 with unknown command", () => {
  const out = execFileSync("node", ["poster.mjs"], { cwd: BASE_DIR, encoding: "utf8", timeout: 15000 });
  assert.match(out, /usage: poster <stage\|stage-confirm\|publish\|resume\|doctor\|retract\|rehearsal\|mint-fediverse>/);
  let code = 0;
  try { execFileSync("node", ["poster.mjs", "bogus"], { cwd: BASE_DIR, encoding: "utf8", stdio: "ignore", timeout: 15000 }); }
  catch (e) { code = e.status; }
  assert.equal(code, 2);
});
