# 📦 tg-filestore-worker (@Anime_Starfall🥰 Edition)

An ultra-lean, serverless **Telegram File Store Bot** built with pure **JavaScript (ES Modules)** for **Cloudflare Workers**. Zero VPS, zero external database (no MongoDB needed), `<5ms` cold starts, and **100,000 free requests/day** on Cloudflare's free tier.

---

## ✨ Features (v2.0.0)

- **Strong Permanent Links (128-bit HMAC-SHA256)**: Base64URL-encoded 128-bit signatures (22 chars, never expire, backward-compatible with legacy 48-bit hex links).
- **Non-Contiguous Packs (`/pack`)**: Bundle scattered storage message IDs into a single permanent stateless link (`/pack 12 19 45 88`).
- **Multi-Storage Channel Slots**: Map extra dump channels in `STORAGE_CHANNELS` (`slot 1, 2, ...`) so old links never break if you split or rotate storage channels.
- **Worker-Safe Reliability**:
  - Automatic `429 FloodWait` short-wait retry in `src/telegram.js`.
  - Bulk `copyMessages` (100 files per API call) with subrequest-safe fallback (`MAX_FALLBACK_COPIES = 35` to stay under Cloudflare's 50-subrequest free-tier cap).
  - Timestamp-first paginated Cron auto-delete (skips unexpired KV entries without reading them).
- **Fast Force-Sub (Zero Inline Buttons)**:
  - Parallel `Promise.all` channel checks with optional KV cache (`FORCE_SUB_CACHE_SECONDS`).
  - Private **Request-to-Join** (`chat_join_request`) support—unlocks files immediately upon join request without manual approval.
- **Lightweight Moderation & Automation**:
  - `/revoke <link>` and `/ban <user_id>` / `/unban <user_id>` via tiny KV denylists.
  - Optional `AUTO_LINK_CHANNEL_POSTS = "true"` to auto-DM permanent links when media is uploaded directly to your storage channel.

---

## 📋 Prerequisites

Before deploying, prepare these three things on Telegram:

1. **Bot Token (`BOT_TOKEN`)**: Create a bot with [`@BotFather`](https://t.me/BotFather) (`/newbot`) and copy the token.
2. **Storage (Dump) Channel (`STORAGE_CHANNEL_ID`)**:
   - Create a private Telegram channel to store your files.
   - Add your bot as an **Administrator** (with permission to post/read messages).
   - Get its numeric channel ID (starts with `-100...`, e.g. via `@userinfobot` or forwarding a channel post to an ID bot).
3. **Admin User ID(s) (`ADMIN_IDS`)**: Get your Telegram numeric user ID (e.g. via `@userinfobot`).
4. **Cloudflare Account**: Free tier works out of the box (make sure you have a `workers.dev` subdomain enabled under **Workers & Pages**).

---

## 🚀 Deploy Method A: Cloudflare Dashboard + GitHub (Recommended)

No local CLI required—Cloudflare builds and deploys directly whenever you push to GitHub.

### Step 1: Create a Workers KV Namespace *(Optional, Recommended)*
`FILESTORE_KV` is required for `/revoke`, `/ban`, `/unban`, `AUTO_DELETE_MINUTES`, Request-to-Join Force-Sub, Force-Sub caching, and bot username caching.

1. Open **Cloudflare Dashboard** → **Storage & databases** → **Workers KV**.
2. Click **Create a KV namespace**, name it `FILESTORE_KV`, and create it.
3. Copy the generated **Namespace ID** (32-character hex string).

### Step 2: Configure `wrangler.toml`
Edit [`wrangler.toml`](./wrangler.toml) in your repository:

1. Set your non-secret variables under `[vars]`:
   - `ADMIN_IDS` — comma-separated Telegram numeric user IDs (first ID receives auto-links if `AUTO_LINK_CHANNEL_POSTS = "true"`).
   - `STORAGE_CHANNEL_ID` — your primary `-100...` dump channel ID.
   - Optional: `BRAND_NAME`, `STORAGE_CHANNELS`, `FORCE_SUB_CHANNELS`, `PROTECT_CONTENT`, `AUTO_DELETE_MINUTES`, `AUTO_LINK_CHANNEL_POSTS`, `START_TEXT`.
2. Bind `FILESTORE_KV` using your Namespace ID from Step 1:
   ```toml
   [[kv_namespaces]]
   binding = "FILESTORE_KV"
   id = "YOUR_KV_NAMESPACE_ID"
   ```
3. **Cron trigger (`[triggers]`)**:
   - If `AUTO_DELETE_MINUTES = "0"`, keep `[triggers]` commented out to avoid burning `288` free-tier KV `list` calls/day.
   - If you enable `AUTO_DELETE_MINUTES` (e.g. `"30"`), uncomment:
     ```toml
     [triggers]
     crons = ["*/5 * * * *"]
     ```
4. Commit and push your changes to GitHub (`main` branch).

> **Security:** Never put `BOT_TOKEN`, `WEBHOOK_SECRET`, or `SIGNING_SECRET` in `wrangler.toml`. Add them as encrypted **Secrets** in Step 4.

### Step 3: Create & Deploy the Worker from GitHub
1. In **Cloudflare Dashboard**, go to **Compute** → **Workers & Pages** → **Create application**.
2. Click **Continue with GitHub** (authorize Cloudflare on your GitHub account/repo if prompted).
3. Select this repository and production branch (`main`).
4. Keep the Worker name `tg-filestore-worker` and default deploy command (`npx wrangler deploy`; build command can be left blank).
5. Click **Save and Deploy**.

### Step 4: Add Encrypted Secrets in Cloudflare
1. Open your deployed Worker (`tg-filestore-worker`) → **Settings** → **Variables and Secrets**.
2. Click **Add** and add each of the following with Type set to **Secret** (encrypted):
   - `BOT_TOKEN` — your `@BotFather` token
   - `WEBHOOK_SECRET` — any random secret string (e.g. 32+ URL-safe characters)
   - `SIGNING_SECRET` — a separate random secret string for HMAC link signing *(changing this later invalidates existing links)*
3. Save/deploy so the new secrets become active.

### Step 5: Register the Telegram Webhook
Open this URL once in your browser (replace `<your-worker>`, `<your-subdomain>`, and `<YOUR_WEBHOOK_SECRET>`):

```text
https://<your-worker>.<your-subdomain>.workers.dev/setup?secret=<YOUR_WEBHOOK_SECRET>
```

Expected response:
```json
{
  "ok": true,
  "webhookUrl": "https://<your-worker>.<your-subdomain>.workers.dev/webhook",
  "result": true
}
```

### Step 6: Set Bot Slash Commands
In [`@BotFather`](https://t.me/BotFather), run `/setcommands`, choose your bot, and paste:

```text
start - Start the bot or get files
stats - View file store status (Admin)
genlink - Generate a permanent link (Admin)
batch - Generate a batch link (Admin)
pack - Generate a pack link (Admin)
revoke - Revoke a permanent link (Admin)
ban - Ban a user by ID (Admin)
unban - Unban a user by ID (Admin)
```

---

## 💻 Deploy Method B: Local CLI (`wrangler`)

If you prefer deploying from your terminal (requires Node.js 18+):

```bash
# 1. Clone and install dependencies
git clone https://github.com/mari8438/tg-filestore-worker.git
cd tg-filestore-worker
npm install

# 2. Authenticate with Cloudflare
npx wrangler login

# 3. Create KV namespace and put its ID into wrangler.toml
npx wrangler kv namespace create FILESTORE_KV

# 4. Upload encrypted secrets
npx wrangler secret put BOT_TOKEN
npx wrangler secret put WEBHOOK_SECRET
npx wrangler secret put SIGNING_SECRET

# 5. Deploy to Cloudflare Workers
npm run deploy
```

Then register the webhook by visiting:
```text
https://<your-worker>.<your-subdomain>.workers.dev/setup?secret=<YOUR_WEBHOOK_SECRET>
```

### Local Development
Copy `.dev.vars.example` to `.dev.vars`, fill in your local test secrets, and run:
```bash
npm run dev
```
*(Never commit `.dev.vars`—it is ignored by `.gitignore`.)*

### Live Logs
```bash
npm run tail
```

---

## ⚙️ Configuration Reference

### Secrets (Store in Cloudflare Secrets / `wrangler secret put`)
| Name | Required | Description |
| :--- | :---: | :--- |
| `BOT_TOKEN` | Yes | Bot token from `@BotFather` |
| `WEBHOOK_SECRET` | Yes | Protects `/setup` and validates Telegram's `X-Telegram-Bot-Api-Secret-Token` header |
| `SIGNING_SECRET` | Recommended | Secret key for HMAC-SHA256 permanent links (falls back to `BOT_TOKEN` if omitted) |

### Environment Variables (`[vars]` in `wrangler.toml` or Cloudflare Dashboard)
| Variable | Default | Description |
| :--- | :--- | :--- |
| `BRAND_NAME` | `@Anime_Starfall🥰` | Brand name displayed in bot messages |
| `ADMIN_IDS` | `""` | Comma-separated Telegram user IDs allowed to upload & manage links |
| `STORAGE_CHANNEL_ID` | `""` | Primary storage channel ID (`-100...`, slot `"0"`) |
| `STORAGE_CHANNELS` | `"{}"` | JSON map of extra storage channel slots, e.g. `'{"1":"-100111222333"}'` |
| `FORCE_SUB_CHANNELS` | `"[]"` | JSON array of required channels, e.g. `'[{"id":"-100111222333","url":"https://t.me/YourChannel","name":"Main Channel","request":false}]'` |
| `FORCE_SUB_CACHE_SECONDS` | `"300"` | Cache verified Force-Sub membership in KV for N seconds (`"0"` disables) |
| `PROTECT_CONTENT` | `"false"` | Set `"true"` to block forwarding/saving delivered files |
| `AUTO_DELETE_MINUTES` | `"0"` | Auto-delete sent files after N minutes (`"0"` disables; requires `FILESTORE_KV` + `[triggers]` cron) |
| `AUTO_LINK_CHANNEL_POSTS` | `"false"` | Set `"true"` to auto-DM permanent links to the first ID in `ADMIN_IDS` when media is posted directly to a storage channel |
| `START_TEXT` | *(built-in greeting)* | Custom HTML welcome message for `/start` with no payload |
| `BOT_USERNAME` | *(auto-fetched via `getMe`)* | Optional bot username override (without `@`) to avoid `getMe` lookup |

---

## 🤖 Bot Commands

| Command | Access | Description |
| :--- | :---: | :--- |
| `/start [payload]` | Everyone | Welcome message or deliver files from a permanent link |
| *Send/Forward Media* | Admin | Auto-copy to primary storage channel (`slot 0`) and return permanent link |
| `/genlink <id_or_url> [slot]` | Admin | Generate single permanent link (or reply to a file with `/genlink`) |
| `/batch <start> <end> [slot]` | Admin | Generate contiguous batch link (up to 200 messages) |
| `/pack <id1> <id2> ...` | Admin | Generate permanent link for scattered message IDs (`slot 0`) |
| `/revoke <link_or_payload>` | Admin | Revoke a permanent link (requires `FILESTORE_KV`) |
| `/ban <user_id>` / `/unban <user_id>` | Admin | Block/unblock abusive users (requires `FILESTORE_KV`) |
| `/stats` | Admin | View active Worker configuration & pending deletes |

---

## 📊 Cloudflare Free-Tier Limits & Notes

- **Workers Free Plan:** `100,000` requests/day (shared across account, resets `00:00 UTC`), `10 ms` CPU time per invocation, `50` external `fetch()` subrequests per invocation, `128 MB` memory, up to `5` Cron triggers per account.
- **Workers KV Free Plan:** `100,000` reads/day, `1,000` writes/day, `1,000` deletes/day, `1,000` list calls/day, `1 GB` total storage.
- **Batch link efficiency:** Clicking a batch link with e.g. 12 episodes counts as **1 Worker invocation**, **1–2 KV reads**, **0 KV writes** (with auto-delete off), and **1 Telegram `copyMessages` subrequest** (for up to 100 messages per chunk).
- **Auto-delete quota note:** Enabling `AUTO_DELETE_MINUTES > 0` writes + deletes 1 KV key per delivery and runs the `*/5 * * * *` cron (`288` KV `list` calls/day). Keep `AUTO_DELETE_MINUTES = "0"` and `[triggers]` commented out on high-traffic free-tier setups.

---

## 🔍 Verify & Troubleshoot

- **Health check:** Visit `https://<your-worker>.<your-subdomain>.workers.dev/` — should return `{"ok": true, "service": "tg-filestore-worker", ...}`.
- **Check webhook status:** Open `https://api.telegram.org/bot<BOT_TOKEN>/getWebhookInfo` and confirm `"url"` points to `/webhook` and `"last_error_message"` is absent.
- **`Files not found` / upload errors:** Confirm the bot is an **Administrator** in your `STORAGE_CHANNEL_ID` (and any `STORAGE_CHANNELS` / `FORCE_SUB_CHANNELS` chats).
- **`Unauthorized` on `/setup`:** Confirm `WEBHOOK_SECRET` is saved as a Secret in Cloudflare and matches `?secret=...` in the URL.
