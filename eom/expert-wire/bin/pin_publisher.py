#!/usr/bin/env python3
"""pin_publisher - component D (SPEC-wire §7/§12-D): chain-head pin publisher.

The pin is `entry n + chain.hash` - the chain head, NOT a whole-file hash (the G3 recompute
drill FAIL was exactly the whole-file-pin staleness artifact). RANGE: RULED (Erah 2026-12-14
13:45 PST, decision/seams-expert-wire-rulings-2-2026-12-14): the public-projection range is
the shipped default - the pin ranges over the public projection only (rows that render
publicly: public + less-public; projection-excluded is out). The publisher ships the range as
a NAMED CONFIG VALUE (config/pin-range.json) and the feed labels which range it publishes;
no quiet bend of R2.

Single-job, append-driven (v0 accepts the burst-strain: pin publication may lag the append
rate; the feed surfaces pin age, §7). BRIX job at deploy; runs anywhere with ledger access.
"""
import argparse, json, os, sqlite3, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import attest_core as ac

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_RANGE_CFG = os.path.join(HERE, "..", "config", "pin-range.json")


def load_range(cfg_path):
    cfg = json.load(open(cfg_path))
    r = cfg.get("pin_range")
    if r != ac.PIN_RANGE_PUBLIC_PROJECTION:
        # named config value; only the ruled value ships today (§7)
        raise SystemExit(f"pin_range {r!r} not the ruled named value {ac.PIN_RANGE_PUBLIC_PROJECTION!r}")
    return r


def rows_in_range(db, pin_range):
    con = sqlite3.connect(db)
    out = []
    for seq, content, chain_sha in con.execute(
            "SELECT seq, content, chain_sha FROM seams_ledger WHERE kind='attest' ORDER BY seq"):
        env = json.loads(content).get("a", {})
        if pin_range == ac.PIN_RANGE_PUBLIC_PROJECTION and ac.in_public_projection(env):
            out.append({"seq": seq, "chain_sha": chain_sha})
    con.close()
    return out


def main():
    ap = argparse.ArgumentParser(description="chain-head pin publisher (component D)")
    ap.add_argument("--db", required=True)
    ap.add_argument("--range-cfg", default=DEFAULT_RANGE_CFG)
    ap.add_argument("--out", required=True, help="public feed pin file (feed labels the range)")
    args = ap.parse_args()

    pin_range = load_range(args.range_cfg)
    rows = rows_in_range(args.db, pin_range)
    pin = ac.pin_payload(pin_range, rows)
    pin["published_at"] = ac.now_utc()
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    json.dump(pin, open(args.out, "w"), indent=1)
    print(json.dumps({"ok": True, "pin": pin, "range_rows": len(rows)}))


if __name__ == "__main__":
    main()
