'use strict';
// YouTube Music InnerTube — search + player probe.
// Browser-feel: cookie jar (pehle homepage, phir API), rotated browser
// headers, jitter, challenge detection. Agar player challenge de to
// ChallengeError — caller agle fallback (yt-dlp) par jata hai.
// NOTE: probe se mili formats mein url hoti hai, lekin kuch formats sirf
// signatureCipher rakhti hain (url nahi) — wo bestAudioFormat mein skip hoti
// hain; cipher decipher yt-dlp karta hai, is liye yt-dlp primary hai.
const { browserGet, browserPost, primeSession, randomUA, jitter, ChallengeError } = require('./browser');
const { cacheGet, cacheSet } = require('./util');

const MUSIC_API = 'https://music.youtube.com/youtubei/v1/';
const YT_API = 'https://www.youtube.com/youtubei/v1/';
const UA_IOS = 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)';
let clientVersion = '1.20261027.10.00';
let sessionReady = false;

async function ensureSession() {
  if (sessionReady) return;
  try {
    await primeSession('https://music.youtube.com/', { source: 'ytmusic' });
    const res = await browserGet('https://music.youtube.com/', { navigation: true, source: 'ytmusic', timeout: 15000 });
    const m = String(res.data).match(/INNERTUBE_CLIENT_VERSION\\?"\s*:\s*\\?"([\d.]+)/);
    if (m) clientVersion = m[1];
  } catch { /* keep fallback version */ }
  sessionReady = true;
}

async function searchMusic(query) {
  const key = 'ytm:' + query.toLowerCase();
  const hit = cacheGet(key);
  if (hit) return hit;
  await ensureSession();
  const body = { context: { client: { hl: 'en', gl: 'ID', clientName: 'WEB_REMIX', clientVersion } }, query };
  const res = await browserPost(MUSIC_API + 'search?prettyPrint=false', body, {
    source: 'ytmusic', timeout: 20000, ajax: true,
    headers: { 'Content-Type': 'application/json', Origin: 'https://music.youtube.com', 'X-Youtube-Client-Name': '67', 'X-Youtube-Client-Version': clientVersion },
  });
  const data = typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
  const songs = [];
  (function walk(o) {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) return o.forEach(walk);
    const it = o.musicResponsiveListItemRenderer;
    if (it) {
      const runs = (((it.flexColumns || [])[0] || {}).musicResponsiveListItemFlexColumnRenderer || {}).text || {};
      const title = (runs.runs || []).map((r) => r.text).join('').trim();
      let videoId = null;
      (function findNav(n) {
        if (!n || typeof n !== 'object') return;
        if (n.watchEndpoint && n.watchEndpoint.videoId) videoId = n.watchEndpoint.videoId;
        for (const k in n) if (typeof n[k] === 'object') findNav(n[k]);
      })(it);
      if (title && videoId) songs.push({ videoId, title, url: `https://www.youtube.com/watch?v=${videoId}` });
    }
    for (const k in o) if (typeof o[k] === 'object') walk(o[k]);
  })(data);
  const out = songs.slice(0, 5);
  cacheSet(key, out, 6 * 3600 * 1000);
  return out;
}

const PLAYER_CLIENTS = [
  { id: 'IOS', base: YT_API,
    headers: () => ({ 'User-Agent': UA_IOS, 'X-Ios-Bundle-Identifier': 'com.google.ios.youtube' }),
    context: () => ({ context: { client: { clientName: 'IOS', clientVersion: '20.10.4', deviceModel: 'iPhone16,2', osName: 'iPhone', osVersion: '18.3.2.21E236', hl: 'en', gl: 'ID' } } }) },
  { id: 'WEB_REMIX', base: MUSIC_API,
    headers: () => ({ 'User-Agent': randomUA() }),
    context: () => ({ context: { client: { hl: 'en', gl: 'ID', clientName: 'WEB_REMIX', clientVersion } } }) },
  { id: 'ANDROID_VR', base: YT_API,
    headers: () => ({ 'User-Agent': 'com.google.android.apps.youtube.vr.oculus/1.61.48 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip' }),
    context: () => ({ context: { client: { clientName: 'ANDROID_VR', clientVersion: '1.61.48', deviceMake: 'Oculus', deviceModel: 'Quest 3', osName: 'Android', osVersion: '12L', androidSdkVersion: 32, hl: 'en', gl: 'ID' } } }) },
];

async function probePlayer(videoId) {
  const key = 'player:' + videoId;
  const hit = cacheGet(key);
  if (hit) return hit;
  let lastChallenge = null;
  for (const client of PLAYER_CLIENTS) {
    try {
      if (client.id === 'WEB_REMIX') await ensureSession();
      await jitter(200, 700);
      const body = Object.assign(client.context(), { videoId, contentCheckOk: true, racyCheckOk: true });
      const res = await browserPost(`${client.base}player?prettyPrint=false`, body, {
        source: 'ytmusic-' + client.id, timeout: 20000, ajax: true,
        headers: Object.assign({ 'Content-Type': 'application/json' }, client.headers()),
      });
      const data = typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
      const reason = (data.playabilityStatus && (data.playabilityStatus.reason || '')) || '';
      if (/captcha|verify|robot|sign in to confirm/i.test(reason)) {
        lastChallenge = new ChallengeError('ytmusic-' + client.id, 'captcha-challenge', 200);
        continue;
      }
      const formats = [].concat((data.streamingData || {}).formats || [], (data.streamingData || {}).adaptiveFormats || []);
      if (data.playabilityStatus && data.playabilityStatus.status === 'OK' && formats.length) {
        const out = { client: client.id, title: (data.videoDetails || {}).title || null, formats, expiresInSeconds: (data.streamingData || {}).expiresInSeconds || null };
        cacheSet(key, out, 3600 * 1000); // googlevideo links expire in ~6h; cache 1h only
        return out;
      }
    } catch (e) {
      if (e && e.isChallenge) { lastChallenge = e; continue; }
      /* try next client */
    }
  }
  if (lastChallenge) throw lastChallenge;
  return null;
}
module.exports = { searchMusic, probePlayer };
