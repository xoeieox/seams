import sys, json; sys.path.insert(0, "/home/<internal-user>")
import attest_core as ac
src = open("/home/<internal-user>/expert_ceremony.py").read()
ns = {"__file__": "/home/<internal-user>/expert_ceremony.py"}
exec(src.split("def http_json")[0], ns)
schema = ns["ATTEST_ROW_SCHEMA"]
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
priv = Ed25519PrivateKey.generate()
pub = ac.pub_b64_of(priv)
nk = f"key:ed25519:{pub}"
body = {"op":"emit","kind":10099,"node_key":nk,"payload":{"registered_kind":1005,"schema":schema,"registrant_node_key":nk},"ts":ac.now_utc()}
body["sig"] = ac.sign_body(priv, body)
json.dump({"node_key":nk,"body":body}, open("/home/<internal-user>/sigtest2.json","w"))
print("signed ok")
