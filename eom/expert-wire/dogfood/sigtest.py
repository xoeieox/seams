import sys, json; sys.path.insert(0, "/home/<internal-user>/kyma-builds/seams-sign-verb-20261207/eom/expert-wire/bin")
import attest_core as ac
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
priv = Ed25519PrivateKey.generate()
pub = ac.pub_b64_of(priv)
nk = f"key:ed25519:{pub}"
schema = {"$schema":"https://json-schema.org/draft/2020-12/schema","$id":"seams://kinds/1005","title":"Seams attest row","type":"object","additionalProperties":False,"required":["question_hash"],"properties":{"question_hash":{"type":"string"}}}
body = {"op":"emit","kind":10099,"node_key":nk,"payload":{"registered_kind":1005,"schema":schema,"registrant_node_key":nk},"ts":ac.now_utc()}
body["sig"] = ac.sign_body(priv, body)
json.dump({"node_key":nk,"body":body}, open("/home/<internal-user>/sigtest.json","w"))
print("signed", nk[:30])
