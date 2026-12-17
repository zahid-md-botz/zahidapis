'use strict';
// SnapYT scraper — YouTube formats via snapyt.app (own scraping, no friend API).
// Browser-feel: pehle homepage (cookies), rotated browser headers, jitter.
// Challenge: SnapYT Cloudflare "Attention Required" (403) deta hai — us par
// ChallengeError phenkta hai taake caller agle fallback par jaye, waqt zaya
// na ho. Is liye ye chain mein AAKHRI fallback hai, pehla nahi.
// All returned URLs are temporary + IP-locked: stream them via src/proxy.js.
const cheerio = require('cheerio');
const { browserGet, browserPost, primeSession, captchaFormFields, jitter } = require('../browser');
const { cacheGet, cacheSet } = require('../util');

const BASE = 'https://www.snapyt.app';
const AJAX = `${BASE}/wp-admin/admin-ajax.php`;
const HOME_ID = `${BASE}/id/`;

async function postForm(fields) {
  const body = new URLSearchParams({ ...fields, ...captchaFormFields() }).toString();
  const res = await browserPost(AJAX, body, {
    source: 'snapyt', timeout: 45000, ajax: true, mobile: true,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', Referer: HOME_ID, Origin: BASE },
  });
  try { return JSON.parse(res.data); } catch { return res.data; }
}
async function getFreshNonce() {
  const j = await postForm({ action: 'vd_fresh_nonce' });
  if (j && j.success && j.data && j.data.nonce) return j.data.nonce;
  const res = await browserGet(HOME_ID, { source: 'snapyt', navigation: true, timeout: 45000, mobile: true });
  const m = String(res.data).match(/"nonce"\s*:\s*"([a-f0-9]+)"/);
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
  await primeSession(BASE, { source: 'snapyt' });
  await jitter(300, 900);
  const nonce = await getFreshNonce();
  let j = await postForm({ action: 'process_video_url', video_url: ytUrl, security: nonce });
  if (!j || !j.success || !j.data || !j.data.redirect) {
    await jitter(300, 800);
    const nonce2 = await getFreshNonce();
    j = await postForm({ action: 'process_video_url', video_url: ytUrl, security: nonce2 });
  }
  if (!j || !j.success || !j.data || !j.data.redirect) throw new Error('SnapYT: ' + (typeof j?.data === 'string' ? j.data : 'no redirect'));
  const res = await browserGet(j.data.redirect, { source: 'snapyt', navigation: true, timeout: 45000, mobile: true });
  const out = parseFormats(res.data);
  if (!out.formats.length && !out.title) throw new Error('SnapYT: empty preview');
  cacheSet(key, out, 3600 * 1000);
  return out;
}
module.exports = { snapyt };
