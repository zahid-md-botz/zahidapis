'use strict';
// Cinemind / GZMovieBox media proxy — https://proxy.cinemind.name.ng
// Range-aware proxy SIRF MovieBox ki stream/download URLs ke liye.
// Aam file URL par ye khud 502 deta hai ("error code: 502") — is liye
// non-2xx status/body ko exact pass-through karte hain, success invent nahi.
// Hamari service sirf isko wrap karti hai: caller ko cinemind ka jawab
// milta hai, direct file ki surat mein file stream hoti hai.
// No new dependencies — axios only. Koi secret nahi (public base URL).
const axios = require('axios');
const { assertPublicUrl, fail } = require('./util');

const CINEMIND_BASE = 'https://proxy.cinemind.name.ng';

function validMediaUrl(s) {
  return /^https?:\/\//i.test(String(s || '').trim());
}

// GET /api/cinemind?url=...  (stream)
// GET /api/cinemind-download?url=...&name=...&quality=...  (download, attachment)
async function streamCinemind(req, res, mediaUrl, opts = {}) {
  const { download, name, quality } = opts;
  if (!validMediaUrl(mediaUrl)) return fail(res, 400, 'Valid media URL do');
  await assertPublicUrl(mediaUrl);

  const path = download ? '/api/proxy-download' : '/api/proxy';
  const params = new URLSearchParams({ url: String(mediaUrl).trim() });
  if (download) {
    if (name) params.set('name', String(name));
    if (quality) params.set('quality', String(quality));
  }
  const target = CINEMIND_BASE + path + '?' + params.toString();

  const headers = { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    Accept: '*/*', 'Accept-Encoding': 'identity' };
  if (req.headers.range) headers.Range = req.headers.range;

  let upstream;
  try {
    upstream = await axios.get(target, {
      headers, responseType: 'stream', timeout: 60000, maxRedirects: 5,
      // NO keep-alive agents yahan: cinemind ke peeche Cloudflare 502 par
      // connection band kar deta hai aur reused keep-alive socket par
      // ECONNRESET / socket hang up aata hai (test se sabit). Default
      // agents se 502 ka body saaf milta hai.
      validateStatus: () => true, // har status ko khud handle karte hain
    });
  } catch (e) {
    console.error('[cinemind] fetch error (host only: proxy.cinemind.name.ng): ' + (e && e.message ? e.message : e));
    return fail(res, 502, 'Cinemind proxy fail: ' + (e && e.message ? e.message : 'fetch error'));
  }

  const status = upstream.status;
  // Non-2xx: cinemind ka jawab exact pass-through (e.g. 502 "error code: 502"
  // jab URL MovieBox ki na ho). Apni taraf se success mat banao.
  if (status < 200 || status >= 300) {
    res.status(status);
    const ct = upstream.headers['content-type'] || 'text/plain';
    res.setHeader('Content-Type', ct);
    res.setHeader('Cache-Control', 'no-store');
    upstream.data.pipe(res);
    return;
  }

  res.status(status === 206 ? 206 : 200);
  res.setHeader('Content-Type', upstream.headers['content-type'] || 'application/octet-stream');
  if (download) {
    const fname = String(name || 'movie').replace(/"/g, '');
    res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
  }
  for (const h of ['content-length', 'content-range', 'accept-ranges']) {
    if (upstream.headers[h]) res.setHeader(h, upstream.headers[h]);
  }
  res.setHeader('Cache-Control', 'no-store');
  upstream.data.on('error', () => { try { res.end(); } catch {} });
  upstream.data.pipe(res);
}

module.exports = { streamCinemind, CINEMIND_BASE };
