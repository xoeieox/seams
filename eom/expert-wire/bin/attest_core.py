#!/usr/bin/env python3
"""attest_core - Seams Expert Wire v0 core: attest row schema, validator, signing,
supersession, projection, chain-head pin. SPEC-wire.md §4, §7, §8 (2026-12-14).

Reuse discipline (SPEC-wire §12): signing/canonical-bytes/exit-code discipline copied
from the landed T1-T10 write-path leg (seams-writepath/bin/seams_write.py):
  - canonical bytes = body minus sig, JSON sort_keys separators (","),(":")
  - ed25519 PEM private key; writer id = sha256(raw pub)[:16]
  - exit codes 0 ok | 2 lease-refuse | 3 owner-plane refuse | 4 proof fail |
    5 namespace unmapped | 6 db error | 7 attest-validation refuse

Attest row law (SPEC-wire §4.1): pointers + attestations only, never raw bytes.
The row content envelope carries the six declared field additions (§4.3):
  question_hash, answer_pointer, corpus_head_ref, visibility_class, consent_class,
  binding - plus answer_state (answered|withheld|absent|timeout, §3/§6/§8.4) and
  supersession pointers.
binding is ALWAYS "binding-unproven" until the provenance-timestamp field + pubkey
route land (R5); no "verifiable" claim ships before that.

Supersession (§12-C, R6): per question_hash, appends never rewrite. The view resolves
latest-per-question-hash; every row stays signature-verifiable forever.
"""
import base64, datetime, hashlib, json, re

UTC_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")

# The six declared attest field additions (§4.3) - compatible field addition to the
# envelope; registered in the kind-registry path (kind 1004 pattern) at the key ceremony.
ATTEST_FIELDS = ("question_hash", "answer_pointer", "corpus_head_ref",
                 "visibility_class", "consent_class", "binding")
BINDING_UNPROVEN = "binding-unproven"
VISIBILITY_CLASSES = ("public", "less-public", "projection-excluded")
DEFAULT_VISIBILITY = "less-public"          # fail-closed secrecy-ladder default (§4.1)
# Answer states (§3/§6/§8.4; F2 fix 2026-12-14): absent = corpus-absent, a first-class
# answer "attested as absent" (§3); timeout = the ~5s synthesis timeout (§6), distinct
# from absence; withheld = corpus-consent withholding ONLY (§8.4), never a catch-all.
# Pointer law: answer_pointer iff answered; withheld/absent/timeout carry none.
ANSWER_STATES = ("answered", "withheld", "absent", "timeout")
KIND = "attest"                              # registered ledger kind (dual-anchor v0 adds 8 more; kind column unconstrained, no registry row)

# Named pin-range config value (§7, Erah ruling 2026-12-14 13:45 PST): the pin ranges
# over the public projection only. Shipped as a named config value; the feed labels it.
PIN_RANGE_PUBLIC_PROJECTION = "public-projection"
PIN_EMPTY_HEAD = "sha256:empty-projection"


def now_utc():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def canonical_bytes(body):
    """Canonical signing bytes: body minus sig, recursively key-sorted, no whitespace.
    Same rule as the write-path leg and the node-one REQ-SIGN pin."""
    def canon(v):
        if v is None or not isinstance(v, (dict, list)):
            return json.dumps(v if v is not None else None, ensure_ascii=False)
        if isinstance(v, list):
            return "[" + ",".join(canon(x) for x in v) + "]"
        return "{" + ",".join(json.dumps(k, ensure_ascii=False) + ":" + canon(v[k]) for k in sorted(v)) + "}"
    b = {k: v for k, v in body.items() if k != "sig"}
    return canon(b).encode()


def load_priv(pem_path):
    """Load an ed25519 private key: PEM PKCS8, or the node-key JSON seed form
    {node_key, priv_b64} (raw 32-byte seed, the keys.mjs on-disk form)."""
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    data = open(pem_path, "rb").read()
    if data.lstrip().startswith(b"-----BEGIN"):
        return serialization.load_pem_private_key(data, password=None)
    j = json.loads(data.decode())
    return Ed25519PrivateKey.from_private_bytes(base64.b64decode(j["priv_b64"]))


def pub_b64_of(priv):
    from cryptography.hazmat.primitives import serialization
    raw = priv.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    return base64.b64encode(raw).decode()


def writer_id_of(priv):
    from cryptography.hazmat.primitives import serialization
    raw = priv.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    return hashlib.sha256(raw).hexdigest()[:16]


def sign_body(priv, body):
    return base64.b64encode(priv.sign(canonical_bytes(body))).decode()


def verify_sig(pub_b64, body, sig_b64):
    """Signature-verifiable check (NOT recompute-verifiable - that route is unshipped)."""
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    raw = base64.b64decode(pub_b64)
    key = Ed25519PublicKey.from_public_bytes(raw)
    try:
        key.verify(base64.b64decode(sig_b64), canonical_bytes(body))
        return True
    except Exception:
        return False


def question_hash(q):
    """Hash of the question as asked (§4.1). sha256 of the UTF-8 question text."""
    return hashlib.sha256(q.encode("utf-8")).hexdigest()


def answer_pointer(home, sha256):
    """Content-addressed pointer: home + content hash. Never the answer bytes (§4.1/§4.2)."""
    return {"home": home, "sha256": sha256}


def build_attest_envelope(question_hash_, answer_pointer_, corpus_head_ref,
                          visibility_class=DEFAULT_VISIBILITY, consent_class=None,
                          answer_state="answered", supersedes=None,
                          cited_visibility_classes=None):
    """The signed row body. Pointers + attestations only; never raw bytes.

    cited_visibility_classes (adjudication ruling (c)(ii), 2026-12-14): the classes of the
    corpus rows this row QUOTED (withheld|secret|unclassified, derived by the marker law).
    Additive disclosure field - present when the answer cited rows - so future default-deny
    enforcement is auditable from the row itself. Absent for pointer-free rows (no cites)."""
    if visibility_class not in VISIBILITY_CLASSES:
        raise ValueError(f"visibility_class {visibility_class!r} not in {VISIBILITY_CLASSES}")
    if answer_state not in ANSWER_STATES:
        raise ValueError(f"answer_state {answer_state!r} not in {ANSWER_STATES}")
    env = {
        "question_hash": question_hash_,
        "answer_pointer": answer_pointer_,          # None iff answer_state == withheld
        "corpus_head_ref": corpus_head_ref,
        "visibility_class": visibility_class,
        "consent_class": consent_class,
        "binding": BINDING_UNPROVEN,                # R5: always, until the route lands
        "answer_state": answer_state,
    }
    if cited_visibility_classes is not None:
        env["cited_visibility_classes"] = sorted(set(cited_visibility_classes))
    if supersedes:
        env["supersedes"] = supersedes
    return env


def validate_attest_envelope(env):
    """Validator for the attest field set (§4.3). Returns list of errors (empty = valid).
    Fail-closed: an invalid envelope is never deposited."""
    errs = []
    if not isinstance(env, dict):
        return ["envelope is not an object"]
    for f in ATTEST_FIELDS:
        if f not in env:
            errs.append(f"missing field {f}")
    if env.get("binding") != BINDING_UNPROVEN:
        errs.append("binding must be 'binding-unproven' (R5: no verifiable claim ships yet)")
    vc = env.get("visibility_class")
    if vc not in VISIBILITY_CLASSES:
        errs.append(f"visibility_class {vc!r} not in {VISIBILITY_CLASSES}")
    st = env.get("answer_state")
    if st not in ANSWER_STATES:
        errs.append(f"answer_state {st!r} not in {ANSWER_STATES}")
    if st in ("withheld", "absent", "timeout") and env.get("answer_pointer") is not None:
        errs.append(f"{st} row must not carry an answer_pointer (pointer iff answered)")
    if st == "answered":
        ap = env.get("answer_pointer")
        if not isinstance(ap, dict) or "home" not in ap or "sha256" not in ap:
            errs.append("answered row needs answer_pointer {home, sha256}")
        elif not re.fullmatch(r"[a-f0-9]{64}", str(ap.get("sha256", ""))):
            errs.append("answer_pointer.sha256 must be 64 hex chars")
    qh = env.get("question_hash")
    if not isinstance(qh, str) or not re.fullmatch(r"[a-f0-9]{64}", qh or ""):
        errs.append("question_hash must be 64 hex chars")
    cvc = env.get("cited_visibility_classes")
    if cvc is not None:
        if not isinstance(cvc, list) or not all(isinstance(c, str) for c in cvc):
            errs.append("cited_visibility_classes must be a list of strings")
        elif cvc and not set(cvc) <= {"withheld", "secret", "unclassified"}:
            errs.append("cited_visibility_classes values outside withheld|secret|unclassified")
    return errs


def in_public_projection(env):
    """§8.2 public projection rule: public renders in full; less-public renders
    attest-presence + pointer; projection-excluded renders nothing. The public
    projection (what the pin ranges over, §7) = rows that render publicly =
    public + less-public. projection-excluded is out."""
    return env.get("visibility_class") in ("public", "less-public")


def render_row(env):
    """Feed rendering per §8.2/§8.7: presence is public; content follows the class;
    binding-unproven marker renders visible-in-feed on every row it applies to."""
    out = {
        "question_hash": env["question_hash"],
        "visibility_class": env["visibility_class"],
        "answer_state": env["answer_state"],
        "binding": env["binding"],                  # visible-in-feed (R9 ruling)
    }
    if env["visibility_class"] in ("public", "less-public"):
        out["answer_pointer"] = env["answer_pointer"]   # pointer is public (§8.2)
    if env.get("supersedes"):
        out["supersedes"] = env["supersedes"]
    return out


def chain_head(rows):
    """Chain head = (entry n, chain.hash) of the last row. rows: list of
    {seq, chain_sha} in append order. Empty -> (0, PIN_EMPTY_HEAD)."""
    if not rows:
        return 0, PIN_EMPTY_HEAD
    last = rows[-1]
    return last["seq"], last["chain_sha"]


def compute_pin(rows_in_range):
    """Pin over a range (§7): entry n + chain.hash of the range head.
    rows_in_range: list of {seq, chain_sha} in append order, restricted to the range."""
    n, head = chain_head(rows_in_range)
    return {"range_head_n": n, "range_head_chain": head}


def pin_payload(pin_range, rows_in_range):
    return {"pin_range": pin_range, **compute_pin(rows_in_range)}
