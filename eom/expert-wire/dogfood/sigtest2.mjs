import fs from 'node:fs';
import { verifyBodySig } from '/srv/fast/data/git/seams-working/eom/node-one/attributed-text/keys.mjs';
const j = JSON.parse(fs.readFileSync('/home/jellyfish/sigtest2.json','utf8'));
console.log("verify:", verifyBodySig(j.node_key, j.body));
