'use strict';

const { createReadStream, promises: fs } = require('fs');
const { TextDecoder } = require('util');
const sax = require('./vendor/sax');

function timestamp(value) {
  const m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(?:\s*([+-]\d{4}|UTC|GMT|Z))?/.exec(value || '');
  if (!m) return null;
  const zone = m[7] || '+0000';
  const offset = /^[+-]/.test(zone)
    ? (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(3))) * (zone[0] === '-' ? -1 : 1) : 0;
  const time = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - offset * 60000;
  return Number.isFinite(time) ? time : null;
}

async function main() {
  const [source, wantedFile, target, fromText, toText] = process.argv.slice(2);
  const from = Number(fromText), to = Number(toText);
  if (!source || !wantedFile || !target || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from >= to)
    throw new Error('Invalid guide selection');
  const wanted = new Set(JSON.parse(await fs.readFile(wantedFile, 'utf8')));
  const schedule = Object.create(null);
  const parser = sax.parser(true, { strictEntities: true, position: false });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let depth = 0, bytes = 0, retained = 0, limit = 30, event = null, keys = [], field = '', fieldDepth = 0, value = '';
  function trim(list) {
    list.sort((a, b) => a.startUnix - b.startUnix);
    for (const row of list.splice(limit)) retained -= row.size;
  }
  parser.onerror = error => { throw error; };
  parser.onopentag = tag => {
    const name = tag.name.slice(tag.name.lastIndexOf(':') + 1);
    if (++depth > 64) throw new Error('Guide nesting limit exceeded');
    if (depth === 2 && name === 'programme') {
      const id = tag.attributes.channel || '', base = id.split('@', 1)[0];
      keys = [...new Set([id, base])].filter(k => wanted.has(k));
      if (!keys.length) return;
      const start = timestamp(tag.attributes.start), end = timestamp(tag.attributes.stop) ?? (start === null ? null : start + 3600000);
      if (start === null || end === null || end <= start || end < from || start > to) { keys = []; return; }
      event = { startUnix: start, endUnix: end, title: 'Programme', subtitle: '', kind: 'epg' };
    } else if (event && depth === 3 && (name === 'title' || name === 'desc' || name === 'sub-title')) {
      field = name; fieldDepth = depth; value = '';
    }
  };
  parser.ontext = parser.oncdata = text => {
    if (field && depth === fieldDepth && value.length < 2000) value += text.slice(0, 2000 - value.length);
  };
  parser.onclosetag = () => {
    if (event && field && depth === fieldDepth) {
      const text = value.trim();
      if (field === 'title' && text) event.title = text.slice(0, 180);
      if (field === 'desc' && text) event.subtitle = text.slice(0, 1500);
      if (field === 'sub-title' && text) event.episode = text.slice(0, 180);
      field = ''; value = '';
    }
    if (depth === 2 && event) {
      const size = Buffer.byteLength(JSON.stringify(event)) + 32;
      for (const key of keys) {
        const list = (schedule[key] ??= []);
        list.push({ ...event, size }); retained += size;
        if (list.length > limit) trim(list);
      }
      if (retained > 8 * 1024 * 1024) {
        while (retained > 8 * 1024 * 1024 && limit > 1) {
          limit = Math.max(1, Math.floor(limit / 2));
          for (const list of Object.values(schedule)) trim(list);
        }
        if (retained > 8 * 1024 * 1024) throw new Error('Guide index exceeds memory budget');
      }
      event = null; keys = [];
    }
    depth--;
  };
  for await (const chunk of createReadStream(source)) {
    bytes += chunk.length;
    if (bytes > 256 * 1024 * 1024) throw new Error('Guide exceeds size limit');
    parser.write(decoder.decode(chunk, { stream: true }));
  }
  parser.write(decoder.decode()).close();
  for (const list of Object.values(schedule)) for (const row of list) delete row.size;
  await fs.writeFile(target, JSON.stringify(schedule), { flag: 'wx', mode: 0o600 });
  process.stdout.write('indexed\n');
}
main().catch(() => { process.exitCode = 1; });
