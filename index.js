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
//   download: YouTube video -> omdown/y2mate/getdl/yt-dlp;
//             IG/FB/generic -> yt-dlp (1000+ sites)
// DEAD / HATAYE GAYE: videodownloadertools (quota khatam), Lodearink
// omdown-wrap (teesri party ki API — rule ke khilaf, src/omdown.js delete),
// tikwm API (teesri party ki API), YT Music probe (direct YouTube).
const express = require('express');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const { ytId, isYtUrl, detectPlatform, safeFilename, fail, cacheGet, cacheSet } = require('./src/util');
const { streamToMp3, downloadFile } = require('./src/proxy');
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

app.get('/', (req, res) => res.json({ status: true, creator: 'ZAIDI', service: 'zahid-direct-file-api',
  endpoints: ['/health', '/api/ytmp3?q=|url=', '/api/ytdownloader?q=|url=', '/api/omdown?q=|url=', '/api/y2mate?q=|url=', '/api/getdl?q=|url=', '/api/ytdl?q=|url=', '/api/snapyt?q=|url=', '/api/tiktok?url=', '/api/download?url=', '/api/proxy?url=', '/api/cinemind?url=', '/api/cinemind-download?url='],
  note: 'Direct file, Minato-style. No API key.' }));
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
async function runChain(req, res, { videoId, title, url, type, attempts, fileModePath, failMsg }) {
  const isJson = req.query.json === '1';
  const errors = [];
  for (const attempt of attempts) {
    try {
      const r = await attempt({ videoId, title, url, type, isJson });
      if (!r) { errors.push('no result'); continue; }
      if (isJson) return sendJsonMeta(res, { title: r.title, video_id: videoId, url, format: r.format, filename: r.filename, source: r.source,
        ...ownLinks(req, fileModePath, r.streamToken) });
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
    serve: (req, res) => streamOmdownFormat(req, res, om, fmt, { filename: name, contentType: ctx.type === 'mp4' ? 'video/mp4' : 'audio/mpeg' }) };
}
async function attemptY2mate(ctx) {
  const conv = await convertY2mate(ctx.videoId, ctx.type);
  if (!conv || !conv.downloadUrl) throw new Error('y2mate: downloadURL nahi mili');
  const name = safeFilename(ctx.title || conv.title || ctx.videoId, ctx.type);
  return { title: ctx.title || conv.title, format: ctx.type, filename: name, source: 'y2mate',
    serve: (req, res) => downloadFile(req, res, conv.downloadUrl, { filename: name, contentType: ctx.type === 'mp4' ? 'video/mp4' : 'audio/mpeg', referer: 'https://y2-mate.sc/' }) };
}
async function attemptGetdl(ctx) {
  const g = await resolveGetdl(ctx.url);
  if (ctx.type === 'mp4') {
    const video = g.pickVideo();
    if (!video) throw new Error('getdl: video format nahi mila');
    const name = safeFilename(ctx.title || g.title || ctx.videoId, 'mp4');
    return { title: ctx.title || g.title, format: 'mp4', filename: name, source: 'getdl',
      serve: (req, res) => downloadFile(req, res, video.downloadUrl, { filename: name, contentType: 'video/mp4', referer: 'https://getdl.space/' }) };
  }
  const audio = g.pickAudio();
  if (!audio) throw new Error('getdl: audio format nahi mila');
  const ffmpeg = await hasFfmpeg();
  const ext = ffmpeg ? 'mp3' : 'mp4';
  const name = safeFilename(ctx.title || g.title || ctx.videoId, ext);
  return { title: ctx.title || g.title, format: ext, filename: name, source: 'getdl',
    serve: (req, res) => ffmpeg
      ? streamToMp3(req, res, audio.downloadUrl, { filename: name, referer: 'https://getdl.space/' })
      : downloadFile(req, res, audio.downloadUrl, { filename: name, contentType: 'video/mp4', referer: 'https://getdl.space/' }) };
}
async function attemptYtdownloader(ctx) {
  const y = await resolveYtdownloader(ctx.url);
  if (ctx.type === 'mp4') {
    const video = await y.ensureVideo(720);
    const name = safeFilename(ctx.title || y.title || ctx.videoId, 'mp4');
    return { title: ctx.title || y.title, format: 'mp4', filename: name, source: 'ytdownloader',
      serve: (req, res) => downloadFile(req, res, video.downloadUrl, { filename: name, contentType: 'video/mp4', referer: 'https://ytdownloader.tech/' }) };
  }
  const audio = await y.ensureAudio();
  const ffmpeg = await hasFfmpeg();
  const ext = ffmpeg ? 'mp3' : 'm4a';
  const name = safeFilename(ctx.title || y.title || ctx.videoId, ext);
  return { title: ctx.title || y.title, format: ext, filename: name, source: 'ytdownloader',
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
        attempts: [attemptOmdown, attemptY2mate, attemptGetdl, attemptYtdlp],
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

// GET /api/proxy?url=  -> stream proxy (buffered, INLINE — browser mein
// khul kar play ho, download NA ho; Content-Length + Range/206 ke saath,
// taake browser player seek kar sake). Upstream (jaise ytdownloader.tech)
// Range ignore karta hai, is liye Range local temp file se poora hota hai.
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
    await downloadFile(req, res, url, { filename: req.query.filename || undefined, contentType: req.query.type || undefined, headers: proxyHeaders || undefined, disposition: 'inline' });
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
