'use strict';
// getdl.space DIRECT scrape — platform scrape, NO third-party API.
// Zahid ka standing rule (2026-12-17): kisi aur ki API call nahi — sirf
// bheje gaye scrapers (KumpulanScraper zip) se platforms ko scrape karo.
// Ye module zip ke scrape-aio2.js ka port hai, CURRENT API flow ke saath
// (live verify 2026-12-17, is VM se):
//
//   Zip wala flow (GET /api/session -> {sessionId} + getdl_sid cookie)
//   AB NAHI chalta: /api/session ab {success, challenge, difficulty:0,
//   expiresInMs} deta hai — sessionId NAHI. Naya flow:
//   1) GET /api/session -> challenge lo, cookie getdl_sid lo.
//   2) POST /api/download {url, sessionId: <challenge>} (+ cookie) ->
//      {success, platform, engine, result: {id, title, author,
//      thumbnailUrl, previewStreamUrl, formats: [{id, type,
//      qualityLabel, extension, downloadUrl}]}}.
//      NOTE: engine ab "youtubeultra" hai — getdl ke backend ki baat hai,
//      hum getdl ki WEBSITE ko scrape kar rahe hain, youtubeultra ki API
//      ko seedha call NAHI kar rahe.
//   3) formats ke downloadUrl signed hote hain (youtubeultra -> 302 ->
//      googlevideo) — file HAMESHA isi server se fetch hoti hai.
//
//   Caveat (live test): YouTube ke liye sirf 2 formats aate hain — video
//   MP4 720p aur "Audio (MP3)" — DONO ka downloadUrl EK HI mp4 file hai
//   (itag 18, video+audio). Audio ke liye ffmpeg se MP3 banana parta hai
//   (src/proxy.js streamToMp3); bina ffmpeg ke mp4 hi serve hoti hai.
//   Title/author generic hote hain ("YouTube Video" / "YouTube Creator").
// No new dependencies — axios only. Koi secret / key nahi.
const axios = require('axios');

const SITE = 'https://getdl.space';
const HOME = `${SITE}/en`;
const API_SESSION = `${SITE}/api/session`;
const API_DOWNLOAD = `${SITE}/api/download`;
const UA =
  'Mozilla/5.0 (Linux; Android 13; Mobile) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
const HEADERS = {
  'User-Agent': UA,
  Accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9,id;q=0.8',
};

function normalizeUrl(u) {
  if (typeof u !== 'string' || !u) return u;
  return u.replace(/\\u002f/gi, '/').replace(/\\\//g, '/').trim();
}

// Session: challenge lo + getdl_sid cookie lo. challenge hi sessionId hai.
async function createSession() {
  const res = await axios.get(API_SESSION, {
    timeout: 15000,
    headers: { ...HEADERS, Referer: HOME, Origin: SITE },
    validateStatus: () => true,
  });
  const body = typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
  if (!body || !body.success || !body.challenge) {
    throw new Error('getdl: session fail — ' + JSON.stringify(body).slice(0, 200));
  }
  const setCookie = res.headers['set-cookie'] || [];
  const raw = setCookie.find((c) => /^getdl_sid=/i.test(c)) || '';
  return { sessionId: body.challenge, cookie: raw.split(';')[0] || '' };
}

// URL resolve karo. Returns { title, author, thumbnail, platform, formats }.
async function resolveGetdl(targetUrl) {
  let session;
  try {
    session = await createSession();
  } catch (e) {
    throw new Error('getdl: ' + e.message);
  }
  const res = await axios.post(API_DOWNLOAD, { url: targetUrl, sessionId: session.sessionId }, {
    timeout: 60000,
    validateStatus: () => true,
    headers: {
      'Content-Type': 'application/json',
      ...HEADERS,
      Origin: SITE,
      Referer: HOME,
      ...(session.cookie ? { Cookie: session.cookie } : {}),
    },
  });
  let body = res.data;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = null; } }
  if (!body || !body.success || !body.result) {
    throw new Error('getdl: resolve fail — ' + (body && (body.error || body.code) ? (body.error || body.code) : 'HTTP ' + res.status));
  }
  const data = body.result;
  const formats = (Array.isArray(data.formats) ? data.formats : []).map((f) => ({
    id: f.id || null,
    type: f.type || null, // 'video' | 'audio'
    label: f.qualityLabel || null,
    quality: f.qualityLabel || null,
    ext: f.extension || null,
    downloadUrl: normalizeUrl(f.downloadUrl),
  })).filter((f) => f.downloadUrl);
  if (!formats.length) throw new Error('getdl: koi format nahi mila');
  return {
    title: data.title || null,
    author: data.author || null,
    thumbnail: normalizeUrl(data.thumbnailUrl) || null,
    platform: body.platform || data.platform || null,
    formats,
    pickAudio: () => formats.find((f) => f.type === 'audio') || null,
    pickVideo: () => {
      const vids = formats.filter((f) => f.type === 'video');
      return vids[0] || null;
    },
  };
}

module.exports = { resolveGetdl, createSession };
