---
title: Resume-demo post (partial fan-out -> resume completes it)
date: 2026-12-06
slug: resume-demo
tags: [fixtures, resume-demo]
short: >-
  Deliberately small demo post used by the build report's resume scenario:
  publish without a fediverse token leaves a legible journal; resume completes
  the missing target. Supersedes links show the version story.
canonical_url: https://REPLACE_ME.example/seams/canonical/2026-12-06-resume-demo.md
canonical_kind: room
subreddit: r/REPLACE_ME
supersedes: 0078be7afa63daf0bbc39515b3335260a3fb452e81cc37302d56ecc827d4f188
---

This is the resume demo. The first dry-run publish runs with a fake env that
lacks FEDIVERSE_TOKEN: the fediverse target lands a `skipped` row while reddit
and nostr simulate. Then `poster resume` re-fires just the fediverse with the
complete fake env and the journal gains the missing simulated row - one
operator action, zero silent retries.
