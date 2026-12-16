'use strict';
// Generic stream proxy — the heart of the Minato-style service.
// Fetches the upstream file WITH proper UA + Referer, supports Range
// (video seek), and streams bytes straight to the client.
// NEVER saves to disk, NEVER returns the upstream (often IP-locked
// googlevideo) link to the caller — the file always flows through us.
const axios = require('axios');
const { UA_DESKTOP, assertPublicUrl } = require('./util');

const BLOCKED_HOSTS = ['googlevideo.com']; // never expose these as links; only stream through us

async function streamUrl(req, res, rawUrl, opts = {}) {
  const { filename, contentType, referer } = opts;
  await assertPublicUrl(rawUrl);
  const headers = {
    'User-Agent': UA_DESKTOP,
    Accept: '*/*',
    Referer: referer || 'https://www.youtube.com/',
  };
  if (req.headers.range) headers.Range = req.headers.range;

  const upstream = await axios.get(rawUrl, {
    headers, responseType: 'stream', timeout: 60000, maxRedirects: 5,
    validateStatus: (s) => (s >= 200 && s < 300) || s === 206,
  });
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
function bestAudioFormat(formats) {
  const audios = (formats || []).filter((f) => /audio/.test(f.mimeType || '') && f.url && f.hasVideo !== true);
  audios.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
  return audios[0] || null;
}
function bestVideoFormat(formats, wantHeight = 720) {
  const vids = (formats || []).filter((f) => /video/.test(f.mimeType || '') && f.url);
  const muxed = vids.filter((f) => f.hasAudio === true || /video\+audio/i.test(f.mimeType || ''));
  const pool = muxed.length ? muxed : vids;
  pool.sort((a, b) => Math.abs((a.height || 0) - wantHeight) - Math.abs((b.height || 0) - wantHeight));
  return pool[0] || null;
}
module.exports = { streamUrl, bestAudioFormat, bestVideoFormat, BLOCKED_HOSTS };
