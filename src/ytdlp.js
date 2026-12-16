'use strict';
// yt-dlp engine — PRIMARY YouTube/TikTok engine.
//
// Kyun yt-dlp: YouTube ke SABR/ciphered formats aur PO-token kaam yt-dlp
// khud sambhalta hai (default client rotation). Na InnerTube probe se mili
// googlevideo URL wapas di jati hai, na caller ko — file hamesha isi server
// se aati hai, do tareeqon se:
//   1) pipeMedia(): yt-dlp file ko khud download karke stdout se pipe karta
//      hai seedha client ko (IP-lock ka sawal hi nahi — download aur serve
//      ek hi server/IP se hota hai). ffmpeg ho to REAL mp3, na ho to m4a.
//   2) getMediaUrl(): sirf ?json=1 ke liye — URL server-side token cache
//      mein save hoti hai, caller ko sirf /api/proxy?id=... milta hai.
// Binary: Render build (render.yaml) standalone yt-dlp binary ./bin/yt-dlp
// mein download karta hai. Local test ke liye YTDLP_PATH env var use karo.
// JS runtime: --js-runtimes node (Render par Node pehle se hai; Deno ki
// zaroorat nahi). Player client force NAHI karte — default rotation kaam
// karta hai; android/ios/tv/web akela force karne par is video par "only
// images are available" aata hai (live test 2026-12-16).
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

let _bin = null;
let _binChecked = false;
function findYtdlp() {
  if (_binChecked) return _bin;
  _binChecked = true;
  const cands = [
    process.env.YTDLP_PATH,
    path.join(__dirname, '..', 'bin', 'yt-dlp'),
    'yt-dlp',
  ].filter(Boolean);
  for (const c of cands) {
    try {
      if (c.includes('/') || c.includes('\\')) {
        if (fs.existsSync(c) && (fs.statSync(c).mode & 0o111)) { _bin = c; return _bin; }
      } else { _bin = c; return _bin; } // PATH lookup — spawn batayega
    } catch { /* next */ }
  }
  _bin = null;
  return null;
}
async function ytdlpAvailable() {
  const bin = findYtdlp();
  if (!bin) return false;
  try {
    await new Promise((resolve, reject) => {
      execFile(bin, ['--version'], { timeout: 15000 }, (err, out) => {
        if (err) reject(err); else resolve(String(out || '').trim());
      });
    });
    return true;
  } catch { _bin = null; _binChecked = false; return false; }
}

let _ffmpeg = null;
async function hasFfmpeg() {
  if (_ffmpeg !== null) return _ffmpeg;
  const bin = process.env.FFMPEG_PATH || 'ffmpeg';
  try {
    await new Promise((resolve, reject) => {
      execFile(bin, ['-version'], { timeout: 10000 }, (err) => (err ? reject(err) : resolve()));
    });
    _ffmpeg = true;
  } catch { _ffmpeg = false; }
  return _ffmpeg;
}

function runYtdlp(args, timeoutMs = 90000) {
  const bin = findYtdlp();
  if (!bin) return Promise.reject(new Error('yt-dlp binary nahi mili (build mein download hoti hai)'));
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} reject(new Error('yt-dlp timeout')); }, timeoutMs);
    child.stdout.on('data', (d) => { if (out.length < 200000) out += d.toString(); });
    child.stderr.on('data', (d) => { err += d.toString(); if (err.length > 4000) err = err.slice(-4000); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout: out, stderr: err });
      else reject(new Error('yt-dlp exit ' + code + ': ' + err.trim().split('\n').slice(-2).join(' | ').slice(0, 300)));
    });
  });
}

const BASE_ARGS = ['--js-runtimes', 'node', '--no-playlist', '--no-warnings', '--socket-timeout', '30', '--retries', '1'];

// Direct media URL nikalo (sirf ?json=1 / proxy-token ke liye — caller ko kabhi mat do).
async function getMediaUrl(mediaUrl, kind = 'audio') {
  const fmt = kind === 'audio'
    ? 'bestaudio[ext=m4a]/bestaudio'
    : 'bv*[ext=mp4][height<=720]+ba[ext=m4a]/b[ext=mp4][height<=720]/b[ext=mp4]/b';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const args = [...BASE_ARGS];
      if (attempt === 1) args.push('--force-ipv4');
      args.push('-g', '-f', fmt, mediaUrl);
      const { stdout } = await runYtdlp(args, 90000);
      const line = stdout.split('\n').map((s) => s.trim()).filter((s) => /^https?:\/\//.test(s)).pop();
      if (line) return line;
      throw new Error('yt-dlp: koi URL nahi mili');
    } catch (e) {
      if (attempt === 1) throw new Error('yt-dlp: ' + e.message);
    }
  }
  throw new Error('yt-dlp: URL nahi mili');
}

// Metadata (title, formats) — /api/download generic ke liye.
async function getInfo(mediaUrl) {
  const { stdout } = await runYtdlp([...BASE_ARGS, '-J', mediaUrl], 90000);
  const data = JSON.parse(stdout);
  const formats = (data.formats || []).filter((f) => f.url).map((f) => ({
    url: f.url, ext: f.ext || null, format_id: f.format_id || null,
    height: f.height || null, abr: f.abr || null,
    vcodec: f.vcodec || null, acodec: f.acodec || null,
    filesize: f.filesize || f.filesize_approx || null,
  }));
  return { title: data.title || null, duration: data.duration || null, id: data.id || null, formats };
}

// File ko yt-dlp se download karke seedha client ko pipe karo.
// kind: 'audio' | 'video'. res: express response (headers yahan set hote hain).
// Returns { ext, converted } — ext 'mp3' (ffmpeg) ya 'm4a' (bina ffmpeg), video 'mp4'.
// NOTE: yt-dlp `-x --audio-format mp3 -o -` stdout par convert NAHI karta
// (WebM hi nikalta hai — live test 2026-12-16). Is liye REAL mp3 ke liye
// yt-dlp ka stdout ffmpeg ke stdin mein pipe karte hain:
//   yt-dlp bestaudio -> ffmpeg libmp3lame -> client (koi disk use nahi).
async function pipeMedia(mediaUrl, kind, res, opts = {}) {
  const bin = findYtdlp();
  if (!bin) throw new Error('yt-dlp binary nahi mili (build mein download hoti hai)');
  const ffmpeg = await hasFfmpeg();
  const ffmpegBin = process.env.FFMPEG_PATH || 'ffmpeg';

  // Spawn chain: [yt-dlp] -> (ffmpeg?) -> res
  let source; // child whose stdout goes to the client
  let children = [];
  let ext, contentType, converted = false;
  if (kind === 'audio') {
    const ytdlp = spawn(bin, [...BASE_ARGS, '-f', 'bestaudio[ext=m4a]/bestaudio', '-o', '-', mediaUrl], { stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(ytdlp);
    if (ffmpeg) {
      const ff = spawn(ffmpegBin, ['-v', 'error', '-i', 'pipe:0', '-vn', '-c:a', 'libmp3lame', '-q:a', '2', '-f', 'mp3', 'pipe:1'], { stdio: ['pipe', 'pipe', 'pipe'] });
      children.push(ff);
      ytdlp.stdout.pipe(ff.stdin);
      ytdlp.stdout.on('error', () => { try { ff.stdin.end(); } catch {} });
      source = ff;
      ext = 'mp3'; contentType = 'audio/mpeg'; converted = true;
    } else {
      source = ytdlp;
      ext = 'm4a'; contentType = 'audio/mp4';
    }
  } else {
    // Video: yt-dlp `-o -` par --remux-video mp4 kaam NAHI karta (WebM hi
    // nikalta hai — live test). Is liye ffmpeg ho to us se remux karo:
    //   yt-dlp merged stream -> ffmpeg -c copy fragmented-mp4 -> client
    // (re-encode nahi, sirf container badalta hai — fast, seekable nahi
    //  hone par bhi fragmented mp4 chalta hai). Bina ffmpeg: single muxed
    //  mp4 file (itag 18/22, 360p/720p) lo.
    if (ffmpeg) {
      const ytdlp = spawn(bin, [...BASE_ARGS, '-f', 'bv*[height<=720]+ba/b[height<=720]/b', '-o', '-', mediaUrl], { stdio: ['ignore', 'pipe', 'pipe'] });
      const ff = spawn(ffmpegBin, ['-v', 'error', '-i', 'pipe:0', '-c', 'copy', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1'], { stdio: ['pipe', 'pipe', 'pipe'] });
      children.push(ytdlp, ff);
      ytdlp.stdout.pipe(ff.stdin);
      ytdlp.stdout.on('error', () => { try { ff.stdin.end(); } catch {} });
      source = ff;
    } else {
      const ytdlp = spawn(bin, [...BASE_ARGS, '-f', 'b[ext=mp4][height<=720]/b[ext=mp4]/b', '-o', '-', mediaUrl], { stdio: ['ignore', 'pipe', 'pipe'] });
      children.push(ytdlp);
      source = ytdlp;
    }
    ext = 'mp4'; contentType = 'video/mp4';
  }

  return new Promise((resolve, reject) => {
    let sent = false, errBuf = '', done = false;
    const killAll = () => { for (const c of children) { try { c.kill('SIGKILL'); } catch {} } };
    const timer = setTimeout(() => { killAll(); if (!sent) reject(new Error('yt-dlp timeout (180s)')); }, 180000);
    const finish = (err) => {
      if (done) return; done = true; clearTimeout(timer);
      if (err) reject(err); else resolve({ ext, converted, contentType });
    };
    for (const c of children) c.stderr.on('data', (d) => { errBuf += d.toString(); if (errBuf.length > 4000) errBuf = errBuf.slice(-4000); });
    source.stdout.on('data', (chunk) => {
      if (!sent) {
        sent = true;
        res.status(200);
        res.setHeader('Content-Type', opts.contentType || contentType);
        if (opts.filename) res.setHeader('Content-Disposition', `attachment; filename="${String(opts.filename).replace(/"/g, '')}"`);
        res.setHeader('Cache-Control', 'no-store');
      }
      if (!res.write(chunk)) source.stdout.pause();
    });
    res.on('drain', () => { try { source.stdout.resume(); } catch {} });
    let exited = 0;
    const needExit = children.length;
    for (const c of children) {
      c.on('error', () => { if (!sent) finish(new Error('spawn fail: ' + errBuf.trim().split('\n').slice(-2).join(' | ').slice(0, 300))); });
      c.on('close', (code) => {
        exited += 1;
        if (exited < needExit) return;
        if (!sent) finish(new Error('yt-dlp exit ' + code + ': ' + errBuf.trim().split('\n').slice(-2).join(' | ').slice(0, 300)));
        else { try { res.end(); } catch {} finish(null); }
      });
    }
    res.on('close', () => { killAll(); if (!sent) finish(new Error('client disconnect')); });
  });
}

module.exports = { findYtdlp, ytdlpAvailable, hasFfmpeg, getMediaUrl, getInfo, pipeMedia };
