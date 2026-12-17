'use strict';
// Vercel cron ping — Render /health har 10 min (2026-12-17).
// Sirf Vercel project mein deploy karo (keep-alive/vercel-ping/ folder se).
// NOTE: Vercel Hobby (free) plan par cron sirf ROZANA 1 dafa chalta hai —
// 10-min cron ke liye Pro chahiye. Is liye ye sirf OPTIONAL hai; asal
// keep-alive GitHub Actions se hai (.github/workflows/keep-alive.yml).
// Koi secret / key nahi — sirf public /health GET.
module.exports = async (req, res) => {
  try {
    const r = await fetch('https://zahidapi.onrender.com/health', { signal: AbortSignal.timeout(55000) });
    const body = await r.text();
    res.status(200).json({ ok: r.ok, status: r.status, render: body.slice(0, 300) });
  } catch (e) {
    res.status(200).json({ ok: false, error: String((e && e.message) || e) });
  }
};
