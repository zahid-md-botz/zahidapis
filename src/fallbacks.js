'use strict';
// Fallback sources — own scraping / free public APIs, no friend APIs, no keys.
// 1) videodownloadertools.com fetch_api.php (from ZAHID-API scrape-aio.js):
//    POST url -> {title, thumbnail, medias: [{url, extension, type, quality}]}
//    NOTE: its RapidAPI quota sometimes runs out -> returns status "failed".
// 2) tikwm.com — TikTok no-watermark (from ZAHID-API api/ttdl.js):
//    GET https://www.tikwm.com/api/?hd=1&url=... -> data {play, hdplay, wmplay, music}
const axios = require('axios');
const { UA_MOBILE, cacheGet, cacheSet } = require('./util');

async function aioFetch(mediaUrl) {
  const key = 'aio:' + mediaUrl;
  const hit = cacheGet(key);
  if (hit) return hit;
  const body = new URLSearchParams(); body.append('url', mediaUrl);
  const res = await axios.post('https://www.videodownloadertools.com/fetch_api.php', body.toString(), {
    timeout: 45000,
    headers: { 'User-Agent': UA_MOBILE, 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', Accept: 'application/json, text/plain, */*', Referer: 'https://www.videodownloadertools.com/', Origin: 'https://www.videodownloadertools.com', 'X-Requested-With': 'XMLHttpRequest' },
    validateStatus: (s) => s >= 200 && s < 500,
  });
  const data = typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
  const medias = (data.medias || data.links || data.data || []).map((m) => ({
    url: m.url || m.link || m.download_url || '', ext: (m.extension || m.ext || m.format || '').toString().toLowerCase(),
    type: (m.type || m.mediaType || '').toString().toLowerCase(), quality: m.quality || m.label || null,
  })).filter((m) => m.url);
  if (!medias.length) throw new Error('videodownloadertools: ' + (data.message || data.error || 'no media'));
  const out = { title: data.title || null, thumbnail: data.thumbnail || data.picture || null, medias };
  cacheSet(key, out, 3600 * 1000);
  return out;
}

async function tikwm(tiktokUrl) {
  const key = 'tikwm:' + tiktokUrl;
  const hit = cacheGet(key);
  if (hit) return hit;
  const res = await axios.get(`https://www.tikwm.com/api/?hd=1&url=${encodeURIComponent(tiktokUrl)}`, { timeout: 30000 });
  const d = res.data && res.data.data;
  if (res.data.code !== 0 || !d) throw new Error('tikwm: video not found or private');
  const abs = (u) => (!u ? null : u.startsWith('http') ? u : 'https://www.tikwm.com' + u);
  const out = {
    id: d.id, title: d.title || '', duration: d.duration, cover: abs(d.cover),
    author: { name: d.author?.nickname || null, username: d.author?.unique_id || null },
    videoHd: abs(d.hdplay), videoSd: abs(d.play), videoWm: abs(d.wmplay), audio: abs(d.music),
  };
  cacheSet(key, out, 3600 * 1000);
  return out;
}
module.exports = { aioFetch, tikwm };
