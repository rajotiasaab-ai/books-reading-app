# 📚 BookShelf — Personal Book Reader

A privacy-first book reader web app deployed on **Cloudflare Pages**.  
Supports **PDF, EPUB, TXT, Markdown, and HTML** — all rendered 100% in your browser.  
No files are ever uploaded to any server.

---

## 🚀 Getting Started

### Prerequisites
- Node.js 18+
- npm 9+
- A Cloudflare account (free tier works)

### Local Development
```bash
npm install
npm run dev
# → Open http://localhost:5173
```

### Production Build
```bash
npm run build
# → Output in ./dist/
```

### Deploy to Cloudflare Pages

#### Option A: Wrangler CLI
```bash
# Login to Cloudflare
npx wrangler login

# Deploy
npm run deploy
```

#### Option B: GitHub Actions (Automatic)
1. Push this repo to GitHub
2. Go to Cloudflare Dashboard → Pages → Connect to GitHub
3. Set build command: `npm run build`
4. Set output directory: `dist`
5. Add secrets: `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`

---

## 📖 Features

| Feature | Detail |
|---------|--------|
| **PDF viewer** | Full PDF.js rendering with page navigation & zoom |
| **EPUB reader** | epub.js with TOC, paginated layout |
| **TXT / MD** | Markdown rendering with marked.js |
| **HTML** | Sandboxed HTML rendering |
| **Dark / Sepia / Light** | Reader-friendly themes |
| **Font & line height** | Adjustable reading preferences |
| **Library** | Grid/list view, sort, filter by format |
| **Progress tracking** | Auto-saved per book (IndexedDB) |
| **Drag & Drop** | Drop multiple books at once |
| **Fully offline** | Works without internet after first load |
| **Privacy** | Zero uploads — files never leave your device |

---

## 🏗️ Tech Stack

- **React 18** + TypeScript + Vite
- **Tailwind CSS** — dark-first design
- **PDF.js** — Mozilla's PDF renderer
- **epub.js** — EPUB reader engine
- **marked.js** — Markdown parser
- **Zustand** — state management
- **IndexedDB** — local persistence
- **Cloudflare Pages** — hosting on workers.dev

---

## 📁 Project Structure

```
src/
├── components/
│   ├── Library/        # Book grid, cards, drop zone
│   ├── Viewer/         # Reader shell with toolbar
│   ├── renderers/      # PDF, EPUB, TXT renderers
│   └── UI/             # Navbar, settings panel
├── store/              # Zustand state slices
├── utils/              # File format detection
└── App.tsx             # Router + layout
```

---

## 👤 Accounts (Google + passkeys) — one-time setup

Signing in syncs your library (files, progress) to your account so it's there on every device.
Without signing in, the app still works fully offline/local.

1. **Database + storage**
   ```bash
   npx wrangler d1 create bookshelf          # paste the database_id into wrangler.toml
   npm run db:init                           # creates the tables (worker/schema.sql)
   ```
2. **Google sign-in** — Google Cloud Console → APIs & Services → Credentials →
   *Create OAuth client ID* → *Web application*.
   Add your site (e.g. `https://anoop.pages.dev`) and `http://localhost:8788` under
   *Authorized JavaScript origins*. Put the client ID in `wrangler.toml` → `GOOGLE_CLIENT_ID` (the client secret is not used).
3. **File storage (Telegram)**: create a bot with @BotFather, create a private group or channel,
   add the bot as an admin, then set two secrets:
   ```bash
   npx wrangler pages secret put TELEGRAM_BOT_TOKEN --project-name=anoop
   npx wrangler pages secret put TELEGRAM_CHAT_ID   --project-name=anoop
   ```
   Books are stored as ≤18 MB parts (bots can only download 20 MB per file); max 108 MB per book.
4. **Deploy**: `npm run deploy`.
5. **Passkeys**: sign in with Google once, open the account menu → *Add a passkey*.
   From then on "Sign in with a passkey" works without Google.

Local testing of accounts: `npm run db:init:local && npm run dev:full` (serves on :8788).
Plain `npm run dev` has no API, so the Sign in button is hidden there.

## 🔐 Privacy

Signed out: files are read with the **browser File API** and stored only in **IndexedDB** on your device.  
Signed in: your books and reading progress are stored in your own Cloudflare D1 (index) and a private Telegram chat (files), private to your account in the app.
Signing out clears the local copy on that device.

