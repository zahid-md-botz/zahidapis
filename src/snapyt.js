'use strict';
// SnapYT scraper — YouTube formats via snapyt.app (own scraping, no friend API).
// Reused logic from ZAHID-API scrape-ytdownloader.js:
//  POST wp-admin/admin-ajax.php {action: vd_fresh_nonce}
//  POST {action: process_video_url, video_url, security: nonce} -> redirect
//  GET redirect page -> parse #fmt-select optgroup options:
//    data-url = stream (googlevideo), data-force = download, data-mp3 = bitrate.
// All returned URLs are temporary + IP-locked: stream them via src/proxy.js.
const axios = require('axios');
const cheerio = require('cheerio');
const { UA_MOBILE, cacheGet, cacheSet } = require('./util');

const BASE = 'https://www.snapyt.app';
const AJAX = `${BASE}/wp-admin/admin-ajax.php`;
const HOME_ID = `${BASE}/id/`;
const HEADERS = { 'User-Agent': UA_MOBILE, Accept: 'text/html,application/json,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'id-ID,id;q=0.9,en;q=0.8' };

async function postForm(fields) {
  const res = await axios.post(AJAX, new URLSearchParams(fields).toString(), {
    timeout: 45000, headers: { ...HEADERS, 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', Referer: HOME_ID, Origin: BASE, 'X-Requested-With': 'XMLHttpRequest' },
    validateStatus: (s) => s >= 200 && s < 500,
  });
  return res.data;
}
async function getFreshNonce() {
  const j = await postForm({ action: 'vd_fresh_nonce' });
  if (j && j.success && j.data && j.data.nonce) return j.data.nonce;
  const html = await axios.get(HOME_ID, { timeout: 45000, headers: HEADERS }).then((r) => r.data);
  const m = String(html).match(/"nonce"\s*:\s*"([a-f0-9]+)"/);
  if (m) return m[1];
  throw new Error('SnapYT nonce not found');
}
function parseFormats(html) {
  const $ = cheerio.load(html);
  const title = $('h1.title').first().text().trim() || null;
  const thumb = $('img#vd-image').first().attr('src') || null;
  const formats = [];
  $('#fmt-select optgroup').each((_, og) => {
    $(og).find('option').each((__, opt) => {
      const $o = $(opt);
      const label = ($o.attr('data-label') || $o.text()).replace(/\s+/g, ' ').trim();
      formats.push({
        label, kind: $o.attr('data-kind') || null, ext: $o.attr('data-ext') || null,
        resolution: (label.match(/(\d{3,4})p/) || [])[1] ? `${label.match(/(\d{3,4})p/)[1]}p` : null,
        bitrate_kbps: $o.attr('data-mp3') ? parseInt($o.attr('data-mp3'), 10) : null,
        is_mp3: Boolean($o.attr('data-mp3')) || /mp3/i.test(label),
        download_url: $o.attr('data-force') || null,
        stream_url: $o.attr('data-url') || null,
      });
    });
  });
  return { title, thumbnail: thumb, formats };
}
async function snapyt(ytUrl) {
  const key = 'snapyt:' + ytUrl;
  const hit = cacheGet(key);
  if (hit) return hit;
  const nonce = await getFreshNonce();
  let j = await postForm({ action: 'process_video_url', video_url: ytUrl, security: nonce });
  if (!j || !j.success || !j.data || !j.data.redirect) {
    const nonce2 = await getFreshNonce();
    j = await postForm({ action: 'process_video_url', video_url: ytUrl, security: nonce2 });
  }
  if (!j || !j.success || !j.data || !j.data.redirect) throw new Error('SnapYT: ' + (typeof j?.data === 'string' ? j.data : 'no redirect'));
  const html = await axios.get(j.data.redirect, { timeout: 45000, headers: HEADERS }).then((r) => r.data);
  const out = parseFormats(html);
  if (!out.formats.length && !out.title) throw new Error('SnapYT: empty preview');
  cacheSet(key, out, 3600 * 1000);
  return out;
}
module.exports = { snapyt };
