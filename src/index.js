import {
  sendMessage,
  copyMessage,
  copyMessages,
  deleteMessages,
  getChatMember,
  getMe,
  setWebhook,
} from "./telegram.js";
import {
  encodeSinglePayload,
  encodeBatchPayload,
  encodePackPayload,
  decodePayload,
  extractPayloadSig,
} from "./crypto.js";

// Keep individual fallback calls below Cloudflare Workers' 50-subrequest free-tier limit
const MAX_FALLBACK_COPIES = 35;
const MAX_CRON_DELETES_PER_RUN = 35;

function getBrand(env) {
  return env.BRAND_NAME || "@Anime_Starfall🥰";
}

function parseAdminList(env) {
  return (env.ADMIN_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseAdmins(env) {
  return new Set(parseAdminList(env));
}

function parseForceSub(env) {
  try {
    const arr = JSON.parse(env.FORCE_SUB_CHANNELS || "[]");
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

/**
 * Resolve storage channel ID by slot ("0" = primary STORAGE_CHANNEL_ID).
 * Optional STORAGE_CHANNELS env var: '{"1":"-100111222","2":"-100333444"}'
 */
function parseStorageChannels(env) {
  const map = {};
  if (env.STORAGE_CHANNEL_ID) {
    map["0"] = String(env.STORAGE_CHANNEL_ID).trim();
  }
  if (env.STORAGE_CHANNELS) {
    try {
      const extra = JSON.parse(env.STORAGE_CHANNELS);
      if (extra && typeof extra === "object") {
        for (const [k, v] of Object.entries(extra)) {
          if (v) map[String(k).toLowerCase()] = String(v).trim();
        }
      }
    } catch {
      // Ignore malformed STORAGE_CHANNELS JSON
    }
  }
  return map;
}

function findSlotByChannelId(env, chatId) {
  const target = String(chatId);
  const map = parseStorageChannels(env);
  for (const [slot, id] of Object.entries(map)) {
    if (id === target) return slot;
  }
  return null;
}

function extractMsgId(input) {
  if (!input) return null;
  const trimmed = String(input).trim();
  if (/^\d+$/.test(trimmed)) return parseInt(trimmed, 10);
  // Support https://t.me/c/123456789/42 or https://t.me/username/42
  const m = trimmed.match(/t\.me\/(?:c\/\d+|[^/]+)\/(\d+)/i);
  return m ? parseInt(m[1], 10) : null;
}

function hasMedia(msg) {
  return Boolean(
    msg &&
      (msg.document ||
        msg.video ||
        msg.audio ||
        msg.photo ||
        msg.animation ||
        msg.voice)
  );
}

async function getBotUsername(env) {
  if (env.BOT_USERNAME) return env.BOT_USERNAME.replace(/^@/, "");
  if (env.FILESTORE_KV) {
    const cached = await env.FILESTORE_KV.get("bot_username");
    if (cached) return cached;
  }
  const me = await getMe(env.BOT_TOKEN);
  if (env.FILESTORE_KV && me?.username) {
    await env.FILESTORE_KV.put("bot_username", me.username, { expirationTtl: 86400 });
  }
  return me.username;
}

/**
 * Parallel Force-Sub verification with optional short-term KV cache
 * and Request-to-Join (chat_join_request) support.
 */
async function checkForceSub(env, userId) {
  const channels = parseForceSub(env);
  if (!channels.length) return [];

  const cacheSec = parseInt(env.FORCE_SUB_CACHE_SECONDS || "300", 10);
  if (env.FILESTORE_KV && cacheSec > 0) {
    const cached = await env.FILESTORE_KV.get(`fsub:${userId}`);
    if (cached === "1") return [];
  }

  const results = await Promise.all(
    channels.map(async (ch) => {
      // 1. Check Request-to-Join KV marker first (zero Telegram API call)
      if (ch.request && env.FILESTORE_KV) {
        const requested = await env.FILESTORE_KV.get(`req:${ch.id}:${userId}`);
        if (requested === "1") return null;
      }

      // 2. Fallback to live Telegram membership check
      try {
        const member = await getChatMember(env.BOT_TOKEN, ch.id, userId);
        if (["member", "administrator", "creator"].includes(member?.status)) {
          return null;
        }
        return ch;
      } catch {
        return ch;
      }
    })
  );

  const missing = results.filter(Boolean);

  if (!missing.length && env.FILESTORE_KV && cacheSec > 0) {
    await env.FILESTORE_KV.put(`fsub:${userId}`, "1", {
      expirationTtl: Math.max(60, cacheSec),
    });
  }

  return missing;
}

async function queueAutoDelete(env, chatId, messageIds) {
  const mins = parseInt(env.AUTO_DELETE_MINUTES || "0", 10);
  if (!env.FILESTORE_KV || !mins || mins <= 0 || !messageIds.length) return;

  const deleteAt = Date.now() + mins * 60 * 1000;
  const key = `del:${deleteAt}:${chatId}:${crypto.randomUUID().slice(0, 8)}`;
  await env.FILESTORE_KV.put(
    key,
    JSON.stringify({ chatId, messageIds, deleteAt }),
    { expirationTtl: Math.max(300, mins * 60 + 3600) }
  );
}

async function deliverFiles(env, chatId, storageId, ids) {
  const protect = String(env.PROTECT_CONTENT || "false").toLowerCase() === "true";
  const brand = getBrand(env);
  const sentIds = [];
  let fallbackCount = 0;
  let hitBudgetCap = false;

  // Copy in chunks of 100 using copyMessages (1 subrequest per 100 files!)
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    try {
      const res = await copyMessages(env.BOT_TOKEN, chatId, storageId, chunk, protect);
      if (Array.isArray(res)) {
        for (const item of res) {
          if (item?.message_id) sentIds.push(item.message_id);
        }
      }
    } catch {
      // Sparse-range fallback: copy individually up to Cloudflare subrequest budget
      for (const id of chunk) {
        if (fallbackCount >= MAX_FALLBACK_COPIES) {
          hitBudgetCap = true;
          break;
        }
        fallbackCount++;
        try {
          const r = await copyMessage(env.BOT_TOKEN, chatId, storageId, id, protect);
          if (r?.message_id) sentIds.push(r.message_id);
        } catch {
          // Skip deleted/missing IDs silently
        }
      }
      if (hitBudgetCap) break;
    }
  }

  if (!sentIds.length) {
    await sendMessage(
      env.BOT_TOKEN,
      chatId,
      `❌ <b>Files not found</b> or removed from ${brand} storage.`
    );
    return;
  }

  if (hitBudgetCap) {
    const note = await sendMessage(
      env.BOT_TOKEN,
      chatId,
      `⚠️ <i>Delivered ${sentIds.length} files (some deleted posts in this batch triggered the serverless fallback limit).</i>`
    );
    if (note?.message_id) sentIds.push(note.message_id);
  }

  const mins = parseInt(env.AUTO_DELETE_MINUTES || "0", 10);
  if (env.FILESTORE_KV && mins > 0) {
    const warn = await sendMessage(
      env.BOT_TOKEN,
      chatId,
      `⏳ <b>${brand}</b> — <i>These files will auto-delete in <b>${mins} minutes</b>. Forward or save them now.</i>`
    );
    if (warn?.message_id) sentIds.push(warn.message_id);
    await queueAutoDelete(env, chatId, sentIds);
  }
}

async function handleJoinRequest(env, joinReq) {
  if (!env.FILESTORE_KV) return;
  const chatId = joinReq.chat?.id;
  const userId = joinReq.from?.id;
  if (!chatId || !userId) return;

  // Store request marker (30 days TTL) so private Request-to-Join channels unlock instantly
  await env.FILESTORE_KV.put(`req:${chatId}:${userId}`, "1", {
    expirationTtl: 60 * 60 * 24 * 30,
  });
}

async function handleChannelPost(env, post) {
  if (String(env.AUTO_LINK_CHANNEL_POSTS || "false").toLowerCase() !== "true") return;
  if (!hasMedia(post)) return;

  const slot = findSlotByChannelId(env, post.chat?.id);
  if (slot === null) return;

  const primaryAdmin = parseAdminList(env)[0];
  if (!primaryAdmin) return;

  const signingSecret = env.SIGNING_SECRET || env.BOT_TOKEN;
  const botUser = await getBotUsername(env);
  const payload = await encodeSinglePayload(post.message_id, signingSecret, slot);
  const link = `https://t.me/${botUser}?start=${payload}`;
  const slotLabel = slot === "0" ? "" : ` [Slot ${slot}]`;

  await sendMessage(
    env.BOT_TOKEN,
    primaryAdmin,
    `📥 <b>New Storage Post (#${post.message_id}${slotLabel})</b>\n\n🔗 <code>${link}</code>`
  );
}

async function handleMessage(env, message) {
  const chatId = message.chat?.id;
  const userId = message.from?.id;
  if (!chatId || !userId || message.chat?.type !== "private") return;

  const text = (message.text || "").trim();
  const admins = parseAdmins(env);
  const isAdmin = admins.has(String(userId));
  const signingSecret = env.SIGNING_SECRET || env.BOT_TOKEN;
  const brand = getBrand(env);

  // Fast ban check for non-admins (single KV read)
  if (!isAdmin && env.FILESTORE_KV) {
    const banned = await env.FILESTORE_KV.get(`ban:${userId}`);
    if (banned === "1") return; // Drop silently to save Worker subrequests
  }

  // 1. /start [payload]
  if (text.startsWith("/start")) {
    const parts = text.split(/\s+/);
    const payload = parts[1];

    if (!payload) {
      const welcome =
        env.START_TEXT ||
        `👋 <b>Welcome to ${brand} File Store!</b>\n\nSend a valid file link from ${brand} to receive your files instantly.`;
      await sendMessage(env.BOT_TOKEN, chatId, welcome);
      return;
    }

    // Verify link signature BEFORE Force-Sub to save Telegram API calls on invalid links
    const decoded = await decodePayload(payload, signingSecret);
    if (!decoded) {
      await sendMessage(env.BOT_TOKEN, chatId, `⚠️ <b>Invalid link.</b> Please check ${brand} for a valid file link.`);
      return;
    }

    // Check revocation denylist (single KV read)
    if (env.FILESTORE_KV) {
      const revoked = await env.FILESTORE_KV.get(`rev:${decoded.sig}`);
      if (revoked === "1") {
        await sendMessage(env.BOT_TOKEN, chatId, "🚫 <b>This link has been revoked.</b>");
        return;
      }
    }

    // Resolve storage channel for this payload slot
    const storageMap = parseStorageChannels(env);
    const storageId = storageMap[decoded.slot];
    if (!storageId) {
      await sendMessage(env.BOT_TOKEN, chatId, "❌ <b>Storage channel not configured</b> for this link.");
      return;
    }

    // Force-Sub check (plain HTML links — zero inline buttons!)
    if (!isAdmin) {
      const missing = await checkForceSub(env, userId);
      if (missing.length > 0) {
        const botUser = await getBotUsername(env);
        const retryUrl = `https://t.me/${botUser}?start=${payload}`;
        const listLines = missing
          .map((ch, idx) => `${idx + 1}. <a href="${ch.url}">${ch.name || "Join Channel"}</a>`)
          .join("\n");

        await sendMessage(
          env.BOT_TOKEN,
          chatId,
          `🔒 <b>Join ${brand} channel(s) first</b> to unlock your files:\n\n${listLines}\n\n` +
            `After joining, tap here to get your files:\n👉 <a href="${retryUrl}">Try Again</a>`
        );
        return;
      }
    }

    await deliverFiles(env, chatId, storageId, decoded.ids);
    return;
  }

  // Admin-only commands below
  if (!isAdmin) {
    await sendMessage(env.BOT_TOKEN, chatId, `ℹ️ Please use a valid ${brand} file link to access files.`);
    return;
  }

  // 2. /stats
  if (text.startsWith("/stats")) {
    const storageMap = parseStorageChannels(env);
    let pendingDeletes = "N/A (KV not bound)";
    if (env.FILESTORE_KV) {
      const list = await env.FILESTORE_KV.list({ prefix: "del:", limit: 1000 });
      pendingDeletes = list.list_complete ? `${list.keys.length} batch(es)` : "1000+ batches";
    }
    await sendMessage(
      env.BOT_TOKEN,
      chatId,
      `📊 <b>${brand} File Store Status</b>\n\n` +
        `• <b>Storage Slots:</b> <code>${Object.keys(storageMap).length}</code> (Primary: <code>${env.STORAGE_CHANNEL_ID}</code>)\n` +
        `• <b>Protect Content:</b> <code>${env.PROTECT_CONTENT || "false"}</code>\n` +
        `• <b>Auto-Delete:</b> <code>${env.AUTO_DELETE_MINUTES || "0"} min</code>\n` +
        `• <b>Auto-Link Posts:</b> <code>${env.AUTO_LINK_CHANNEL_POSTS || "false"}</code>\n` +
        `• <b>Pending Deletes:</b> <code>${pendingDeletes}</code>`
    );
    return;
  }

  // 3. /genlink <msg_id_or_url> [slot] or reply to a message
  if (text.startsWith("/genlink")) {
    const args = text.split(/\s+/);
    let msgId = extractMsgId(args[1]);
    const slot = args[2] || "0";
    const storageMap = parseStorageChannels(env);
    const targetStorage = storageMap[slot.toLowerCase()];

    if (!targetStorage) {
      await sendMessage(env.BOT_TOKEN, chatId, `❌ Unknown storage slot <code>${slot}</code>.`);
      return;
    }

    if (!msgId && message.reply_to_message) {
      const copied = await copyMessage(
        env.BOT_TOKEN,
        targetStorage,
        chatId,
        message.reply_to_message.message_id,
        false
      );
      msgId = copied?.message_id;
    }

    if (!msgId) {
      await sendMessage(
        env.BOT_TOKEN,
        chatId,
        "Usage: Reply to a file with <code>/genlink</code> or pass a storage message ID/link:\n<code>/genlink 123 [slot]</code>"
      );
      return;
    }

    const botUser = await getBotUsername(env);
    const payload = await encodeSinglePayload(msgId, signingSecret, slot);
    const link = `https://t.me/${botUser}?start=${payload}`;
    await sendMessage(
      env.BOT_TOKEN,
      chatId,
      `✅ <b>${brand} Permanent Link (#${msgId})</b>\n\n🔗 <code>${link}</code>`
    );
    return;
  }

  // 4. /batch <start_id_or_url> <end_id_or_url> [slot]
  if (text.startsWith("/batch")) {
    const args = text.split(/\s+/);
    const startId = extractMsgId(args[1]);
    const endId = extractMsgId(args[2]);
    const slot = args[3] || "0";

    if (!startId || !endId) {
      await sendMessage(
        env.BOT_TOKEN,
        chatId,
        "Usage: <code>/batch &lt;first_id_or_link&gt; &lt;last_id_or_link&gt; [slot]</code>\nExample: <code>/batch 100 115</code>"
      );
      return;
    }

    const storageMap = parseStorageChannels(env);
    if (!storageMap[slot.toLowerCase()]) {
      await sendMessage(env.BOT_TOKEN, chatId, `❌ Unknown storage slot <code>${slot}</code>.`);
      return;
    }

    const botUser = await getBotUsername(env);
    const payload = await encodeBatchPayload(startId, endId, signingSecret, slot);
    const link = `https://t.me/${botUser}?start=${payload}`;
    const count = Math.min(Math.abs(endId - startId) + 1, 200);

    await sendMessage(
      env.BOT_TOKEN,
      chatId,
      `✅ <b>${brand} Batch Link</b> (${count} messages)\n\n🔗 <code>${link}</code>`
    );
    return;
  }

  // 5. /pack <id1> <id2> <id3> ... (non-contiguous permanent link)
  if (text.startsWith("/pack")) {
    const args = text.split(/\s+/).slice(1);
    const ids = args.map(extractMsgId).filter(Boolean);

    if (ids.length < 2) {
      await sendMessage(
        env.BOT_TOKEN,
        chatId,
        "Usage: <code>/pack &lt;id1&gt; &lt;id2&gt; [id3 ...]</code>\nExample: <code>/pack 12 19 45 88</code>"
      );
      return;
    }

    try {
      const botUser = await getBotUsername(env);
      const payload = await encodePackPayload(ids, signingSecret, "0");
      const link = `https://t.me/${botUser}?start=${payload}`;
      await sendMessage(
        env.BOT_TOKEN,
        chatId,
        `✅ <b>${brand} Pack Link</b> (${ids.length} files)\n\n🔗 <code>${link}</code>`
      );
    } catch (err) {
      await sendMessage(env.BOT_TOKEN, chatId, `❌ ${err.message}`);
    }
    return;
  }

  // 6. /revoke <link_or_payload>
  if (text.startsWith("/revoke")) {
    if (!env.FILESTORE_KV) {
      await sendMessage(env.BOT_TOKEN, chatId, "❌ <code>FILESTORE_KV</code> is required for /revoke.");
      return;
    }
    const arg = text.split(/\s+/)[1];
    const sig = extractPayloadSig(arg);
    if (!sig) {
      await sendMessage(env.BOT_TOKEN, chatId, "Usage: <code>/revoke &lt;bot_link_or_payload&gt;</code>");
      return;
    }
    await env.FILESTORE_KV.put(`rev:${sig}`, "1");
    await sendMessage(env.BOT_TOKEN, chatId, `🚫 <b>Link revoked</b> (<code>${sig}</code>).`);
    return;
  }

  // 7. /ban <user_id> & /unban <user_id>
  if (text.startsWith("/ban") || text.startsWith("/unban")) {
    if (!env.FILESTORE_KV) {
      await sendMessage(env.BOT_TOKEN, chatId, "❌ <code>FILESTORE_KV</code> is required for /ban and /unban.");
      return;
    }
    const isUnban = text.startsWith("/unban");
    const targetId = text.split(/\s+/)[1];
    if (!targetId || !/^\d+$/.test(targetId)) {
      await sendMessage(env.BOT_TOKEN, chatId, `Usage: <code>/${isUnban ? "unban" : "ban"} &lt;user_id&gt;</code>`);
      return;
    }
    if (isUnban) {
      await env.FILESTORE_KV.delete(`ban:${targetId}`);
      await sendMessage(env.BOT_TOKEN, chatId, `✅ User <code>${targetId}</code> unbanned.`);
    } else {
      await env.FILESTORE_KV.put(`ban:${targetId}`, "1");
      await sendMessage(env.BOT_TOKEN, chatId, `🚫 User <code>${targetId}</code> banned.`);
    }
    return;
  }

  // 8. Direct media/file sent or forwarded by Admin -> auto-store & return permanent link
  if (hasMedia(message)) {
    const copied = await copyMessage(
      env.BOT_TOKEN,
      env.STORAGE_CHANNEL_ID,
      chatId,
      message.message_id,
      false
    );
    const msgId = copied?.message_id;
    const botUser = await getBotUsername(env);
    const payload = await encodeSinglePayload(msgId, signingSecret, "0");
    const link = `https://t.me/${botUser}?start=${payload}`;

    await sendMessage(
      env.BOT_TOKEN,
      chatId,
      `✅ <b>Saved to ${brand} Storage (#${msgId})</b>\n\n🔗 <code>${link}</code>`,
      { reply_to_message_id: message.message_id }
    );
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Health check
    if (request.method === "GET" && url.pathname === "/") {
      return new Response(
        JSON.stringify({ ok: true, service: "tg-filestore-worker", brand: getBrand(env) }),
        { headers: { "Content-Type": "application/json" } }
      );
    }

    // One-click webhook registration: GET /setup?secret=<WEBHOOK_SECRET>
    if (request.method === "GET" && url.pathname === "/setup") {
      const secret = url.searchParams.get("secret");
      if (!env.WEBHOOK_SECRET || secret !== env.WEBHOOK_SECRET) {
        return new Response("Unauthorized", { status: 401 });
      }
      const webhookUrl = `${url.origin}/webhook`;
      const result = await setWebhook(env.BOT_TOKEN, webhookUrl, env.WEBHOOK_SECRET);
      return new Response(JSON.stringify({ ok: true, webhookUrl, result }, null, 2), {
        headers: { "Content-Type": "application/json" },
      });
    }

    // Telegram Webhook handler
    if (request.method === "POST" && url.pathname === "/webhook") {
      if (env.WEBHOOK_SECRET) {
        const headerSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
        if (headerSecret !== env.WEBHOOK_SECRET) {
          return new Response("Forbidden", { status: 403 });
        }
      }

      try {
        const update = await request.json();
        if (update.message) {
          ctx.waitUntil(handleMessage(env, update.message));
        } else if (update.channel_post) {
          ctx.waitUntil(handleChannelPost(env, update.channel_post));
        } else if (update.chat_join_request) {
          ctx.waitUntil(handleJoinRequest(env, update.chat_join_request));
        }
        return new Response("OK", { status: 200 });
      } catch (err) {
        console.error("Webhook error:", err);
        return new Response("OK", { status: 200 });
      }
    }

    return new Response("Not Found", { status: 404 });
  },

  /**
   * Optimized Cron handler for auto-deleting expired messages stored in FILESTORE_KV.
   * Parses deleteAt directly from the key name BEFORE calling KV.get() to avoid wasted reads,
   * supports cursor pagination, and caps subrequests per run for free-tier safety.
   */
  async scheduled(_event, env, _ctx) {
    if (!env.FILESTORE_KV) return;

    const now = Date.now();
    let cursor;
    let processed = 0;

    do {
      const list = await env.FILESTORE_KV.list({ prefix: "del:", cursor, limit: 1000 });
      cursor = list.list_complete ? undefined : list.cursor;

      for (const key of list.keys) {
        if (processed >= MAX_CRON_DELETES_PER_RUN) return;

        // Key format: del:<deleteAt>:<chatId>:<rand>
        const tsPart = key.name.split(":")[1];
        const keyDeleteAt = Number(tsPart);
        if (Number.isFinite(keyDeleteAt) && keyDeleteAt > now) {
          continue; // Not expired yet -> skip without calling KV.get()
        }

        const raw = await env.FILESTORE_KV.get(key.name);
        if (!raw) continue;

        try {
          const { chatId, messageIds, deleteAt } = JSON.parse(raw);
          if (now >= deleteAt) {
            for (let i = 0; i < messageIds.length; i += 100) {
              await deleteMessages(env.BOT_TOKEN, chatId, messageIds.slice(i, i + 100)).catch(() => {});
            }
            await env.FILESTORE_KV.delete(key.name);
            processed++;
          }
        } catch {
          await env.FILESTORE_KV.delete(key.name);
          processed++;
        }
      }
    } while (cursor);
  },
};
