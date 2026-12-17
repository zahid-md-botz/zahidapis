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

async function streamUrl(req, res, rawUrl, opts = {}) {
  const { filename, contentType, referer } = opts;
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
// Upstream file (jaise getdl ki mp4) ko ffmpeg se MP3 mein badal kar client
// ko stream karo. Bina ffmpeg ke throw karta hai — caller phir file ko
// jaisi hai waisi serve kare (format mp4). Koi disk use nahi.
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
  const ff = spawn(ffmpegBin, ['-v', 'error', '-i', 'pipe:0', '-vn', '-c:a', 'libmp3lame', '-q:a', '2', '-f', 'mp3', 'pipe:1'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let errBuf = '';
  ff.stderr.on('data', (d) => { errBuf += d.toString(); if (errBuf.length > 2000) errBuf = errBuf.slice(-2000); });
  return new Promise((resolve, reject) => {
    let sent = false;
    const timer = setTimeout(() => { try { ff.kill('SIGKILL'); } catch {} try { upstream.data.destroy(); } catch {} if (!sent) reject(new Error('convert timeout')); }, 180000);
    ff.stdout.on('data', (chunk) => {
      if (!sent) {
        sent = true;
        res.status(200);
        res.setHeader('Content-Type', 'audio/mpeg');
        if (filename) res.setHeader('Content-Disposition', `attachment; filename="${String(filename).replace(/"/g, '')}"`);
        res.setHeader('Cache-Control', 'no-store');
      }
      if (!res.write(chunk)) ff.stdout.pause();
    });
    res.on('drain', () => { try { ff.stdout.resume(); } catch {} });
    ff.on('error', () => { clearTimeout(timer); if (!sent) reject(new Error('ffmpeg spawn fail')); });
    ff.on('close', (code) => {
      clearTimeout(timer);
      if (!sent) reject(new Error('ffmpeg exit ' + code + ': ' + errBuf.trim().slice(-200)));
      else { try { res.end(); } catch {} resolve(); }
    });
    upstream.data.on('error', () => { try { ff.stdin.end(); } catch {} });
    upstream.data.pipe(ff.stdin);
    res.on('close', () => { try { ff.kill('SIGKILL'); } catch {} try { upstream.data.destroy(); } catch {} });
  });
}
module.exports = { streamUrl, streamToMp3, bestAudioFormat, bestVideoFormat, BLOCKED_HOSTS };
