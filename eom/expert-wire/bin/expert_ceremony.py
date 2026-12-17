#!/usr/bin/env python3
"""expert_ceremony - component A (SPEC-wire §12-A, §11.3): the expert-face key ceremony.

Rides the confirmed bundled ceremony path (decision/seams-wire-ceremony-d1-d3-confirmed-2026-12-14;
reports/seams-hardening-2026-12-14/SPEC-wire-ceremony.md). It does NOT invent its own ceremony:
the wire bump itself already landed (commit 5694171, seams-wire/0.4-draft); this ceremony is the
key + registry leg that rides it.

Acts (all against the live node-one plane unless --dry-run):
  1. ed25519 keygen for the expert face (keeper, no persona). Private key lands on BRIX under
     <internal-user>, mode 600, never mirrored to GW, never in a repo (§11.3).
  2. pubkey registered on the node-one registry under a name: a signed self-deposit via
     POST /api/ingest (the registry records node keys + names on first seen, verified).
  3. fingerprint pinned: the repo-side pin file config/expert-key-pin.json carries the node_key
     + sha256 fingerprint (public material only; the private key never leaves BRIX).
  4. attest field set registered in the kind-registry path (kind 1004 pattern): a kind-10099
     registration deposit carrying the attest row schema under the next free numeric kind
     (1005), signed by the expert key, so old validators do not flag rows __malformed (§4.3).

"Manual for v0" is a tooling note only (§12-A): this script is the thin ceremony.
"""
import argparse, base64, json, os, subprocess, sys, urllib.error, urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import attest_core as ac

EXPERT_NAME = "seams-expert-keeper"     # registry name for the expert face (keeper, no persona)
ATTEST_KIND = 1005                       # next free numeric kind after 1004 (kind-1004 pattern)

ATTEST_ROW_SCHEMA = {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "$id": "seams://kinds/1005",
    "title": "Seams attest row (Expert Wire v0, SPEC-wire §4.1/§4.3)",
    "type": "object",
    "additionalProperties": False,
    "required": ["question_hash", "answer_pointer", "corpus_head_ref", "visibility_class",
                 "consent_class", "binding", "answer_state"],
    "properties": {
        "question_hash": {"type": "string", "pattern": "^[a-f0-9]{64}$"},
        "answer_pointer": {"type": ["object", "null"],
                           "required": ["home", "sha256"],
                           "properties": {"home": {"type": "string", "minLength": 1},
                                          "sha256": {"type": "string", "pattern": "^[a-f0-9]{64}$"}}},
        "corpus_head_ref": {"type": "string", "minLength": 1},
        "visibility_class": {"type": "string", "enum": ["public", "less-public", "projection-excluded"]},
        "consent_class": {"type": ["string", "null"]},
        "binding": {"type": "string", "const": "binding-unproven"},
        # F6 fix (PR #15 review 2026-12-14): SCHEMA DRIFT closed - the enum now carries all
        # four states the write path/validator emit (answered, withheld, absent, timeout),
        # so emitted rows are never __malformed.
        "answer_state": {"type": "string",
                         "enum": ["answered", "withheld", "absent", "timeout"]},
        # Round-3 fix (PR #15 review 2026-12-14): SCHEMA DRIFT 2 closed - attest_core emits
        # cited_visibility_classes when --cited-classes is passed; additionalProperties
        # False rejected the row. Same three classes attest_core validates.
        "cited_visibility_classes": {"type": "array",
                                     "items": {"type": "string",
                                               "enum": ["withheld", "secret", "unclassified"]}},
        "supersedes": {"type": "object"},
    },
}


def http_json(url, payload=None, method=None):
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(url, data=data, method=method,
                                 headers={"content-type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        print(json.dumps({"http_error": e.code, "url": url, "body": e.read().decode()[:400]}),
              file=sys.stderr)
        raise


def canonical_body(body):
    return ac.canonical_bytes(body)


def main():
    ap = argparse.ArgumentParser(description="expert-face key ceremony (component A)")
    ap.add_argument("--registry", default="http://127.0.0.1:18082", help="node-one plane base URL")
    ap.add_argument("--key-out", required=True, help="where the private key PEM lands (BRIX, mode 600)")
    ap.add_argument("--pin-out", required=True, help="repo-side fingerprint pin file")
    ap.add_argument("--name", default=EXPERT_NAME)
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    # 1. keygen (ed25519; private key never printed, never logged)
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    priv = Ed25519PrivateKey.generate()
    pem = priv.private_bytes(serialization.Encoding.PEM,
                             serialization.PrivateFormat.PKCS8, serialization.NoEncryption()).decode()
    pub_b64 = ac.pub_b64_of(priv)
    node_key = f"key:ed25519:{pub_b64}"
    writer_id = ac.writer_id_of(priv)
    fp = __import__("hashlib").sha256(base64.b64decode(pub_b64)).hexdigest()

    os.makedirs(os.path.dirname(os.path.abspath(args.key_out)), exist_ok=True)
    # F7 fix (PR #15 review 2026-12-14): the private key is created restrictive at write
    # time (os.open 0600) - no window where the PEM sits world-readable before chmod.
    fd = os.open(args.key_out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(pem)

    if args.dry_run:
        print(json.dumps({"ok": True, "dry_run": True, "node_key": node_key, "fingerprint": fp}))
        return

    # 2. node-registry registration under a name: signed self-deposit (op=emit).
    # The node registry records node keys + names on first seen, verified (lib.mjs nodes.jsonl).
    dep_body = {"op": "emit", "kind": "text", "name": args.name,
                "text": f"expert-face key ceremony: {args.name} ed25519 {fp}",
                "node_key": node_key, "ts": ac.now_utc(),
                "provenance": {"origin": "authored"}}
    dep_body["sig"] = ac.sign_body(priv, dep_body)
    r = http_json(args.registry + "/api/ingest", dep_body)
    ing = r.get("ok", r.get("duplicate")) is True or r.get("receipt") is not None

    # 3. fingerprint pin (public material only)
    pin = {"name": args.name, "node_key": node_key, "fingerprint_sha256": fp,
           "writer_id": writer_id, "ceremony": "seams-expert-wire-v0/component-A",
           "rides": "decision/seams-wire-ceremony-d1-d3-confirmed-2026-12-14",
           "pinned_at": ac.now_utc()}
    os.makedirs(os.path.dirname(os.path.abspath(args.pin_out)), exist_ok=True)
    json.dump(pin, open(args.pin_out, "w"), indent=1)

    # 4. attest field set registered in the kind-registry path (kind 1004 pattern):
    # kind-10099 registration deposit, signed by the expert key.
    reg_body = {"op": "emit", "kind": 10099, "node_key": node_key,
                "payload": {"registered_kind": ATTEST_KIND, "schema": ATTEST_ROW_SCHEMA,
                            "registrant_node_key": node_key},
                "ts": ac.now_utc()}
    reg_body["sig"] = ac.sign_body(priv, reg_body)
    rr = http_json(args.registry + "/api/registry", reg_body)
    reg_ok = rr.get("ok") is True or "registered" in json.dumps(rr)

    print(json.dumps({"ok": True, "node_key": node_key, "fingerprint": fp, "writer_id": writer_id,
                      "registry_ingest": ing, "kind_registration": reg_ok,
                      "registered_kind": ATTEST_KIND, "pin_file": args.pin_out,
                      "key_file": args.key_out}))


if __name__ == "__main__":
    main()
