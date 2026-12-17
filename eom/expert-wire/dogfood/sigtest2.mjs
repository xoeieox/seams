import fs from 'node:fs';
import { verifyBodySig } from '/srv/fast<canonical-git-root>/seams-working/eom/node-one/attributed-text/keys.mjs';
const j = JSON.parse(fs.readFileSync('/home/<internal-user>/sigtest2.json','utf8'));
console.log("verify:", verifyBodySig(j.node_key, j.body));
