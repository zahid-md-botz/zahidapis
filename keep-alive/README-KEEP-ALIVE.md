# Keep-alive — Render hamesha zinda rahe (2026-12-17)

Render free plan **15 minute idle ke baad so jata hai**. Bot request bhejta
hai to app cold-start hoti hai (pehli request slow / timeout). Hal: har
**10 minute** mein `/health` ping karo. Teen raste hain — pehla wala
RECOMMENDED hai (free, koi Pro nahi chahiye).

## 1. GitHub Actions (RECOMMENDED — free, abhi lag gaya)

File: `.github/workflows/keep-alive.yml` (is repo mein hai).

- Har 10 minute mein `curl https://zahidapi.onrender.com/health` karta hai.
- GitHub repo **public** hai — Actions free hain, koi limit nahi.
- **Kuch karna nahi:** GitHub push karte hi workflow chalne lagta hai.
  Check: repo > **Actions** tab > **"Keep Render Awake"** > green tick.
- Haath se test: Actions tab > "Keep Render Awake" > **Run workflow**.
- **Caveat:** GitHub scheduled workflows kabhi kabhi 10–20 min late chal
  sakte hain (load par) — phir bhi 15-min sleep se pehle ping aa jata hai.

## 2. Vercel cron (OPTIONAL — free plan par kaam NAHI karega)

Files: `keep-alive/vercel-ping/` — `api/ping.js` + `vercel.json`
(cron har 10 min, `/api/ping` → Render `/health` fetch karta hai).

Deploy (agar Vercel Pro ho ya baad mein lena ho):
1. Vercel Dashboard → Add New → Project → `keep-alive/vercel-ping/`
   folder ko repo ke tor par import karo (ya `vercel` CLI se isi folder
   se deploy karo).
2. Deploy ke baad `https://<project>.vercel.app/api/ping` kholo — JSON
   mein `ok: true` aana chahiye.
3. Vercel Dashboard → Project → **Cron Jobs** mein `*/10 * * * *` dikhega.

**Caveat (zaroori):** Vercel **Hobby (free)** plan par cron sirf **rozana
1 dafa** chalta hai — 10-min cron ke liye **Pro** chahiye. Is liye free
plan par ye rasta kaam NAHI karega. GitHub Actions (upar #1) hi sahi
rasta hai. Purani Vercel API (`zahid-api.vercel.app`) ko chheda NAHI
gaya hai — ye alag chhota project hai, purana system waisa ka waisa hai.

## 3. Is VM se cron (fallback — parent ko banana hai)

Is machine par har 10 minute mein ping (cron job — `cron.add` se banta
hai, is task mein nahi banaya gaya):

- **Schedule:** har 10 minute (`*/10 * * * *`)
- **Command:** `curl -fsS --max-time 55 https://zahidapi.onrender.com/health`
- **Matlab:** VM khud har 10 min Render ko jagata rahega. VM band ho to
  ye ruk jayega — is liye GitHub Actions (#1) hi asal hal hai, ye sirf
  backup hai.

## Kya check karna hai (live)

- `https://zahidapi.onrender.com/health` kholo — `uptime_seconds` badhta
  rahe to Render jaag raha hai (restart hone par uptime chhota ho jata hai).
- Bot se pehli request ke baad bhi foran jawab aaye (cold-start delay na ho).
