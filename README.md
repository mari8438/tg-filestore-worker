# 📦 tg-filestore-worker

A serverless **Telegram File Store Bot** built with pure **JavaScript (ES Modules)** for **Cloudflare Workers**. Zero VPS, zero database required for links, `<5ms` cold starts, and **100,000 free requests/day** on Cloudflare's free tier.

---

## ✨ Features

- **Serverless & Zero-Dependency**: Runs natively on Cloudflare Workers using `fetch()` and Web Crypto API (`crypto.subtle`).
- **Stateless HMAC-Signed Links**: Generates compact, tamper-proof `/start` deep links (`Base36` + `HMAC-SHA256`) with zero database needed.
- **Single & Batch Delivery**:
  - Send or forward any file to the bot as an Admin $\rightarrow$ auto-stores it in your storage channel and returns a shareable link.
  - `/genlink <msg_id_or_link>` $\rightarrow$ generate a single-file link from an existing storage channel post.
  - `/batch <start_id_or_link> <end_id_or_link>` $\rightarrow$ generate a batch/series link (uses Telegram's `copyMessages` with automatic sparse-range fallback).
- **Multi-Channel Force-Subscribe**: Check channel membership (`getChatMember`) before unlocking files, with inline join buttons and a `Try Again` button.
- **Content Protection**: Optional `PROTECT_CONTENT = "true"` to prevent users from forwarding or saving files.
- **Optional Auto-Delete**: Bind a Cloudflare KV namespace (`FILESTORE_KV`) and set `AUTO_DELETE_MINUTES` to automatically delete sent files via Cron Trigger (`*/5 * * * *`).

---

## 🚀 Quick Deploy

### 1. Clone & Install Wrangler
```bash
git clone https://github.com/mari8438/tg-filestore-worker.git
cd tg-filestore-worker
npm install
```

### 2. Configure `wrangler.toml`
Edit `wrangler.toml`:
- `ADMIN_IDS`: Comma-separated Telegram user IDs of admins.
- `STORAGE_CHANNEL_ID`: Your private/public storage channel ID (make sure your bot is an admin there with post/delete permissions).
- `FORCE_SUB_CHANNELS` *(optional)*: JSON array of channels users must join:
  ```toml
  FORCE_SUB_CHANNELS = '[{"id":"-100111222333","url":"https://t.me/YourChannel","name":"Main Channel"}]'
  ```

### 3. Add Secrets to Cloudflare
```bash
npx wrangler login
npx wrangler secret put BOT_TOKEN
npx wrangler secret put WEBHOOK_SECRET
npx wrangler secret put SIGNING_SECRET
```

### 4. *(Optional)* Enable Auto-Delete via Cloudflare KV
```bash
npx wrangler kv namespace create FILESTORE_KV
```
Uncomment the `[[kv_namespaces]]` block in `wrangler.toml`, paste your `id`, and set `AUTO_DELETE_MINUTES = "10"`.

### 5. Deploy & Register Webhook
```bash
npm run deploy
```
Then open this URL once in your browser (replace with your Worker URL and `WEBHOOK_SECRET`):
```text
https://tg-filestore-worker.<your-subdomain>.workers.dev/setup?secret=YOUR_WEBHOOK_SECRET
```
You should see `{"ok": true, ...}` confirming the Telegram webhook is active!

---

## 🤖 Bot Commands

| Command | Access | Description |
| :--- | :---: | :--- |
| `/start` | Everyone | Welcome message or deliver files from a deep link |
| *Send/Forward Media* | Admin | Auto-copy to storage channel and get shareable link |
| `/genlink <id_or_url>` | Admin | Generate single-file link from storage channel |
| `/batch <start> <end>` | Admin | Generate batch/series link (up to 200 messages) |
| `/stats` | Admin | View active configuration & pending auto-deletes |

---

## 📄 License

MIT
