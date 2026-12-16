#!/usr/bin/env python3
"""W2 append-only ledger bootstrap (additive DDL; idempotent).

Creates in the target db:
  seams_ledger  - append-only write log (one row per write; version per-key monotonic)
  mem_latest    - latest-per-key VIEW over the ledger (the read surface = latest-join)
  3 triggers    - no UPDATE, no DELETE (append-only enforced by the db, not habit),
                  writer-floor (writer set but sig/writer_verified missing -> ABORT)

memories is NOT touched: it stays the frozen pre-unification surface until the gated
cutover (B13: cutover view UNIONs ledger with the frozen archive).
"""
import sqlite3, sys

DDL = [
"""CREATE TABLE IF NOT EXISTS seams_ledger (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  key             TEXT NOT NULL,
  version         INTEGER NOT NULL,
  content         TEXT NOT NULL,
  tags            TEXT DEFAULT '',
  kind            TEXT DEFAULT 'memory',
  appended_at     TEXT NOT NULL,
  writer          TEXT,
  sig             TEXT,
  writer_verified INTEGER,
  prev_sha        TEXT,
  chain_sha       TEXT,
  UNIQUE(key, version)
)""",
"""CREATE VIEW IF NOT EXISTS mem_latest AS
SELECT l.* FROM seams_ledger l
WHERE NOT EXISTS (
  SELECT 1 FROM seams_ledger l2 WHERE l2.key = l.key AND l2.version > l.version
)""",
"""CREATE TRIGGER IF NOT EXISTS seams_ledger_no_update
BEFORE UPDATE ON seams_ledger
BEGIN SELECT RAISE(ABORT, 'seams-ledger-append-only: no in-place update'); END""",
"""CREATE TRIGGER IF NOT EXISTS seams_ledger_no_delete
BEFORE DELETE ON seams_ledger
BEGIN SELECT RAISE(ABORT, 'seams-ledger-append-only: no delete'); END""",
"""CREATE TRIGGER IF NOT EXISTS seams_ledger_writer_floor
BEFORE INSERT ON seams_ledger
WHEN NEW.writer IS NOT NULL AND (NEW.sig IS NULL OR NEW.writer_verified IS NULL)
BEGIN SELECT RAISE(ABORT, 'writer-floor: writer set but sig or writer_verified missing'); END""",
"""CREATE INDEX IF NOT EXISTS idx_seams_ledger_key_kind ON seams_ledger(key, kind, version)""",
]

# Ledger-key gate kinds (epic 04c, leg v3n): depositor keys live in the SAME
# append-only table - kind 'key_deposit' (key = "key:ed25519:<pub-b64>", content =
# signed deposit envelope) and kind 'key_revocation' (appended tombstone; the
# no-UPDATE/no-DELETE triggers above make append the only revocation mechanism).
# Lookup = latest row per key across both kinds (ledger_gate.lookup). The index
# above serves that query; no other schema change (dark-launch additive).

def main():
    db = sys.argv[1]
    con = sqlite3.connect(db)
    for stmt in DDL:
        con.execute(stmt)
    con.commit()
    names = [r[0] for r in con.execute(
        "SELECT name FROM sqlite_master WHERE name IN ('seams_ledger','mem_latest','seams_ledger_no_update','seams_ledger_no_delete','seams_ledger_writer_floor')")]
    con.close()
    print("bootstrapped:", sorted(names))

if __name__ == "__main__":
    main()
