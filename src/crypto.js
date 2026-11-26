/**
 * Stateless HMAC-SHA256 payload signing & verification for Telegram /start deep links.
 *
 * Upgraded to permanent (unexpired) 128-bit Base64URL HMAC signatures (22 chars),
 * keeping every payload well within Telegram's 64-character deep-link limit.
 *
 * Supported payload formats:
 *   Single (default slot 0): s_<b36_id>_<sig22>
 *   Single (storage slot N): s<slot>_<b36_id>_<sig22>
 *   Batch  (contiguous):     b_<b36_start>-<b36_end>_<sig22>   (or b<slot>_...)
 *   Pack   (non-contiguous): p_<b36_id1>-<b36_id2>..._<sig22>  (or p<slot>_...)
 *
 * Backward-compatible with legacy 48-bit hex signatures (12 hex chars).
 */

const encoder = new TextEncoder();
const MAX_PAYLOAD_LEN = 64;
const MAX_BATCH_SIZE = 200;

function bytesToBase64Url(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function computeHmacBytes(data, secret) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, encoder.encode(data));
  return new Uint8Array(sigBuf);
}

/**
 * Strong 128-bit (16-byte) Base64URL MAC -> 22 URL-safe chars.
 */
async function hmacSignStrong(data, secret) {
  const bytes = await computeHmacBytes(data, secret);
  return bytesToBase64Url(bytes.subarray(0, 16));
}

/**
 * Legacy 48-bit (6-byte) hex MAC -> 12 hex chars (verification only).
 */
async function hmacSignLegacy(data, secret) {
  const bytes = await computeHmacBytes(data, secret);
  let hex = "";
  for (let i = 0; i < 6; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function formatPrefix(baseType, slot = "0") {
  const cleanSlot = String(slot || "0").trim();
  if (!cleanSlot || cleanSlot === "0") return baseType;
  if (!/^[a-z0-9]{1,4}$/i.test(cleanSlot)) {
    throw new Error(`Invalid storage slot: ${cleanSlot}`);
  }
  return `${baseType}${cleanSlot.toLowerCase()}`;
}

export async function encodeSinglePayload(msgId, secret, slot = "0") {
  const id = Number(msgId);
  if (!Number.isInteger(id) || id <= 0) throw new Error("Invalid message ID");
  const prefix = formatPrefix("s", slot);
  const raw = `${prefix}_${id.toString(36)}`;
  const sig = await hmacSignStrong(raw, secret);
  return `${raw}_${sig}`;
}

export async function encodeBatchPayload(startId, endId, secret, slot = "0") {
  const a = Math.min(Number(startId), Number(endId));
  const b = Math.max(Number(startId), Number(endId));
  if (!Number.isInteger(a) || !Number.isInteger(b) || a <= 0) {
    throw new Error("Invalid batch range");
  }
  const prefix = formatPrefix("b", slot);
  const raw = `${prefix}_${a.toString(36)}-${b.toString(36)}`;
  const sig = await hmacSignStrong(raw, secret);
  return `${raw}_${sig}`;
}

export async function encodePackPayload(msgIds, secret, slot = "0") {
  const uniqueIds = [...new Set(msgIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!uniqueIds.length) throw new Error("No valid message IDs for pack");

  const prefix = formatPrefix("p", slot);
  const body = uniqueIds.map((id) => id.toString(36)).join("-");
  const raw = `${prefix}_${body}`;
  const sig = await hmacSignStrong(raw, secret);
  const payload = `${raw}_${sig}`;

  if (payload.length > MAX_PAYLOAD_LEN) {
    throw new Error(
      `Pack link exceeds Telegram's ${MAX_PAYLOAD_LEN}-char limit (${payload.length} chars). Use fewer IDs or /batch for contiguous ranges.`
    );
  }
  return payload;
}

/**
 * Split a payload into [prefix, body, sig] without breaking when Base64URL sig contains "_".
 */
function splitPayload(payload) {
  const firstSep = payload.indexOf("_");
  if (firstSep <= 0) return null;
  const secondSep = payload.indexOf("_", firstSep + 1);
  if (secondSep <= firstSep + 1 || secondSep >= payload.length - 1) return null;
  return [
    payload.slice(0, firstSep),
    payload.slice(firstSep + 1, secondSep),
    payload.slice(secondSep + 1),
  ];
}

/**
 * Extract the signature portion from a payload or full t.me link (used by /revoke).
 */
export function extractPayloadSig(input) {
  if (!input) return null;
  let payload = String(input).trim();
  const m = payload.match(/[?&]start=([A-Za-z0-9_-]+)/);
  if (m) payload = m[1];
  const parts = splitPayload(payload);
  return parts ? parts[2] : null;
}

export async function decodePayload(payload, secret) {
  if (!payload || typeof payload !== "string") return null;
  const trimmed = payload.trim();
  if (trimmed.length > MAX_PAYLOAD_LEN) return null;

  const parts = splitPayload(trimmed);
  if (!parts) return null;

  const [prefix, body, sig] = parts;
  if (!prefix || !body || !sig) return null;

  const raw = `${prefix}_${body}`;

  // Verify 128-bit Base64URL MAC first; fall back to legacy 48-bit hex MAC
  let valid = false;
  if (sig.length === 22) {
    const expected = await hmacSignStrong(raw, secret);
    valid = timingSafeEqual(sig, expected);
  } else if (sig.length === 12 && /^[0-9a-f]{12}$/i.test(sig)) {
    const expectedLegacy = await hmacSignLegacy(raw, secret);
    valid = timingSafeEqual(sig.toLowerCase(), expectedLegacy);
  }

  if (!valid) return null;

  const baseType = prefix[0];
  const slot = prefix.length > 1 ? prefix.slice(1) : "0";

  if (baseType === "s") {
    const msgId = parseInt(body, 36);
    if (!Number.isInteger(msgId) || msgId <= 0) return null;
    return { type: "single", slot, sig, ids: [msgId] };
  }

  if (baseType === "b") {
    const range = body.split("-");
    if (range.length !== 2) return null;
    const startId = parseInt(range[0], 36);
    const endId = parseInt(range[1], 36);
    if (!Number.isInteger(startId) || !Number.isInteger(endId) || startId <= 0 || endId < startId) {
      return null;
    }
    const cappedEnd = Math.min(endId, startId + MAX_BATCH_SIZE - 1);
    const ids = [];
    for (let id = startId; id <= cappedEnd; id++) {
      ids.push(id);
    }
    return { type: "batch", slot, sig, ids };
  }

  if (baseType === "p") {
    const tokens = body.split("-");
    if (!tokens.length) return null;
    const ids = [];
    for (const tok of tokens) {
      const id = parseInt(tok, 36);
      if (!Number.isInteger(id) || id <= 0) return null;
      ids.push(id);
    }
    return { type: "pack", slot, sig, ids };
  }

  return null;
}
