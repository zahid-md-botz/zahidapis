'use strict';
// YouTube Music InnerTube — search + player probe.
// Reused logic from ZAHID-API scrape-ytmusik.js (no friend API, no key):
// WEB_REMIX search, then player probe rotating IOS -> WEB_REMIX -> ANDROID_VR.
// Returns direct audio/video format URLs — callers MUST stream them through
// src/proxy.js, never hand them to the user (googlevideo links are IP-locked).
const axios = require('axios');
const { UA_DESKTOP, cacheGet, cacheSet } = require('./util');

const MUSIC_API = 'https://music.youtube.com/youtubei/v1/';
const YT_API = 'https://www.youtube.com/youtubei/v1/';
const UA_IOS = 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)';
let clientVersion = '1.20261027.10.00';
let sessionReady = false;

async function ensureSession() {
  if (sessionReady) return;
  try {
    const res = await axios.get('https://music.youtube.com/', {
      headers: { 'User-Agent': UA_DESKTOP }, timeout: 15000, responseType: 'text',
    });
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
  const res = await axios.post(MUSIC_API + 'search?prettyPrint=false', body, {
    headers: { 'Content-Type': 'application/json', 'User-Agent': UA_DESKTOP, Origin: 'https://music.youtube.com', 'X-Youtube-Client-Name': '67', 'X-Youtube-Client-Version': clientVersion },
    timeout: 20000,
  });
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
  })(res.data);
  const out = songs.slice(0, 5);
  cacheSet(key, out, 6 * 3600 * 1000);
  return out;
}

const PLAYER_CLIENTS = [
  { id: 'IOS', base: YT_API, headers: { 'User-Agent': UA_IOS, 'X-Ios-Bundle-Identifier': 'com.google.ios.youtube' },
    context: () => ({ context: { client: { clientName: 'IOS', clientVersion: '20.10.4', deviceModel: 'iPhone16,2', osName: 'iPhone', osVersion: '18.3.2.21E236', hl: 'en', gl: 'ID' } } }) },
  { id: 'WEB_REMIX', base: MUSIC_API, headers: { 'User-Agent': UA_DESKTOP },
    context: () => ({ context: { client: { hl: 'en', gl: 'ID', clientName: 'WEB_REMIX', clientVersion } } }) },
  { id: 'ANDROID_VR', base: YT_API, headers: { 'User-Agent': 'com.google.android.apps.youtube.vr.oculus/1.61.48 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip' },
    context: () => ({ context: { client: { clientName: 'ANDROID_VR', clientVersion: '1.61.48', deviceMake: 'Oculus', deviceModel: 'Quest 3', osName: 'Android', osVersion: '12L', androidSdkVersion: 32, hl: 'en', gl: 'ID' } } }) },
];

async function probePlayer(videoId) {
  const key = 'player:' + videoId;
  const hit = cacheGet(key);
  if (hit) return hit;
  for (const client of PLAYER_CLIENTS) {
    try {
      if (client.id === 'WEB_REMIX') await ensureSession();
      const body = Object.assign(client.context(), { videoId, contentCheckOk: true, racyCheckOk: true });
      const res = await axios.post(`${client.base}player?prettyPrint=false`, body, {
        headers: Object.assign({ 'Content-Type': 'application/json' }, client.headers),
        timeout: 20000,
      });
      const data = res.data;
      const formats = [].concat((data.streamingData || {}).formats || [], (data.streamingData || {}).adaptiveFormats || []);
      if (data.playabilityStatus && data.playabilityStatus.status === 'OK' && formats.length) {
        const out = { client: client.id, title: (data.videoDetails || {}).title || null, formats, expiresInSeconds: (data.streamingData || {}).expiresInSeconds || null };
        cacheSet(key, out, 3600 * 1000); // googlevideo links expire in ~6h; cache 1h only
        return out;
      }
    } catch { /* try next client */ }
  }
  return null;
}
module.exports = { searchMusic, probePlayer };
