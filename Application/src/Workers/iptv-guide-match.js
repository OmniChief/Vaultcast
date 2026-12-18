'use strict';

const fs = require('fs').promises;
const { scanHeader } = require('./epg-channels');
const { matchName } = require('../NodeApp/stalker-guide');

async function main() {
  const [source, input, output, country] = process.argv.slice(2);
  const channels = JSON.parse(await fs.readFile(input, 'utf8'));
  const normalize = name => matchName(name || '', value => value);
  const wanted = new Set(channels.filter(c => !country || !c.country || c.country === country).map(c => normalize(c.name)).filter(Boolean));
  const matches = new Map();
  await scanHeader(source, channel => {
    const key = normalize(channel.name || channel.id);
    if (!wanted.has(key)) return;
    const list = matches.get(key) || [];
    if (list.length < 20) list.push({ id: channel.id, name: channel.name || channel.id });
    matches.set(key, list);
  });
  const result = Object.create(null);
  for (const channel of channels) {
    if (country && channel.country && channel.country !== country) continue;
    const list = matches.get(normalize(channel.name)) || [];
    if (!list.length) continue;
    // Prefer the advertised ID when it is one of the name matches.
    const exact = list.find(x => x.id === channel.tvgId);
    const raw = value => String(value || '').trim().toLowerCase().replace(/\.uk$/i, '');
    const same = list.filter(x => raw(x.name) === raw(channel.name));
    const distinct = new Set(list.map(x => raw(x.name)));
    const candidate = exact || (list.length === 1 ? list[0] :
      same.length && new Set(same.map(x => raw(x.name))).size === 1 ? same[0] :
      distinct.size === 1 ? list[0] : null);
    if (candidate) result[channel.id] = candidate.id;
  }
  await fs.writeFile(output, JSON.stringify(result));
  process.stdout.write('indexed\n');
}
main().catch(() => { process.exitCode = 1; });
