'use strict';
// BeraHost + Agent OS + remote screenshot/vision. Env keys only, truthful status.
const base = () => (process.env.BERAHOST_API_URL || 'https://berahost-fbeiqtj7.manus.space').replace(/\/$/, '');
const key = () => process.env.BERAHOST_API_KEY || process.env.BH_API_KEY || '';
async function bh(path, opts = {}) {
  if (!key()) return { ok: false, error: 'BERAHOST_API_KEY not set on server. Set it in .env (never paste in chat).' };
  const res = await fetch(`${base()}/api${path}`, { ...opts, headers: { 'x-api-key': key(), 'content-type': 'application/json', ...(opts.headers || {}) } });
  const text = await res.text(); let data; try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 500) }; }
  return { ok: res.ok, status: res.status, data };
}
const listDeployments = () => bh('/deployments');
const deploymentStatus = (slug) => bh(`/deployments/${encodeURIComponent(slug)}`);
async function deployRepo({ repoUrl, name, type = 'bot' }) {
  if (!repoUrl) return { ok: false, error: 'repoUrl required (public GitHub repo for BeraHost clone).' };
  return bh('/deployments', { method: 'POST', body: JSON.stringify({ repoUrl, name, type }) });
}
function screenshotUrl(url) {
  if (!/^https?:\/\//i.test(String(url || ''))) return null;
  return `https://image.thum.io/get/width/1280/${encodeURIComponent(url)}`;
}
async function fetchScreenshot(url) {
  const u = screenshotUrl(url); if (!u) return { ok: false, error: 'Valid http(s) URL required.' };
  const res = await fetch(u); if (!res.ok) return { ok: false, error: `Screenshot service HTTP ${res.status}` };
  return { ok: true, buffer: Buffer.from(await res.arrayBuffer()), url: u };
}
async function analyzeImage(buffer, prompt = 'Describe this screenshot, note layout, text and any errors.') {
  const gemini = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!gemini) return { ok: false, error: 'Vision unavailable: GEMINI_API_KEY not set. Screenshot still sent.' };
  const model = process.env.GEMINI_MODEL || 'gemini-2.0-flash';
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${gemini}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: 'image/png', data: buffer.toString('base64') } }] }] }),
  });
  const data = await res.json().catch(() => ({}));
  const text = data?.candidates?.[0]?.content?.parts?.map(p => p.text).join('') || '';
  return text ? { ok: true, text } : { ok: false, error: `Vision HTTP ${res.status}` };
}
module.exports = { bh, listDeployments, deploymentStatus, deployRepo, screenshotUrl, fetchScreenshot, analyzeImage };
