'use strict';
// Generic stream proxy — the heart of the Minato-style service.
// Fetches the upstream file WITH proper UA + Referer, supports Range
// (video seek), and streams bytes straight to the client.
// NEVER returns the upstream (often IP-locked googlevideo) link to the
// caller — the file always flows through us.
// File-mode downloads (downloadFile / streamToMp3) temp file mein buffer
// hote hain taake Content-Length + Range (206) mil sake — Android Download
// Manager chunked/unknown-length par 0.0 B Paused dikhata hai (2026-12-17).
// /api/proxy (stream_url) streamUrl() se PASSTHROUGH karta hai — pehla byte
// turant, koi poori file buffer nahi (pehle downloadFile buffer karta tha,
// 3 MB gaane par bhi 10+ second lagte the — streaming ki shikayat ki wajah).
// File-mode downloads (downloadFile / streamToMp3) temp file buffer karte
// hain taake Content-Length + Range (206) mil sake — Android Download
// Manager chunked/unknown-length par 0.0 B Paused dikhata hai (2026-12-17).
const axios = require('axios');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { UA_DESKTOP, assertPublicUrl } = require('./util');
const { browserHeaders, randomUA, httpAgent, httpsAgent, ChallengeError } = require('./browser');

const BLOCKED_HOSTS = ['googlevideo.com']; // never expose these as links; only stream through us

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Upstream media fetch — "Preparing your download…" race ka fix.
// getdl ki downloadUrl youtubeultra job ki taraf jati hai: resolve ke
// turant baad fetch karo to job abhi tayyar nahi hoti aur 200 text/html
// ("Preparing your 360p MP4 on your device…") milta hai; ~10 second baad
// wahi URL asal MP4 deti hai (live probe 2026-12-17, is VM se — same URL,
// same IP, sirf waqt ka farq: immediate HTML, t+10s MP4). Cookie/referer
// iska farq NAHI banate (probe: bina cookie bhi MP4 mili, cookie+referer
// ke saath bhi HTML mili) — masla session nahi, tayyari ka waqt hai.
// Is liye: non-media (HTML) ya 403/503 mile to dobara try karo (3 retry,
// 3s/7s/10s delay, kul ~20s) — tab tak job tayyar ho jati hai. Media
// (audio/video/image/octet-stream) milte hi turant return karo.
// Aakhri fail par error mein HTML snippet bhi hota hai (debugging ke liye).
async function fetchUpstream(rawUrl, headers, opts = {}) {
  const timeout = opts.timeout || 60000;
  const delays = opts.retryDelays || [3000, 7000, 10000];
  let lastErr = null;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    let upstream;
    try {
      upstream = await axios.get(rawUrl, {
        headers, responseType: 'stream', timeout, maxRedirects: 5,
        httpAgent, httpsAgent,
        validateStatus: (s) => (s >= 200 && s < 300) || s === 206,
      });
    } catch (e) {
      const status = e && e.response && e.response.status;
      lastErr = e;
      if ((status === 403 || status === 503) && attempt < delays.length) { await sleep(delays[attempt]); continue; }
      if (status === 403 || status === 503) throw new ChallengeError('proxy-upstream', 'http-' + status + '-blocked', status);
      throw e;
    }
    const ct = String(upstream.headers['content-type'] || '');
    if (/^(audio|video|image)\//i.test(ct) || /octet-stream/i.test(ct)) return upstream;
    // Non-media body (HTML "Preparing…" page) — job abhi tayyar nahi.
    let snippet = '';
    try {
      snippet = await new Promise((resolve) => {
        let b = '';
        upstream.data.on('data', (d) => { b += d.toString(); if (b.length > 2000) { try { upstream.data.destroy(); } catch {} resolve(b); } });
        upstream.data.on('end', () => resolve(b));
        upstream.data.on('error', () => resolve(b));
      });
    } catch {}
    lastErr = new Error('media nahi mili (content-type ' + (ct || 'unknown') + ')' + (snippet ? ' — ' + snippet.trim().slice(0, 200) : ''));
    try { upstream.data.destroy(); } catch {}
    if (attempt < delays.length) { await sleep(delays[attempt]); continue; }
    throw lastErr;
  }
  throw lastErr || new Error('fetch fail');
}

// --- Download-manager fix (2026-12-17): Android Downloads app 0.0 B Paused ---
// Live proof (Render, is VM se): /api/ytdl file mode par Content-Length NAHI
// tha (Transfer-Encoding: chunked, ffmpeg pipe), Accept-Ranges bhi nahi —
// Range: bytes=0-99999 par 200 + POORI file (4,187,454 bytes) mili, 206 nahi.
// Download Manager ko length + Range chahiye — is liye file-mode downloads
// pehle TEMP FILE mein buffer hoti hain, phir serveFile() unhe Content-Length
// + Range (206) ke saath deta hai. Temp file response ke baad delete hoti hai.
// /api/proxy (stream_url, bot streaming) waisa hi streaming rehta hai.
function tmpPath() { return path.join(os.tmpdir(), 'zahid-dl-' + crypto.randomBytes(8).toString('hex')); }
function unlinkQuiet(p) { try { fs.unlink(p, () => {}); } catch {} }
function bufferStreamToTemp(stream) {
  const tmp = tmpPath();
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(tmp);
    let bytes = 0;
    let settled = false;
    const done = (err, result) => {
      if (settled) return; settled = true;
      if (err) { try { out.destroy(); } catch {} unlinkQuiet(tmp); reject(err); }
      else resolve(result);
    };
    stream.on('data', (d) => { bytes += d.length; });
    stream.on('error', (e) => done(e || new Error('stream error')));
    stream.on('end', () => { try { out.end(); } catch {} });
    out.on('error', (e) => { try { stream.destroy(); } catch {} done(e || new Error('temp write error')); });
    out.on('finish', () => done(null, { path: tmp, bytes }));
    try { stream.pipe(out); } catch (e) { done(e); }
  });
}
// Temp file ko download-manager-friendly headers ke saath serve karo:
// Content-Length hamesha, Accept-Ranges: bytes hamesha, Range mile to 206 +
// Content-Range (suffix range bhi), ghalat Range par 416. Temp file
// response khatam/disconnect par delete hoti hai.
async function serveFile(req, res, tmp, opts = {}) {
  let stat;
  try { stat = await fs.promises.stat(tmp); } catch { unlinkQuiet(tmp); throw new Error('temp file nahi mili'); }
  const total = stat.size;
  if (total <= 0) { unlinkQuiet(tmp); throw new Error('khali file mili'); }
  const ct = opts.contentType || 'application/octet-stream';
  let start = 0, end = total - 1, status = 200;
  const range = String(req.headers.range || '').trim();
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m) {
      if (m[1] === '' && m[2] !== '') start = Math.max(0, total - parseInt(m[2], 10));
      else {
        start = m[1] ? parseInt(m[1], 10) : 0;
        end = m[2] ? parseInt(m[2], 10) : total - 1;
      }
      end = Math.min(end, total - 1);
      if (start >= total || end < start || Number.isNaN(start) || Number.isNaN(end)) {
        res.status(416);
        res.setHeader('Content-Range', `bytes */${total}`);
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Type', ct);
        unlinkQuiet(tmp);
        res.end();
        return;
      }
      status = 206;
    }
  }
  res.status(status);
  res.setHeader('Content-Type', ct);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Length', String(end - start + 1));
  if (status === 206) res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
  // disposition: 'attachment' (download_url — file download) ya 'inline'
  // (stream_url — browser mein hi khul kar play ho; attachment hota to
  // browser download shuru kar deta). Filename ho to us ke saath do.
  const disp = opts.disposition || 'attachment';
  if (opts.filename) res.setHeader('Content-Disposition', `${disp}; filename="${String(opts.filename).replace(/"/g, '')}"`);
  else if (disp === 'inline') res.setHeader('Content-Disposition', 'inline');
  res.setHeader('Cache-Control', 'no-store');
  const stream = fs.createReadStream(tmp, { start, end });
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (done) return; done = true; try { stream.destroy(); } catch {} unlinkQuiet(tmp); resolve(); };
    res.on('close', finish);
    stream.on('error', () => { try { res.end(); } catch {} finish(); });
    stream.pipe(res);
  });
}
// File-mode download: upstream fetch (media check + "Preparing" retry andar)
// -> temp file buffer -> Content-Length + Range serve. /api/proxy ke liye
// NAHI (wo streamUrl se streaming rehta hai).
async function downloadFile(req, res, rawUrl, opts = {}) {
  await assertPublicUrl(rawUrl);
  const headers = Object.assign(browserHeaders({ referer: opts.referer || 'https://www.youtube.com/' }), {
    'User-Agent': randomUA(), Accept: '*/*', 'Accept-Encoding': 'identity',
  }, opts.headers || {});
  const upstream = await fetchUpstream(rawUrl, headers, { timeout: opts.timeout || 120000 });
  const ct = opts.contentType || upstream.headers['content-type'] || 'application/octet-stream';
  const { path: tmp } = await bufferStreamToTemp(upstream.data);
  return serveFile(req, res, tmp, { filename: opts.filename, contentType: ct, disposition: opts.disposition });
}

async function streamUrl(req, res, rawUrl, opts = {}) {
  const { filename, contentType, referer, disposition } = opts;
  await assertPublicUrl(rawUrl);
  // Browser-feel upstream fetch: rotated UA + full headers, keep-alive.
  // Accept-Encoding: identity — stream ko gzip nahi karna, warna bytes kharab.
  // opts.headers: platform-specific headers (jaise omdown ki om_sec cookie).
  const headers = Object.assign(browserHeaders({ referer: referer || 'https://www.youtube.com/' }), {
    'User-Agent': randomUA(),
    Accept: '*/*',
    'Accept-Encoding': 'identity',
  }, opts.headers || {});
  if (req.headers.range) headers.Range = req.headers.range;

  // fetchUpstream: media content-type check + "Preparing" retry andar hi
  // hai — HTML kabhi caller ko file bankar nahi jata; fail ho to runChain
  // agle platform par jata hai (pehle yahan HTML seedha pipe ho jata tha).
  const upstream = await fetchUpstream(rawUrl, headers, { timeout: 60000 });
  const ct = contentType || upstream.headers['content-type'] || 'application/octet-stream';
  res.status(upstream.status === 206 ? 206 : 200);
  res.setHeader('Content-Type', ct);
  // disposition: 'attachment' (download) ya 'inline' (browser mein play).
  // filename ho to us ke saath, warna sirf inline header.
  const disp = disposition || (filename ? 'attachment' : null);
  if (filename) res.setHeader('Content-Disposition', `${disp}; filename="${filename.replace(/"/g, '')}"`);
  else if (disp === 'inline') res.setHeader('Content-Disposition', 'inline');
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
// Upstream file (jaise getdl ki mp4) ko ffmpeg se MP3 mein badal kar TEMP
// FILE mein likho, phir serveFile() se Content-Length + Range ke saath do.
// Pehle ffmpeg stdout seedha client ko pipe hota tha (chunked, bina length)
// — Android Download Manager us par 0.0 B Paused dikhata tha (live proof
// 2026-12-17). Bina ffmpeg ke throw karta hai — caller phir file ko jaisi
// hai waisi serve kare (format mp4).
const { spawn } = require('child_process');
async function streamToMp3(req, res, rawUrl, opts = {}) {
  const { filename } = opts;
  await assertPublicUrl(rawUrl);
  const ffmpegBin = process.env.FFMPEG_PATH || 'ffmpeg';
  try {
    await new Promise((resolve, reject) => {
      const { execFile } = require('child_process');
      execFile(ffmpegBin, ['-version'], { timeout: 10000 }, (err) => (err ? reject(err) : resolve()));
    });
  } catch { throw new Error('ffmpeg nahi mila — mp3 convert nahi ho sakta'); }
  const headers = Object.assign(browserHeaders({ referer: opts.referer }), {
    'User-Agent': randomUA(), Accept: '*/*', 'Accept-Encoding': 'identity',
  }, opts.headers || {});
  // fetchUpstream: media check + "Preparing" retry (getdl/youtubeultra job
  // tayyar hone ka wait) andar hi hai — HTML yahan kabhi ffmpeg tak nahi
  // pahunchega, aur fail ho to runChain agle platform par jata hai.
  const upstream = await fetchUpstream(rawUrl, headers, { timeout: 120000 });
  const ct = String(upstream.headers['content-type'] || '');
  if (!/^(audio|video)\//i.test(ct) && !/octet-stream/i.test(ct)) {
    let body = '';
    try { body = await new Promise((resolve) => { let b = ''; upstream.data.on('data', (d) => { b += d.toString(); if (b.length > 2000) { try { upstream.data.destroy(); } catch {} resolve(b); } }); upstream.data.on('end', () => resolve(b)); upstream.data.on('error', () => resolve(b)); }); } catch {}
    throw new Error('convert: media nahi mili (content-type ' + (ct || 'unknown') + ')' + (body ? ' — ' + body.trim().slice(0, 200) : ''));
  }
  const tmp = tmpPath();
  const ff = spawn(ffmpegBin, ['-v', 'error', '-i', 'pipe:0', '-vn', '-c:a', 'libmp3lame', '-q:a', '2', '-f', 'mp3', tmp], { stdio: ['pipe', 'pipe', 'pipe'] });
  let errBuf = '';
  ff.stderr.on('data', (d) => { errBuf += d.toString(); if (errBuf.length > 2000) errBuf = errBuf.slice(-2000); });
  ff.stdin.on('error', () => {});
  await new Promise((resolve, reject) => {
    let settled = false;
    const done = (err) => {
      if (settled) return; settled = true;
      clearTimeout(timer);
      if (err) { unlinkQuiet(tmp); reject(err); } else resolve();
    };
    const timer = setTimeout(() => { try { ff.kill('SIGKILL'); } catch {} try { upstream.data.destroy(); } catch {} done(new Error('convert timeout')); }, 180000);
    ff.on('error', () => done(new Error('ffmpeg spawn fail')));
    ff.on('close', (code) => {
      if (code === 0) done(null);
      else done(new Error('ffmpeg exit ' + code + ': ' + errBuf.trim().slice(-200)));
    });
    upstream.data.on('error', () => { try { ff.stdin.end(); } catch {} });
    upstream.data.pipe(ff.stdin);
    res.on('close', () => { try { ff.kill('SIGKILL'); } catch {} try { upstream.data.destroy(); } catch {} done(new Error('client disconnect')); });
  });
  return serveFile(req, res, tmp, { filename, contentType: 'audio/mpeg' });
}
module.exports = { streamUrl, streamToMp3, downloadFile, serveFile, bufferStreamToTemp, bestAudioFormat, bestVideoFormat, BLOCKED_HOSTS };
