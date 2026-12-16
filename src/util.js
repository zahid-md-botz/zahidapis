'use strict';
// Shared helpers: UA, metadata cache (1-6h, metadata ONLY — never file bytes),
// YouTube ID / platform detection, safe filenames.
const dns = require('dns').promises;

const UA_DESKTOP = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const UA_MOBILE = 'Mozilla/5.0 (Linux; Android 10; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';

// --- in-memory metadata cache ---
const cache = new Map(); // key -> { exp, value }
function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.exp) { cache.delete(key); return null; }
  return hit.value;
}
function cacheSet(key, value, ttlMs = 3 * 3600 * 1000) {
  if (cache.size > 500) cache.clear();
  cache.set(key, { exp: Date.now() + ttlMs, value });
}

function safeFilename(name, ext) {
  const base = String(name || 'media').replace(/[\\/:*?"<>|]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80) || 'media';
  return `${base}.${ext}`;
}
function extOf(url, fallback = 'mp4') {
  try { const m = new URL(url).pathname.match(/\.([a-z0-9]{2,5})$/i); return m ? m[1].toLowerCase() : fallback; } catch { return fallback; }
}
function ytId(input) {
  const s = String(input || '');
  const m = s.match(/(?:v=|youtu\.be\/|shorts\/|embed\/|live\/|v\/)([A-Za-z0-9_-]{11})/);
  return m ? m[1] : null;
}
function isYtUrl(s) {
  return /^(https?:\/\/)?(www\.|m\.|music\.)?(youtube\.com|youtu\.be)\//i.test(String(s || '').trim());
}
function detectPlatform(rawUrl) {
  let host = '';
  try { host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, ''); } catch { return 'unknown'; }
  if (/(^|\.)(youtube\.com|youtu\.be)$/.test(host)) return 'youtube';
  if (/(^|\.)tiktok\.com$/.test(host) || host === 'vt.tiktok.com') return 'tiktok';
  if (/(^|\.)(instagram\.com|facebook\.com|fb\.watch)$/.test(host)) return host.includes('instagram') ? 'instagram' : 'facebook';
  if (/(^|\.)(x\.com|twitter\.com)$/.test(host)) return 'twitter';
  return 'generic';
}
// SSRF guard for /api/proxy: block localhost / private / link-local IPs.
async function assertPublicUrl(rawUrl) {
  let u;
  try { u = new URL(rawUrl); } catch { throw new Error('Invalid URL'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('Only http/https allowed');
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host === 'metadata.google.internal') throw new Error('Blocked host');
  try {
    const addrs = await dns.lookup(host, { all: true });
    for (const a of addrs) {
      const ip = a.address;
      if (ip.startsWith('127.') || ip.startsWith('10.') || ip.startsWith('192.168.') ||
          /^172\.(1[6-9]|2[0-9]|3[01])\./.test(ip) || ip.startsWith('169.254.') || ip === '::1')
        throw new Error('Blocked private IP');
    }
  } catch (e) { if (/Blocked/.test(e.message)) throw e; /* DNS fail = let fetch decide */ }
  return u;
}
function fail(res, status, message) {
  return res.status(status).json({ status: false, creator: 'ZAIDI', message });
}
module.exports = { UA_DESKTOP, UA_MOBILE, cacheGet, cacheSet, safeFilename, extOf, ytId, isYtUrl, detectPlatform, assertPublicUrl, fail };
