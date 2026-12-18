'use strict';

const fs = require('fs').promises;
const { cachedIptvGuide } = require('../NodeApp/stalker-guide');

async function main() {
  const [directory, input, output] = process.argv.slice(2);
  const channels = JSON.parse(await fs.readFile(input, 'utf8'));
  const guide = await cachedIptvGuide(directory, channels);
  const payload = JSON.stringify(guide);
  if (Buffer.byteLength(payload) > 16777216) throw new Error('Cached IPTV guide exceeds size limit');
  await fs.writeFile(output, payload);
  process.stdout.write('indexed\n');
}

main().catch(() => { process.exitCode = 1; });
