// BOSSBLAST · broadcast to every group (owner only), exactly as typed.
// Design format: send the poster image with a caption starting
// ".bossblast <deal text>", or reply to a poster with ".bossblast <text>".
// Image + caption raw, line breaks preserved, no card wrapper on the
// group message. Text-only broadcasts the same way.
const { extractBroadcastImage, listGroups, broadcastToGroups } = require('../../lib/broadcast')

module.exports = {
  name: 'bossblast', alias: ['bblast'], desc: 'Broadcast to all groups (poster image + caption, or text, exactly as typed)', usage: '.bossblast <message> — or send/reply to a poster image with .bossblast <caption>', category: 'boss', owner: true,
  async run({ text, rawText, reply, ui, sock, m, fail }) {
    const body = String(rawText || text || '').trim()
    const image = await extractBroadcastImage(m)
    if (image?.error) return fail('Poster failed', image.error)
    if (!body && !image) return reply(ui.notice('info', 'Boss blast', 'Send a poster image with caption .bossblast <deal text>, reply to a poster with .bossblast <text>, or type .bossblast <message>'))
    const groups = await listGroups(sock)
    if (!groups.length) return fail('No groups', 'The bot is not in any group yet.')
    const { sent, failed, total, overflowed } = await broadcastToGroups({
      sock, groups, text: body, image: image?.buffer,
    })
    const kind = image ? 'poster + caption' : 'message'
    return reply(ui.notice(sent ? 'success' : 'error', 'Blasted',
      `Delivered ${kind} to ${sent}/${total} groups${failed ? `, ${failed} failed` : ''}.${overflowed ? ' Caption was over 1024 chars — the rest followed as a text message.' : ''}`))
  },
}
