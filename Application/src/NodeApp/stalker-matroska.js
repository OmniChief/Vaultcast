'use strict';

// Read only complete track entries from the diagnostic sample. Matroska
// headers may be larger than the sample, so report whether the list is complete.
function trackHeaders(data) {
  if (data.length < 4 || data.readUInt32BE(0) !== 0x1a45dfa3) return null;
  function element(offset, end) {
    if (offset >= end) return null;
    const first = data[offset];
    let width = 1, mask = 0x80;
    while (width <= 4 && !(first & mask)) { width++; mask >>= 1; }
    if (width > 4 || offset + width >= end) return null;
    let id = 0;
    for (let i = 0; i < width; i++) id = id * 256 + data[offset + i];
    const pos = offset + width, startByte = data[pos];
    let sizeWidth = 1, sizeMask = 0x80;
    while (sizeWidth <= 8 && !(startByte & sizeMask)) { sizeWidth++; sizeMask >>= 1; }
    if (sizeWidth > 8 || pos + sizeWidth > end) return null;
    let size = BigInt(startByte & (sizeMask - 1));
    for (let i = 1; i < sizeWidth; i++) size = (size << 8n) | BigInt(data[pos + i]);
    const unknown = size === (1n << BigInt(7 * sizeWidth)) - 1n;
    const start = pos + sizeWidth;
    return { id, start, end: unknown || size > BigInt(data.length) ? Infinity : start + Number(size) };
  }
  const tracks = [];
  function text(e) {
    if (e.end > data.length || e.end - e.start > 128) return '';
    return data.subarray(e.start, e.end).toString('utf8').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 80);
  }
  function entries(start, end) {
    for (let at = start; at < Math.min(end, data.length);) {
      const entry = element(at, Math.min(end, data.length));
      if (!entry || entry.end > data.length || entry.end > end) return false;
      if (entry.id === 0xae) {
        const track = {};
        for (let p = entry.start; p < entry.end;) {
          const field = element(p, entry.end);
          if (!field || field.end > entry.end) return false;
          if (field.id === 0x83 && field.end - field.start === 1) track.type = data[field.start];
          if (field.id === 0x86) track.codec = text(field);
          if (field.id === 0x22b59c) track.language = text(field);
          if (field.id === 0x22b59d) track.languageIetf = text(field);
          if (field.id === 0x536e) track.name = text(field);
          p = field.end;
        }
        if (track.type === 2 || track.type === 17) tracks.push({
          kind: track.type === 2 ? 'audio' : 'subtitles',
          codec: track.codec || null, language: track.languageIetf || track.language || null, name: track.name || null,
        });
      }
      at = entry.end;
    }
    return end <= data.length;
  }
  function scan(start, end, segment) {
    for (let at = start; at < Math.min(end, data.length);) {
      const e = element(at, Math.min(end, data.length));
      if (!e) return null;
      if (e.id === 0x18538067 && !segment) return scan(e.start, e.end, true);
      if (e.id === 0x1654ae6b && segment) return { tracks, complete: entries(e.start, e.end) };
      if (e.end > data.length) return null;
      at = e.end;
    }
    return null;
  }
  return scan(0, data.length, false);
}
module.exports = { trackHeaders };
