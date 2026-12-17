'use strict';
// omdown.site DIRECT scrape — platform scrape, NO third-party API.
// Zahid ka standing rule (2026-12-17): kisi aur ki API call nahi — sirf
// bheje gaye scrapers (KumpulanScraper zip) se platforms ko scrape karo.
// Ye module zip ke scrape-omdown.js ka port hai, CURRENT site flow ke
// saath (live verify 2026-12-17, is VM se):
//
//   1) GET /en — om_sec cookie plant hoti hai (307 / -> /en).
//   2) POST /en/ Next-Action: <resolveMediaAction id> body [url, platform,
//      locale] — seedha URL string, KOI signed payload nahi, KOI session
//      activation nahi (zip wala activateSession flow AB khatam — bundle
//      mein activateSessionAction hai hi nahi; purana FALLBACK action ID
//      40010ff2... "Server action not found" 404 deta hai).
//   3) Jawab React Flight text hota hai — parse karke result.data milta
//      hai: title, durationLabel, formats[] (video 1080p..144p, audio MP3
//      320kbps, thumbnail) — har format ki downloadUrl
//      /api/media/stream?token=... hoti hai.
//   4) Stream URL om_sec cookie + ORIGINAL IP se bandhi hoti hai — is
//      liye file HAMESHA isi server se fetch hoti hai (resolve wali hi
//      cookie jar), caller ko sirf hamari URL milti hai.
//
// Action ID: bundle se discover hoti hai (exact regex — zip wala loose
// regex galat ID pakadta tha: recordCompletedDownloadAction ki ID ko
// "resolve" samajh leta tha). Current ID (2026-12-17):
//   70b6099d8c2707e51cbe673d182dc951591280b368
// ID badle to discover dobara chalti hai (ACTION_NOT_FOUND par).
// No new dependencies — axios + cheerio only. Koi secret / key nahi.
const axios = require('axios');
const cheerio = require('cheerio');
const { bufferStreamToTemp, serveFile } = require('../proxy');

const BASE = 'https://www.omdown.site';
const UA =
  'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
const COMMON_HEADERS = {
  'User-Agent': UA,
  'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
  'sec-ch-ua': '"Chromium";v="120", "Not:A-Brand";v="24"',
  'sec-ch-ua-mobile': '?1',
  'sec-ch-ua-platform': '"Android"',
};
const SEC_FETCH_HEADERS = {
  'sec-fetch-site': 'same-origin',
  'sec-fetch-mode': 'cors',
  'sec-fetch-dest': 'empty',
  'sec-fetch-user': '?1',
};
// Current resolveMediaAction ID (2026-12-17) — discover fail ho to fallback.
const FALLBACK_RESOLVE_ID = '70b6099d8c2707e51cbe673d182dc951591280b368';
let cachedResolveId = null;

// --- cookie jar (per resolve call, fresh session) ---
function newJar() {
  const jar = new Map();
  return {
    header() { return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '); },
    store(res) {
      const sc = res.headers && res.headers['set-cookie'];
      if (!sc) return;
      for (const c of (Array.isArray(sc) ? sc : [sc])) {
        const pair = String(c).split(';')[0];
        const i = pair.indexOf('=');
        if (i > 0) jar.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
      }
    },
    get size() { return jar.size; },
  };
}
function makeClient(jar) {
  const client = axios.create({ timeout: 30000, maxRedirects: 5, decompress: true, validateStatus: () => true, transformResponse: [(d) => d] });
  return {
    async request(config) {
      const headers = { ...(config.headers || {}) };
      if (jar.size) headers.Cookie = jar.header();
      const res = await client.request({ ...config, headers });
      jar.store(res);
      return res;
    },
  };
}

// --- React Flight parser (zip se port) ---
function parseFlight(text) {
  const chunks = {};
  let i = 0;
  while (i < text.length) {
    const j = text.indexOf(':', i);
    if (j < 0) break;
    const id = text.slice(i, j);
    if (id === '') { const nl = text.indexOf('\n', j + 1); i = nl < 0 ? text.length : nl + 1; continue; }
    const tag = text[j + 1];
    if (tag === 'T') {
      const comma = text.indexOf(',', j + 2);
      const len = parseInt(text.slice(j + 2, comma), 16);
      chunks[id] = text.slice(comma + 1, comma + 1 + len);
      i = comma + 1 + len;
      if (text[i] === '\n') i++;
    } else {
      const nl = text.indexOf('\n', j + 1);
      chunks[id] = text.slice(j + 1, nl < 0 ? text.length : nl);
      i = nl < 0 ? text.length : nl + 1;
    }
  }
  return chunks;
}
function resolveFlightValue(v, chunks) {
  if (typeof v === 'string') {
    if (v === '$undefined') return undefined;
    if (v[0] === '$') {
      if (v[1] === '$') return v.slice(1);
      const id = v[1] === '@' ? v.slice(2) : v.slice(1);
      if (Object.prototype.hasOwnProperty.call(chunks, id)) return resolveFlightValue(chunks[id], chunks);
      return v;
    }
    return v;
  }
  if (Array.isArray(v)) return v.map((x) => resolveFlightValue(x, chunks));
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v)) out[k] = resolveFlightValue(v[k], chunks);
    return out;
  }
  return v;
}
function extractActionResult(text) {
  const chunks = parseFlight(text);
  if (!('1' in chunks)) return null;
  let v = chunks['1'];
  if (typeof v === 'string') {
    const start = v.indexOf('{');
    if (start < 0) return null;
    try { v = JSON.parse(v.slice(start)); } catch { return null; }
  }
  return resolveFlightValue(v, chunks);
}

// --- resolveMediaAction ID discover (bundle se, EXACT label match) ---
async function discoverResolveId(client) {
  const home = await client.request({ method: 'GET', url: BASE + '/en', headers: { ...COMMON_HEADERS } });
  const $ = cheerio.load(String(home.data || ''));
  const srcs = $('script[src]').map((_, el) => $(el).attr('src')).get().filter((s) => s && s.startsWith('/_next/'));
  // Exact: ID ke baad callServer + findSourceMapURL + "resolveMediaAction" —
  // loose window wala regex galat (recordCompletedDownloadAction ki) ID deta tha.
  const re = /createServerReference\)\("([0-9a-f]{40})",c\.callServer,void 0,c\.findSourceMapURL,"resolveMediaAction"\)/;
  for (const src of srcs) {
    try {
      const r = await client.request({ method: 'GET', url: BASE + src, headers: { ...COMMON_HEADERS } });
      const m = String(r.data || '').match(re);
      if (m) { cachedResolveId = m[1]; return m[1]; }
    } catch { /* next bundle */ }
  }
  return null;
}

function absUrl(u) {
  if (!u || typeof u !== 'string') return u;
  if (/^https?:\/\//i.test(u)) return u;
  if (u.startsWith('/')) return BASE + u;
  return u;
}
function qualityScore(fmt) {
  const s = `${fmt.quality || ''} ${fmt.label || ''} ${fmt.id || ''}`.toLowerCase();
  if (/4k|2160/.test(s)) return 2160;
  if (/2k|1440/.test(s)) return 1440;
  let q = 0;
  const p = s.match(/(\d{3,4})\s*p\b/);
  if (p) q = parseInt(p[1], 10);
  else if (/original|hd|highest/.test(s)) q = 1080;
  if (fmt.kind === 'audio') {
    const k = s.match(/(\d{2,3})\s*kbps/);
    q = k ? parseInt(k[1], 10) : q || 128;
  }
  return q;
}
function pickBest(formats, kind) {
  const list = (formats || []).filter((f) => f.kind === kind && f.downloadUrl);
  if (!list.length) return null;
  return list.reduce((best, cur) => (qualityScore(cur) > qualityScore(best) ? cur : best));
}

// Resolve a media URL via omdown.site directly.
// Returns { title, duration, thumbnail, platform, formats, jar } — jar
// stream ke liye chahiye (om_sec cookie + IP lock).
async function resolveOmdown(rawUrl, platform = 'YouTube', locale = 'en') {
  const jar = newJar();
  const client = makeClient(jar);
  // 1) homepage — cookie plant karo (307 / -> /en follow hota hai)
  await client.request({ method: 'GET', url: BASE + '/en', headers: { ...COMMON_HEADERS } });
  const headers = {
    ...COMMON_HEADERS, ...SEC_FETCH_HEADERS,
    Accept: 'text/x-component',
    'Content-Type': 'text/plain;charset=UTF-8',
    Origin: BASE,
    Referer: BASE + '/en',
  };
  async function callResolve(actionId) {
    const res = await client.request({
      method: 'POST', url: BASE + '/en/',
      headers: { ...headers, 'Next-Action': actionId },
      data: JSON.stringify([String(rawUrl).trim(), platform, locale]),
    });
    return { status: res.status, headers: res.headers, result: extractActionResult(String(res.data || '')) };
  }
  let actionId = cachedResolveId || FALLBACK_RESOLVE_ID;
  let out = await callResolve(actionId);
  if (out.headers && (out.headers['x-nextjs-action-not-found'] || /Server action not found/i.test(String(out.result || '')))) {
    const found = await discoverResolveId(client);
    if (!found) throw new Error('omdown: resolve action ID nahi mili (site badal gayi?)');
    actionId = found;
    out = await callResolve(actionId);
  }
  const result = out.result;
  if (!result) throw new Error('omdown: khaali jawab (HTTP ' + out.status + ')');
  if (!result.success) throw new Error('omdown: ' + (result.error || 'resolve fail'));
  const data = result.data || {};
  const formats = (data.formats || []).map((f) => ({
    id: f.id, label: f.label, kind: f.kind, quality: f.quality,
    ext: f.ext || null, downloadUrl: absUrl(f.downloadUrl),
  }));
  return {
    title: data.title || null,
    duration: data.durationLabel || null,
    thumbnail: absUrl(data.thumbnailUrl) || null,
    platform: data.platform || platform,
    formats,
    jar,
    pickAudio: () => pickBest(formats, 'audio'),
    pickVideo: (maxH) => {
      const vids = formats.filter((f) => f.kind === 'video' && f.downloadUrl);
      if (!vids.length) return null;
      const pool = maxH ? vids.filter((f) => qualityScore(f) <= maxH) : vids;
      const list = pool.length ? pool : vids;
      return list.reduce((best, cur) => (qualityScore(cur) > qualityScore(best) ? cur : best));
    },
  };
}

// Resolve wali hi cookie jar se format ki file stream karo (IP+cookie lock).
// Content-type check: audio/video na ho to JSON error body padh kar throw karo.
async function streamOmdownFormat(req, res, session, format, opts = {}) {
  const url = format.downloadUrl;
  const jar = session.jar;
  const headers = {
    'User-Agent': UA, Accept: '*/*', 'Accept-Encoding': 'identity',
    Referer: BASE + '/en',
  };
  if (jar && jar.size) headers.Cookie = jar.header();
  let upstream;
  try {
    upstream = await axios.get(url, {
      headers, responseType: 'stream', timeout: 120000, maxRedirects: 5, validateStatus: () => true,
    });
  } catch (e) {
    throw new Error('omdown: ' + (e && e.message ? e.message : 'fetch error'));
  }
  const status = upstream.status;
  const ct = String(upstream.headers['content-type'] || '');
  if (status !== 200 && status !== 206) {
    let body = '';
    try { body = await new Promise((resolve) => { let b = ''; upstream.data.on('data', (d) => { b += d.toString(); if (b.length > 2000) { try { upstream.data.destroy(); } catch {} resolve(b); } }); upstream.data.on('end', () => resolve(b)); upstream.data.on('error', () => resolve(b)); }); } catch {}
    throw new Error('omdown: HTTP ' + status + (body ? ' — ' + body.trim().slice(0, 200) : ''));
  }
  if (!/^(audio|video|image)\//i.test(ct)) {
    let body = '';
    try { body = await new Promise((resolve) => { let b = ''; upstream.data.on('data', (d) => { b += d.toString(); if (b.length > 2000) { try { upstream.data.destroy(); } catch {} resolve(b); } }); upstream.data.on('end', () => resolve(b)); upstream.data.on('error', () => resolve(b)); }); } catch {}
    throw new Error('omdown: media nahi mili (content-type ' + (ct || 'unknown') + ')' + (body ? ' — ' + body.trim().slice(0, 200) : ''));
  }
  // Temp file mein buffer karo, phir serveFile() Content-Length + Range
  // (206) ke saath de — seedha pipe chunked hota tha (bina length), Android
  // Download Manager us par 0.0 B Paused dikhata tha (live proof 2026-12-17).
  // Range serveFile() local temp se poora karta hai (upstream Range forward
  // nahi — omdown stream URL IP+cookie locked hoti hai).
  const { path: tmp } = await bufferStreamToTemp(upstream.data);
  return serveFile(req, res, tmp, { filename: opts.filename, contentType: opts.contentType || ct });
}

module.exports = { resolveOmdown, streamOmdownFormat };
