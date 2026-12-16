'use strict';
// Generic stream proxy — the heart of the Minato-style service.
// Fetches the upstream file WITH proper UA + Referer, supports Range
// (video seek), and streams bytes straight to the client.
// NEVER saves to disk, NEVER returns the upstream (often IP-locked
// googlevideo) link to the caller — the file always flows through us.
const axios = require('axios');
const { UA_DESKTOP, assertPublicUrl } = require('./util');
const { browserHeaders, randomUA, httpAgent, httpsAgent, ChallengeError } = require('./browser');

const BLOCKED_HOSTS = ['googlevideo.com']; // never expose these as links; only stream through us

async function streamUrl(req, res, rawUrl, opts = {}) {
  const { filename, contentType, referer } = opts;
  await assertPublicUrl(rawUrl);
  // Browser-feel upstream fetch: rotated UA + full headers, keep-alive.
  // Accept-Encoding: identity — stream ko gzip nahi karna, warna bytes kharab.
  const headers = Object.assign(browserHeaders({ referer: referer || 'https://www.youtube.com/' }), {
    'User-Agent': randomUA(),
    Accept: '*/*',
    'Accept-Encoding': 'identity',
  });
  if (req.headers.range) headers.Range = req.headers.range;

  let upstream;
  try {
    upstream = await axios.get(rawUrl, {
      headers, responseType: 'stream', timeout: 60000, maxRedirects: 5,
      httpAgent, httpsAgent,
      validateStatus: (s) => (s >= 200 && s < 300) || s === 206,
    });
  } catch (e) {
    const status = e && e.response && e.response.status;
    if (status === 403 || status === 503) throw new ChallengeError('proxy-upstream', 'http-' + status + '-blocked', status);
    throw e;
  }
  const ct = contentType || upstream.headers['content-type'] || 'application/octet-stream';
  res.status(upstream.status === 206 ? 206 : 200);
  res.setHeader('Content-Type', ct);
  if (filename) res.setHeader('Content-Disposition', `attachment; filename="${filename.replace(/"/g, '')}"`);
  for (const h of ['content-length', 'content-range', 'accept-ranges']) {
    if (upstream.headers[h]) res.setHeader(h, upstream.headers[h]);
  }
  res.setHeader('Cache-Control', 'no-store');
  upstream.data.on('error', () => { try { res.end(); } catch {} });
  upstream.data.pipe(res);
}

// Pick the best audio format from a YouTube InnerTube streamingData list.
// Sirf wohi formats jo seedha url rakhti hain — signatureCipher/cipher wali
// skip hoti hain (unko decipher karna parta hai, wo kaam yt-dlp karta hai).
// Preference: itag 140 (m4a 128k) > 251 (opus) > 139 > 250 > 249, phir bitrate.
function bestAudioFormat(formats) {
  const audios = (formats || []).filter((f) => /audio/.test(f.mimeType || '') && f.url && f.hasVideo !== true && !f.signatureCipher && !f.cipher);
  if (!audios.length) return null;
  const rank = { 140: 0, 251: 1, 139: 2, 250: 3, 249: 4 };
  audios.sort((a, b) => {
    const ra = rank[a.itag] ?? 9, rb = rank[b.itag] ?? 9;
    if (ra !== rb) return ra - rb;
    return (b.bitrate || 0) - (a.bitrate || 0);
  });
  return audios[0] || null;
}
function bestVideoFormat(formats, wantHeight = 720) {
  const vids = (formats || []).filter((f) => /video/.test(f.mimeType || '') && f.url && !f.signatureCipher && !f.cipher);
  const muxed = vids.filter((f) => f.hasAudio === true || /video\+audio/i.test(f.mimeType || ''));
  const pool = muxed.length ? muxed : vids;
  pool.sort((a, b) => Math.abs((a.height || 0) - wantHeight) - Math.abs((b.height || 0) - wantHeight));
  return pool[0] || null;
}
module.exports = { streamUrl, bestAudioFormat, bestVideoFormat, BLOCKED_HOSTS };
