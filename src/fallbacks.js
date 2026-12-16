'use strict';
// TikTok via tikwm.com — free public API, no key.
// Browser-feel: rotated browser headers + session cookie jar (homepage prime),
// challenge detection (Cloudflare 403/challenge -> ChallengeError, caller
// agle fallback par jata hai).
// NOTE: videodownloadertools (aioFetch) yahan se HATA diya gaya hai — uska
// RapidAPI quota khatam hai ("exceeded MONTHLY quota, BASIC"), har call 500
// deta hai. Uski jagah yt-dlp hai (src/ytdlp.js) — wo YouTube/TikTok/IG/FB
// sab ke liye generic fallback hai.
const { browserGet, primeSession, jitter } = require('./browser');
const { cacheGet, cacheSet } = require('./util');

async function tikwm(tiktokUrl) {
  const key = 'tikwm:' + tiktokUrl;
  const hit = cacheGet(key);
  if (hit) return hit;
  await primeSession('https://www.tikwm.com/', { source: 'tikwm' });
  await jitter(200, 600);
  const res = await browserGet(`https://www.tikwm.com/api/?hd=1&url=${encodeURIComponent(tiktokUrl)}`, {
    source: 'tikwm', timeout: 30000, ajax: true, mobile: true,
    headers: { Referer: 'https://www.tikwm.com/' },
  });
  let data;
  try { data = typeof res.data === 'string' ? JSON.parse(res.data) : res.data; }
  catch { throw new Error('tikwm: non-JSON jawab'); }
  const d = data && data.data;
  if (data.code !== 0 || !d) throw new Error('tikwm: video not found or private');
  const abs = (u) => (!u ? null : u.startsWith('http') ? u : 'https://www.tikwm.com' + u);
  const out = {
    id: d.id, title: d.title || '', duration: d.duration, cover: abs(d.cover),
    author: { name: d.author?.nickname || null, username: d.author?.unique_id || null },
    videoHd: abs(d.hdplay), videoSd: abs(d.play), videoWm: abs(d.wmplay), audio: abs(d.music),
  };
  cacheSet(key, out, 3600 * 1000);
  return out;
}
module.exports = { tikwm };
