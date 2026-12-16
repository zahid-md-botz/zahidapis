# ZAHID Direct-File API — Render backend

Minato-style: endpoint **seedhi file deta hai** (mp3 / mp4), JSON link nahi.
No API key (free — Zahid ka faisla). No friends' APIs. No hardcoded tokens.

## Endpoints

| Endpoint | Kya deta hai |
|---|---|
| `GET /health` | `{ok:true}` — keep-alive ping ka target |
| `GET /api/ytmp3?q=<song>` ya `?url=<yt link>` | Direct **MP3 file** (`audio/mpeg`, attachment) |
| `GET /api/tiktok?url=<tiktok link>` | Direct **no-watermark MP4** |
| `GET /api/download?url=<link>&type=video\|audio` | Universal direct file (YouTube / TikTok / IG / FB) |
| `GET /api/proxy?url=<file url>` | Generic stream proxy — Range support, disk par kuch save nahi |

Har file endpoint par `?json=1` lagao to file ki jagah metadata milega —
`file` field mein **hamare apne server ki** `/api/proxy?url=...` link hogi,
kabhi IP-locked googlevideo link nahi.

## Sources (fallback chain, apni scraping)

- **YouTube MP3/video:** 1) SnapYT scraper (`snapyt.app`) 2) YouTube Music
  InnerTube player probe (IOS → WEB_REMIX → ANDROID_VR) 3) videodownloadertools
- **TikTok:** 1) tikwm.com free API 2) videodownloadertools
- **IG / FB / generic:** videodownloadertools `fetch_api.php`
- **Dost ki APIs (Lodearink / nepcoder) hata di gayi hain** — `api/ytdl.js`
  aur `api/aio2.js` wali dependencies yahan nahi hain.

## Render par deploy (free)

1. Ye folder GitHub repo mein dalo — **`.env` kabhi mat dalo**.
2. Render → New → Web Service → repo connect karo.
   Ya `render.yaml` se Blueprint deploy karo (Render Dashboard → Blueprints).
3. Build: `npm install` · Start: `npm start` · Plan: **Free**
4. Env vars: koi secret zaroori nahi. Agar kisi source ko kabhi token
   chahiye ho to Render dashboard mein env var banao — code mein kabhi mat likho.
5. Deploy ke baad URL milega, jaise `https://zahid-direct-file-api.onrender.com`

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
npm start
curl -s localhost:3000/health
curl -o test.mp3 "localhost:3000/api/ytmp3?q=kesariya"
curl -o test.mp4 "localhost:3000/api/tiktok?url=https://www.tiktok.com/@user/video/123"
```

## Limits (free plan)

- Rate limit: 60 req/min per IP.
- Metadata cache: 1–6 ghante (sirf metadata, file bytes kabhi cache/disk par nahi).
- Render free: 512 MB RAM, sleep after 15 min idle — keep-alive ping baad mein lagayenge (Vercel system, alag step).
- YouTube / TikTok kabhi datacenter IP block kar sakte hain — is liye
  har endpoint par 2–3 sources ki fallback chain hai.
