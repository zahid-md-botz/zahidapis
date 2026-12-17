'use strict';
// ZAHID Direct-File API — Render backend.
// Minato-style: endpoints return the ACTUAL FILE (mp3/mp4), not a JSON link.
// No API key (free, Zahid's decision). No hardcoded tokens.
//
// STANDING RULE (Zahid, 2026-12-17): KISI AUR KI API CALL NAHI — agar
// uski API down ho gayi to hamara system toot jayega. Sirf bheje gaye
// scrapers (KumpulanScraper zip) se downloader PLATFORMS ko scrape karo:
// omdown.site, y2mate, getdl, ytdownloader.tech, SnapYT. Koi Lodearink, koi Minato, koi
// friends' API nahi. Direct YouTube bhi nahi (YT Music probe hata diya —
// Render IP par YouTube bot-check deta hai; yt-dlp sirf AAKHRI fallback
// hai, local engine). Har call scraping system se file deti hai:
// download link / download URL / direct file — WhatsApp bot mein use ho sake.
// Upstream links (googlevideo etc.) IP-locked hain — caller ko kabhi nahi
// milte; files hamesha isi server se aati hain (/api/proxy ya pipe).
//
// ?json=1 mode: JSON mein title, video_id, url, format aur download_url /
// stream_url milte hain — dono APNI URLs (file-mode endpoint / proxy token),
// raw upstream link kabhi nahi.
// Chains (har source browser-feel hai — headers, cookies, jitter — aur
// challenge milne par agle fallback par jata hai):
//   ytmp3:   1) omdown (direct scrape, MP3 320kbps)  2) y2mate (converter)
//            3) getdl (mp4 -> ffmpeg MP3)  4) ytdownloader.tech (portable
//            file URLs, resolve -> prepare -> poll)  5) SnapYT (platform scrape)
//            6) yt-dlp (LAST — local engine fallback)
//   tiktok:  1) yt-dlp TikTok (tikwm API hata di — teesri party ki API thi)
//   download: YouTube video -> omdown/y2mate/getdl/ytdownloader.tech/yt-dlp;
//             IG/FB/generic -> yt-dlp (1000+ sites)
//   Koi bhi platform ki ?url= (TikTok/IG/FB) YouTube endpoints par aaye to
//   universal /api/download par redirect hoti hai (307) — ek hi url param.
// BARI FILE (2026-12-17): 2.5 ghante ki video par file mode buffer/convert
//   NAHI karta — ytdownloader.tech ki signed file URL portable hai, is liye
//   bari file (video >100MB ya duration >30min) seedha PASSTHROUGH stream
//   hoti hai (streamUrl — TTFB fast, koi temp disk, koi convert timeout nahi).
//   Lambi audio (>30min) m4a passthrough hoti hai (format imaandari se 'm4a').
// STREAMING (2026-12-17): /api/proxy passthrough stream karta hai (streamUrl)
//   — pehla byte turant, browser player foran chalta hai. JSON ki stream_url
//   hamesha proxy token hoti hai (inline, browser mein play), download_url
//   hamesha file-mode endpoint (attachment, Content-Length + Range 206).
// DEAD / HATAYE GAYE: videodownloadertools (quota khatam), Lodearink
// omdown-wrap (teesri party ki API — rule ke khilaf, src/omdown.js delete),
// tikwm API (teesri party ki API), YT Music probe (direct YouTube).
const express = require('express');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const { ytId, isYtUrl, detectPlatform, safeFilename, fail, cacheGet, cacheSet } = require('./src/util');
const { streamToMp3, downloadFile, streamUrl } = require('./src/proxy');
const { snapyt } = require('./src/platforms/snapyt');
const { getMediaUrl, getInfo, pipeMedia, ytdlpAvailable, hasFfmpeg, ensureYtdlp, checkYtdlpFast, searchYtdlp } = require('./src/ytdlp');
const { streamCinemind } = require('./src/cinemind');
const { resolveOmdown, streamOmdownFormat } = require('./src/platforms/omdown');
const { convertY2mate } = require('./src/platforms/y2mate');
const { resolveGetdl } = require('./src/platforms/getdl');
const { resolveYtdownloader } = require('./src/platforms/ytdownloader');

process.on('unhandledRejection', (err) => console.error('[unhandledRejection]', err && err.message ? err.message : err));
process.on('uncaughtException', (err) => console.error('[uncaughtException]', err && err.message ? err.message : err));

const app = express();
const PORT = process.env.PORT || 3000;
app.set('trust proxy', 1);

// Rate limit: 60 req/min per IP on /api/* (health + home exempt)
const apiLimiter = rateLimit({ windowMs: 60 * 1000, limit: 60, standardHeaders: 'draft-6', legacyHeaders: false,
  handler: (req, res) => fail(res, 429, 'Too many requests — 60/min per IP. Retry after a minute.') });
app.use('/api', apiLimiter);

const HOME_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ZAHID API — Direct-File Downloader</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{background:#0a0a0a;color:#f2f2f2;font-family:system-ui,-apple-system,Segoe UI,Roboto,Arial,sans-serif;padding:20px 14px 60px}
.wrap{max-width:900px;margin:0 auto}
h1{color:#e11d2e;font-size:34px;letter-spacing:1px}
h1 span{color:#fff}
.sub{color:#aaa;margin:6px 0 20px}
.sub b{color:#e11d2e}
.card{background:#141414;border:1px solid #2a2a2a;border-radius:12px;padding:16px;margin:14px 0}
.card h2{font-size:17px;margin-bottom:6px}
.card h2 code{color:#ff5a68}
.card p{color:#bbb;font-size:14px;line-height:1.5}
.params{font-size:13px;color:#999;margin-top:8px;line-height:1.7}
.params code{background:#222;color:#ffb3b8;padding:1px 6px;border-radius:5px}
.links{margin-top:10px;font-size:14px}
.links a{color:#ff5a68;margin-right:14px}
input,select{width:100%;padding:11px;border-radius:8px;border:1px solid #333;background:#1c1c1c;color:#fff;font-size:15px;margin:6px 0}
button{background:#e11d2e;color:#fff;border:0;border-radius:8px;padding:11px 16px;font-size:15px;font-weight:700;margin:6px 6px 0 0;cursor:pointer}
button.ghost{background:#222;color:#fff;border:1px solid #444}
button:active{opacity:.8}
#out{margin-top:12px;font-size:14px;word-break:break-all}
#out a{color:#ff5a68;display:block;margin-top:6px}
.badge{display:inline-block;background:#1d5c2e;color:#bff0c8;border-radius:20px;padding:3px 10px;font-size:12px;margin-left:8px}
.note{color:#888;font-size:13px;line-height:1.6}
code.inline{background:#222;color:#ffb3b8;padding:1px 6px;border-radius:5px}
</style>
</head>
<body>
<div class="wrap">
<h1>ZAHID <span>API</span></h1>
<p class="sub">Direct-File Downloader — <b>no API key</b>, Minato-style. Gaana ya link do, <b>asal file</b> lo (MP3 / MP4). WhatsApp bot ke liye banayi gayi hai.</p>

<div class="card">
<h2>Try It Out <span class="badge">LIVE</span></h2>
<p>Gaane ka naam ya YouTube link likho, phir button dabao.</p>
<input id="q" placeholder="afsos  ya  YouTube / TikTok / IG link" value="afsos">
<select id="type"><option value="mp3">MP3 (audio)</option><option value="mp4">MP4 (video)</option></select>
<br>
<button onclick="go('json')">JSON dekho</button>
<button onclick="go('dl')">Download karo</button>
<button class="ghost" onclick="go('stream')">Stream karo</button>
<div id="out"></div>
</div>

<div class="card"><h2>GET <code>/health</code></h2><p>Server zinda hai ya nahi — yt-dlp aur ffmpeg ki status bhi deta hai.</p><div class="links"><a href="/health" target="_blank">Try: /health</a></div></div>

<div class="card"><h2>GET <code>/api/ytmp3</code></h2><p>YouTube MP3 — poori chain (omdown &rarr; y2mate &rarr; getdl &rarr; ytdownloader.tech &rarr; SnapYT &rarr; yt-dlp). Asal MP3 file milti hai.</p><div class="params">Params: <code>?q=gaane ka naam</code> ya <code>?url=YouTube link</code> &nbsp;•&nbsp; <code>&amp;json=1</code> = JSON (title + download_url + stream_url)</div><div class="links"><a href="/api/ytmp3?q=afsos&amp;json=1" target="_blank">JSON example</a><a href="/api/ytmp3?q=afsos" target="_blank">Download example</a></div></div>

<div class="card"><h2>GET <code>/api/ytdownloader</code></h2><p>YouTube downloader — poori chain, MP3 + MP4 dono. <b>Recommended</b> endpoint. Kisi bhi platform ki <code>?url=</code> bhi chalti hai (YouTube nahi ho to universal downloader par jati hai). Bari video (100 MB se zyada ya 30 min se lambi) passthrough stream hoti hai — Render par convert/buffer nahi hoti.</p><div class="params">Params: <code>?q=</code> (YouTube search) ya <code>?url=</code> (kisi bhi platform ki link) &nbsp;•&nbsp; <code>&amp;type=mp3|mp4</code> (default mp3) &nbsp;•&nbsp; <code>&amp;json=1</code> = JSON</div><div class="links"><a href="/api/ytdownloader?q=afsos&amp;json=1" target="_blank">JSON example</a><a href="/api/ytdownloader?q=afsos&amp;type=mp4" target="_blank">MP4 example</a></div></div>

<div class="card"><h2>GET <code>/api/ytdl</code></h2><p>Sirf ytdownloader.tech engine — portable file URLs (browser + bot dono se khulti hain).</p><div class="params">Params: <code>?q=</code> ya <code>?url=</code> &nbsp;•&nbsp; <code>&amp;type=mp3|mp4</code> &nbsp;•&nbsp; <code>&amp;json=1</code> = JSON</div><div class="links"><a href="/api/ytdl?q=afsos&amp;json=1" target="_blank">JSON example</a><a href="/api/ytdl?q=afsos" target="_blank">Download example</a></div></div>

<div class="card"><h2>GET <code>/api/omdown</code></h2><p>Sirf omdown.site — MP3 320kbps + MP4 1080p tak.</p><div class="params">Params: <code>?q=</code> ya <code>?url=</code> &nbsp;•&nbsp; <code>&amp;type=mp3|mp4</code> &nbsp;•&nbsp; <code>&amp;json=1</code> = JSON</div><div class="links"><a href="/api/omdown?q=afsos&amp;json=1" target="_blank">JSON example</a></div></div>

<div class="card"><h2>GET <code>/api/y2mate</code></h2><p>Sirf y2mate (y2-mate.sc) — MP3 + MP4 converter.</p><div class="params">Params: <code>?q=</code> ya <code>?url=</code> &nbsp;•&nbsp; <code>&amp;type=mp3|mp4</code> &nbsp;•&nbsp; <code>&amp;json=1</code> = JSON</div><div class="links"><a href="/api/y2mate?q=afsos&amp;json=1" target="_blank">JSON example</a></div></div>

<div class="card"><h2>GET <code>/api/getdl</code></h2><p>Sirf getdl.space — MP3 (ffmpeg se) + MP4.</p><div class="params">Params: <code>?q=</code> ya <code>?url=</code> &nbsp;•&nbsp; <code>&amp;type=mp3|mp4</code> &nbsp;•&nbsp; <code>&amp;json=1</code> = JSON</div><div class="links"><a href="/api/getdl?q=afsos&amp;json=1" target="_blank">JSON example</a></div></div>

<div class="card"><h2>GET <code>/api/snapyt</code></h2><p>Sirf SnapYT — MP3 + MP4 (Cloudflare challenge aane par 502 de sakta hai).</p><div class="params">Params: <code>?q=</code> ya <code>?url=</code> &nbsp;•&nbsp; <code>&amp;type=mp3|mp4</code> &nbsp;•&nbsp; <code>&amp;json=1</code> = JSON</div><div class="links"><a href="/api/snapyt?q=afsos&amp;json=1" target="_blank">JSON example</a></div></div>

<div class="card"><h2>GET <code>/api/tiktok</code></h2><p>TikTok video — no-watermark MP4, direct file.</p><div class="params">Params: <code>?url=TikTok video link</code> &nbsp;•&nbsp; <code>&amp;json=1</code> = JSON</div><div class="links"><a href="/api/tiktok?url=https%3A%2F%2Fwww.tiktok.com%2F%40abcnews%2Fvideo%2F7629844827114425630&amp;json=1" target="_blank">JSON example</a></div></div>

<div class="card"><h2>GET <code>/api/download</code></h2><p>Universal downloader — YouTube (audio/video), TikTok, Instagram, Facebook, aur 1000+ sites (yt-dlp).</p><div class="params">Params: <code>?url=media link</code> &nbsp;•&nbsp; <code>&amp;type=video|audio</code> (default video) &nbsp;•&nbsp; <code>&amp;json=1</code> = JSON</div><div class="links"><a href="/api/download?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3D2FhgKp_lfJQ&amp;type=video&amp;json=1" target="_blank">JSON example</a></div></div>

<div class="card"><h2>GET <code>/api/proxy</code></h2><p>Stream proxy — kisi bhi media URL ko inline stream karta hai (browser mein hi khul kar play ho). Range / seek support karta hai.</p><div class="params">Params: <code>?url=media link</code> ya <code>?id=token</code> (JSON ki stream_url se) &nbsp;•&nbsp; <code>&amp;filename=</code> &nbsp;•&nbsp; <code>&amp;type=audio/mpeg</code></div><div class="links"><a href="/api/proxy?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3D2FhgKp_lfJQ" target="_blank">Example (YouTube URL proxy nahi karta — direct media URL do)</a></div></div>

<div class="card"><h2>GET <code>/api/cinemind</code></h2><p>MovieBox media proxy (GZMovieBox / cinemind) — <b>sirf MovieBox</b> stream/download URLs ke liye. Aam URL par 502 milega.</p><div class="params">Params: <code>?url=MovieBox media link</code></div><div class="links"><a href="/api/cinemind?url=https%3A%2F%2Fexample.com%2Fmovie.mp4" target="_blank">Example</a></div></div>

<div class="card"><h2>GET <code>/api/cinemind-download</code></h2><p>MovieBox media download — attachment ke saath (naam + quality ke saath).</p><div class="params">Params: <code>?url=MovieBox media link</code> &nbsp;•&nbsp; <code>&amp;name=Movie</code> &nbsp;•&nbsp; <code>&amp;quality=720p</code></div><div class="links"><a href="/api/cinemind-download?url=https%3A%2F%2Fexample.com%2Fmovie.mp4&amp;name=Movie&amp;quality=720p" target="_blank">Example</a></div></div>

<p class="note">JSON mode (<code class="inline">&amp;json=1</code>) mein har endpoint <code class="inline">download_url</code> (click karte hi downloading) aur <code class="inline">stream_url</code> (click karte hi browser mein play) deta hai — dono <b>is server ki apni URLs</b> hoti hain, raw upstream link kabhi nahi. <code class="inline">stream_url</code> passthrough stream karti hai — pehla byte turant, browser player foran chalta hai. Bari file (video 100 MB se zyada ya 30 min se lambi audio/video) par <code class="inline">passthrough: true</code> aata hai — wo file Render par convert/buffer nahi hoti, seedha stream hoti hai (lambi audio m4a milti hai, MP3 nahi). Rate limit: 60 requests/min per IP. Kisi aur ki API call nahi hoti — sirf scraping.</p>
</div>
<script>
function val(){var v=document.getElementById('q').value.trim();return v;}
function isUrl(v){return v.indexOf('http://')===0||v.indexOf('https://')===0;}
function go(kind){
  var v=val(); if(!v){document.getElementById('out').innerHTML='Pehle gaane ka naam ya link likho.';return;}
  var t=document.getElementById('type').value;
  var base='/api/ytdownloader?'+(isUrl(v)?'url='+encodeURIComponent(v):'q='+encodeURIComponent(v))+'&type='+t;
  var out=document.getElementById('out');
  if(kind==='json'){window.open(base+'&json=1','_blank');out.innerHTML='<a href="'+base+'&json=1" target="_blank">JSON: '+base+'&json=1</a>';}
  else if(kind==='dl'){window.open(base,'_blank');out.innerHTML='<a href="'+base+'" target="_blank">Download: '+base+'</a>';}
  else{var s='/api/proxy?url='+encodeURIComponent(location.origin+base);window.open(s,'_blank');out.innerHTML='<a href="'+s+'" target="_blank">Stream: '+s+'</a>';}
}
</script>
</body>
</html>`;

app.get('/', (req, res) => res.type('html').send(HOME_HTML));
app.get('/health', async (req, res) => {
  // Fast check only — keep-alive ping kabhi binary download trigger na kare.
  const ytdlp = await checkYtdlpFast();
  const ffmpeg = await hasFfmpeg();
  res.json({ status: true, ok: true, uptime_seconds: Math.round(process.uptime()), time: new Date().toISOString(),
    ytdlp_available: ytdlp.available, ytdlp_version: ytdlp.version, ffmpeg_available: ffmpeg });
});

// --- resolve a query or URL to a YouTube videoId + title ---
async function resolveYouTube(q, url) {
  if (url && isYtUrl(url)) {
    const id = ytId(url);
    if (!id) throw Object.assign(new Error('Valid YouTube URL do'), { status: 400 });
    return { videoId: id, title: null, url: `https://www.youtube.com/watch?v=${id}` };
  }
  const query = String(q || url || '').trim();
  if (!query) throw Object.assign(new Error('q ya url do'), { status: 400 });
  // Search resolver: yt-dlp ytsearch (LOCAL engine — kisi aur ki API nahi).
  // YT Music search API hata di gayi hai (direct YouTube hit).
  const results = await searchYtdlp(query);
  if (!results.length) throw Object.assign(new Error('Koi video nahi mili'), { status: 404 });
  return { videoId: results[0].videoId, title: results[0].title, url: results[0].url };
}
function sendJsonMeta(res, meta) { return res.json({ status: true, creator: 'ZAIDI', ...meta }); }
// Upstream URL ko kabhi caller ko mat do (IP-locked hota hai):
// server-side token mein save karo, sirf /api/proxy?id=... wapas do.
// extraHeaders: platform ki session headers (jaise omdown ki om_sec
// cookie) — token fetch karte waqt wahi headers lagte hain.
function fileLink(fileUrl, extraHeaders) {
  const id = crypto.randomBytes(12).toString('hex');
  cacheSet('dl:' + id, extraHeaders ? { url: fileUrl, headers: extraHeaders } : fileUrl, 3600 * 1000);
  return `/api/proxy?id=${id}`;
}
// Caller ko hamesha APNI direct-file URL do — raw upstream URL kabhi nahi
// (googlevideo/CDN links IP-locked hote hain, doosri machine par 403 dete hain).
// download_url = isi service ka file-mode endpoint (kholo to asal file milegi),
// stream_url  = isi service ka Range-capable proxy link (token, 1 ghanta valid),
// file        = download_url hi (pehle wale callers ke liye, ab absolute).
function baseUrl(req) {
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  return `${proto}://${req.get('host')}`;
}
function ownLinks(req, fileModePath, tokenPath) {
  const base = baseUrl(req);
  return {
    download_url: base + fileModePath,
    stream_url: base + (tokenPath || fileModePath),
    file: base + fileModePath,
  };
}


// --- reusable chain runner (named endpoints + /api/ytmp3 + /api/download) ---
// Har attempt ek function hai: ctx ({videoId, title, url, type, isJson}) lo,
// resolve karo, aur { title, format, filename, source, streamToken, serve }
// wapas do. serve(req, res) file-mode mein asal file stream karta hai.
// JSON mode mein serve call NAHI hota — sirf meta wapas jata hai, jismein
// download_url hamesha APNI file-mode URL hoti hai (named endpoint ki khud
// ki path), raw upstream URL kabhi nahi.
async function runChain(req, res, { videoId, title, url, type, attempts, fileModePath, failMsg, preYtdl }) {
  const isJson = req.query.json === '1';
  const errors = [];
  for (const attempt of attempts) {
    try {
      const r = await attempt({ videoId, title, url, type, isJson, preYtdl });
      if (!r) { errors.push('no result'); continue; }
      // JSON: stream_url hamesha proxy token (inline — browser mein play),
      // kabhi file-mode URL nahi (wo attachment hoti hai). attempt apni
      // upstream file URL r.streamUrl mein de (signed, portable) to us ka
      // token banta hai; r.streamToken ho to wahi use hota hai.
      if (isJson) return sendJsonMeta(res, { title: r.title, video_id: videoId, url, format: r.format, filename: r.filename, source: r.source,
        ...(r.meta || {}),
        ...ownLinks(req, fileModePath, r.streamToken || (r.streamUrl ? fileLink(r.streamUrl, r.streamHeaders) : undefined)) });
      await r.serve(req, res);
      return;
    } catch (e) { errors.push(e.message); }
  }
  return fail(res, 502, failMsg + errors.join(' | '));
}
function parseType(req) {
  const t = String(req.query.type || 'mp3').toLowerCase();
  if (t !== 'mp3' && t !== 'mp4') return null;
  return t;
}

// --- attempt builders (ek platform = ek attempt) ---
async function attemptOmdown(ctx) {
  const om = await resolveOmdown(ctx.url);
  const fmt = ctx.type === 'mp4' ? om.pickVideo(720) : om.pickAudio();
  if (!fmt) throw new Error('omdown: ' + (ctx.type === 'mp4' ? 'video' : 'audio') + ' format nahi mila');
  const name = safeFilename(ctx.title || om.title || ctx.videoId, ctx.type);
  return { title: ctx.title || om.title, format: ctx.type, filename: name, source: 'omdown',
    // stream_url ke liye upstream URL + resolve wali cookie (omdown stream
    // URL IP+cookie locked hoti hai — token mein headers save hote hain,
    // /api/proxy wahi jar se fetch karta hai).
    streamUrl: fmt.downloadUrl, streamHeaders: om.jar && om.jar.size ? { Cookie: om.jar.header() } : undefined,
    serve: (req, res) => streamOmdownFormat(req, res, om, fmt, { filename: name, contentType: ctx.type === 'mp4' ? 'video/mp4' : 'audio/mpeg' }) };
}
async function attemptY2mate(ctx) {
  const conv = await convertY2mate(ctx.videoId, ctx.type);
  if (!conv || !conv.downloadUrl) throw new Error('y2mate: downloadURL nahi mili');
  const name = safeFilename(ctx.title || conv.title || ctx.videoId, ctx.type);
  return { title: ctx.title || conv.title, format: ctx.type, filename: name, source: 'y2mate',
    streamUrl: conv.downloadUrl,
    serve: (req, res) => downloadFile(req, res, conv.downloadUrl, { filename: name, contentType: ctx.type === 'mp4' ? 'video/mp4' : 'audio/mpeg', referer: 'https://y2-mate.sc/' }) };
}
async function attemptGetdl(ctx) {
  const g = await resolveGetdl(ctx.url);
  if (ctx.type === 'mp4') {
    const video = g.pickVideo();
    if (!video) throw new Error('getdl: video format nahi mila');
    const name = safeFilename(ctx.title || g.title || ctx.videoId, 'mp4');
    return { title: ctx.title || g.title, format: 'mp4', filename: name, source: 'getdl',
      streamUrl: video.downloadUrl,
      serve: (req, res) => downloadFile(req, res, video.downloadUrl, { filename: name, contentType: 'video/mp4', referer: 'https://getdl.space/' }) };
  }
  const audio = g.pickAudio();
  if (!audio) throw new Error('getdl: audio format nahi mila');
  const ffmpeg = await hasFfmpeg();
  const ext = ffmpeg ? 'mp3' : 'mp4';
  const name = safeFilename(ctx.title || g.title || ctx.videoId, ext);
  return { title: ctx.title || g.title, format: ext, filename: name, source: 'getdl',
    // stream_url: getdl ki audio bhi wahi mp4 file hai (itag 18) — browser
    // us ko video ki tarah play karta hai (audio sunai deti hai).
    streamUrl: audio.downloadUrl,
    serve: (req, res) => ffmpeg
      ? streamToMp3(req, res, audio.downloadUrl, { filename: name, referer: 'https://getdl.space/' })
      : downloadFile(req, res, audio.downloadUrl, { filename: name, contentType: 'video/mp4', referer: 'https://getdl.space/' }) };
}
// BARI FILE ka rule (2026-12-17, Zahid ki 2.5 ghante wali video fail hui):
// file mode pehle poori file buffer/convert karta tha (temp file + ffmpeg)
// — lambi video par minutes lagte, temp disk bhar jati, convert timeout
// (180s) aata. Is liye ytdownloader.tech ki file par:
//   * video sizeBytes > 100 MB  =>  PASSTHROUGH (streamUrl — signed file URL
//     portable hai, seedha stream hoti hai; Render par kuch buffer/convert
//     nahi hota, TTFB ~1-2s, user ki apni internet speed se download/stream)
//   * audio duration > 30 min (1800s)  =>  m4a PASSTHROUGH (ffmpeg convert
//     nahi — format imaandari se 'm4a' bataya jata hai, 'mp3' nahi)
// Chhoti files pehle jaisi hi — buffered downloadFile / streamToMp3
// (Content-Length + Range 206, Android Download Manager ke liye).
// JSON mein extra fields: duration_seconds, size_bytes (video, jab maloom
// ho), passthrough: true (bari file) — shape ke baaki fields wahi hain.
// streamUrl: upstream signed file URL — JSON ki stream_url is ka proxy
// token banti hai (inline passthrough, browser mein turant play).
const BIG_VIDEO_BYTES = 100 * 1024 * 1024;
const BIG_AUDIO_SECONDS = 1800;
async function attemptYtdownloader(ctx) {
  const y = ctx.preYtdl || await resolveYtdownloader(ctx.url);
  const metaBase = { duration_seconds: y.durationSeconds || undefined };
  if (ctx.type === 'mp4') {
    const video = await y.ensureVideo(720);
    const name = safeFilename(ctx.title || y.title || ctx.videoId, 'mp4');
    const meta = { ...metaBase, size_bytes: video.sizeBytes || undefined };
    if (video.sizeBytes && video.sizeBytes > BIG_VIDEO_BYTES) {
      meta.passthrough = true;
      return { title: ctx.title || y.title, format: 'mp4', filename: name, source: 'ytdownloader', meta,
        streamUrl: video.downloadUrl,
        serve: (req, res) => streamUrl(req, res, video.downloadUrl, { filename: name, contentType: 'video/mp4', referer: 'https://ytdownloader.tech/' }) };
    }
    return { title: ctx.title || y.title, format: 'mp4', filename: name, source: 'ytdownloader', meta,
      streamUrl: video.downloadUrl,
      serve: (req, res) => downloadFile(req, res, video.downloadUrl, { filename: name, contentType: 'video/mp4', referer: 'https://ytdownloader.tech/' }) };
  }
  const audio = await y.ensureAudio();
  if ((y.durationSeconds || 0) > BIG_AUDIO_SECONDS) {
    const name = safeFilename(ctx.title || y.title || ctx.videoId, 'm4a');
    return { title: ctx.title || y.title, format: 'm4a', filename: name, source: 'ytdownloader',
      meta: { ...metaBase, passthrough: true },
      streamUrl: audio.downloadUrl,
      serve: (req, res) => streamUrl(req, res, audio.downloadUrl, { filename: name, contentType: 'audio/mp4', referer: 'https://ytdownloader.tech/' }) };
  }
  const ffmpeg = await hasFfmpeg();
  const ext = ffmpeg ? 'mp3' : 'm4a';
  const name = safeFilename(ctx.title || y.title || ctx.videoId, ext);
  return { title: ctx.title || y.title, format: ext, filename: name, source: 'ytdownloader',
    meta: metaBase, streamUrl: audio.downloadUrl,
    serve: (req, res) => ffmpeg
      ? streamToMp3(req, res, audio.downloadUrl, { filename: name, referer: 'https://ytdownloader.tech/' })
      : downloadFile(req, res, audio.downloadUrl, { filename: name, contentType: 'audio/mp4', referer: 'https://ytdownloader.tech/' }) };
}
async function attemptSnapyt(ctx) {
  const s = await snapyt(ctx.url);
  let fmt = null;
  if (ctx.type === 'mp3') {
    fmt = s.formats.find((f) => f.is_mp3 && (f.download_url || f.stream_url))
      || s.formats.find((f) => (f.kind || '').includes('audio') && (f.download_url || f.stream_url));
  } else {
    fmt = s.formats.find((f) => !f.is_mp3 && (f.download_url || f.stream_url) && ((f.kind || '').includes('video') || f.resolution))
      || s.formats.find((f) => !f.is_mp3 && (f.download_url || f.stream_url));
  }
  if (!fmt) throw new Error('snapyt: ' + ctx.type + ' format nahi mila');
  const fileUrl = fmt.download_url || fmt.stream_url;
  const name = safeFilename(ctx.title || s.title || ctx.videoId, ctx.type);
  return { title: ctx.title || s.title, format: ctx.type, filename: name, source: 'snapyt', streamToken: fileLink(fileUrl),
    serve: (req, res) => downloadFile(req, res, fileUrl, { filename: name, contentType: ctx.type === 'mp4' ? 'video/mp4' : 'audio/mpeg', referer: 'https://www.snapyt.app/' }) };
}
async function attemptYtdlp(ctx) {
  if (!(await ytdlpAvailable())) throw new Error('ytdlp: binary nahi mili');
  const kind = ctx.type === 'mp4' ? 'video' : 'audio';
  const ext = ctx.type === 'mp4' ? 'mp4' : ((await hasFfmpeg()) ? 'mp3' : 'm4a');
  let t = ctx.title;
  let streamToken;
  if (ctx.isJson) {
    const fileUrl = await getMediaUrl(ctx.url, kind);
    streamToken = fileLink(fileUrl);
    if (!t) { try { t = (await getInfo(ctx.url)).title || ctx.videoId; } catch {} }
  }
  const name = safeFilename(t || ctx.videoId, ext);
  return { title: t, format: ext, filename: name, source: 'ytdlp', streamToken,
    serve: (req, res) => pipeMedia(ctx.url, kind, res, { filename: name }) };
}

// GET /api/ytmp3?q= | ?url=  -> direct MP3 file
// Chain (platform scrapes pehle, direct YouTube AAKHRI):
//   1) omdown (direct scrape, MP3 320kbps)  2) y2mate (converter)
//   3) getdl (mp4 -> ffmpeg MP3)  4) ytdownloader.tech (portable file URLs)
//   5) SnapYT (platform scrape)  6) yt-dlp (LAST — local engine fallback)
app.get('/api/ytmp3', async (req, res) => {
  try {
    // YouTube nahi ho to universal downloader par bhejo (ek hi url param).
    const rawUrl = String(req.query.url || '').trim();
    if (rawUrl && !isYtUrl(rawUrl) && !req.query.q) {
      return res.redirect(307, `/api/download?url=${encodeURIComponent(rawUrl)}&type=audio${req.query.json === '1' ? '&json=1' : ''}`);
    }
    const { videoId, title, url } = await resolveYouTube(req.query.q, req.query.url);
    await runChain(req, res, { videoId, title, url, type: 'mp3',
      attempts: [attemptOmdown, attemptY2mate, attemptGetdl, attemptYtdownloader, attemptSnapyt, attemptYtdlp],
      fileModePath: `/api/ytmp3?url=${encodeURIComponent(url)}`,
      failMsg: 'MP3 nahi mila — sab sources fail: ' });
  } catch (e) { return fail(res, e.status || 502, e.message); }
});

// GET /api/tiktok?url=  -> direct no-watermark MP4 file
// Chain: yt-dlp TikTok (tikwm API HATA DI — teesri party ki API thi,
// Zahid ka rule; yt-dlp TikTok live test mein 3.9 MB MP4 deta hai)
app.get('/api/tiktok', async (req, res) => {
  try {
    const url = String(req.query.url || '').trim();
    if (!/^https?:\/\/([\w-]+\.)?tiktok\.com\//i.test(url)) return fail(res, 400, 'Valid TikTok URL do');
    const errors = [];
    try {
      if (await ytdlpAvailable()) {
        if (req.query.json === '1') {
          const fileUrl = await getMediaUrl(url, 'video');
          const name = safeFilename('tiktok', 'mp4');
          return sendJsonMeta(res, { title: null, url, format: 'mp4', filename: name, source: 'ytdlp',
            ...ownLinks(req, `/api/tiktok?url=${encodeURIComponent(url)}`, fileLink(fileUrl)) });
        }
        await pipeMedia(url, 'video', res, { filename: safeFilename('tiktok', 'mp4') });
        return;
      }
      errors.push('ytdlp: binary nahi mili');
    } catch (e) { errors.push('ytdlp: ' + e.message); }
    return fail(res, 502, 'TikTok video nahi mili: ' + errors.join(' | '));
  } catch (e) { return fail(res, e.status || 502, e.message); }
});

// GET /api/download?url= [&type=audio|video]  -> universal direct file
app.get('/api/download', async (req, res) => {
  try {
    const url = String(req.query.url || '').trim();
    const type = String(req.query.type || 'video').toLowerCase();
    if (!/^https?:\/\//i.test(url)) return fail(res, 400, 'url do');
    const platform = detectPlatform(url);
    if (platform === 'youtube') {
      if (type === 'audio') return res.redirect(307, `/api/ytmp3?url=${encodeURIComponent(url)}${req.query.json === '1' ? '&json=1' : ''}`);
      const id = ytId(url);
      if (!id) return fail(res, 400, 'Valid YouTube URL do');
      const fileModePath = `/api/download?url=${encodeURIComponent(url)}&type=video`;
      await runChain(req, res, { videoId: id, title: null, url, type: 'mp4',
        attempts: [attemptOmdown, attemptY2mate, attemptGetdl, attemptYtdownloader, attemptYtdlp],
        fileModePath, failMsg: 'YouTube video nahi mili: ' });
      return;
    }
    if (platform === 'tiktok') return res.redirect(307, `/api/tiktok?url=${encodeURIComponent(url)}${req.query.json === '1' ? '&json=1' : ''}`);
    // Instagram / Facebook / generic: yt-dlp (1000+ sites)
    try {
      if (!(await ytdlpAvailable())) throw new Error('yt-dlp binary nahi mili');
      if (req.query.json === '1') {
        const info = await getInfo(url);
        const pick = type === 'audio'
          ? info.formats.find((f) => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none'))
          : info.formats.filter((f) => f.vcodec && f.vcodec !== 'none').sort((a, b) => Math.abs((a.height || 0) - 720) - Math.abs((b.height || 0) - 720))[0];
        if (!pick) throw new Error('koi usable format nahi mila');
        return sendJsonMeta(res, { title: info.title, platform, url, format: pick.ext || 'mp4', filename: safeFilename(info.title || platform, pick.ext || 'mp4'), source: 'ytdlp',
          ...ownLinks(req, `/api/download?url=${encodeURIComponent(url)}&type=${type}`, fileLink(pick.url)) });
      }
      await pipeMedia(url, type === 'audio' ? 'audio' : 'video', res, { filename: safeFilename(platform, type === 'audio' ? 'mp3' : 'mp4') });
      return;
    } catch (e) { return fail(res, 502, 'Download nahi mila: ' + e.message); }
  } catch (e) { return fail(res, e.status || 502, e.message); }
});


// --- Named platform endpoints (naam ke hisab se, alag alag) ---
// Har endpoint ek hi platform use karta hai (MP3 + MP4 dono, ?type=mp3|mp4,
// default mp3). /api/ytdownloader poori chain hai (omdown -> y2mate ->
// getdl -> ytdownloader.tech -> SnapYT -> yt-dlp LAST). JSON mode mein download_url hamesha is
// endpoint ki APNI file-mode URL hoti hai (raw upstream link kabhi nahi).
async function namedEndpoint(req, res, attempts) {
  try {
    const type = parseType(req);
    if (!type) return fail(res, 400, 'type mp3 ya mp4 do');
    // Koi bhi platform ki URL: YouTube nahi ho to universal downloader par
    // bhejo — ek hi ?url= param har platform ke liye (ytdownloader.tech
    // sirf YouTube karta hai, live verify: TikTok/IG/FB par "That does not
    // look like a YouTube video link" deta hai; TikTok/IG/FB yt-dlp se hote
    // hain — /api/download dekho). ?q= sirf YouTube search ke liye hai.
    const rawUrl = String(req.query.url || '').trim();
    if (rawUrl && !isYtUrl(rawUrl) && !req.query.q) {
      return res.redirect(307, `/api/download?url=${encodeURIComponent(rawUrl)}&type=${type === 'mp4' ? 'video' : 'audio'}${req.query.json === '1' ? '&json=1' : ''}`);
    }
    const { videoId, title, url } = await resolveYouTube(req.query.q, req.query.url);
    const fileModePath = `${req.path}?url=${encodeURIComponent(url)}&type=${type}`;
    await runChain(req, res, { videoId, title, url, type, attempts, fileModePath,
      failMsg: (type === 'mp4' ? 'Video' : 'MP3') + ' nahi mila: ' });
  } catch (e) { return fail(res, e.status || 502, e.message); }
}
app.get('/api/omdown', (req, res) => namedEndpoint(req, res, [attemptOmdown]));
app.get('/api/y2mate', (req, res) => namedEndpoint(req, res, [attemptY2mate]));
app.get('/api/getdl', (req, res) => namedEndpoint(req, res, [attemptGetdl]));
app.get('/api/ytdl', (req, res) => namedEndpoint(req, res, [attemptYtdownloader]));
app.get('/api/snapyt', (req, res) => namedEndpoint(req, res, [attemptSnapyt]));
app.get('/api/ytdownloader', (req, res) => namedEndpoint(req, res, [attemptOmdown, attemptY2mate, attemptGetdl, attemptYtdownloader, attemptSnapyt, attemptYtdlp]));

// GET /api/proxy?url=  -> STREAM proxy (passthrough, INLINE — browser mein
// khul kar play ho, download NA ho). Pehla byte turant milta hai (koi poori
// file buffer nahi hoti — pehle downloadFile buffer karta tha, 3 MB gaane
// par bhi 10+ second lagte the). Upstream Content-Length / Range mile to
// forward hote hain; ytdownloader.tech Range ignore karta hai (200 + poori
// file) — browser phir bhi progressive play karta hai (moov/faststart aage
// hota hai). /api/proxy?id= token bhi yahi passthrough use karta hai.
app.get('/api/proxy', async (req, res) => {
  try {
    let url = String(req.query.url || '').trim();
    let proxyHeaders = null;
    if (req.query.id) {
      const stored = cacheGet('dl:' + String(req.query.id));
      if (!stored) return fail(res, 404, 'Download link expire ho gaya — dobara request karo');
      if (typeof stored === 'object') { url = stored.url || ''; proxyHeaders = stored.headers || null; }
      else url = stored;
    }
    if (!/^https?:\/\//i.test(url)) return fail(res, 400, 'url do');
    await streamUrl(req, res, url, { filename: req.query.filename || undefined, contentType: req.query.type || undefined, headers: proxyHeaders || undefined, disposition: 'inline' });
  } catch (e) { return fail(res, e.status || 502, 'Proxy fail: ' + e.message); }
});

// GET /api/cinemind?url=  -> MovieBox media URL via Cinemind (GZMovieBox) proxy
// GET /api/cinemind-download?url=&name=&quality=  -> same, attachment download
// SIRF MovieBox URLs: aam URL par Cinemind khud 502 deta hai, wo exact pass-through hota hai.
app.get('/api/cinemind', async (req, res) => {
  try { await streamCinemind(req, res, String(req.query.url || '').trim(), {}); }
  catch (e) { return fail(res, e.status || 502, 'Cinemind fail: ' + e.message); }
});
app.get('/api/cinemind-download', async (req, res) => {
  try { await streamCinemind(req, res, String(req.query.url || '').trim(), { download: true, name: req.query.name, quality: req.query.quality }); }
  catch (e) { return fail(res, e.status || 502, 'Cinemind fail: ' + e.message); }
});

app.use((req, res) => fail(res, 404, 'Endpoint nahi mila'));

// v3: startup par binary self-heal — binary na ho to GitHub se download karo,
// phir hi listen karo. Download fail ho to bhi server chalta hai (fallbacks
// try honge), lekin log mein saaf likha hoga.
(async () => {
  try {
    const ok = await ensureYtdlp();
    console.log('[startup] yt-dlp available: ' + ok + ', ffmpeg available: ' + (await hasFfmpeg()));
  } catch (e) {
    console.error('[startup] yt-dlp self-heal error: ' + (e && e.message ? e.message : e));
  }
  app.listen(PORT, () => console.log(`zahid-direct-file-api listening on :${PORT}`));
})();
