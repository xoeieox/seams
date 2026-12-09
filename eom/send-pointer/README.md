# send-pointer - the deposit vehicle for Seams

A zero-dependency Node 18+ CLI (`node:crypto` Ed25519 only) that mints a node key, composes and
signs the canonical deposit body, emits it to the node-one origin **once**, and verifies it came
back. It mirrors the origin (`eom/node-one/attributed-text/{keys.mjs,lib.mjs}`) exactly: the same
canonicalization, the same signature scheme, the same replay/idempotence semantics, the same closed
kind gate. A mismatch is an honest error, never a silent default, never a double-post.

## Install / run

No dependencies, no build. Point `node` at the script:

```sh
node send-pointer.mjs <command> [flags]
```

Node 18+ (the origin runs on Node 22; `fetch`, `AbortSignal.timeout`, and Ed25519 via `node:crypto`
are all built in).

## The four commands

### 1. `keygen` - mint a node key

```sh
node send-pointer.mjs keygen --dir ~/.seams/keys
```

Mints an Ed25519 keypair, writes `<fingerprint>.ed25519.key` (mode `0600`, dir `0700`) holding
`{v:1, node_key, priv_b64}`, and prints the **public ref** (`node_key`), the fingerprint, and the
file path. The private seed never leaves the key file and is never printed. Re-running refuses to
clobber an existing key file unless you pass `--force`.

### 2. `compose` - build + sign the canonical deposit JSON

```sh
# dry-run: print the canonical bytes, their sha256, the signature, and the payload hash. NO network.
node send-pointer.mjs compose --key ~/.seams/keys/<fp>.ed25519.key \
  --text "my first deposit" --name neo --ts 2026-12-09T00:00:00.000Z --dry-run

# write the signed deposit to a file for emit to consume
node send-pointer.mjs compose --key ~/.seams/keys/<fp>.ed25519.key \
  --text "my first deposit" --name neo --out deposit.json
```

Flags: `--text` / `--text-file` / `--body-file` (a JSON object of body fields), `--name`, `--kind`
(default `session-log`; `text`/`page` map to `session-log` at the gate, `node-key` announces),
`--parents a,b,c`, `--derivation`, `--origin` (default `authored`), `--id`, `--ts` (default now),
`--no-ts`, `--out`, `--dry-run`.

The deposit body is canonicalized (recursive key-sort, no whitespace), then signed: `sig` is the
base64 Ed25519 signature over the canonical body **minus** `sig`. The payload hash (the origin's
idempotence key) is the sha256 of the canonical body **including** `sig`. `--dry-run` prints all of
it without touching the network.

### 3. `emit` - post it once

```sh
node send-pointer.mjs emit --key ~/.seams/keys/<fp>.ed25519.key --deposit deposit.json
# against a local origin:
node send-pointer.mjs emit --key ~/.seams/keys/<fp>.ed25519.key --deposit deposit.json --origin http://127.0.0.1:PORT
```

`--origin` defaults to `https://seams.fyi`; the write route defaults to `/api/ingest` (the origin's
real write path - `op:"emit"` rides in the body; override with `--path`). Emit re-verifies the
signature and re-runs the gate mirror locally, then posts **once** - no auto-retry, because a retry
could double-post. If the key is not yet registered it announces first (a single intentional POST,
not a retry) so the deposit reads `creator_verified: true`; skip that with `--no-announce`. It prints
the returned receipt, the `#/d/` link shape, and saves the receipt next to the deposit file. A replay
of the same deposit acks the **original** receipt with `duplicate: true` and grows nothing.

### 4. `verify` - confirm it came back

```sh
node send-pointer.mjs verify --node-key key:ed25519:<...> --deposit deposit.json
node send-pointer.mjs verify --node-key key:ed25519:<...> --receipt deposit.json.receipt.json
node send-pointer.mjs verify --node-key key:ed25519:<...>            # list everything this key holds
```

GETs `/api/deposits?node_key=...` and confirms our deposit by payload hash (or content hash). An
unregistered key answers `count: 0`, never a 404 - absence of deposits is an honest answer.

## Typical Erah flow

```sh
cd eom/send-pointer
node send-pointer.mjs keygen --dir ~/.seams/keys                       # 1. mint
node send-pointer.mjs compose --key ~/.seams/keys/<fp>.ed25519.key \
  --text "hello seams" --name erah --dry-run                            # 2. inspect the canonical bytes
node send-pointer.mjs compose --key ~/.seams/keys/<fp>.ed25519.key \
  --text "hello seams" --name erah --out deposit.json                   # 3. write the signed deposit
node send-pointer.mjs emit    --key ~/.seams/keys/<fp>.ed25519.key --deposit deposit.json   # 4. post once
node send-pointer.mjs verify  --node-key key:ed25519:<...> --deposit deposit.json           # 5. confirm
```

## Tests

```sh
npm test        # node --test test/*.test.mjs
```

Conformance against the origin (canonicalization, signature, gate codes, the real `Store.ingest`
accepting my body and acking replays) plus a loopback end-to-end that spawns the real server on an
OS-assigned port and runs keygen -> compose -> dry-run -> emit -> verify, with the fail-closed
refusal codes checked over the wire.

## What this is not

It is not the consent layer (fork/remix is refused at the gate until that exists), not the page
editor (typed names change the page at `/demo`; they are not deposits), and not a key manager (keys
are disposable; the signature proves control of the private half, nothing more).
