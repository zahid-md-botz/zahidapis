'use strict';
// Browser-feel layer — Cloudflare / bot-check bypass helpers.
//
// Zahid ka note: Render IP khud masla nahi hai (dost ki site bhi Render par
// thi aur chalti thi) — masla request fingerprint ka hai. Is liye har source
// ko real browser jaisa banaya jata hai:
//  - full browser headers (UA rotation, Sec-CH-UA, Sec-Fetch-*, Referer, Origin)
//  - session cookie jar (pehle site ka homepage kholo, cookies lo, phir API call)
//  - keep-alive agents (HTTP/1.1; axios HTTP/2 nahi karta — jahan possible
//    hota wahan keep-alive use hota hai, HTTP/2 ka daawa nahi kiya jata)
//  - request delays / jitter taake bot jaisa pattern na lage
// Challenge handling: hCaptcha / Turnstile / Cloudflare challenge page mile
// to ChallengeError phenko — caller us source ko skip karke agle fallback
// par jata hai. Koi captcha token code mein hardcode NAHI hai; agar koi
// source token mangta hai to wo sirf env var se aata hai (neeche dekho).
const axios = require('axios');
const http = require('http');
const https = require('https');

// --- User-Agent rotation (desktop Chrome, real versions) ---
const UA_POOL = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
];
const UA_MOBILE_POOL = [
  'Mozilla/5.0 (Linux; Android 10; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
];
function randomUA(mobile = false) {
  const pool = mobile ? UA_MOBILE_POOL : UA_POOL;
  return pool[Math.floor(Math.random() * pool.length)];
}
function chromeMajor(ua) {
  const m = String(ua || '').match(/Chrome\/(\d+)/);
  return m ? m[1] : '126';
}
function platformOf(ua) {
  if (/Windows NT/.test(ua)) return '"Windows"';
  if (/Macintosh/.test(ua)) return '"macOS"';
  if (/Android/.test(ua)) return '"Android"';
  if (/iPhone/.test(ua)) return '"iOS"';
  return '"Linux"';
}

// --- Full browser headers for one request ---
function browserHeaders(opts = {}) {
  const ua = opts.ua || randomUA(opts.mobile);
  const mobile = /Mobile|Android|iPhone/.test(ua);
  const major = chromeMajor(ua);
  const h = {
    'User-Agent': ua,
    'Accept-Language': 'en-US,en;q=0.9',
    'Accept-Encoding': 'gzip, deflate, br',
    'Sec-CH-UA': `"Google Chrome";v="${major}", "Chromium";v="${major}", "Not-A.Brand";v="99"`,
    'Sec-CH-UA-Mobile': mobile ? '?1' : '?0',
    'Sec-CH-UA-Platform': platformOf(ua),
    Connection: 'keep-alive',
  };
  if (opts.navigation) {
    h.Accept = 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8';
    h['Sec-Fetch-Dest'] = 'document';
    h['Sec-Fetch-Mode'] = 'navigate';
    h['Sec-Fetch-Site'] = opts.fetchSite || 'none';
    h['Sec-Fetch-User'] = '?1';
    h['Upgrade-Insecure-Requests'] = '1';
  } else {
    h.Accept = opts.accept || 'application/json, text/plain, */*';
    h['Sec-Fetch-Dest'] = opts.fetchDest || 'empty';
    h['Sec-Fetch-Mode'] = opts.fetchMode || 'cors';
    h['Sec-Fetch-Site'] = opts.fetchSite || 'same-origin';
    if (opts.ajax) h['X-Requested-With'] = 'XMLHttpRequest';
  }
  if (opts.referer) h.Referer = opts.referer;
  if (opts.origin) h.Origin = opts.origin;
  return h;
}

// --- Session cookie jar (per-host, in-memory) ---
class CookieJar {
  constructor() { this.store = new Map(); } // host -> Map(name -> value)
  storeFrom(host, setCookie) {
    if (!setCookie) return;
    const list = Array.isArray(setCookie) ? setCookie : [setCookie];
    let jar = this.store.get(host);
    if (!jar) { jar = new Map(); this.store.set(host, jar); }
    for (const c of list) {
      const pair = String(c).split(';')[0].trim();
      const eq = pair.indexOf('=');
      if (eq > 0) jar.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
  }
  headerFor(host) {
    const jar = this.store.get(host);
    if (!jar || !jar.size) return null;
    return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  has(host) { const j = this.store.get(host); return !!(j && j.size); }
}
const jar = new CookieJar();

// --- Keep-alive agents (HTTP/1.1 persistent connections) ---
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 32, timeout: 30000 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 32, timeout: 30000 });

// --- Challenge detection ---
// Cloudflare "Attention Required" / "Just a moment", Turnstile, hCaptcha.
const CHALLENGE_MARKERS = [
  /Attention Required/i, /Just a moment/i, /checking your browser/i,
  /cf-chl/i, /__cf_chl/i, /challenges\.cloudflare\.com/i,
  /turnstile/i, /cf-turnstile/i, /h-captcha/i, /hcaptcha/i,
  /Verify you are human/i, /are you a robot/i, /Please verify/i,
  /complete the security check/i, /unusual traffic/i,
];
function detectChallenge(status, headers, body) {
  const text = String(body || '').slice(0, 12000);
  const server = String((headers && (headers.server || headers.Server)) || '');
  const cfRay = headers && (headers['cf-ray'] || headers['CF-RAY']);
  let type = null;
  if (/turnstile|cf-turnstile/i.test(text)) type = 'cloudflare-turnstile';
  else if (/h-captcha|hcaptcha/i.test(text)) type = 'hcaptcha';
  else if (/Attention Required|Just a moment|checking your browser|cf-chl/i.test(text)) type = 'cloudflare-challenge';
  else if (/Verify you are human|are you a robot|Please verify|complete the security check/i.test(text)) type = 'captcha-challenge';
  if (!type) return { challenged: false, type: null };
  return { challenged: true, type, status, cloudflare: /cloudflare/i.test(server) || !!cfRay };
}

class ChallengeError extends Error {
  constructor(source, type, status) {
    super(`${source}: challenge/blocked (${type}, HTTP ${status}) — skipping to next fallback`);
    this.name = 'ChallengeError';
    this.isChallenge = true;
    this.challengeType = type;
    this.status = status;
  }
}

// --- Captcha token: env var ONLY, kabhi code mein hardcode nahi ---
// Koi source hCaptcha/Turnstile token mangta hai to uska token yahan se lo:
//   HCAPTCHA_TOKEN=...  ya  TURNSTILE_TOKEN=...
// Token set na ho to null milta hai aur source ko skip kar diya jata hai.
function captchaToken() {
  return process.env.HCAPTCHA_TOKEN || process.env.TURNSTILE_TOKEN || null;
}
function captchaFormFields() {
  const t = captchaToken();
  if (!t) return {};
  return { 'h-captcha-response': t, 'cf-turnstile-response': t, 'g-recaptcha-response': t };
}

// --- Delays / jitter (bot jaisa pattern na lage) ---
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (min = 250, max = 900) => sleep(min + Math.random() * (max - min));

// --- Browser-feel GET/POST with jar + challenge detection ---
async function browserGet(url, opts = {}) {
  const u = new URL(url);
  await jitter(opts.jitterMin ?? 150, opts.jitterMax ?? 600);
  const headers = Object.assign(browserHeaders(opts), opts.headers || {});
  const cookie = jar.headerFor(u.hostname);
  if (cookie) headers.Cookie = cookie;
  const res = await axios.get(url, {
    headers, timeout: opts.timeout || 20000, responseType: 'text',
    httpAgent, httpsAgent, maxRedirects: 5,
    validateStatus: () => true,
  });
  jar.storeFrom(u.hostname, res.headers['set-cookie']);
  const chk = detectChallenge(res.status, res.headers, res.data);
  if (chk.challenged) throw new ChallengeError(opts.source || u.hostname, chk.type, res.status);
  if (res.status === 403 || res.status === 503) throw new ChallengeError(opts.source || u.hostname, 'http-' + res.status + '-blocked', res.status);
  return res;
}
async function browserPost(url, data, opts = {}) {
  const u = new URL(url);
  await jitter(opts.jitterMin ?? 150, opts.jitterMax ?? 600);
  const headers = Object.assign(browserHeaders(opts), opts.headers || {});
  const cookie = jar.headerFor(u.hostname);
  if (cookie) headers.Cookie = cookie;
  const res = await axios.post(url, data, {
    headers, timeout: opts.timeout || 25000, responseType: 'text',
    httpAgent, httpsAgent, maxRedirects: 5,
    validateStatus: () => true,
  });
  jar.storeFrom(u.hostname, res.headers['set-cookie']);
  const chk = detectChallenge(res.status, res.headers, res.data);
  if (chk.challenged) throw new ChallengeError(opts.source || u.hostname, chk.type, res.status);
  if (res.status === 403 || res.status === 503) throw new ChallengeError(opts.source || u.hostname, 'http-' + res.status + '-blocked', res.status);
  return res;
}
// Pehle site ka homepage kholo (cookies + session lo), phir API call karo.
async function primeSession(baseUrl, opts = {}) {
  const u = new URL(baseUrl);
  if (jar.has(u.hostname) && !opts.force) return true;
  try {
    await browserGet(baseUrl, { ...opts, navigation: true, source: opts.source || u.hostname, jitterMin: 0, jitterMax: 100 });
    return jar.has(u.hostname);
  } catch (e) {
    if (e && e.isChallenge) throw e;
    return false; // homepage fail bhi ho to API try karni hai
  }
}

module.exports = {
  UA_POOL, UA_MOBILE_POOL, randomUA, browserHeaders, CookieJar, jar,
  httpAgent, httpsAgent, detectChallenge, ChallengeError,
  captchaToken, captchaFormFields, sleep, jitter,
  browserGet, browserPost, primeSession,
};
