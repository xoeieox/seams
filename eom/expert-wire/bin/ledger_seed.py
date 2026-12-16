#!/usr/bin/env python3
"""ledger_seed - day-one seed set for the ledger-key gate (epic 04c, leg v3n, F7).

The seed set tracks Erah's ruling: the door is not empty on day one, and it is
seeded with exactly the four ruling categories:
  1. signed name key      - Erah's name key (config/erah.pub.b64), self-signed
                            deposit when the private key is presented (--erah-priv);
  2. hardware key         - the launcher hardware key (launcher-hwkey lane),
                            deposited via --hardware-pub/--hardware-priv;
  3. lease-to-agent       - a deposit row carrying lease_until + agent
                            (--agent / --lease-days), so a leased key expires
                            instead of being admitted forever;
  4. agent-may-deposit-its-own - NOT a row: the open POST /api/deposit path on
                            the face lets any agent deposit its own key.

Seed list lives in the LEDGER (appended rows), not in code: this script is the
day-one mechanism, run once at deploy against EXPERT_WIRE_LEDGER. Re-running is
safe (version bump per key = supersession, latest row wins).

Exit: 0 ok | 4 proof fail | 6 db error.
"""
import argparse, datetime, json, os, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import attest_core as ac
import key_deposit as kd

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_ERAH_PUB = os.path.join(HERE, "..", "config", "erah.pub.b64")


def main():
    ap = argparse.ArgumentParser(description="day-one seed set for the ledger-key gate")
    ap.add_argument("--db", required=True)
    ap.add_argument("--erah-pub", default=DEFAULT_ERAH_PUB)
    ap.add_argument("--erah-priv", default=None, help="Erah name-key private key (signed seed)")
    ap.add_argument("--hardware-pub", default=None, help="launcher hardware key, b64 raw32")
    ap.add_argument("--hardware-priv", default=None)
    ap.add_argument("--agent", default=None, help="leased agent id (lease-to-agent seed)")
    ap.add_argument("--lease-days", type=float, default=30.0)
    ap.add_argument("--lease-priv", default=None, help="private key signing the lease deposit")
    args = ap.parse_args()

    seeded = []
    try:
        # 1. signed name key
        erah_pub = open(args.erah_pub).read().strip()
        sig = None
        # R1: envelope built ONCE, signed, stored as-is (no double-build drift).
        env = kd.deposit_envelope(erah_pub, seeded_by="day-one-seed")
        if args.erah_priv:
            priv = ac.load_priv(args.erah_priv)
            assert ac.pub_b64_of(priv) == erah_pub, "erah-priv does not match erah-pub"
            sig = ac.sign_body(priv, env)
        r = kd.append_deposit(args.db, erah_pub, env, sig)
        seeded.append(("name-key", r))
        # 2. hardware key
        if args.hardware_pub:
            sig = None
            env = kd.deposit_envelope(args.hardware_pub, seeded_by="day-one-seed")
            if args.hardware_priv:
                priv = ac.load_priv(args.hardware_priv)
                assert ac.pub_b64_of(priv) == args.hardware_pub, "hardware-priv mismatch"
                sig = ac.sign_body(priv, env)
            r = kd.append_deposit(args.db, args.hardware_pub, env, sig)
            seeded.append(("hardware-key", r))
        # 3. lease-to-agent
        if args.agent:
            lease_until = (datetime.datetime.now(datetime.timezone.utc)
                           + datetime.timedelta(days=args.lease_days)
                           ).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
            sig = None
            if args.lease_priv:
                priv = ac.load_priv(args.lease_priv)
                pub = ac.pub_b64_of(priv)
                env = kd.deposit_envelope(pub, lease_until, args.agent,
                                          seeded_by="day-one-seed")
                sig = ac.sign_body(priv, env)
            else:
                pub = erah_pub   # estate-seeded lease on the name key
                env = kd.deposit_envelope(pub, lease_until, args.agent,
                                          seeded_by="day-one-seed")
            r = kd.append_deposit(args.db, pub, env, sig)
            seeded.append(("lease-to-agent", r))
    except Exception as e:
        print(json.dumps({"ok": False, "error": str(e)}))
        sys.exit(6 if "db" in str(e).lower() else 4)
    print(json.dumps({"ok": True, "seeded": [s[0] for s in seeded],
                      "rows": {s[0]: s[1]["version"] for s in seeded},
                      "note": "agent-may-deposit-its-own is the open POST /api/deposit path, not a row"}))


if __name__ == "__main__":
    main()
