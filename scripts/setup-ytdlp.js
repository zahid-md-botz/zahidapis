'use strict';
// postinstall: yt-dlp standalone binary download karo (./bin/yt-dlp).
//
// Kyun zaroori hai (v3 fix, 2026-12-16 raat):
// v2 mein binary sirf render.yaml ke buildCommand se download hoti thi.
// Render dashboard se manual deploy (Build: `npm install`) mein render.yaml
// ka buildCommand IGNORE hota hai — is liye live server par bin/yt-dlp kabhi
// bana hi nahi, aur /api/ytmp3 + /api/tiktok dono "ytdlp: binary nahi mili"
// ke saath 502 dete rahe, jabke baaki fallbacks bhi Render IP par Cloudflare
// challenge (403) kha rahe the. npm install par postinstall HAMESHA chalta
// hai — dashboard se deploy ho ya Blueprint se — is liye binary ab har
// deploy par pakki banegi. Binary na mili / download fail ho to build FAIL
// nahi hogi (exit 0) — server phir bhi chalega, bas yt-dlp wala rasta band
// rahega aur /health ke baad wali pehli ytmp3 call se pata chal jayega.
//
// Koi secret nahi: yt-dlp GitHub releases se public binary aati hai.
const fs = require('fs');
const path = require('path');
const https = require('https');

const BIN_DIR = path.join(__dirname, '..', 'bin');
const BIN_PATH = path.join(BIN_DIR, 'yt-dlp');
const URL = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp';

function alreadyOk() {
  try {
    return fs.existsSync(BIN_PATH) && (fs.statSync(BIN_PATH).mode & 0o111) && fs.statSync(BIN_PATH).size > 1000000;
  } catch { return false; }
}

if (alreadyOk()) {
  console.log('[setup-ytdlp] bin/yt-dlp pehle se maujood hai, skip.');
  process.exit(0);
}

fs.mkdirSync(BIN_DIR, { recursive: true });
console.log('[setup-ytdlp] yt-dlp download ho raha hai...');

function get(url, redirectsLeft, done) {
  https.get(url, { headers: { 'User-Agent': 'zahid-direct-file-api-setup' } }, (res) => {
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
      res.resume();
      return get(res.headers.location, redirectsLeft - 1, done);
    }
    if (res.statusCode !== 200) {
      res.resume();
      return done(new Error('HTTP ' + res.statusCode));
    }
    const file = fs.createWriteStream(BIN_PATH);
    res.pipe(file);
    file.on('finish', () => file.close(() => done(null)));
    file.on('error', done);
  }).on('error', done);
}

get(URL, 5, (err) => {
  if (err) {
    console.log('[setup-ytdlp] WARNING: download fail ho gaya (' + err.message + ') — build jaari hai, yt-dlp wala rasta band rahega.');
    try { fs.unlinkSync(BIN_PATH); } catch {}
    process.exit(0);
  }
  try {
    fs.chmodSync(BIN_PATH, 0o755);
    console.log('[setup-ytdlp] OK: bin/yt-dlp tayyar hai (' + fs.statSync(BIN_PATH).size + ' bytes).');
  } catch (e) {
    console.log('[setup-ytdlp] WARNING: chmod fail (' + e.message + ').');
  }
  process.exit(0);
});
