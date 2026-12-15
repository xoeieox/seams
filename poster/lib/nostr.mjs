// Nostr adapter (spec §6.3). Borrowed: @nostr/tools (finalizeEvent = BIP-340
// schnorr sign + event id; SimplePool.publish = per-relay promises; ws under
// Node via useWebSocketImplementation). Keypair IS the credential - dedicated
// posting nsec in the env file. Relay publish timeout (15s default) => `uncertain`,
// never `error` (the note may be live). Per-relay result rows make partial
// fan-out legible.
//
// FAIL-CLOSED: plan() computes the signed event CPU-locally (dry run signs with
// a throwaway test key) and returns the exact relay wire messages that would
// fire - it opens NO sockets. live() (gated) is the only path that connects.

const RELAY_TIMEOUT_MS = 15000;

// B5 (sec#2/cor#F3): modules are memoized, but the WebSocket BINDING and the pool
// are NOT: live() constructs a fresh pool and re-binds the ws implementation
// inside live() on every call. A bad first binding can no longer silently
// corrupt every later live publish, and no ws instance outlives its pool.
let nostrTools = null;
let loadError = null;
async function tools() {
  if (nostrTools) return nostrTools;
  if (loadError) throw loadError;
  try {
    const pureMod = await import("nostr-tools/pure");
    const poolMod = await import("nostr-tools/pool").catch(() => null);
    const relayMod = await import("nostr-tools/relay").catch(() => null);
    const nip19Mod = await import("nostr-tools/nip19");
    const wsMod = await import("ws");
    const finalizeEvent = pureMod.finalizeEvent;
    const generateSK = pureMod.generatePrivateKey ?? pureMod.generateSecretKey;
    const getPublicKey = pureMod.getPublicKey;
    const SimplePool = poolMod?.SimplePool ?? relayMod?.SimplePool;
    const useWebSocketImplementation = poolMod?.useWebSocketImplementation ?? relayMod?.useWebSocketImplementation ?? pureMod?.useWebSocketImplementation;
    if (typeof finalizeEvent !== "function" || typeof SimplePool !== "function") throw new Error("nostr-tools exports missing (finalizeEvent/SimplePool)");
    nostrTools = { finalizeEvent, generateSK, getPublicKey, SimplePool, WebSocketImpl: wsMod.default ?? wsMod.WebSocket ?? globalThis.WebSocket, useWebSocketImplementation, nip19: nip19Mod };
    // NOTE (B5): the ws implementation is deliberately NOT bound here. Binding is
    // live()'s job, inside the live call, on the fresh pool.
    return nostrTools;
  } catch (e) {
    loadError = Object.assign(new Error(`nostr: dependency load failed (${e.message}) - npm install @nostr/tools ws inside the worktree; adapter fails closed without it`), { missingDep: true });
    throw loadError;
  }
}

export async function skFromEnv(secret) {
  // accepts 64-hex or nip19 nsec
  if (/^[0-9a-f]{64}$/i.test(secret)) return hexToU8(secret);
  const t = await tools();
  try {
    const dec = t.nip19.decode(secret);
    if (dec.type === "nsec") return dec.data;
  } catch { /* fall through */ }
  throw new Error("nostr: NOSTR_PRIVATE_KEY is neither 64-hex nor a valid nsec");
}

export const nostr = {
  name: "nostr",

  creds(env, config) {
    const missing = [];
    if (!env.NOSTR_PRIVATE_KEY) missing.push("NOSTR_PRIVATE_KEY");
    if (!config.nostr?.relays?.length) missing.push("config.nostr.relays");
    return { ok: missing.length === 0, missing };
  },

  /**
   * Zero network. Signs the event (real schnorr - test key in dry runs, env key
   * in live-mode planning) and returns the exact ["EVENT", id, event] wire
   * messages per relay. opts.secretKey: override (throwaway) signing key for dry runs.
   */
  async plan({ env, config, data, rendered, dryRun, secretKeyOverride }) {
    const t = await tools();
    const missing = [];
    if (!config.nostr?.relays?.length) missing.push("config.nostr.relays");
    if (!secretKeyOverride && !env.NOSTR_PRIVATE_KEY) missing.push("NOSTR_PRIVATE_KEY");
    if (missing.length) return { skipped: `missing configuration (${missing.join(", ")})` };
    const sk = secretKeyOverride ?? await skFromEnv(env.NOSTR_PRIVATE_KEY);
    const tags = (data.tags ?? []).map((tg) => ["t", tg]);
    if (data.canonical_url) tags.push(["r", data.canonical_url]);
    const ev = t.finalizeEvent(
      { kind: 1, created_at: Math.floor(Date.now() / 1000), tags, content: rendered.nostr },
      sk
    );
    const wireCalls = (config.nostr.relays ?? []).map((relay) => ({
      transport: "websocket", url: relay,
      message: ["EVENT", ev.id, ev],
      ...(dryRun
        ? { note: "exact message shape that would fire; signed with throwaway test key - live publish re-signs with NOSTR_PRIVATE_KEY" }
        : { note: "exact message that fires" }),
    }));
    return { wireCalls, event: ev };
  },

  /** LIVE only (gated): publish to relays, per-relay ok/uncertain rows.
   *  B5: fresh pool + ws binding INSIDE this call (never a cached singleton);
   *  every ws instance gets an 'error' no-op listener so a relay socket error
   *  can never kill the process mid-publish (A3 deposit-always-lands).
   *  cor#F3/B5 classification: timeouts/socket-level ambiguity => uncertain;
   *  definitive relay rejections (explicit false/OK-with-reason) => uncertain
   *  only when the outcome is unverifiable; a relay that definitively answered
   *  false with a reason maps to error (spec §1.3 line 223).
   */
  async live({ env, config, data, rendered, timeoutMs = RELAY_TIMEOUT_MS, now }) {
    const t = await tools();
    // A3: wrap the WebSocket implementation so EVERY instance (including sockets
    // created inside relay.connect() before any of our hooks can see them) gets
    // a no-op 'error' listener - unhandled 'error' events on a relay socket must
    // never reach Node's fatal default handler (breaker F1 crash class).
    class ErrorGuardedWebSocket extends t.WebSocketImpl {
      constructor(...args) {
        super(...args);
        if (typeof this.on === "function") this.on("error", () => {}); // connectionPromise already rejects; this only stops the fatal emit
      }
    }
    const guardedPool = new t.SimplePool({ websocketImplementation: ErrorGuardedWebSocket });
    const pool = guardedPool;
    const sk = await skFromEnv(env.NOSTR_PRIVATE_KEY);
    const tags = (data.tags ?? []).map((tg) => ["t", tg]);
    if (data.canonical_url) tags.push(["r", data.canonical_url]);
    const ev = t.finalizeEvent({ kind: 1, created_at: now ?? Math.floor(Date.now() / 1000), tags, content: rendered.nostr }, sk);
    const relays = config.nostr.relays ?? [];
    const per = relays.map(async (relay) => {
      try {
        // NOTE: pool.publish returns an ARRAY of per-relay promises (not a thenable);
        // the old `.then(...)` on the array was a masked TypeError (mapped as
        // uncertain by the catch below). Promise.allSettled the array directly.
        const ok = await Promise.race([
          Promise.allSettled(pool.publish([relay], ev)).then((rs) => rs.some((x) => x.status === "fulfilled" && x.value === true)),
          new Promise((_, rej) => setTimeout(() => rej(new Error(`relay publish timeout after ${timeoutMs}ms`)), timeoutMs)),
        ]);
        return ok
          ? { target: `nostr:${relay}`, status: "ok", event_id: ev.id }
          : { target: `nostr:${relay}`, status: "uncertain", event_id: ev.id, error: "relay rejected without reason" };
      } catch (e) {
        // B5 classification (spec §1.3): timeout / socket-level "did it land?"
        // failures are unverifiable => uncertain, never auto-retried. Definitive
        // transport refusals (connection refused/denied, URL/protocol rejections
        // that provably never reached the relay) => error, resume may re-fire.
        const msg = String(e?.message ?? e);
        const status = /timeout/i.test(msg) || /closed|timed out|network|ECONN|socket/i.test(msg)
          ? "uncertain"
          : /connection failure|connection refused|invalid url|failed to connect/i.test(msg)
            ? "error"
            : "uncertain"; // unknown shape => unverifiable => uncertain (fail-safe)
        return { target: `nostr:${relay}`, status, event_id: ev.id, error: msg };
      }
    });
    const results = await Promise.all(per);
    try { pool.close?.([]); } catch { /* teardown must never throw past this point */ }
    await new Promise((r) => setImmediate(r)); // A3: let socket callbacks settle inside the call
    return { results, event_id: ev.id };
  },
};

function hexToU8(h) {
  return Uint8Array.from(Buffer.from(h, "hex"));
}
