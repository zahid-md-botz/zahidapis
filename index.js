'use strict';
// ZAHID Direct-File API — Render backend.
// Minato-style: endpoints return the ACTUAL FILE (mp3/mp4), not a JSON link.
// No API key (free, Zahid's decision). No friends' APIs. No hardcoded tokens.
// Upstream links (googlevideo etc.) are IP-locked — they are NEVER returned
// to the caller; files are always streamed through this server (/api/proxy),
// ya yt-dlp khud download karke pipe karta hai (download aur serve ek hi
// server/IP se — IP-lock ka sawal hi nahi).
//
// ?json=1 mode: JSON mein title, video_id, url, format aur download_url /
// stream_url milte hain — dono APNI URLs (file-mode endpoint / proxy token),
// raw googlevideo/CDN link kabhi nahi (IP-locked hota hai).
// Chains (har source browser-feel hai — headers, cookies, jitter — aur
// challenge milne par agle fallback par jata hai):
//   ytmp3:   1) yt-dlp (REAL mp3 agar ffmpeg ho, warna m4a)  2) YT Music probe
//            3) SnapYT (aakhri — Cloudflare challenge deta hai)
//   tiktok:  1) tikwm (no-watermark)  2) yt-dlp TikTok
//   download: YouTube -> yt-dlp, TikTok -> tikwm/yt-dlp, IG/FB/generic -> yt-dlp
// DEAD hata diye: videodownloadertools (quota khatam), y2mate (site key nahi deti).
const express = require('express');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const { ytId, isYtUrl, detectPlatform, safeFilename, fail, cacheGet, cacheSet } = require('./src/util');
const { streamUrl, bestAudioFormat, bestVideoFormat } = require('./src/proxy');
const { searchMusic, probePlayer } = require('./src/ytmusic');
const { snapyt } = require('./src/snapyt');
const { tikwm } = require('./src/fallbacks');
const { getMediaUrl, getInfo, pipeMedia, ytdlpAvailable, hasFfmpeg, ensureYtdlp, checkYtdlpFast } = require('./src/ytdlp');
const { streamCinemind } = require('./src/cinemind');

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
  endpoints: ['/health', '/api/ytmp3?q=|url=', '/api/tiktok?url=', '/api/download?url=', '/api/proxy?url=', '/api/cinemind?url=', '/api/cinemind-download?url='],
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
  const results = await searchMusic(query);
  if (!results.length) throw Object.assign(new Error('Koi video nahi mili'), { status: 404 });
  return { videoId: results[0].videoId, title: results[0].title, url: results[0].url };
}
function sendJsonMeta(res, meta) { return res.json({ status: true, creator: 'ZAIDI', ...meta }); }
// Upstream URL ko kabhi caller ko mat do (IP-locked hota hai):
// server-side token mein save karo, sirf /api/proxy?id=... wapas do.
function fileLink(fileUrl) {
  const id = crypto.randomBytes(12).toString('hex');
  cacheSet('dl:' + id, fileUrl, 3600 * 1000);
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

// GET /api/ytmp3?q= | ?url=  -> direct MP3 file
// Chain: 1) yt-dlp  2) YT Music player audio  3) SnapYT (last)
app.get('/api/ytmp3', async (req, res) => {
  try {
    const { videoId, title, url } = await resolveYouTube(req.query.q, req.query.url);
    const errors = [];
    // 1) yt-dlp (primary)
    try {
      if (await ytdlpAvailable()) {
        if (req.query.json === '1') {
          const fileUrl = await getMediaUrl(url, 'audio');
          const ext = (await hasFfmpeg()) ? 'mp3' : 'm4a';
          let t = title;
          if (!t) { try { t = (await getInfo(url)).title || videoId; } catch {} }
          const name = safeFilename(t || videoId, ext);
          return sendJsonMeta(res, { title: t, video_id: videoId, url, format: ext, filename: name, source: 'ytdlp',
            ...ownLinks(req, `/api/ytmp3?url=${encodeURIComponent(url)}`, fileLink(fileUrl)) });
        }
        const ext = (await hasFfmpeg()) ? 'mp3' : 'm4a';
        const name = safeFilename(title || videoId, ext);
        await pipeMedia(url, 'audio', res, { filename: name });
        return;
      }
      errors.push('ytdlp: binary nahi mili');
    } catch (e) { errors.push('ytdlp: ' + e.message); }
    // 2) YT Music player (m4a fallback — real mp3 nahi, is liye ext m4a)
    try {
      const probe = await probePlayer(videoId);
      const best = probe && bestAudioFormat(probe.formats);
      if (best && best.url) {
        const name = safeFilename(title || probe.title || videoId, 'm4a');
        if (req.query.json === '1') return sendJsonMeta(res, { title: title || probe.title, video_id: videoId, url, format: 'm4a', filename: name, source: 'ytmusic-' + probe.client,
          ...ownLinks(req, `/api/ytmp3?url=${encodeURIComponent(url)}`, fileLink(best.url)) });
        await streamUrl(req, res, best.url, { filename: name, contentType: 'audio/mp4' }); return;
      }
      if (probe) errors.push('ytmusic: usable audio format nahi mila');
    } catch (e) { errors.push('ytmusic: ' + e.message); }
    // 3) SnapYT (last resort — Cloudflare challenge aksar rokta hai)
    try {
      const s = await snapyt(url);
      const mp3 = s.formats.find((f) => f.is_mp3 && (f.download_url || f.stream_url));
      const audio = mp3 || s.formats.find((f) => (f.kind || '').includes('audio') && (f.download_url || f.stream_url));
      if (audio) {
        const fileUrl = audio.download_url || audio.stream_url;
        const name = safeFilename(title || s.title || videoId, 'mp3');
        if (req.query.json === '1') return sendJsonMeta(res, { title: title || s.title, video_id: videoId, url, format: 'mp3', filename: name, source: 'snapyt',
          ...ownLinks(req, `/api/ytmp3?url=${encodeURIComponent(url)}`, fileLink(fileUrl)) });
        await streamUrl(req, res, fileUrl, { filename: name, contentType: 'audio/mpeg', referer: 'https://www.snapyt.app/' }); return;
      }
    } catch (e) { errors.push('snapyt: ' + e.message); }
    return fail(res, 502, 'MP3 nahi mila — sab sources fail: ' + errors.join(' | '));
  } catch (e) { return fail(res, e.status || 502, e.message); }
});

// GET /api/tiktok?url=  -> direct no-watermark MP4 file
// Chain: 1) tikwm hdplay  2) yt-dlp TikTok
app.get('/api/tiktok', async (req, res) => {
  try {
    const url = String(req.query.url || '').trim();
    if (!/^https?:\/\/([\w-]+\.)?tiktok\.com\//i.test(url)) return fail(res, 400, 'Valid TikTok URL do');
    const errors = [];
    try {
      const t = await tikwm(url);
      const fileUrl = t.videoHd || t.videoSd;
      if (fileUrl) {
        const name = safeFilename(t.title || t.id || 'tiktok', 'mp4');
        if (req.query.json === '1') return sendJsonMeta(res, { title: t.title, video_id: t.id, author: t.author, url, format: 'mp4', filename: name, source: 'tikwm',
          ...ownLinks(req, `/api/tiktok?url=${encodeURIComponent(url)}`, fileLink(fileUrl)) });
        await streamUrl(req, res, fileUrl, { filename: name, contentType: 'video/mp4', referer: 'https://www.tikwm.com/' }); return;
      }
    } catch (e) { errors.push('tikwm: ' + e.message); }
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
      const errors = [];
      try {
        if (await ytdlpAvailable()) {
          if (req.query.json === '1') {
            const fileUrl = await getMediaUrl(url, 'video');
            let t = null; try { t = (await getInfo(url)).title || null; } catch {}
            return sendJsonMeta(res, { title: t, video_id: id, url, format: 'mp4', filename: safeFilename(t || id, 'mp4'), source: 'ytdlp',
              ...ownLinks(req, `/api/download?url=${encodeURIComponent(url)}&type=video`, fileLink(fileUrl)) });
          }
          await pipeMedia(url, 'video', res, { filename: safeFilename(id, 'mp4') });
          return;
        }
        errors.push('ytdlp: binary nahi mili');
      } catch (e) { errors.push('ytdlp: ' + e.message); }
      try {
        const probe = await probePlayer(id);
        const best = probe && bestVideoFormat(probe.formats, 720);
        if (best && best.url) {
          const name = safeFilename(probe.title || id, 'mp4');
          if (req.query.json === '1') return sendJsonMeta(res, { title: probe.title, video_id: id, url, format: 'mp4', filename: name, source: 'ytmusic-' + probe.client,
            ...ownLinks(req, `/api/download?url=${encodeURIComponent(url)}&type=video`, fileLink(best.url)) });
          await streamUrl(req, res, best.url, { filename: name, contentType: 'video/mp4' }); return;
        }
      } catch (e) { errors.push('ytmusic: ' + e.message); }
      return fail(res, 502, 'YouTube video nahi mili: ' + errors.join(' | '));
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

// GET /api/proxy?url=  -> generic stream proxy (Range support, no disk)
app.get('/api/proxy', async (req, res) => {
  try {
    let url = String(req.query.url || '').trim();
    if (req.query.id) {
      url = cacheGet('dl:' + String(req.query.id)) || '';
      if (!url) return fail(res, 404, 'Download link expire ho gaya — dobara request karo');
    }
    if (!/^https?:\/\//i.test(url)) return fail(res, 400, 'url do');
    await streamUrl(req, res, url, { filename: req.query.filename || undefined, contentType: req.query.type || undefined });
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
