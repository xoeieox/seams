#!/usr/bin/env python3
"""ledger_gate - ledger-key gate on /api/ask (epic 04c, leg v3n).

Gate law (design note handoffs/2026-12-16-ledger-key-gate-design.md, bindings F1-F7):
  1. Shape   - key + sig present and well-formed; missing -> 400 bare_request
               (a bare request is REJECTED, never silently dropped).
  2. Ledger  - resolve the depositor key against the Seams ledger (latest row per
               key across kind key_deposit|key_revocation). Absent/revoked/
               expired-lease -> 402 deposit_first (policy, distinct from throttling
               and from the no-row drop path).
  3. Sig     - verify sig over the canonical request payload (question, opt_out,
               ts, key - sig excluded by canonical_bytes) with the ledger's public
               key for that depositor. Mismatch -> 403 bad_signature.
  4. Then    - the existing per-IP bucket and queue admission run unchanged
               (stacking, not replacing).

F1 decision (HIGH): ts STAYS in the signed payload, defended by a skew window
(TS_SKEW_WINDOW seconds, both directions) plus a bounded replay cache keyed by
sha256(sig) with TTL = the window. Dropping ts would make a captured signed
request replayable forever; skew+cache closes that while keeping ts auditable.
Replay inside the window -> 403 replay; outside -> 400 ts_skew.

F6 failure-mode enumeration (corrects the design note's "BRIX outage" wording):
the ledger is a LOCAL SQLite file; its failure modes are locked (busy timeout),
missing (no db file / no seams_ledger table), corrupt (DatabaseError). All three
are 503 ledger_unavailable with a `detail` field - HARD BLOCK, no fail-forward
(11-30 council ruling). Key-absent is NOT a failure mode: it is 402 policy.

F3: the face binds loopback behind the CF tunnel, so client_address is always
loopback; per-IP bucketing reads CF-Connecting-IP (set by cloudflared on the
loopback hop) and falls back to client_address - which degenerates to one shared
bucket for tunnel traffic, the sanctioned shared-bucket posture.
"""
import datetime, hashlib, json, os, re, sqlite3, threading, time

import attest_core as ac


def _lease_epoch(iso_ts):
    """Epoch seconds of an ISO-8601 UTC lease deadline (ac.now_utc form)."""
    dt = datetime.datetime.strptime(iso_ts, "%Y-%m-%dT%H:%M:%S.%fZ").replace(
        tzinfo=datetime.timezone.utc)
    return dt.timestamp()

# F1: skew window for the ts field of the signed payload (seconds, both directions).
TS_SKEW_WINDOW = 300.0
# F6: sqlite busy timeout for the ledger lookup (seconds). A locked ledger is an
# infra failure (503), never a fail-forward.
LEDGER_LOOKUP_TIMEOUT = 2.0
# F1: replay cache bound (entries) - sha256(sig) -> expiry epoch.
REPLAY_CAP = 4096
# Linkage fold (seams-dual-anchor-v0): gate-log sink for the third-state answer.
GATE_LOG = os.environ.get("EXPERT_WIRE_GATELOG",
    os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "dogfood", "gate-events.jsonl"))
# Dual-anchor read-time constants (seams-dual-anchor-v0). COLD_GRACE_WINDOW: a cold
# root is DEAD once now >= last mint stamp + window (RFC5011 hold-down). DORMANCY_WINDOW:
# Erah ruling 1 - dormancy is a read-time derived trust signal, ~30d, NEVER a deadline.
# The dormancy WATCHER is ops-owned and out-of-envelope; the gate only derives the flag.
COLD_GRACE_WINDOW = 86400
DORMANCY_WINDOW = 30 * 86400


def _iso_epoch(iso_ts):
    return _lease_epoch(iso_ts)


def _log_linkage(key, state, degraded, health=None, cold_ttd=None):
    try:
        with open(GATE_LOG, "a") as f:
            f.write(json.dumps({"ts": ac.now_utc(), "event": "linkage", "key": key,
                                "linkage_state": state, "degraded": degraded,
                                "link_health": health, "cold_ttd": cold_ttd}) + "\n")
    except OSError:
        pass

# Depositor-key representation: "key:ed25519:<pub-b64 of raw32>".
KEY_RE = re.compile(r"^key:ed25519:[A-Za-z0-9+/]{43}=$")
# Bare depositor public key (raw32 b64) as carried by /api/deposit.
PUB_RE = re.compile(r"^[A-Za-z0-9+/]{43}=$")

DEPOSIT_KIND = "key_deposit"
REVOCATION_KIND = "key_revocation"

DEPOSIT_HINT = ("deposit your key: POST /api/deposit with {pub, sig, ts} signed by "
                "that key (or bin/key_deposit.py against the ledger)")

_replay = {}
_replay_lock = threading.Lock()


def key_id_of(pub_b64):
    return "key:ed25519:" + pub_b64


def _replay_put(sig_sha, now):
    """Bounded replay cache insert: sweep expired, then hard-cap by oldest expiry."""
    with _replay_lock:
        for k in [k for k, exp in _replay.items() if exp <= now]:
            _replay.pop(k, None)
        if len(_replay) >= REPLAY_CAP:
            for k, _ in sorted(_replay.items(), key=lambda kv: kv[1])[:len(_replay) - REPLAY_CAP + 1]:
                _replay.pop(k, None)
        _replay[sig_sha] = now + TS_SKEW_WINDOW


def _replay_seen(sig_sha):
    with _replay_lock:
        return sig_sha in _replay


def reset_replay_cache():
    """Test seam: drop all replay entries."""
    with _replay_lock:
        _replay.clear()


def lookup(db_path, key_id):
    """Resolve a depositor key against the ledger. Returns
    (status, pub_b64_or_None, link) with status in:
      admitted | absent | revoked | lease_expired | locked | missing | corrupt
    Latest row per key wins across both deposit kinds (append-only: revocation is
    an appended tombstone, rotation supersedes by version - F5). link is the
    linkage fold (seams-dual-anchor-v0): None, or {state, degraded, anchor} when
    an ACTIVE pairing row exists for this key. Actor-status and linkage carry
    different kind-sets, so the LIMIT-1 actor query is NOT widened; the linkage
    latest-row-PER-KIND resolution is a second indexed fetch on the SAME
    connection (degraded derivation), never a new connect."""
    if not os.path.exists(db_path):
        return "missing", None, None
    try:
        con = sqlite3.connect(db_path, timeout=LEDGER_LOOKUP_TIMEOUT)
    except sqlite3.Error:
        return "locked", None, None
    link = None
    try:
        row = con.execute(
            "SELECT kind, content, version FROM seams_ledger "
            "WHERE key = ? AND kind IN (?, ?) ORDER BY version DESC LIMIT 1",
            (key_id, DEPOSIT_KIND, REVOCATION_KIND)).fetchone()
        # Linkage fold: latest row PER KIND across the linkage kind-set, on the
        # SAME connection. key_pairing rows are non-admission-relevant (the actor
        # query above never selects them), so the third state cannot be misread
        # as a deposit/tombstone verdict on the shipped hot path.
        try:
            lrow = con.execute(
                "SELECT kind, content FROM seams_ledger WHERE key = ? "
                "AND kind IN (?,?,?) ORDER BY version DESC LIMIT 1",
                (key_id, "key_pairing", "leaf_unpair", "leaf_migration")).fetchone()
            if lrow and lrow[0] in ("key_pairing", "leaf_migration"):
                anchor = json.loads(lrow[1]).get("anchor")
                degraded = False
                if anchor:
                    arow = con.execute(
                        "SELECT kind FROM seams_ledger WHERE key = ? "
                        "ORDER BY version DESC LIMIT 1", (anchor,)).fetchone()
                    degraded = bool(arow and arow[0] == REVOCATION_KIND)
                # Erah ruling 1 (dormancy): read-time derived, never stored; a trust
                # signal, NOT a deadline (the leaf is never refused for being dormant).
                # Last-act fallback for never-acted leaves: the active pairing's paired_at.
                last_act = con.execute(
                    "SELECT MAX(appended_at) FROM seams_ledger "
                    "WHERE key = ? AND kind = 'attest'", (key_id,)).fetchone()[0]
                if not last_act:
                    last_act = json.loads(lrow[1]).get("paired_at")
                dormant = False
                if last_act:
                    try:
                        dormant = (time.time() - _iso_epoch(last_act)) > DORMANCY_WINDOW
                    except Exception:
                        dormant = False
                # Erah ruling 3 (cold succession): gate-side time-to-dead IN the envelope.
                # The dormancy/cold watcher is ops-owned, out-of-envelope; the gate only
                # derives. Compound cold+hot loss (anchor tombstoned AND cold dead) is
                # TERMINAL: no re-anchor path remains (a dead cold blocks new-hot mints).
                cold_ttd = None
                terminal = False
                if anchor:
                    mrow = con.execute(
                        "SELECT content FROM seams_ledger WHERE key = ? "
                        "AND kind = 'anchor_mint' ORDER BY version DESC LIMIT 1",
                        (anchor,)).fetchone()
                    if mrow:
                        try:
                            cold_ttd = int(_iso_epoch(json.loads(mrow[0])["minted_at"])
                                           + COLD_GRACE_WINDOW - time.time())
                            terminal = degraded and cold_ttd <= 0
                        except Exception:
                            cold_ttd = None
                health = "dormant" if dormant else ("degraded" if degraded else "healthy")
                link = {"state": "link-exists-undisclosed", "degraded": degraded,
                        "anchor": anchor, "link_health": health, "cold_ttd": cold_ttd,
                        "terminal": terminal}
        except sqlite3.Error:
            pass
    except sqlite3.OperationalError as e:
        # R3 (PR #16 review): "no such table" is the unbootstrapped-db case and
        # F6 enumerates it under MISSING (no db file / no seams_ledger table);
        # only the busy timeout is locked. The old code let OperationalError
        # swallow no-table into detail=locked, contradicting F6 + this comment.
        if "no such table" in str(e):
            return "missing", None, None
        return "locked", None, None          # database is locked / busy timeout
    except sqlite3.DatabaseError:
        return "corrupt", None, None
    except sqlite3.Error:
        return "missing", None, None         # no such table (unbootstrapped db)
    finally:
        con.close()
    if row is None:
        return "absent", None, link
    kind, content, _version = row
    if kind == REVOCATION_KIND:
        return "revoked", None, link
    try:
        env = json.loads(content)
    except Exception:
        return "corrupt", None, None
    pub = env.get("pub")
    lease = env.get("lease_until")
    if lease:
        try:
            if time.time() >= _lease_epoch(lease):
                return "lease_expired", pub, link
        except Exception:
            return "lease_expired", pub, link
    if not pub or not KEY_RE.fullmatch(key_id_of(pub)):
        return "corrupt", None, None
    return "admitted", pub, link


def gate(body, db_path, now=None, linkage_out=None):
    """Run gates 1-3 on a parsed /api/ask body. Returns (code, obj) on reject,
    None when the request passes the gate and may enter bucket/queue admission."""
    now = now if now is not None else time.time()
    if not isinstance(body, dict):
        return 400, {"error": "bare_request"}
    key, sig, ts = body.get("key"), body.get("sig"), body.get("ts")
    # 1. Shape - a bare request is rejected, never dropped.
    if not key or not sig:
        return 400, {"error": "bare_request"}
    if not isinstance(key, str) or not KEY_RE.fullmatch(key):
        return 400, {"error": "malformed_key"}
    if not isinstance(sig, str) or not sig:
        return 400, {"error": "malformed_sig"}
    if isinstance(ts, bool) or not isinstance(ts, (int, float)):
        return 400, {"error": "malformed_ts"}
    # F1: skew window.
    if abs(now - ts) > TS_SKEW_WINDOW:
        return 400, {"error": "ts_skew", "window": TS_SKEW_WINDOW}
    # F1: replay cache (sha256 of the sig; TTL = skew window).
    sig_sha = hashlib.sha256(sig.encode()).hexdigest()
    if _replay_seen(sig_sha):
        return 403, {"error": "replay"}
    # 2. Ledger membership - infra failures HARD BLOCK (no fail-forward).
    status, pub, link = lookup(db_path, key)
    if status in ("locked", "missing", "corrupt"):
        return 503, {"error": "ledger_unavailable", "detail": status}
    if status == "absent":
        return 402, {"error": "deposit_first", "hint": DEPOSIT_HINT}
    if status == "revoked":
        return 402, {"error": "deposit_first", "hint": DEPOSIT_HINT, "detail": "revoked"}
    if status == "lease_expired":
        return 402, {"error": "deposit_first", "hint": DEPOSIT_HINT, "detail": "lease_expired"}
    # 3. Signature over the canonical request payload (sig excluded by canonical_bytes).
    if not ac.verify_sig(pub, body, sig):
        return 403, {"error": "bad_signature"}
    # Linkage third state: never a bare no while an ACTIVE pairing row exists.
    if link:
        if body.get("disclose_link"):
            link["state"] = "linked"
        _log_linkage(key, link["state"], link["degraded"], link.get("link_health"),
                     link.get("cold_ttd"))
        if linkage_out is not None:
            linkage_out.update(link)
    else:
        # L2: no-link answers are logged too - the gate log carries the full
        # third-state distribution, not just the linked/undisclosed cases.
        _log_linkage(key, "no-link", False)
    _replay_put(sig_sha, now)
    return None
