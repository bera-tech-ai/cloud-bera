'use strict';

// Sharp is optional: hosts that install with --ignore-scripts / cached
// node_modules (e.g. BeraHost pnpm) can ship a broken native binary.
// Never require it at module load — only when an image feature runs.
let cached;
let loadError;

function loadSharp() {
  if (cached) return cached;
  if (loadError) throw loadError;
  try {
    cached = require('sharp');
    return cached;
  } catch (e) {
    loadError = new Error('Image processing (sharp) is unavailable on this host: ' + e.message);
    throw loadError;
  }
}

function sharpAvailable() {
  try { loadSharp(); return true; } catch { return false; }
}

module.exports = { loadSharp, sharpAvailable };
