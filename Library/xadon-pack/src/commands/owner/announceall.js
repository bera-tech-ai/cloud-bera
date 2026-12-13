// XADON V8 · announceall — broadcast to all groups, exactly as typed.
// Poster format: send/reply to an image with ".announceall <caption>" —
// image + caption raw, line breaks preserved, no card wrapper on the
// group message. Text-only broadcasts the same way.
const { extractBroadcastImage, listGroups, broadcastToGroups } = require('../../lib/broadcast')

module.exports = {
  name: 'announceall', alias: ['gannounce', 'tellall', 'bcast'], desc: 'Announce to all groups (poster image + caption, or text, exactly as typed)', usage: '.announceall <text> — or send/reply to a poster image with .announceall <caption>', category: 'owner', owner: true,
  async run({ sock, m, text, rawText, reply, ui }) {
    const body = String(rawText || text || '').trim()
    const image = await extractBroadcastImage(m)
    if (image?.error) return reply(ui.notice('error', 'Poster failed', image.error))
    if (!body && !image) return reply(ui.notice('info', 'Announce', 'Send a poster image with caption .announceall <text>, reply to a poster, or type .announceall <text>'))
    const groups = (await listGroups(sock)).slice(0, 30)
    if (!groups.length) return reply(ui.notice('error', 'No groups', 'Could not list groups on this runtime.'))
    const { sent, failed, total, overflowed } = await broadcastToGroups({ sock, groups, text: body, image: image?.buffer })
    const kind = image ? 'poster + caption' : 'message'
    return reply(ui.notice(sent ? 'success' : 'error', 'Announced',
      `Delivered ${kind} to ${sent}/${total} groups${failed ? `, ${failed} failed` : ''}.${overflowed ? ' Caption was over 1024 chars — the rest followed as a text message.' : ''}`))
  },
}
