'use strict';
// y2mate DIRECT scrape — platform scrape, NO third-party API.
// Zahid ka standing rule (2026-12-17): kisi aur ki API call nahi — sirf
// bheje gaye scrapers (KumpulanScraper zip) se platforms ko scrape karo.
// Ye module zip ke scrape-y2mate.js ka port hai, CURRENT site ke saath
// (live verify 2026-12-17, is VM se):
//
//   Site ab y2mate.gs NAHI — https://y2-mate.sc (gs 301 deta hai).
//   Flow: homepage -> y2mate.js (endpoint atob -> eta.<host>) + apiKey
//   -> auth -> init -> convert (redirect follow) -> poll progressURL
//   -> downloadURL (coccoo.etacloud.org, signed).
//
//   DO CHEEZEIN zip se mukhtalif hain (live test se sabit):
//   1) apiKey homepage mein obfuscated hai:
//      var apiKey = atob('LITERAL'.split('').reverse().join(''));
//      Asli key = atob(reverse(literal)) = "y2mate_..." — zip wala regex
//      sirf literal pakadta tha, auth fail hota. Yahan reverse+atob karte hain.
//   2) eta API ko browser headers CHAHIYE (Referer/Origin y2-mate.sc) —
//      bina headers ke nginx 403 deta hai (live test).
// Site info (host + key) 6 ghante cache hoti hai; auth fail ho to ek dafa
// dobara scrape karte hain. No new dependencies — axios + cheerio only.
// Koi secret / key hardcode nahi — key har dafa site se live nikalti hai.
const axios = require('axios');
const cheerio = require('cheerio');

const BASE = 'https://y2-mate.sc';
const UA =
  'Mozilla/5.0 (Linux; Android 10; Mobile) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
const HEADERS = {
  'User-Agent': UA,
  Accept: 'text/html,application/json,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  Origin: BASE,
  Referer: BASE + '/',
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PROGRESS_POLL_MS = 3000;
const PROGRESS_MAX_TRIES = 20;

let siteCache = null; // { host, apiKey, progressStages, exp }

async function fetchJson(url, opts = {}) {
  const res = await axios.get(url, {
    timeout: opts.timeout || 30000,
    headers: { ...HEADERS, ...(opts.headers || {}) },
    responseType: 'json',
    validateStatus: () => true,
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error('y2mate: HTTP ' + res.status + ' @ ' + url.split('?')[0]);
  }
  return res.data;
}

// Homepage + y2mate.js se eta host aur asli apiKey nikalo (live, har dafa fresh jab cache expire ho).
async function scrapeSite() {
  if (siteCache && Date.now() < siteCache.exp) return siteCache;
  const homeHtml = (await axios.get(BASE + '/', { headers: HEADERS, timeout: 20000, validateStatus: (s) => s >= 200 && s < 300 })).data;
  const $ = cheerio.load(homeHtml);
  let jsUrl = $('script[src]').filter((_, el) => /y2mate\.js/.test($(el).attr('src') || '')).attr('src') || '';
  if (jsUrl.startsWith('/')) jsUrl = BASE + jsUrl;
  const js = jsUrl ? (await axios.get(jsUrl, { headers: HEADERS, timeout: 20000, validateStatus: (s) => s >= 200 && s < 300 })).data : '';
  const endpoint = (String(js).match(/endpoint\s*=\s*atob\(["']([^"']+)["']\)/) || [])[1];
  if (!endpoint) throw new Error('y2mate: eta endpoint nahi mila (site badal gayi?)');
  const host = 'eta.' + Buffer.from(endpoint, 'base64').toString('binary');
  // apiKey obfuscated: atob('LITERAL'.split('').reverse().join(''))
  let literal = '';
  $('script').each((_, el) => {
    if (literal) return;
    const m = ($(el).text() || '').match(/var\s+apiKey\s*=\s*atob\(['"]([^'"]+)['"]\.split/);
    if (m) literal = m[1];
  });
  if (!literal) throw new Error('y2mate: apiKey nahi mili (site badal gayi?)');
  const apiKey = Buffer.from(literal.split('').reverse().join(''), 'base64').toString('utf8');
  const progressMatch = String(js).match(/var o=\[("checking video"[^\]]+)\]/);
  const progressStages = progressMatch
    ? progressMatch[1].split(',').map((s) => s.trim().replace(/^"|"$/g, ''))
    : ['checking video', 'extracting video', 'converting video', 'completed'];
  siteCache = { host, apiKey, progressStages, exp: Date.now() + 6 * 3600 * 1000 };
  return siteCache;
}

// YouTube videoId -> MP3/MP4 convert karo. Returns { title, downloadUrl }.
async function convertY2mate(videoId, format = 'mp3') {
  const fmt = /^(mp3|mp4)$/.test(String(format).toLowerCase()) ? String(format).toLowerCase() : 'mp3';
  let site;
  try {
    site = await scrapeSite();
  } catch (e) {
    throw new Error('y2mate: site scrape fail — ' + e.message);
  }
  for (let siteTry = 0; siteTry < 2; siteTry++) {
    try {
      return await convertOnce(site, videoId, fmt);
    } catch (e) {
      // Auth fail ho to site dobara scrape karo (key/host rotate hote hain)
      if (siteTry === 0 && /auth|403|401/i.test(e.message)) {
        siteCache = null;
        site = await scrapeSite();
        continue;
      }
      throw e;
    }
  }
  throw new Error('y2mate: convert fail');
}

async function convertOnce(site, videoId, format) {
  const auth = await fetchJson(`https://${site.host}/api/v1/auth?api_key=${site.apiKey}&_=${Date.now()}`);
  if (!auth || auth.err > 0 || !auth.key) throw new Error('y2mate: auth fail (err ' + (auth ? auth.err : '?') + ')');
  const init = await fetchJson(`https://${site.host}/api/v1/init?_=${Date.now()}`, {
    headers: { Authorization: 'Bearer ' + auth.key },
  });
  if (!init || init.error > 0 || !init.convertURL) throw new Error('y2mate: init fail (error ' + (init ? init.error : '?') + ')');
  let convertUrl = init.convertURL;
  let data = null;
  for (let i = 0; i < 4; i++) {
    data = await fetchJson(convertUrl + `&v=${videoId}&f=${format}&_=${Date.now()}`);
    if (!data) break;
    if (data.error > 0) throw new Error('y2mate: convert error ' + data.error);
    if (data.redirect === 1 && data.redirectURL) { convertUrl = data.redirectURL.split('&v=')[0]; continue; }
    break;
  }
  if (!data) throw new Error('y2mate: convert ka khaali jawab');
  let title = data.title || null;
  if (data.status === 'download' || (data.downloadURL && !data.progressURL)) {
    if (!data.downloadURL) throw new Error('y2mate: downloadURL nahi mili');
    return { title, downloadUrl: data.downloadURL };
  }
  if (data.progressURL) {
    for (let i = 0; i < PROGRESS_MAX_TRIES; i++) {
      await sleep(PROGRESS_POLL_MS);
      let p;
      try { p = await fetchJson(data.progressURL + `&_=${Date.now()}`); } catch { continue; }
      if (!p) continue;
      if (p.error > 0) throw new Error('y2mate: progress error ' + p.error);
      if (p.title && !title) title = p.title;
      if (p.progress >= 3) {
        if (!data.downloadURL) throw new Error('y2mate: convert complete, downloadURL nahi mili');
        return { title, downloadUrl: data.downloadURL };
      }
    }
    throw new Error('y2mate: convert timeout (progress ' + PROGRESS_MAX_TRIES * PROGRESS_POLL_MS / 1000 + 's)');
  }
  throw new Error('y2mate: convert ka jawab samajh nahi aaya');
}

module.exports = { convertY2mate, scrapeSite };
