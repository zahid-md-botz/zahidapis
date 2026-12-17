# ZAHID Direct-File API — Render backend (FIXED v3)

Minato-style: endpoint **seedhi file deta hai** (mp3 / mp4), JSON link nahi.
No API key (free — Zahid ka faisla). No friends' APIs. No hardcoded tokens.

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
1. **yt-dlp PRIMARY engine hai** — Render build standalone `yt-dlp` binary
   download karta hai (`./bin/yt-dlp`). yt-dlp SABR/cipher/PO-token khud
   sambhalta hai, default client rotation ke saath. File yt-dlp khud download
   karke pipe karta hai — download aur serve ek hi server/IP se, is liye
   IP-lock ka sawal hi nahi. ffmpeg ho to **REAL mp3**, na ho to m4a.
2. **Browser-feel (`src/browser.js`) har source par** — rotated desktop
   Chrome User-Agent, Sec-CH-UA / Sec-Fetch-* headers, Referer/Origin,
   session cookie jar (pehle homepage, phir API call), keep-alive connections,
   request jitter. Sirf ek source par nahi — SnapYT, YT Music, tikwm, sab par.
3. **Challenge handling** — hCaptcha / Turnstile / Cloudflare challenge page
   mile to source ko skip karke agle fallback par jao. Captcha token kabhi
   code mein hardcode nahi — sirf env var (`HCAPTCHA_TOKEN` /
   `TURNSTILE_TOKEN`, `.env.example` dekho).
4. **Dead sources hata diye** — videodownloadertools (quota dead), y2mate
   (site api key nahi deti, live fail). Unki jagah yt-dlp generic fallback hai.
5. **Render IP masla nahi hai** — dost ki site bhi Render par thi aur chalti
   thi; masla request fingerprint ka tha, is liye fingerprint theek kiya hai,
   IP change karne ki koshish nahi ki.

## Lodearink / Minato se kya seekha (public capture, 2026-12-16)

- **Lodearink `/aio` (keyless, live 200)** — YouTube aur TikTok dono par
  chalti hai, ~4–6 second mein jawab. Uske saare download links
  `www.omdown.site/api/media/stream?token=...` hote hain — matlab Lodearink
  khud YouTube scrape nahi karta, wo **omdown.site ko wrap karta hai**.
  Omdown ki stream link is VM se 403 deti hai (datacenter IP + session),
  is liye omdown ko apna source banana bekar hai.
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
| `GET /api/tiktok?url=<tiktok link>` | Direct **no-watermark MP4** |
| `GET /api/download?url=<link>&type=video\|audio` | Universal direct file (YouTube / TikTok / IG / FB) |
| `GET /api/proxy?url=<file url>` | Generic stream proxy — Range support, disk par kuch save nahi |
| `GET /api/cinemind?url=<moviebox media url>` | Cinemind (GZMovieBox) proxy se stream — **sirf MovieBox URLs** |
| `GET /api/cinemind-download?url=<moviebox media url>&name=Movie&quality=720p` | Cinemind proxy se download, attachment filename ke saath |

Har file endpoint par `?json=1` lagao to file ki jagah metadata milega —
`file` field mein **hamare apne server ki** `/api/proxy?id=...` link hogi,
kabhi IP-locked googlevideo link nahi.

## Cinemind proxy (GZMovieBox)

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

## Sources (fallback chain, apni scraping)

- **YouTube MP3/video:** 1) **yt-dlp** (primary) 2) YouTube Music InnerTube
  player probe (IOS → WEB_REMIX → ANDROID_VR, browser-feel) 3) SnapYT (aakhri)
- **TikTok:** 1) tikwm.com free API (browser-feel) 2) **yt-dlp** TikTok
- **IG / FB / generic:** **yt-dlp** getInfo + proxy stream
- **Dost ki APIs (Lodearink / nepcoder / zukoxmd) hata di gayi hain** — koi
  friend API use nahi hoti.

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

## Keep-alive ping — BAAD mein (abhi nahi)

Render free plan 15 minute idle ke baad so jata hai. Is liye `/health`
endpoint rakha hai — baad mein Vercel se har 10 minute mein isko ping
karne ka system banayenge. Abhi sirf Render wala setup hai, Vercel ping
wala system is zip mein nahi hai.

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
- Render free: 512 MB RAM, sleep after 15 min idle — keep-alive ping baad mein lagayenge (Vercel system, alag step).
- SnapYT Cloudflare challenge deta hai — wo aakhri fallback hai, us par
  bharosa mat karo. y2mate aur videodownloadertools dead hain, hata diye gaye.
- yt-dlp ko Node JS runtime chahiye (`--js-runtimes node`) — Render par Node
  pehle se hai, Deno ki zaroorat nahi.
