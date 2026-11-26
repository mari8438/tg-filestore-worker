/**
 * Lightweight Telegram Bot API wrapper using native Cloudflare Workers fetch().
 * Includes automatic short-wait 429 FloodWait retry handling to prevent silent drops.
 */

const MAX_RETRY_AFTER_SEC = 5;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function callApi(token, method, params = {}, attempt = 0) {
  const url = `https://api.telegram.org/bot${token}/${method}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });

  const data = await res.json();
  if (!data.ok) {
    const retryAfter = Number(data.parameters?.retry_after || 0);
    if (data.error_code === 429 && retryAfter > 0 && retryAfter <= MAX_RETRY_AFTER_SEC && attempt < 2) {
      await sleep((retryAfter + 0.2) * 1000);
      return callApi(token, method, params, attempt + 1);
    }

    const err = new Error(data.description || `Telegram API error on ${method}`);
    err.code = data.error_code;
    err.parameters = data.parameters || {};
    throw err;
  }
  return data.result;
}

export function sendMessage(token, chatId, text, extra = {}) {
  return callApi(token, "sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...extra,
  });
}

export function copyMessage(token, chatId, fromChatId, messageId, protectContent = false) {
  return callApi(token, "copyMessage", {
    chat_id: chatId,
    from_chat_id: fromChatId,
    message_id: messageId,
    protect_content: protectContent,
  });
}

export function copyMessages(token, chatId, fromChatId, messageIds, protectContent = false) {
  return callApi(token, "copyMessages", {
    chat_id: chatId,
    from_chat_id: fromChatId,
    message_ids: messageIds,
    protect_content: protectContent,
  });
}

export function deleteMessages(token, chatId, messageIds) {
  return callApi(token, "deleteMessages", {
    chat_id: chatId,
    message_ids: messageIds,
  });
}

export function getChatMember(token, chatId, userId) {
  return callApi(token, "getChatMember", {
    chat_id: chatId,
    user_id: userId,
  });
}

export function getMe(token) {
  return callApi(token, "getMe");
}

export function setWebhook(token, url, secretToken) {
  return callApi(token, "setWebhook", {
    url,
    secret_token: secretToken,
    // Only subscribe to updates we actually process to minimize Worker invocations
    allowed_updates: ["message", "channel_post", "chat_join_request"],
  });
}
