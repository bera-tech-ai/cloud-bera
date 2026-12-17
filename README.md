# Bera AI v3

WhatsApp AI agent by Bruce Bera / Bera Tech.

Stage 1: proven connection/router/agent base, fully rebranded to Bera AI,
with local Playwright/Chromium/Puppeteer removed. Screenshots use remote
capture APIs only; nothing browser-related is auto-installed.

## Run (VPS)

1. Copy `.env.example` to `.env` and fill values on the server only
   (owner/pairing numbers digits-only, API keys never in chat/Git).
2. `npm install --omit=dev --ignore-scripts`
3. Stop any other bot instance on the same WhatsApp number first.
4. `pm2 start ecosystem.config.cjs` then `pm2 logs bera-ai-v3`
5. Enter pairing code, wait 1 minute, test `ping`, restart, `ping` again.
   Only `pm2 save` after restart ping passes.

Trigger name: `bera` (also `bera ai`). Menu: `menu` / `normal menu`.

## Stages 2-5 (local, mock-tested)
- Commands: 491 unique menu commands (93 Bera enhancements + base surface). No sticker commands.
- Promo/broadcast/reminders/cron: preview + single-use confirm (2 min), paced, persisted, restart resume.
- ChatBera/voice/status: per-chat enable, group voice replies to anyone, PM voice per sender, status view/like toggles.
- BeraHost/Agent OS/screenshot+vision agent tools; remote screenshot only, no local browser.
- Local test: `npm install --omit=dev --ignore-scripts && npm test && npm run check`
