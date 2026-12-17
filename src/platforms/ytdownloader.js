'use strict';
// ytdownloader.tech DIRECT scrape — platform scrape, NO third-party API.
// Zahid ka standing rule (2026-12-17): kisi aur ki API call nahi — sirf
// platforms ko seedha scrape karo. Ye module ytdownloader.tech ki WEBSITE
// ko scrape karta hai — OmegaTech / yt-dl-api ki API ko call NAHI karta
// (dono usi ke wrapper hain; engine yahi hai, live verify 2026-12-17).
//
// Live flow (is VM se verify, 2026-12-17):
//   1) POST /api/resolve {url} (Origin + Referer: https://ytdownloader.tech/)
//      -> {videoId, title, channel, durationSeconds,
//          video: [{height, formatId, sizeBytes}],
//          mp3: {formatId:"140"}, m4a: {formatId:"140", bitrateKbps:128},
//          prepared: {views: {"video:1080": {url, formatId}, ...,
//                              "m4a:140": {url}, "audio:140": {url:""}}}}
//      Resolve par SAB formats pehle se tayyar milte hain (afsos + ek
//      obscure naat video dono par) — video 144p-1080p + m4a:140.
//      File URLs: https://ytdownloader.tech/api/file?token=<JWT> — PORTABLE
//      hain (doosri IP se fetch: audio 200, 3,201,637 bytes, real M4A
//      ftyp iso5; video 200, 121 MB real MP4). Range ignore hoti hai —
//      poori file milti hai.
//   2) Agar wanted format prepared.views mein NA ho to:
//      POST /api/prepare {url, formatId, mode:"video"|"audio"} -> {job, status}
//      poll GET /api/prepare?job=<job> har 2.5s, jab tak status "ready"
//      (60s timeout). NOTE: prepare sirf tab valid hai jab format maujood
//      ho lekin tayyar na ho — pehle se tayyar format par ya ghalat
//      formatId par 400 aata hai: {"error":"That download request is not
//      valid."} (live probe). Is liye prepare sirf fallback hai; 400 ka
//      matlab "format available nahi", chain agle platform par jati hai.
//   3) File HAMESHA isi server se fetch hoti hai (src/proxy.js
//      fetchUpstream — media check + "Preparing" retry) — raw token URL
//      caller ko kabhi nahi milta.
// No new dependencies — axios only. Koi secret / key nahi.
const axios = require('axios');

const SITE = 'https://ytdownloader.tech';
const API_RESOLVE = `${SITE}/api/resolve`;
const API_PREPARE = `${SITE}/api/prepare`;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const HEADERS = {
  'User-Agent': UA,
  Origin: SITE,
  Referer: `${SITE}/`,
  Accept: 'application/json',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Prepare job: POST -> poll until ready (max 60s). Sirf tab call karo jab
// format prepared.views mein na ho — warna 400 aata hai.
async function prepareFormat(targetUrl, formatId, mode) {
  const res = await axios.post(API_PREPARE, { url: targetUrl, formatId: String(formatId), mode }, {
    timeout: 15000,
    headers: { ...HEADERS, 'Content-Type': 'application/json' },
    validateStatus: () => true,
  });
  let data = typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
  if (res.status === 400) throw new Error('ytdownloader: prepare invalid — ' + (data && data.error ? data.error : 'HTTP 400'));
  if (!data || !data.job) throw new Error('ytdownloader: prepare fail — ' + JSON.stringify(data).slice(0, 200));
  const start = Date.now();
  while (data.status !== 'ready') {
    if (data.status === 'failed') throw new Error('ytdownloader: prepare failed — ' + (data.error || 'job failed'));
    if (Date.now() - start > 60000) throw new Error('ytdownloader: prepare timeout (60s)');
    await sleep(2500);
    const poll = await axios.get(API_PREPARE, {
      params: { job: data.job },
      timeout: 15000,
      headers: HEADERS,
      validateStatus: () => true,
    });
    data = typeof poll.data === 'string' ? JSON.parse(poll.data) : poll.data;
    if (!data) throw new Error('ytdownloader: poll fail');
  }
  if (!data.url) throw new Error('ytdownloader: prepare ready lekin URL nahi');
  return data.url;
}

// URL resolve karo. Returns { videoId, title, author, durationSeconds,
// formats, pickAudio(), pickVideo(height), ensureAudio(), ensureVideo(height) }.
async function resolveYtdownloader(targetUrl) {
  const res = await axios.post(API_RESOLVE, { url: targetUrl }, {
    timeout: 30000,
    headers: { ...HEADERS, 'Content-Type': 'application/json' },
    validateStatus: () => true,
  });
  let body = res.data;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = null; } }
  if (res.status !== 200 || !body || !body.videoId) {
    throw new Error('ytdownloader: resolve fail — ' + (body && body.error ? body.error : 'HTTP ' + res.status));
  }
  const views = (body.prepared && body.prepared.views) || {};
  const formats = [];
  for (const [key, v] of Object.entries(views)) {
    if (!v || !v.url) continue;
    if (key.startsWith('video:')) {
      const height = parseInt(key.slice(6), 10);
      formats.push({ type: 'video', height, formatId: v.formatId || String(height), ext: 'mp4', sizeBytes: null, downloadUrl: v.url });
    } else if (key === 'm4a:140') {
      formats.push({ type: 'audio', height: null, formatId: '140', ext: 'm4a', sizeBytes: null, downloadUrl: v.url });
    }
  }
  // sizeBytes resolve ke video[] list se bharo (prepared views mein nahi hota)
  const sizes = {};
  for (const v of (body.video || [])) sizes[String(v.height)] = v.sizeBytes || null;
  for (const f of formats) if (f.type === 'video') f.sizeBytes = sizes[String(f.height)] ?? null;
  if (!formats.length) throw new Error('ytdownloader: koi format nahi mila');

  const pickAudio = () => formats.find((f) => f.type === 'audio') || null;
  const pickVideo = (wantHeight = 720) => {
    const vids = formats.filter((f) => f.type === 'video');
    if (!vids.length) return null;
    vids.sort((a, b) => Math.abs((a.height || 0) - wantHeight) - Math.abs((b.height || 0) - wantHeight));
    return vids[0];
  };
  return {
    videoId: body.videoId,
    title: body.title || null,
    author: body.channel || null,
    durationSeconds: body.durationSeconds || null,
    formats,
    pickAudio,
    pickVideo,
    // Tayyar format na ho to prepare karo (400 = format available nahi).
    ensureAudio: async () => {
      const a = pickAudio();
      if (a) return a;
      const url = await prepareFormat(targetUrl, '140', 'audio');
      return { type: 'audio', height: null, formatId: '140', ext: 'm4a', sizeBytes: null, downloadUrl: url };
    },
    ensureVideo: async (wantHeight = 720) => {
      const v = pickVideo(wantHeight);
      if (v) return v;
      const url = await prepareFormat(targetUrl, String(wantHeight), 'video');
      return { type: 'video', height: wantHeight, formatId: String(wantHeight), ext: 'mp4', sizeBytes: null, downloadUrl: url };
    },
  };
}

module.exports = { resolveYtdownloader, prepareFormat };
