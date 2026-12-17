# Seams leaf-pairing v0: key_pairing linkage rows and the leaf-admits-as-identity gate

*Authored in the Seams project, 2026-12-17, from Erah's dual-anchor rulings
(2026-12-16) and the xoei liaison brief (2026-12-17, build item 1; GO Erah-directed,
sequence step 1). Where this file and a ratified ruling disagree, the ruling wins
and this file gets fixed.*

## Why pairing

The ledger cannot express pairing today. A deposit envelope is
`pub / deposited_at / lease_until / agent / note`; attribution is by key, not by
identity group. A leaf key that acts as an identity therefore needs an anchor that
vouches for it, recorded as a first-class row, not as a note.

## Row shape: `key_pairing`

A linkage row, anchor-signed:

```json
{"kind": "key_pairing",
 "leaf_pub": "<leaf ed25519 pub, base64>",
 "anchor_pub": "<anchor ed25519 pub, base64>",
 "anchor_tier": "hardware|platform|software",
 "topology": "two-tier|direct",
 "root_pub": "<cold root pub, only when topology=two-tier>",
 "lease_until": "<ISO-8601 or null>",
 "signed_at": "<ISO-8601>",
 "signed_by": "<anchor signature over the canonical row>",
 "note": "<or null>",
 "version": 1}
```

Canonical form for signing: keys sorted, UTF-8, no trailing whitespace on any
line. Signature is ed25519 over those bytes, by the anchor key.

## D1 - one anchor per leaf

A `leaf_pub` appears as the leaf of at most ONE live `key_pairing` row. Re-anchor
= tombstone the old row (D3) plus a new row under the new anchor. The gate refuses
a second live pairing for the same leaf.

## D2 - private connective tissue

The leaf's public acting identity is its `pub`, public in the ledger. The anchor
link - `anchor_pub`, `root_pub`, tier, topology - is private connective tissue:
it is not rendered in the public ledger view, and is disclosed on dig, when a
lineage dig touches the leaf.

## D3 - revocation is a first-class tombstone

Anchor revocation writes a tombstone row:

```json
{"kind": "key_pairing_tombstone",
 "leaf_pub": "...", "anchor_pub": "...",
 "revoked_at": "<ISO-8601>", "reason": "<or null>",
 "signed_by": "<anchor or root signature>", "version": 1}
```

An orphaned leaf (pairing tombstoned, not yet re-anchored) admits at degraded
trust: the gate admits it as an identity but marks `trust: degraded`, and the
re-anchor path stays open - a fresh `key_pairing` row under a live anchor lifts
the leaf back to full trust.

## D4 - graded anchor tiers, two-tier topology

`anchor_tier` is graded: hardware > platform > software. Two-tier topology: a
cold root key vouches for a hot working anchor (`root_pub` present, the anchor's
vouching recorded under the root); the hot anchor signs leaves. If the hot anchor
is lost or revoked, leaves fall back to the root's vouch at degraded trust
rather than going dark.

## Gate rule: leaf-admits-as-identity

A leaf key admits as an identity (agent attribution in ledger and gate) iff:

1. a live anchor-signed `key_pairing` row exists for its `leaf_pub`;
2. if that row's `lease_until` is set and past, authority is lapsed until re-up
   (re-up cadence is part of the grant; `lease_until: null` means unbounded and
   is flagged - unbounded leases are discouraged);
3. if the pairing is tombstoned and not re-anchored, the leaf admits via the D3
   degraded-trust path.

A leaf with no pairing row never admits. The gate fails closed.

## Target instance

The xoei leaf, anchored to `erah.pem` (Erah's hotkey), with grantable
time-bounded leases. Steps 2-5 of the liaison sequence - mint the leaf, confirm
it connected, Erah grants leases, land the v4 directive line last - are outside
this spec and outside the epic that carries it.
