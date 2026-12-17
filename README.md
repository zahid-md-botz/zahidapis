# ZAHID Direct-File API — Render backend (FIXED v3)

Minato-style: endpoint **seedhi file deta hai** (mp3 / mp4), JSON link nahi.
No API key (free — Zahid ka faisla). No hardcoded tokens.

**STANDING RULE (Zahid, 2026-12-17): KISI AUR KI API CALL NAHI** — agar
uski API down ho gayi to hamara system toot jayega. Sirf bheje gaye
scrapers (KumpulanScraper zip) se downloader PLATFORMS ko scrape karo:
omdown.site, y2mate, getdl, ytdownloader.tech, SnapYT. Koi Lodearink, koi Minato, koi
friends' API nahi. Direct YouTube bhi nahi — yt-dlp sirf AAKHRI fallback
hai (local engine). Har call scraping system se file deti hai: download
link / download URL / direct file — WhatsApp bot mein use ho sake.

## Kya theek hua (v3) — binary GUARANTEED

v2 live par fail hua: `/health` 200 tha, lekin `/api/ytmp3?q=afsos` 502 —
`ytdlp: binary nahi mili`. Wajah: Render Dashboard se manual deploy mein
Build Command sirf `npm install` tha, is liye `render.yaml` wala build step
ignore ho gaya aur `./bin/yt-dlp` kabhi download hi nahi hui.

v3 mein binary sirf build-time par nahi, **runtime par bhi pakki** hai:
1. **Startup self-heal (`src/ytdlp.js` `ensureYtdlp`)** — server start hote
   hi check karta hai: binary na ho / executable na ho to GitHub releases se
   download karke `chmod +x` karke `--version` se verify karta hai. Download
   fail ho to server phir bhi chalta hai (baaki fallbacks try honge), lekin
   log mein saaf likha hoga aur `/health` mein `ytdlp_available:false` dikhega.
   Fail ke baad 10 minute tak dobara download try nahi hoti (har request par
   download ki koshish na ho). Koi request bhi binary missing hone par
   self-heal try karti hai.
2. **`render.yaml` build step bhi rakha hai** — aur build ke end par
   `./bin/yt-dlp --version` se verify hota hai.
3. **`/health` mein binary status** — `{ok, ytdlp_available, ytdlp_version,
   ffmpeg_available}` — andaze se nahi, live status dikhta hai.

## Render Dashboard settings — EXACT (manual deploy ke liye lazmi)

Dashboard mein jo Build Command likha hai, wo `render.yaml` ko **override**
kar deta hai. Is liye ye EXACT set karo, warna v2 wala masla dobara hoga:

- **Build Command:**
  ```
  mkdir -p bin && curl -fsSL --max-time 120 https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o bin/yt-dlp && chmod +x bin/yt-dlp && ./bin/yt-dlp --version && (apt-get update -qq && apt-get install -y -qq ffmpeg || true) && npm install
  ```
- **Start Command:**
  ```
  node index.js
  ```
- **Plan:** Free
- **Env vars:** koi secret zaroori nahi. `YTDLP_PATH=./bin/yt-dlp` pehle se
  `render.yaml` mein hai.

## Kya theek hua (v2) — kyun sab 502 de raha tha

Pehle version mein sab download endpoints 502 dete the:
- **SnapYT 403** — Cloudflare "Attention Required" challenge page deta hai.
- **videodownloadertools quota khatam** — "exceeded MONTHLY quota, BASIC".
- **YT Music probe** — formats milte hain, lekin Render par player challenge/
  SABR ki wajah se kabhi khali aata hai; aur ciphered formats ka URL nahi hota.
- **tikwm** — fake test URL par fail hota tha; asli TikTok URL par chal raha hai.

Fix:
1. **Platform scrapes PRIMARY hain** — omdown.site, y2mate, getdl
   (src/platforms/, KumpulanScraper zip se port). yt-dlp ab AAKHRI
   fallback hai (local engine): file yt-dlp khud download karke pipe karta
   hai — download aur serve ek hi server/IP se, is liye IP-lock ka sawal
   hi nahi. ffmpeg ho to **REAL mp3**, na ho to m4a.
2. **Browser-feel (`src/browser.js`) har source par** — rotated desktop
   Chrome User-Agent, Sec-CH-UA / Sec-Fetch-* headers, Referer/Origin,
   session cookie jar (pehle homepage, phir API call), keep-alive connections,
   request jitter. Sirf ek source par nahi — SnapYT, omdown, y2mate, getdl,
   sab par.
3. **Challenge handling** — hCaptcha / Turnstile / Cloudflare challenge page
   mile to source ko skip karke agle fallback par jao. Captcha token kabhi
   code mein hardcode nahi — sirf env var (`HCAPTCHA_TOKEN` /
   `TURNSTILE_TOKEN`, `.env.example` dekho).
4. **Dead / hataye gaye sources** — videodownloadertools (quota dead),
   Lodearink omdown-wrap (teesri party ki API — rule ke khilaf, hata di),
   tikwm API (teesri party ki API), YT Music probe (direct YouTube).
5. **Render IP masla nahi hai** — dost ki site bhi Render par thi aur chalti
   thi; masla request fingerprint ka tha, is liye fingerprint theek kiya hai,
   IP change karne ki koshish nahi ki.

## Lodearink / Minato se kya seekha (public capture, 2026-12-16)

- **Lodearink / Minato se kya seekha (public capture, 2026-12-16/17)**

- **Lodearink `/aio` (keyless, live 200)** — YouTube aur TikTok dono par
  chalti hai, ~4–6 second mein jawab. Uske saare download links
  `www.omdown.site/api/media/stream?token=...` hote hain — matlab Lodearink
  khud YouTube scrape nahi karta, wo **omdown.site ko wrap karta hai**.
  Omdown ki stream link is VM se 403 deti hai ("strictly locked to the
  original requester IP") — **is liye /aio token URL ko seedha kholna
  bekar hai. Hamari service Lodearink ko call NAHI karti (standing rule)
  — hum omdown.site ko KHUD scrape karte hain (`src/platforms/omdown.js`),
  apni cookie jar + IP se, aur file apne origin se dete hain.
- **Minato** — homepage aur `/api/endpoints` public hain (114 endpoints ki
  list milti hai, docs ke saath). Download endpoints (`/api/download/*`)
  **key mangte hain (401)** — key dhoondne ki koshish nahi ki, is liye unka
  file-extraction behavior capture nahi ho saka. Jo seekha: dono hi apne
  server se file serve karte hain, upstream link caller ko nahi dete — wahi
  pattern hamari service mein hai (yt-dlp pipe / proxy).

## Endpoints

| Endpoint | Kya deta hai |
|---|---|
| `GET /health` | `{ok:true}` — keep-alive ping ka target |
| `GET /api/ytmp3?q=<song>` ya `?url=<yt link>` | Direct **MP3 file** (ffmpeg ho to real mp3, warna m4a) |
| `GET /api/ytdownloader?q=<song>` ya `?url=<link>&type=mp3\|mp4` | **YT Downloader** — poori chain (omdown → y2mate → getdl → ytdownloader.tech → SnapYT → yt-dlp LAST), MP3 + MP4. `?url=` kisi bhi platform ki link ho sakti hai (YouTube nahi ho to universal downloader par jati hai). Bari file passthrough hoti hai (neeche dekho) |
| `GET /api/omdown?q=<song>` ya `?url=<yt link>&type=mp3\|mp4` | omdown.site scrape (MP3 320kbps + video 1080p–144p) |
| `GET /api/y2mate?q=<song>` ya `?url=<yt link>&type=mp3\|mp4` | y2mate (y2-mate.sc) converter (MP3 + MP4) |
| `GET /api/getdl?q=<song>` ya `?url=<yt link>&type=mp3\|mp4` | getdl.space scrape (MP3 via ffmpeg + MP4) |
| `GET /api/ytdl?q=<song>` ya `?url=<yt link>&type=mp3\|mp4` | ytdownloader.tech scrape (MP3 via ffmpeg + MP4) — file URLs portable hain |
| `GET /api/snapyt?q=<song>` ya `?url=<yt link>&type=mp3\|mp4` | SnapYT scrape (MP3 + MP4) — Cloudflare challenge aksar rokta hai |
| `GET /api/tiktok?url=<tiktok link>` | Direct **no-watermark MP4** |
| `GET /api/download?url=<link>&type=video\|audio` | Universal direct file — **YouTube / TikTok / Instagram / Facebook / X + 1000+ sites (yt-dlp)**. YouTube video chain: omdown → y2mate → getdl → ytdownloader.tech → yt-dlp. Ek hi `?url=` param, platform auto-detect hoti hai |
| `GET /api/proxy?url=<file url>` | Stream proxy — **passthrough** (pehla byte turant, koi poori file buffer nahi), inline play, Range forward hota hai |
| `GET /api/cinemind?url=<moviebox media url>` | Cinemind (GZMovieBox) proxy se stream — **sirf MovieBox URLs** |
| `GET /api/cinemind-download?url=<moviebox media url>&name=Movie&quality=720p` | Cinemind proxy se download, attachment filename ke saath |

Har file endpoint par `?json=1` lagao to file ki jagah metadata milega —
`download_url` (hamari file-mode URL — click karte hi downloading) aur
`stream_url` (hamari proxy token URL — click karte hi browser mein play)
dono **is server ki apni URLs** hoti hain, raw upstream link kabhi nahi.
JSON mein `duration_seconds`, `size_bytes` (video, jab maloom ho) aur bari
file par `passthrough: true` bhi aata hai.

## Bari files — passthrough (2026-12-17)

2.5 ghante ki video pehle fetch nahi hoti thi: file mode poori file
buffer/convert karta tha (temp file + ffmpeg, convert timeout 180s).
Ab **bari file** (video `size_bytes` > 100 MB ya duration > 30 min)
**passthrough** stream hoti hai — ytdownloader.tech ki signed file URL
portable hai (doosri IP se verify: audio 200, video 200), is liye Render
par kuch buffer/convert nahi hota: pehla byte ~1–2 second mein, baaki
user ki apni internet speed se download/stream hoti hai. Lambi audio
(>30 min) MP3 convert ke bajaye **asal m4a** passthrough hoti hai
(format imaandari se `m4a` bataya jata hai). Chhoti files pehle jaisi hi —
buffered, Content-Length + Range (206) ke saath.

**Had (threshold):** video 100 MB, audio 30 min. Chhoti files par koi
farq nahi — wo buffered hi milti hain (Download Manager ke liye).

## Streaming — passthrough, pehla byte turant (2026-12-17)

Chhote 2–4 MB gaane bhi stream mein der lagate the: `/api/proxy` pehle
poori file buffer karta tha (3 MB par bhi 10+ second, pehla byte tab
milta tha jab file poori download ho jati thi). Ab `/api/proxy`
**passthrough** stream karta hai (`streamUrl`): pehla byte turant,
browser player foran chalta hai. Sahi `Content-Type`, inline disposition,
upstream `Content-Length` / `Range` mile to forward hote hain.
ytdownloader.tech Range ignore karta hai (200 + poori file) — browser
phir bhi progressive play karta hai (moov/faststart aage hota hai).
Video MP4 fragmented-mp4 hoti hai (`frag_keyframe+empty_moov`, yt-dlp
pipe) ya faststart remux (ytdownloader.tech) — seek/stream dono chalte
hain. JSON ki `stream_url` hamesha proxy token hoti hai (inline), kabhi
file-mode URL nahi (wo attachment hoti hai — pehle wahi bug tha).

## Dosre platforms — kaun kya karta hai (2026-12-17, live verify)

- **ytdownloader.tech = SIRF YouTube.** TikTok, Instagram, Facebook ki
  URL par resolve seedha kehta hai: "That does not look like a YouTube
  video link." (Teeno platforms live test kiye.) Is liye YouTube ke
  ilawa har platform **yt-dlp** se hota hai (local engine, 1000+ sites).
- **Ek hi `?url=` param:** `/api/ytdownloader`, `/api/ytmp3` aur named
  endpoints par koi bhi platform ki URL do — YouTube nahi ho to request
  **307 redirect** se `/api/download` par jati hai (type + json flag
  saath jate hain). `?q=` sirf YouTube search ke liye hai (yt-dlp
  ytsearch se).
- **TikTok:** `/api/tiktok?url=` ya `/api/download?url=` (yt-dlp,
  no-watermark MP4). **Instagram / Facebook / X / generic:**
  `/api/download?url=&type=video|audio` (yt-dlp).

## Named platform endpoints (2026-12-17)

Har platform ka **alag endpoint, uske naam ke hisab se** — sab MP3 + MP4
dete hain (`?type=mp3|mp4`, default `mp3`), params `?q=<song name>` ya
`?url=<YouTube URL>`, `&json=1` metadata ke liye. JSON shape wahi hai jo
`/api/ytmp3` ka hai (`title, video_id, url, format, filename, source` =
platform ka naam, `download_url`/`stream_url`/`file` = **is endpoint ki
APNI file-mode URL**, raw upstream link kabhi nahi). Bina `?json=1` ke
endpoint asal file deta hai. Galat `?type=` (mp3/mp4 ke ilawa) par 400.

| Endpoint | Platform | MP3 | MP4 |
|---|---|---|---|
| `GET /api/omdown?q=\|url=&type=mp3\|mp4` | omdown.site (direct scrape) | ✅ 320kbps | ✅ 1080p–144p |
| `GET /api/y2mate?q=\|url=&type=mp3\|mp4` | y2mate (y2-mate.sc converter) | ✅ | ✅ |
| `GET /api/getdl?q=\|url=&type=mp3\|mp4` | getdl.space (direct scrape) | ✅ (ffmpeg se) | ✅ |
| `GET /api/ytdl?q=\|url=&type=mp3\|mp4` | ytdownloader.tech (direct scrape) | ✅ (ffmpeg se, m4a 128kbps) | ✅ 1080p–144p |
| `GET /api/snapyt?q=\|url=&type=mp3\|mp4` | SnapYT (platform scrape) | ✅ | ✅ |
| `GET /api/ytdownloader?q=\|url=&type=mp3\|mp4` | **Full chain: omdown → y2mate → getdl → ytdownloader.tech → SnapYT → yt-dlp (LAST)** | ✅ | ✅ |

`/api/ytdownloader` hi asal **YT Downloader** hai — ek request par poori
chain try hoti hai, jo platform pehle file de de usi ka `source` JSON mein
aata hai. Named endpoint (jaise `/api/y2mate`) sirf apna ek platform try
karta hai — wo fail ho to 502 deta hai, doosre platform par nahi jata.

## Platform scrapes — YouTube MP3/video ka chain (2026-12-17, STANDING RULE)

Kisi aur ki API call nahi hoti — har source ek downloader PLATFORM ki
website ko seedha scrape karta hai (KumpulanScraper zip se port,
`src/platforms/`). Chain (ytmp3):

1. **omdown.site** (`src/platforms/omdown.js`) — GET /en (om_sec cookie),
   POST /en/ `Next-Action: <resolveMediaAction>` body `[url, platform,
   locale]` → formats (video 1080p..144p, **audio MP3 320kbps**). Stream URL
   cookie+IP locked hoti hai — file resolve wali hi jar se isi server se
   fetch hoti hai. Action ID bundle se discover hoti hai (current:
   `70b6099d...`; purani Oct-2026 ID 404 deti hai). Zip wala
   activateSession/signed-payload flow AB khatam hai — ab seedha URL string
   jata hai.
2. **y2mate** (`src/platforms/y2mate.js`) — site ab `y2-mate.sc` (gs 301).
   Homepage → y2mate.js (eta host) + apiKey (obfuscated: reverse + atob →
   `y2mate_...`) → auth → init → convert → poll progressURL → downloadURL
   (signed, coccoo.etacloud.org). Eta API ko browser headers (Referer/
   Origin) chahiye — bina headers ke nginx 403.
3. **getdl.space** (`src/platforms/getdl.js`) — GET /api/session →
   `{challenge}` (challenge hi sessionId hai) → POST /api/download →
   `result.formats[]`. YouTube ke liye 2 formats, dono ka downloadUrl EK
   HI mp4 file hai (itag 18) — audio ke liye ffmpeg se MP3 banti hai
   (`src/proxy.js` streamToMp3); bina ffmpeg ke mp4 hi serve hoti hai.
4. **ytdownloader.tech** (`src/platforms/ytdownloader.js`) — POST /api/resolve
   `{url}` (Origin + Referer: https://ytdownloader.tech/) → `videoId, title,
   channel, durationSeconds, video[] (height/formatId/sizeBytes),
   prepared.views` — resolve par SAB formats pehle se tayyar milte hain
   (video 144p–1080p + `m4a:140` audio, 128kbps). File URLs
   `ytdownloader.tech/api/file?token=<JWT>` — **portable** hain (doosri IP
   se fetch: audio 200, 3,201,637 bytes, real M4A; video 200, 121 MB real
   MP4). Wanted format tayyar na ho to POST /api/prepare `{url, formatId,
   mode}` → poll `GET /api/prepare?job=` har 2.5s jab tak `status:"ready"`
   (60s timeout) — pehle se tayyar / ghalat formatId par 400 aata hai
   ("That download request is not valid."), is liye prepare sirf fallback
   hai. Audio ke liye ffmpeg se MP3 banti hai (bina ffmpeg ke m4a serve
   hoti hai). OmegaTech aur yt-dl-api dono isi engine ke wrapper hain —
   hum engine ko seedha scrape karte hain, unki API ko call NAHI karte.
5. **SnapYT** (`src/platforms/snapyt.js`) — platform scrape, Cloudflare challenge
   aksar rokta hai, is liye aakhri platform.
6. **yt-dlp** (LAST) — local engine fallback; Render par YouTube bot-check
   par fail hota hai.

Research note (inhein CALL nahi karte — sirf seekha gaya tareeqa apnaya
hai: khud scrape karo, file apne origin se do):

`https://proxy.cinemind.name.ng` — range-aware media proxy, **sirf MovieBox
ki stream/download URLs ke liye**. Hamari service isko wrap karti hai:
`/api/cinemind` aur `/api/cinemind-download` request ko Cinemind ke
`/api/proxy` / `/api/proxy-download` par bhejte hain aur jawab (file ya
error) exact wapas dete hain.

**Limit — zaroor yaad rakho:** aam file URL (YouTube googlevideo, TikTok
CDN, koi bhi generic URL) par Cinemind khud **502 "error code: 502"**
deta hai, aur hamari service wo 502 exact pass-through karti hai — success
invent nahi karti. Is liye YouTube/TikTok/IG ke liye Cinemind kaam nahi
karega; wo sirf MovieBox media URLs ke liye hai. Asli MovieBox URL se live
test abhi baaki hai — wo URL sirf Zahid de sakta hai.

## Sources (fallback chain, apni scraping — koi teesri party ki API nahi)

- **YouTube MP3:** 1) **omdown** (direct scrape, MP3 320kbps) 2) **y2mate**
  (converter, MP3) 3) **getdl** (mp4 -> ffmpeg MP3) 4) **ytdownloader.tech**
  (m4a -> ffmpeg MP3) 5) **SnapYT** 6) **yt-dlp** (LAST, local engine)
- **YouTube video:** 1) **omdown** (video 720p) 2) **y2mate** (MP4)
  3) **getdl** (video MP4) 4) **ytdownloader.tech** (video MP4)
  5) **yt-dlp** (LAST)
- **TikTok:** **yt-dlp** TikTok (tikwm API hata di — teesri party ki API)
- **IG / FB / generic:** **yt-dlp** getInfo + proxy stream
- **Hata diye gaye (rule ke khilaf ya dead):** Lodearink omdown-wrap
  (teesri party ki API — `src/omdown.js` delete), tikwm API, YT Music probe
  (direct YouTube), videodownloadertools (quota dead), Minato / nepcoder /
  zukoxmd (friends' APIs — kabhi use nahi hote).

## Render par deploy (free) — redeploy note

Render GitHub `main` se **auto-deploy** karta hai — naya code push karte hi
Render khud redeploy kar dega, dobara setup karne ki zaroorat nahi.
**Lekin:** agar service Dashboard se manual deploy ki hui hai to uske
settings mein Build Command check karo — upar wala EXACT Build Command set
karo, warna `render.yaml` ignore ho jayega (v2 mein yahi hua tha).

1. Ye folder GitHub repo mein dalo — **`.env` kabhi mat dalo**.
2. Render → New → Web Service → repo connect karo.
   Ya `render.yaml` se Blueprint deploy karo (Render Dashboard → Blueprints).
3. Build / Start: upar **"Render Dashboard settings — EXACT"** wala hissa dekho.
   Plan: **Free**
4. Env vars: koi secret zaroori nahi. `YTDLP_PATH=./bin/yt-dlp` pehle se
   `render.yaml` mein hai. Captcha token kabhi chahiye ho to Render dashboard
   mein env var banao — code mein kabhi mat likho.
5. Deploy ke baad URL milega, jaise `https://zahidapi.onrender.com` — us par
   `/health` test karo: `ytdlp_available` **true** hona chahiye. Agar false ho
   to Build Command check karo (upar wala hissa), phir `/api/ytmp3?q=kesariya`
   test karo.

## Keep-alive ping — LAGA HUA (2026-12-17)

Render free plan 15 minute idle ke baad so jata hai. Is liye `/health`
endpoint hai — **har 10 minute mein ping** hota hai, Render zinda rehta
hai. Tafseel `keep-alive/README-KEEP-ALIVE.md` mein hai. Mukhtasar:

1. **GitHub Actions (RECOMMENDED, free)** — `.github/workflows/keep-alive.yml`
   repo mein hai: har 10 minute mein `curl https://zahidapi.onrender.com/health`
   karta hai. GitHub repo public hai, Actions free hain, koi Vercel Pro
   nahi chahiye. Push karte hi workflow chalne lagta hai (Actions tab mein
   "Keep Render Awake" dikhega).
2. **Vercel cron (optional)** — `keep-alive/vercel-ping/` mein `api/ping.js` +
   `vercel.json` (har 10 min). **Caveat:** Vercel Hobby (free) plan par
   cron sirf **rozana 1 dafa** chalta hai — 10-min cron ke liye Pro chahiye.
   Is liye Vercel cron free plan par kaam NAHI karega; GitHub Actions hi
   sahi rasta hai.
3. **Is VM se cron (fallback)** — har 10 min `curl -fsS https://zahidapi.onrender.com/health`
   (exact cron spec `keep-alive/README-KEEP-ALIVE.md` mein hai).

**Direct use bhi theek hai:** apne projects / bot mein Render URL
seedha use kar sakte ho. Kisi aur ko endpoint dena ho to **Vercel
wala public endpoint key ke saath** do, Render wala nahi.

## Local test

```bash
npm install
# v3 self-heal test: binary delete karke start karo — server khud download karega:
rm -rf bin
npm start   # log mein "[ytdlp] download OK" aana chahiye
curl -s localhost:3000/health   # ytdlp_available:true hona chahiye
curl -o test.mp3 "localhost:3000/api/ytmp3?q=kesariya"
curl -o test.mp4 "localhost:3000/api/tiktok?url=https://www.tiktok.com/@abcnews/video/7629844827114425630"
```

## Limits (free plan)

- Rate limit: 60 req/min per IP.
- Metadata cache: 1–6 ghante (sirf metadata, file bytes kabhi cache/disk par nahi).
- Render free: 512 MB RAM, sleep after 15 min idle — keep-alive har 10 min
  ping karta hai (GitHub Actions, `keep-alive/README-KEEP-ALIVE.md` dekho).
- SnapYT Cloudflare challenge deta hai — wo platform chain mein aakhri hai,
  us par bharosa mat karo. videodownloadertools dead hai (quota khatam).
- yt-dlp ko Node JS runtime chahiye (`--js-runtimes node`) — Render par Node
  pehle se hai, Deno ki zaroorat nahi.
- Search (`?q=`) yt-dlp ytsearch se resolve hoti hai (local engine) — Render
  par bot-check par fail ho sakti hai; us surat mein `?url=` seedha do.
