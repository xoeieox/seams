import sys; sys.path.insert(0, "/home/<internal-user>/kyma-builds/seams-sign-verb-20261207/eom/expert-wire/bin")
import attest_core as ac
body = {"op":"emit","kind":10099,"node_key":"key:ed25519:AAAAB3NzaC1yc2EAAAADAQABAAABGQ==","payload":{"registered_kind":1005,"schema":{"a":1},"registrant_node_key":"x"},"ts":"t"}
print(ac.canonical_bytes(body).decode())
