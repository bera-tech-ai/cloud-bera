// Shared broadcast helper — poster image + caption, or plain text.
//
// Bera's design format (2026-12-13): the poster image on top with the
// deal text as its caption, exactly as typed — no header injected into
// the caption. Text-only broadcasts keep their existing headers.
//
// Image source, in order:
//   1. the command message itself is an image (caption starts .bossblast)
//   2. the command replies to / quotes an image
// The image is downloaded once and the same buffer sent to every group.

const CAPTION_LIMIT = 1024 // WhatsApp media caption limit
const MAX_IMAGE_BYTES = 16 * 1024 * 1024
const DEFAULT_PACE_MS = 800

const isImage = (msg) => Boolean(msg) && (
  msg.type === 'imageMessage' ||
  msg.mtype === 'imageMessage' ||
  String(msg.mimetype || '').startsWith('image/')
)

// Returns { buffer } | { error } | null (no image attached/quoted).
async function extractBroadcastImage(m) {
  const source = isImage(m) ? m : (isImage(m?.quoted) ? m.quoted : null)
  if (!source) return null
  if (typeof source.download !== 'function') return { error: 'Image download is unavailable on this runtime.' }
  let buffer
  try { buffer = await source.download() } catch (e) {
    return { error: `Could not download the poster image: ${String(e?.message || e).slice(0, 120)}` }
  }
  if (!Buffer.isBuffer(buffer) || !buffer.length) return { error: 'The poster image downloaded empty — resend it and try again.' }
  if (buffer.length > MAX_IMAGE_BYTES) return { error: `Poster image is too large (${(buffer.length / 1048576).toFixed(1)} MB, limit 16 MB).` }
  return { buffer }
}

// Split caption text at the WhatsApp limit; overflow goes as a follow-up
// text message so no part of the announcement is lost or truncated.
function splitCaption(text) {
  const body = String(text || '')
  if (body.length <= CAPTION_LIMIT) return { caption: body, overflow: '' }
  let cut = body.lastIndexOf('\n', CAPTION_LIMIT)
  if (cut < CAPTION_LIMIT / 2) cut = CAPTION_LIMIT
  return { caption: body.slice(0, cut).trimEnd(), overflow: body.slice(cut).trim() }
}

async function listGroups(sock) {
  try {
    if (typeof sock?.groupFetchAllParticipating !== 'function') return []
    const all = await sock.groupFetchAllParticipating()
    return Object.keys(all || {})
  } catch { return [] }
}

// Sends to each group, paced, EXACTLY as typed: line breaks preserved,
// no header/footer injected, and `raw: true` so the handler's response
// card wrapper leaves the group message untouched (the owner's
// confirmation reply keeps its card). With an image: image + caption
// exactly as typed (overflow as follow-up raw text).
// Returns { sent, failed, total, overflowed }.
async function broadcastToGroups({ sock, groups, text, image, paceMs = DEFAULT_PACE_MS, sleep }) {
  const wait = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)))
  const body = String(text || '').trim()
  const { caption, overflow } = image ? splitCaption(body) : { caption: '', overflow: '' }
  let sent = 0
  let failed = 0
  for (const gid of groups) {
    try {
      if (image) {
        await sock.sendMessage(gid, caption ? { image, caption } : { image })
        if (overflow) await sock.sendMessage(gid, { text: overflow, raw: true })
      } else {
        await sock.sendMessage(gid, { text: body, raw: true })
      }
      sent++
    } catch { failed++ }
    if (paceMs > 0) await wait(paceMs)
  }
  return { sent, failed, total: groups.length, overflowed: Boolean(overflow) }
}

module.exports = { CAPTION_LIMIT, MAX_IMAGE_BYTES, DEFAULT_PACE_MS, isImage, extractBroadcastImage, splitCaption, listGroups, broadcastToGroups }
