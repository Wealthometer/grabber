# Grabber

Download videos, **photos and whole carousels** from TikTok, Instagram, YouTube, X/Twitter, Facebook, Pinterest, LinkedIn, Snapchat Spotlight, Reddit and 1,600+ other sites, on every device:

| Folder | What it is | Built with |
|---|---|---|
| `server/` | The downloader API. **yt-dlp** + **ffmpeg** for video/audio, **gallery-dl** for photos | Node, Express, TypeScript |
| `web/` | Website you can install on your phone (PWA), appears in Android's **Share** menu | React, Vite |
| `desktop/` | Desktop app for Windows / Mac / Linux. Runs everything locally, no server needed | Electron |
| `mobile/` | Android app (APK). Share a link from any app → saved to your gallery | React Native (Expo) |

```
 Phone app / Website ──HTTP──▶ server (yt-dlp + ffmpeg) ──▶ TikTok, YouTube, ...
 Desktop app = server + website bundled together in one window
```

You need **Node.js 20 or newer** (`node -v`). Every command below is run from the folder named in the heading.

---

## 1. Run the server + website on your PC (start here)

```bash
cd server
npm install
npm run setup        # installs yt-dlp (videos) and gallery-dl (photos)

cd ../web
npm install
npm run build        # builds the website into web/dist

cd ../server
npm run build
npm start            # → http://localhost:3000
```

Open http://localhost:3000, paste a link, and download. The server serves the website too.

**While coding** (auto-reload): run `npm run dev` in `server/` and `npm run dev` in `web/` in two terminals, then open the address Vite prints (usually http://localhost:5173).

### Use it from your phone

- **Same Wi-Fi:** find your PC's IP address (Windows: `ipconfig`, look for IPv4, e.g. `192.168.1.5`). In the Android app's Settings, put `192.168.1.5:3000`. You can open the website at `http://192.168.1.5:3000` too, but it can only be *installed* over HTTPS (see below).
- **From anywhere, with HTTPS, for free:** install [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) and run
  `cloudflared tunnel --url http://localhost:3000`
  It prints an `https://something.trycloudflare.com` address. Open that on your phone and choose **Add to Home screen / Install app**. The address changes each time you run the command. A free Cloudflare account gives you a permanent one.

> When the server is internet-facing, set `ACCESS_KEY` for trusted clients. Visitors without a key can still use the public API, with per-IP limits on link lookups and download jobs. A valid key bypasses those limits (but not the server-wide concurrency, size, or timeout limits).

### How photos work

- Paste any post link. If it has no video, the app automatically looks for photos instead.
- **Several files** (a carousel or a multi-photo tweet) → on the website and desktop app they come as **one ZIP**. Each file also has its own **Save** button. On the Android app each photo goes straight into the gallery (album "Grabber"), because phones don't open ZIPs nicely.
- **Mixed posts** (photos + videos) show an extra **All photos & videos** button.
- **Pick what you want**: a carousel shows every photo/video as a tile, all ticked. Tap tiles to untick the ones you don't want, then **Download N selected**, or **All** for everything. Only the picked files are downloaded.
- **YouTube posts** (`youtube.com/post/...`, single or multi-image) are read directly by the server, since yt-dlp and gallery-dl don't handle them.
- Photos need **gallery-dl**. `npm run setup` installs it: a standalone program on Windows/Linux, or through Python's pip on macOS. If it can't, install Python and run `pip install -U gallery-dl`. Videos keep working without it. The server log says `gallery-dl: ... (photo downloads on)` when it's found.

---

## 2. Desktop app (Electron)

```bash
cd desktop
npm install
npm start            # builds server + web, downloads yt-dlp, opens the app
```

Videos are saved straight to your **Downloads** folder.

Make an installer (build each one **on** that operating system):

```bash
npm run dist:win     # Windows → desktop/release/Grabber Setup 1.0.0.exe
npm run dist:mac     # macOS   → .dmg
npm run dist:linux   # Linux   → .AppImage
```

Windows may show "Windows protected your PC" because the app isn't code-signed. Click **More info → Run anyway**.

---

## 3. Android app (APK)

```bash
cd mobile
npm install
```

### Option A: build the APK in the cloud (no Android Studio needed, free)

```bash
npx eas-cli@latest login                          # free Expo account
npx eas-cli@latest build -p android --profile preview
```

When it finishes (around 10–20 min), it prints a link and a QR code. Open it on your phone, download the APK and install it (allow "Install unknown apps" for your browser when asked).

### Option B: build on your PC with a USB cable

Needs Android Studio (for the Android SDK) and USB debugging turned on in your phone's Developer options:

```bash
npx expo run:android --variant release
```

### Using it

1. Open Grabber → Settings → enter your server address (e.g. `192.168.1.5:3000`, your trycloudflare link, or your Render URL) and access key if you set one → **Test connection** → **Save**.
2. In TikTok, Instagram, YouTube, X, etc. tap **Share → Grabber**. It downloads and saves to your gallery, in an album called **Grabber**.
3. Or paste a link inside the app and pick a quality (Best, 1080p, 720p, … or MP3).

> The share menu feature uses native code, so it **does not work in Expo Go**. Use the APK.

---

## 4. Free hosting (Render + Vercel)

**What runs where:** Vercel can host the **website** but not the downloader (its functions time out quickly and can't return big files). Render's free plan can run the **server** with Docker, and it also serves the website, so Vercel is optional.

### Server on Render (free)

1. Push this whole folder to a GitHub repo.
2. On [render.com](https://render.com): **New → Blueprint** → pick the repo. It reads `render.yaml` and builds `server/Dockerfile`.
3. In the service's **Environment** tab, copy the generated `ACCESS_KEY` for trusted clients.
4. Your app is now live at `https://grabber-xxxx.onrender.com`, with the website included. Android users can enter the server address and optionally the key in Settings; the key bypasses public per-IP limits.

Know the free plan limits:
- It **sleeps after ~15 minutes** with no visits. The first request then takes ~1 minute to wake it up.
- 512 MB RAM, so `render.yaml` allows one download at a time and files up to 300 MB.
- YouTube (and sometimes Instagram) often blocks data-center servers ("Sign in to confirm you're not a bot"). TikTok, X, Facebook, Pinterest and others usually work. For YouTube, running the server on your own PC (section 1) works best.

### Website on Vercel (free, optional)

1. On [vercel.com](https://vercel.com): **Add New → Project** → import the repo.
2. Set **Root Directory** to `web`. Vercel detects Vite automatically.
3. Add an environment variable: `VITE_API_URL` = your Render URL (e.g. `https://grabber-xxxx.onrender.com`).
4. Deploy. On Render, set `CORS_ORIGINS` to your Vercel URL (e.g. `https://grabber.vercel.app`) so only your site may call the server.
5. Visitors can use the website without entering anything. In Settings, a valid access key bypasses the public per-IP limits.

---

## 5. Posts that need you to be logged in

Private accounts, some Instagram/Facebook/LinkedIn posts and age-restricted videos need login cookies:

1. Install the browser extension **"Get cookies.txt LOCALLY"**, log in to the site, and export `cookies.txt`.
2. Local server: start it with `COOKIES_FILE=/full/path/cookies.txt`.
   Render: **Environment → Secret Files** → add `cookies.txt`, then set `COOKIES_FILE=/etc/secrets/cookies.txt`.

⚠️ A cookies file **is your login**. Use a spare account, never share the file, and don't commit it to GitHub.

---

## 6. Settings (environment variables for `server/`)

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `3000` | Port to listen on |
| `ACCESS_KEY` | *(none)* | Optional key for trusted clients; valid keys bypass public per-IP limits |
| `CORS_ORIGINS` | *(all)* | Comma-separated sites allowed to call the API, e.g. your Vercel URL |
| `COOKIES_FILE` | *(none)* | Path to a cookies.txt for logged-in-only posts |
| `MAX_CONCURRENT` | `2` | Downloads at the same time |
| `MAX_FILESIZE` | *(none)* | e.g. `300M` to skip huge files |
| `FILE_TTL_MINUTES` | `30` | Finished files are deleted from the server after this |
| `JOB_TIMEOUT_MINUTES` | `30` | Stop downloads that take longer |
| `AUTO_UPDATE_YTDLP` | `false` (`true` in Docker) | Update yt-dlp + gallery-dl each time the server starts |
| `MAX_GALLERY_ITEMS` | `100` | Most photos taken from one link (stops a whole profile from downloading) |
| `YTDLP_PATH` / `FFMPEG_PATH` / `GALLERYDL_PATH` | auto | Use your own binaries |
| `STATIC_DIR` | `server/public` or `web/dist` | Website folder to serve |
| `ALLOW_PRIVATE_URLS` | `false` | Allow links to local network addresses |

---

## 7. What works and what doesn't

- ✅ Anything yt-dlp supports: 1,600+ sites. See the full list at `GET /api/sites` or [here](https://github.com/yt-dlp/yt-dlp/blob/master/supportedsites.md).
- ✅ Posts with several videos (X, Instagram carousels): every video is downloaded.
- ✅ **Photo posts and carousels** (Pinterest pins, Instagram/X/Reddit/Tumblr/Bluesky photos and 300+ more sites [gallery-dl supports](https://github.com/mikf/gallery-dl/blob/master/docs/supportedsites.md)), as a ZIP when there are several.
- ⚠️ Instagram and Facebook photos often need a cookies file (section 5), even for public posts.
- ❌ **Threads**: yt-dlp doesn't support it yet.
- ❌ Paid streaming services with DRM (Netflix, Disney+, Spotify, …).
- ⚠️ Snapchat: only public **Spotlight** videos.

**Sites change all the time.** When a site suddenly stops working, tap **Settings → Update yt-dlp** (or restart the Render service). That fixes most problems.

Download things for your own offline use. Re-uploading other people's videos can break copyright and the platforms' rules.

---

## 8. API (for your own experiments)

All endpoints are under `/api`. `/api/health` is public. Calls without a valid `X-Access-Key` header (or `?key=`) are allowed but limited to 30 link lookups and 5 new download jobs per IP per hour. A valid key bypasses those limits. Limits are held in memory and reset when the server restarts; `/api/update` still requires the key when one is configured.

| Method & path | Body | Returns |
|---|---|---|
| `GET /api/health` | | `{ ok, ytdlp, galleryDl, needsKey }` (no key needed) |
| `POST /api/info` | `{ url }` | title, thumbnail, duration, site, available heights |
| `POST /api/jobs` | `{ url, quality, title?, items? }` (`best`, `1080`, `720`, `480`, `360`, `audio`, `gallery`; `items` = 1-based positions from `/api/info`'s `items`, gallery only, omit for all) | a job |
| `GET /api/jobs/:id` | | job with `status`, `progress`, `stage`, `files` |
| `GET /api/jobs/:id/files/:index` | | the file (as a download) |
| `GET /api/jobs/:id/zip` | | every file of the job in one ZIP |
| `DELETE /api/jobs/:id` | | cancels and deletes |
| `POST /api/update` | | updates yt-dlp |
| `GET /api/sites` | | every supported site |

```bash
curl -X POST localhost:3000/api/jobs -H "Content-Type: application/json" \
  -d '{"url":"https://www.tiktok.com/@user/video/123","quality":"best"}'
```

---

## 9. Troubleshooting

| Problem | Fix |
|---|---|
| `Could not start yt-dlp` | Run `npm run setup` in `server/` |
| "Can't reach the server" on the phone | Same Wi-Fi? Correct IP + `:3000`? Windows Firewall may block port 3000. Allow Node.js when Windows asks, or use the Cloudflare tunnel |
| Website won't install on the phone / no "Grabber" in the Share menu | It must be opened over **HTTPS** (Render, Vercel or Cloudflare tunnel) in Chrome, then installed |
| "Sign in to confirm you're not a bot" | YouTube is blocking that server. Use your own PC as the server or add cookies |
| A site stopped working | Settings → **Update yt-dlp** (updates gallery-dl too) |
| "No video was found… Photo downloads need gallery-dl" | Run `npm run setup` in `server/`, or `pip install -U gallery-dl` |
| Video has no sound / won't play on the phone | Pick 1080p or 720p instead of Best |
