// Browser runtime disabled in Bera AI v3 (stage 1): no Playwright/Chromium/Puppeteer.
// Screenshots use remote capture APIs only; nothing is auto-installed.
const logger = require('../logger');
async function ensureBrowsers() {
  logger.info('browser auto-install disabled; remote screenshot fallback only');
  return { ok: false, skipped: true, disabled: true, reason: 'local browser disabled in Bera AI v3' };
}
module.exports = { ensureBrowsers };
