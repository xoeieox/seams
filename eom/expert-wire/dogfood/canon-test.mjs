import { canonicalSigningBytes } from '/srv/fast<canonical-git-root>/seams-working/eom/node-one/attributed-text/keys.mjs';
const body = {op:"emit",kind:10099,node_key:"key:ed25519:AAAAB3NzaC1yc2EAAAADAQABAAABGQ==",payload:{registered_kind:1005,schema:{a:1},registrant_node_key:"x"},ts:"t"};
console.log(canonicalSigningBytes(body).toString());
