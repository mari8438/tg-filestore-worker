# 📦 tg-filestore-worker (@Anime_Starfall🥰 Edition)

An ultra-lean, serverless **Telegram File Store Bot** built with pure **JavaScript (ES Modules)** for **Cloudflare Workers**. Zero VPS, zero external database (no MongoDB needed), `<5ms` cold starts, and **100,000 free requests/day** on Cloudflare's free tier.

## ✨ What's New in v2.0

- **Strong Permanent Links (128-bit HMAC-SHA256)**: Base64URL-encoded 128-bit signatures (22 chars, never expire, backward-compatible with legacy 48-bit hex links).
- **Non-Contiguous Packs (`/pack`)**: Bundle scattered storage message IDs into a single permanent stateless link (`/pack 12 19 45 88`).
- **Multi-Storage Channel Slots**: Map extra dump channels in `STORAGE_CHANNELS` (`slot 1, 2, ...`) so old links never break if you split or rotate storage channels.
- **Worker-Safe Reliability**:
  - Automatic `429 FloodWait` short-wait retry in `src/telegram.js`.
  - Subrequest-safe batch fallback (stays under Cloudflare's 50-subrequest free-tier cap).
  - Timestamp-first paginated Cron auto-delete (skips unexpired KV entries without reading them).
- **Fast Force-Sub (Zero Inline Buttons)**:
  - Parallel `Promise.all` channel checks with optional 5-minute KV cache (`FORCE_SUB_CACHE_SECONDS`).
  - Private **Request-to-Join** (`chat_join_request`) support—unlocks files immediately upon join request without manual approval.
- **Lightweight Moderation & Automation**:
  - `/revoke <link>` and `/ban <user_id>` / `/unban <user_id>` via tiny KV denylists.
  - Optional `AUTO_LINK_CHANNEL_POSTS = "true"` to auto-DM permanent links when media is uploaded directly to your storage channel.

## 🚀 Quick Deploy

1. Configure `wrangler.toml` (`ADMIN_IDS`, `STORAGE_CHANNEL_ID`, optional `FORCE_SUB_CHANNELS` and `FILESTORE_KV`).
2. Add secrets:
   ```bash
   npx wrangler secret put BOT_TOKEN
   npx wrangler secret put WEBHOOK_SECRET
   npx wrangler secret put SIGNING_SECRET
   ```
3. Deploy and register the webhook:
   ```bash
   npm run deploy
   ```
   Open `https://<your-worker>.workers.dev/setup?secret=YOUR_WEBHOOK_SECRET` once in your browser.

## 🤖 Commands

| Command | Access | Description |
| :--- | :---: | :--- |
| `/start` | Everyone | Welcome message or deliver files from a permanent link |
| *Send/Forward Media* | Admin | Auto-copy to storage channel and get permanent link |
| `/genlink <id_or_url> [slot]` | Admin | Generate single permanent link (or reply to a file) |
| `/batch <start> <end> [slot]` | Admin | Generate contiguous batch link (up to 200 messages) |
| `/pack <id1> <id2> ...` | Admin | Generate permanent link for scattered message IDs |
| `/revoke <link_or_payload>` | Admin | Revoke a permanent link (requires KV) |
| `/ban <user_id>` / `/unban <user_id>` | Admin | Block/unblock abusive users (requires KV) |
| `/stats` | Admin | View active Worker configuration & pending deletes |
