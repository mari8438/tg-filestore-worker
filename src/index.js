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
  decodePayload,
} from "./crypto.js";

function parseAdmins(env) {
  return new Set(
    (env.ADMIN_IDS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

function parseForceSub(env) {
  try {
    const arr = JSON.parse(env.FORCE_SUB_CHANNELS || "[]");
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function extractMsgId(input) {
  if (!input) return null;
  const trimmed = String(input).trim();
  if (/^\d+$/.test(trimmed)) return parseInt(trimmed, 10);
  // Support https://t.me/c/123456789/42 or https://t.me/username/42
  const m = trimmed.match(/t\.me\/(?:c\/\d+|[^/]+)\/(\d+)/i);
  return m ? parseInt(m[1], 10) : null;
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

async function checkForceSub(env, userId) {
  const channels = parseForceSub(env);
  if (!channels.length) return [];

  const missing = [];
  for (const ch of channels) {
    try {
      const member = await getChatMember(env.BOT_TOKEN, ch.id, userId);
      const status = member?.status;
      if (!["member", "administrator", "creator"].includes(status)) {
        missing.push(ch);
      }
    } catch {
      // If user not found or bot can't query, require join
      missing.push(ch);
    }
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

async function deliverFiles(env, chatId, ids) {
  const protect = String(env.PROTECT_CONTENT || "false").toLowerCase() === "true";
  const storageId = env.STORAGE_CHANNEL_ID;
  const sentIds = [];

  // Copy in chunks of 100 using copyMessages, with per-message fallback for sparse ranges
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
      // Fallback: copy individually and skip deleted/missing message IDs
      for (const id of chunk) {
        try {
          const r = await copyMessage(env.BOT_TOKEN, chatId, storageId, id, protect);
          if (r?.message_id) sentIds.push(r.message_id);
        } catch {
          // Skip invalid/deleted IDs silently
        }
      }
    }
  }

  if (!sentIds.length) {
    await sendMessage(env.BOT_TOKEN, chatId, "❌ <b>Files not found</b> or were removed from storage.");
    return;
  }

  const mins = parseInt(env.AUTO_DELETE_MINUTES || "0", 10);
  if (env.FILESTORE_KV && mins > 0) {
    const warn = await sendMessage(
      env.BOT_TOKEN,
      chatId,
      `⏳ <i>These files will be auto-deleted in <b>${mins} minutes</b>. Forward or save them now.</i>`
    );
    if (warn?.message_id) sentIds.push(warn.message_id);
    await queueAutoDelete(env, chatId, sentIds);
  }
}

async function handleMessage(env, message) {
  const chatId = message.chat?.id;
  const userId = message.from?.id;
  if (!chatId || !userId || message.chat?.type !== "private") return;

  const text = (message.text || "").trim();
  const admins = parseAdmins(env);
  const isAdmin = admins.has(String(userId));
  const signingSecret = env.SIGNING_SECRET || env.BOT_TOKEN;

  // 1. /start [payload]
  if (text.startsWith("/start")) {
    const parts = text.split(/\s+/);
    const payload = parts[1];

    if (!payload) {
      const welcome =
        env.START_TEXT ||
        "👋 <b>Welcome!</b>\n\nSend me a valid file link to receive your files instantly.";
      await sendMessage(env.BOT_TOKEN, chatId, welcome);
      return;
    }

    // Force-sub check
    const missing = await checkForceSub(env, userId);
    if (missing.length > 0) {
      const botUser = await getBotUsername(env);
      const buttons = missing.map((ch) => [
        { text: `📢 Join ${ch.name || "Channel"}`, url: ch.url },
      ]);
      buttons.push([
        { text: "🔄 Try Again", url: `https://t.me/${botUser}?start=${payload}` },
      ]);

      await sendMessage(
        env.BOT_TOKEN,
        chatId,
        "🔒 <b>Please join our channel(s) first</b> to unlock and receive these files.",
        { reply_markup: { inline_keyboard: buttons } }
      );
      return;
    }

    const decoded = await decodePayload(payload, signingSecret);
    if (!decoded) {
      await sendMessage(env.BOT_TOKEN, chatId, "⚠️ <b>Invalid or expired link.</b>");
      return;
    }

    await deliverFiles(env, chatId, decoded.ids);
    return;
  }

  // Admin-only commands below
  if (!isAdmin) {
    await sendMessage(env.BOT_TOKEN, chatId, "ℹ️ Please use a valid file link to access files.");
    return;
  }

  // 2. /stats
  if (text.startsWith("/stats")) {
    let pendingDeletes = "N/A (KV not bound)";
    if (env.FILESTORE_KV) {
      const list = await env.FILESTORE_KV.list({ prefix: "del:" });
      pendingDeletes = `${list.keys.length} batch(es)`;
    }
    await sendMessage(
      env.BOT_TOKEN,
      chatId,
      `📊 <b>File Store Worker Status</b>\n\n` +
        `• <b>Storage Channel:</b> <code>${env.STORAGE_CHANNEL_ID}</code>\n` +
        `• <b>Protect Content:</b> <code>${env.PROTECT_CONTENT || "false"}</code>\n` +
        `• <b>Auto-Delete:</b> <code>${env.AUTO_DELETE_MINUTES || "0"} min</code>\n` +
        `• <b>Pending Deletes:</b> <code>${pendingDeletes}</code>`
    );
    return;
  }

  // 3. /genlink <msg_id_or_url> or reply to forwarded/sent message
  if (text.startsWith("/genlink")) {
    const arg = text.split(/\s+/)[1];
    let msgId = extractMsgId(arg);

    if (!msgId && message.reply_to_message) {
      const copied = await copyMessage(
        env.BOT_TOKEN,
        env.STORAGE_CHANNEL_ID,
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
        "Usage: Reply to a file with <code>/genlink</code> or pass a storage message ID/link:\n<code>/genlink 123</code>"
      );
      return;
    }

    const botUser = await getBotUsername(env);
    const payload = await encodeSinglePayload(msgId, signingSecret);
    const link = `https://t.me/${botUser}?start=${payload}`;
    await sendMessage(
      env.BOT_TOKEN,
      chatId,
      `✅ <b>Single File Link Generated</b>\n\n🔗 <code>${link}</code>`,
      { reply_markup: { inline_keyboard: [[{ text: "🔗 Open Link", url: link }]] } }
    );
    return;
  }

  // 4. /batch <start_id_or_url> <end_id_or_url>
  if (text.startsWith("/batch")) {
    const args = text.split(/\s+/);
    const startId = extractMsgId(args[1]);
    const endId = extractMsgId(args[2]);

    if (!startId || !endId) {
      await sendMessage(
        env.BOT_TOKEN,
        chatId,
        "Usage: <code>/batch &lt;first_msg_id_or_link&gt; &lt;last_msg_id_or_link&gt;</code>\n" +
          "Example: <code>/batch 100 115</code>"
      );
      return;
    }

    const botUser = await getBotUsername(env);
    const payload = await encodeBatchPayload(startId, endId, signingSecret);
    const link = `https://t.me/${botUser}?start=${payload}`;
    const count = Math.abs(endId - startId) + 1;

    await sendMessage(
      env.BOT_TOKEN,
      chatId,
      `✅ <b>Batch Link Generated</b> (${count} messages)\n\n🔗 <code>${link}</code>`,
      { reply_markup: { inline_keyboard: [[{ text: "🔗 Open Batch Link", url: link }]] } }
    );
    return;
  }

  // 5. Direct media/file sent or forwarded by Admin -> auto-store & return link
  if (
    message.document ||
    message.video ||
    message.audio ||
    message.photo ||
    message.animation ||
    message.voice
  ) {
    const copied = await copyMessage(
      env.BOT_TOKEN,
      env.STORAGE_CHANNEL_ID,
      chatId,
      message.message_id,
      false
    );
    const msgId = copied?.message_id;
    const botUser = await getBotUsername(env);
    const payload = await encodeSinglePayload(msgId, signingSecret);
    const link = `https://t.me/${botUser}?start=${payload}`;

    await sendMessage(
      env.BOT_TOKEN,
      chatId,
      `✅ <b>Saved to Storage (#${msgId})</b>\n\n🔗 <code>${link}</code>`,
      {
        reply_to_message_id: message.message_id,
        reply_markup: { inline_keyboard: [[{ text: "🔗 Share Link", url: link }]] },
      }
    );
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Health check
    if (request.method === "GET" && url.pathname === "/") {
      return new Response(JSON.stringify({ ok: true, service: "tg-filestore-worker" }), {
        headers: { "Content-Type": "application/json" },
      });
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
        }
        return new Response("OK", { status: 200 });
      } catch (err) {
        console.error("Webhook error:", err);
        return new Response("OK", { status: 200 });
      }
    }

    return new Response("Not Found", { status: 404 });
  },

  // Cron handler for auto-deleting expired messages stored in FILESTORE_KV
  async scheduled(_event, env, _ctx) {
    if (!env.FILESTORE_KV) return;
    const now = Date.now();
    const list = await env.FILESTORE_KV.list({ prefix: "del:" });

    for (const key of list.keys) {
      const raw = await env.FILESTORE_KV.get(key.name);
      if (!raw) continue;
      try {
        const { chatId, messageIds, deleteAt } = JSON.parse(raw);
        if (now >= deleteAt) {
          for (let i = 0; i < messageIds.length; i += 100) {
            await deleteMessages(env.BOT_TOKEN, chatId, messageIds.slice(i, i + 100)).catch(() => {});
          }
          await env.FILESTORE_KV.delete(key.name);
        }
      } catch {
        await env.FILESTORE_KV.delete(key.name);
      }
    }
  },
};
