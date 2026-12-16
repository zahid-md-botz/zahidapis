'use strict';
// ZAHID Direct-File API — Render backend.
// Minato-style: endpoints return the ACTUAL FILE (mp3/mp4), not a JSON link.
// No API key (free, Zahid's decision). No friends' APIs. No hardcoded tokens.
// Upstream links (googlevideo etc.) are IP-locked — they are NEVER returned
// to the caller; files are always streamed through this server (/api/proxy).
const express = require('express');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const { ytId, isYtUrl, detectPlatform, safeFilename, fail, cacheGet, cacheSet } = require('./src/util');
const { streamUrl, bestAudioFormat, bestVideoFormat } = require('./src/proxy');
const { searchMusic, probePlayer } = require('./src/ytmusic');
const { snapyt } = require('./src/snapyt');
const { aioFetch, tikwm } = require('./src/fallbacks');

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
  endpoints: ['/health', '/api/ytmp3?q=|url=', '/api/tiktok?url=', '/api/download?url=', '/api/proxy?url='],
  note: 'Direct file, Minato-style. No API key.' }));
app.get('/health', (req, res) => res.json({ status: true, ok: true, uptime_seconds: Math.round(process.uptime()), time: new Date().toISOString() }));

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

// GET /api/ytmp3?q= | ?url=  -> direct MP3 file
// Chain: 1) SnapYT mp3  2) YT Music player audio  3) videodownloadertools audio
app.get('/api/ytmp3', async (req, res) => {
  try {
    const { videoId, title, url } = await resolveYouTube(req.query.q, req.query.url);
    const errors = [];
    // 1) SnapYT
    try {
      const s = await snapyt(url);
      const mp3 = s.formats.find((f) => f.is_mp3 && (f.download_url || f.stream_url));
      const audio = mp3 || s.formats.find((f) => (f.kind || '').includes('audio') && (f.download_url || f.stream_url));
      if (audio) {
        const fileUrl = audio.download_url || audio.stream_url;
        const name = safeFilename(title || s.title || videoId, 'mp3');
        if (req.query.json === '1') return sendJsonMeta(res, { title: title || s.title, video_id: videoId, file: fileLink(fileUrl), filename: name, source: 'snapyt' });
        await streamUrl(req, res, fileUrl, { filename: name, contentType: 'audio/mpeg', referer: 'https://www.snapyt.app/' }); return;
      }
    } catch (e) { errors.push('snapyt: ' + e.message); }
    // 2) YT Music player
    try {
      const probe = await probePlayer(videoId);
      const best = probe && bestAudioFormat(probe.formats);
      if (best && best.url) {
        const name = safeFilename(title || probe.title || videoId, 'mp3');
        if (req.query.json === '1') return sendJsonMeta(res, { title: title || probe.title, video_id: videoId, file: fileLink(best.url), filename: name, source: 'ytmusic-' + probe.client });
        await streamUrl(req, res, best.url, { filename: name, contentType: 'audio/mpeg' }); return;
      }
    } catch (e) { errors.push('ytmusic: ' + e.message); }
    // 3) videodownloadertools
    try {
      const a = await aioFetch(url);
      const audio = a.medias.find((m) => m.ext === 'mp3' || m.type === 'audio');
      if (audio) {
        const name = safeFilename(title || a.title || videoId, 'mp3');
        if (req.query.json === '1') return sendJsonMeta(res, { title: title || a.title, video_id: videoId, file: fileLink(audio.url), filename: name, source: 'aio' });
        await streamUrl(req, res, audio.url, { filename: name, contentType: 'audio/mpeg' }); return;
      }
    } catch (e) { errors.push('aio: ' + e.message); }
    return fail(res, 502, 'MP3 nahi mila — sab sources fail: ' + errors.join(' | '));
  } catch (e) { return fail(res, e.status || 502, e.message); }
});

// GET /api/tiktok?url=  -> direct no-watermark MP4 file
// Chain: 1) tikwm hdplay  2) videodownloadertools video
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
        if (req.query.json === '1') return sendJsonMeta(res, { title: t.title, video_id: t.id, author: t.author, file: fileLink(fileUrl), filename: name, source: 'tikwm' });
        await streamUrl(req, res, fileUrl, { filename: name, contentType: 'video/mp4', referer: 'https://www.tikwm.com/' }); return;
      }
    } catch (e) { errors.push('tikwm: ' + e.message); }
    try {
      const a = await aioFetch(url);
      const vid = a.medias.find((m) => m.ext === 'mp4' || m.type === 'video');
      if (vid) {
        const name = safeFilename(a.title || 'tiktok', 'mp4');
        if (req.query.json === '1') return sendJsonMeta(res, { title: a.title, file: fileLink(vid.url), filename: name, source: 'aio' });
        await streamUrl(req, res, vid.url, { filename: name, contentType: 'video/mp4' }); return;
      }
    } catch (e) { errors.push('aio: ' + e.message); }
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
      if (type === 'audio') return res.redirect(307, `/api/ytmp3?url=${encodeURIComponent(url)}`);
      const id = ytId(url);
      if (!id) return fail(res, 400, 'Valid YouTube URL do');
      const errors = [];
      try {
        const s = await snapyt(url);
        const want = parseInt(String(req.query.quality || '720').replace(/[^0-9]/g, ''), 10) || 720;
        const vids = s.formats.filter((f) => (f.kind || '').includes('video') && (f.download_url || f.stream_url));
        vids.sort((a, b) => Math.abs((parseInt((a.resolution || '').replace(/[^0-9]/g, ''), 10) || 0) - want) - Math.abs((parseInt((b.resolution || '').replace(/[^0-9]/g, ''), 10) || 0) - want));
        if (vids[0]) {
          const fileUrl = vids[0].download_url || vids[0].stream_url;
          const name = safeFilename(s.title || id, 'mp4');
          if (req.query.json === '1') return sendJsonMeta(res, { title: s.title, video_id: id, file: fileLink(fileUrl), filename: name, source: 'snapyt' });
          await streamUrl(req, res, fileUrl, { filename: name, contentType: 'video/mp4', referer: 'https://www.snapyt.app/' }); return;
        }
      } catch (e) { errors.push('snapyt: ' + e.message); }
      try {
        const probe = await probePlayer(id);
        const best = probe && bestVideoFormat(probe.formats, 720);
        if (best && best.url) {
          const name = safeFilename(probe.title || id, 'mp4');
          if (req.query.json === '1') return sendJsonMeta(res, { title: probe.title, video_id: id, file: fileLink(best.url), filename: name, source: 'ytmusic-' + probe.client });
          await streamUrl(req, res, best.url, { filename: name, contentType: 'video/mp4' }); return;
        }
      } catch (e) { errors.push('ytmusic: ' + e.message); }
      return fail(res, 502, 'YouTube video nahi mili: ' + errors.join(' | '));
    }
    if (platform === 'tiktok') return res.redirect(307, `/api/tiktok?url=${encodeURIComponent(url)}`);
    // Instagram / Facebook / generic: videodownloadertools
    try {
      const a = await aioFetch(url);
      const pick = type === 'audio'
        ? a.medias.find((m) => m.ext === 'mp3' || m.type === 'audio')
        : a.medias.find((m) => m.ext === 'mp4' || m.type === 'video') || a.medias[0];
      if (pick) {
        const ext = pick.ext || (type === 'audio' ? 'mp3' : 'mp4');
        const name = safeFilename(a.title || platform, ext);
        if (req.query.json === '1') return sendJsonMeta(res, { title: a.title, platform, file: fileLink(pick.url), filename: name, source: 'aio' });
        await streamUrl(req, res, pick.url, { filename: name, contentType: type === 'audio' ? 'audio/mpeg' : 'video/mp4' }); return;
      }
    } catch (e) { return fail(res, 502, 'Download nahi mila: ' + e.message); }
    return fail(res, 502, 'Is URL ke liye koi file nahi mili');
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

app.use((req, res) => fail(res, 404, 'Endpoint nahi mila'));
app.listen(PORT, () => console.log(`zahid-direct-file-api listening on :${PORT}`));
