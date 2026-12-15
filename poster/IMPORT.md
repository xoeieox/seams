# poster/ - import provenance note

Imported 2026-12-07 by the neo seat under the owner's import GO,
decision/erah-poster-import-go-20261207 (Erah 2026-12-07 16:54 PT), satisfying the
owner-side import precondition of seams-poster-two-phase-confirm-v0 rev-1
(/room/reports/2026-12-07-signing-leg-adjudication-pm.md section 4).

## Honest orphan declaration

This code was NEVER live in lapis/seams git history. It was authored and hardened in the
GravityWell build tree at ~/kyma-builds/seams-poster-v0 (5 commits, root 33a8056, NO remote
- orphaned; pm-verified 2026-12-07 that zero commits in any ref of lapis/seams touched
poster.mjs or lib/sign.mjs before this import). The 5-commit chain is preserved
byte-identically on branch poster/sign-leg-base-20261207, whose tip is the provenance
anchor 87f3bd50289cb0cd31703b703d6e421bc3591a05. This import brings the working tree of
87f3bd5 into poster/ atop main; the code's own history lives on that base branch, not in
this commit's ancestry. No claim is made that poster/ ever existed in repo history.

## Dual-qualified citation rule (rev-1 item 2)

Future dossiers must cite poster lib references as:
  lib/sign.mjs:122 [@ 87f3bd5 in the poster chain; imported by poster-import-20261207 as
  poster/lib/sign.mjs - resolvable in this repo only from the import commit onward].

## Import-time deltas (the only non-byte-identical deviations from 87f3bd5)

- .env.example: BRIX_SSH_TARGET value replaced with a placeholder (repo seed-gate HARD
  scrub class: internal user-at-internal-IP literal). Original sha256 801a3473811415511b46df462ec7152eb12d644cfa9eddddb6dc5901425d7b7c;
  sanitized sha256 244cbecde187de5508d987a754d7e6979f6e5f053facdc58085afba8f83f40fe.
- tests/test_seed_gates.py (repo root, outside poster/): poster/** exempted from the
  deposit-path soft-scrub class only; hard classes untouched and verified zero under poster/.
- poster/IMPORT.md (this file) and regenerated root MANIFEST.sha256 (repo gate).

## sha256 at import time (as staged)

```
244cbecde187de5508d987a754d7e6979f6e5f053facdc58085afba8f83f40fe  .env.example
4647563cb15e992bfafa27a2064fdcc71046ffec07f5a0430efffb6dde196131  .gitignore
5387fb0e252b8d28a26636b78f22289b32e2d73eb22861dcc4d68acf937c5f74  README.md
90311af0275a4943f0a0974bc4c28d55656647d079530be3cd9565d24be02153  config.json
b5108779a7231441bbc1f08036861d327033f53ed5a289bdbe971eb8b2b23189  lib/config.mjs
2a8ac2a677ef0a2fe7ade1253fd84b7d28866d63443f132518c60559a25aad40  lib/deposit.mjs
ce06e766a960d633f7278aca2e71b624dc5fc5f5afcf233daf0478c6dc107df1  lib/fediverse.mjs
c588d14dfe033a9122a6c78c3f06c2c74439004dc755cdf10cc053390a4ac87d  lib/frontmatter.mjs
cd0754a57d0f0d8e7f835f871cfe4ecfd09268eb5a4986d52622828481efbb5b  lib/ledger.mjs
8193eff3d48113594ef5c0affada217674f4396a6b394e22301ebd091829437b  lib/lint.mjs
82ab5d51313ca62a273fd9ad71746c33557817e9ada8dc8631d964051a03e02d  lib/nostr.mjs
50804e6983e259b8752d16d4af426e5689119b8aa011ec1fc9670d6649d715ef  lib/reddit.mjs
f982bde60a1ce1a088c6c460a1a3fb015565fdd87bae8fd636ba70b89bf91bc0  lib/render.mjs
2e1aee2104135bb426eb5b105565156ed2ddcf4c7f7003eb6d08b8edfb586405  lib/scrub.mjs
cdd4a42d48c95497db11aba76882e84370bcab809d6665454051c749bce34a91  lib/sign.mjs
9197d01cd0bddcbc42c418db741a6cec8529466475f8fec6e33814fe541f0f6c  package-lock.json
fb8bfb7abf01af6cc4a66784639b91b64d64e88560a791e4db4b564b193e264e  package.json
a26b346f0f9f615f16420e64cccca307ef6a93693f3a1f19850033ab5badf333  post-verify.mjs
f4381c3cbe497d2d9f67f38a0fbc72c74516bc0bf6773a97c7a3e960ed11e348  poster.mjs
325d1ecab4dddca87ea9e32ce3604307966b3a9056136a37320c673f19d323fb  posts/2026-12-06-resume-demo.md
0078be7afa63daf0bbc39515b3335260a3fb452e81cc37302d56ecc827d4f188  posts/2026-12-06-shapes-wedge-hello.md
53913bcde31c6940416d83fe3088d4d41a6f0686ad5893492ecd97c37c3cee66  test/adapters.test.mjs
b1bcfc313e8a2db67feedd4c2e83372feb2237a50d8dd7fe99d4adc4e468d48a  test/config-hardening.test.mjs
e1211dc04c272415cd033bb16c33b533d083d746857ab3bf1646d0b160716260  test/consent-gate.test.mjs
d3ac6929e7252566000096890a9358335a528727454bab793ec9f9277ca92406  test/deposit.test.mjs
ec7ce5329024a31da2a0397ed39b92144d05fd05da4cd0557941a9d85fb308a4  test/e2e-rehearsal.test.mjs
17177b9186c91024eab863681ef91ec3fd9c5028cad19f47c3663201176db4ba  test/fake-env
0bf6ba583a22d8700a8bc357fed6c9116442c8715891be03d0651b2c772ea4dd  test/fake-env-no-fediverse
38f4e9faa8212021e70b89bae13f22e57d80d546f8943b68467ffc1fc395c96a  test/fixtures/2026-12-06-fixture-long.md
42a8d084ca3212a93dfdf0eabbbee158e4b26d4787ed371d8be0abbdfee343aa  test/frontmatter.test.mjs
bd098752299d0861ed8d761b5054b7d2a6f2af60d9cd653f5beb12e5d8ba5bf1  test/ledger.test.mjs
1833f42de18f276efaf37e794919806420b49f7c4eb8ae047dd775b16118520f  test/lint.test.mjs
e61943b5bded07db178aeceff37b6ecd005714daae44d28d95c6568d70fc5dac  test/live-gate-positive.test.mjs
58e2d43319da08f7fc78b2b30148f1a5ac6007e5fd196a940ee713000674ad69  test/regression-hardening.test.mjs
9ede154b34f032065c3ffb92a32feb77a99a1a51566d7b5ef66e060924bc9929  test/render.test.mjs
0c75b8582e0b5b4b98a1dbb66894e1bae66f65e880d475d852304e742eb0fef5  test/sign.test.mjs
```
