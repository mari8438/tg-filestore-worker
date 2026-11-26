/**
 * Stateless HMAC-SHA256 payload signing & verification for Telegram /start deep links.
 * Uses Base36 message IDs to keep payloads compact (always < 64 chars).
 */

const encoder = new TextEncoder();

async function hmacSign(data, secret) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, encoder.encode(data));
  const bytes = new Uint8Array(sigBuf);
  let hex = "";
  for (let i = 0; i < 6; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex; // 12 hex chars (48-bit MAC)
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function encodeSinglePayload(msgId, secret) {
  const raw = `s_${Number(msgId).toString(36)}`;
  const sig = await hmacSign(raw, secret);
  return `${raw}_${sig}`;
}

export async function encodeBatchPayload(startId, endId, secret) {
  const a = Math.min(Number(startId), Number(endId));
  const b = Math.max(Number(startId), Number(endId));
  const raw = `b_${a.toString(36)}-${b.toString(36)}`;
  const sig = await hmacSign(raw, secret);
  return `${raw}_${sig}`;
}

export async function decodePayload(payload, secret) {
  if (!payload || typeof payload !== "string") return null;
  const parts = payload.trim().split("_");
  if (parts.length !== 3) return null;

  const [type, body, sig] = parts;
  const raw = `${type}_${body}`;
  const expectedSig = await hmacSign(raw, secret);
  if (!timingSafeEqual(sig, expectedSig)) return null;

  if (type === "s") {
    const msgId = parseInt(body, 36);
    if (!Number.isFinite(msgId) || msgId <= 0) return null;
    return { type: "single", ids: [msgId] };
  }

  if (type === "b") {
    const range = body.split("-");
    if (range.length !== 2) return null;
    const startId = parseInt(range[0], 36);
    const endId = parseInt(range[1], 36);
    if (!Number.isFinite(startId) || !Number.isFinite(endId) || startId <= 0 || endId < startId) {
      return null;
    }
    // Cap single batch to 200 messages for safety
    const cappedEnd = Math.min(endId, startId + 199);
    const ids = [];
    for (let id = startId; id <= cappedEnd; id++) {
      ids.push(id);
    }
    return { type: "batch", ids };
  }

  return null;
}
