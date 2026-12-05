// Load the verified public-source configuration, then start the original server.
const fs = require('node:fs');
const path = require('node:path');
const presets = JSON.parse(fs.readFileSync(path.join(__dirname, 'source-presets.json'), 'utf8'));
for (const [key, value] of [['DEFAULT_SOURCES', presets.sources], ['DEFAULT_LIVE_SOURCES', presets.liveSources]]) {
  if (!Array.isArray(value)) throw new Error(key + ' must be an array');
  process.env[key] = JSON.stringify(value);
}
require(path.join(__dirname, 'libretv', 'server.js'));
