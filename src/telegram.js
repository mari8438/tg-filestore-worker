/**
 * Lightweight Telegram Bot API wrapper using native Cloudflare Workers fetch().
 */

export async function callApi(token, method, params = {}) {
  const url = `https://api.telegram.org/bot${token}/${method}`;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
  const data = await res.json();
  if (!data.ok) {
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
    allowed_updates: ["message", "callback_query"],
  });
}
