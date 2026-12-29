'use strict';

const { stat } = require('fs').promises;
const { join } = require('path');
const { liveSnapshot } = require('./stalker-live-browse');
const { liveKey, snapshotPath } = require('./stalker-store');
const { country, genre } = require('./stalker-taxonomy');
const { stableId, lineupGuide } = require('./stalker-lineup-guide');
const { cachedIptvGuide } = require('./stalker-guide');

// Keep only public lineup fields in the index. Snapshot commands stay on the server.
const indexes = new Map();
const schedules = new Map();
const scheduleLoads = new Map();
async function indexFor(root, feed) {
  const path = snapshotPath(root, liveKey(feed, 'imported-live'));
  const info = await stat(path).catch(() => null);
  if (!info) { indexes.delete(path); return null; }
  const stamp = [info.ino, info.size, info.mtimeMs].join(':');
  const old = indexes.get(path);
  if (old?.stamp === stamp) return old.promise;
  const entry = { stamp };
  entry.promise = liveSnapshot(root, feed).then(data => {
    if (!data) return null;
    const categories = new Map(data.categories.map(c => [String(c.id), c.name]));
    const items = [];
    for (const row of Object.values(data.channels || {})) {
      if (!row?.id || !row.cmd) continue;
      const name = String(row.name || row.id).slice(0, 300);
      const category = String(row.group_title || categories.get(String(row.tv_genre_id)) || '').slice(0, 180);
      let code = country(name);
      if (code === 'ZZ') code = country(category);
      items.push({ id: String(row.id), feed: feed.id, connection: feed.name, name, country: code,
        number: /^\d{1,6}$/.test(String(row.number || '')) ? Number(row.number) : null,
        group: genre(name, category), category, xmltvId: String(row.xmltv_id || '').slice(0, 160) });
    }
    return items;
  }).catch(error => { if (indexes.get(path) === entry) indexes.delete(path); throw error; });
  indexes.set(path, entry);
  return entry.promise;
}

let combinedIndex = null;
async function lineup(root, feeds, expired, opts) {
  const wanted = String(opts.country || '').toUpperCase();
  if (wanted && !/^(?:[A-Z]{2}|INT|ZZ|__ALL__)$/.test(wanted))
    throw Object.assign(new Error('Invalid country.'), { status: 422 });
  const offset = Math.max(0, Math.min(1000000, parseInt(opts.offset, 10) || 0));
  const paths = new Set(feeds.map(f => snapshotPath(root, liveKey(f, 'imported-live'))));
  for (const path of indexes.keys()) if (!paths.has(path)) indexes.delete(path);
  const lists = await Promise.all(feeds.filter(feed => !expired(feed.id)).map(feed => indexFor(root, feed)));
  if (!combinedIndex || lists.length !== combinedIndex.lists.length ||
      lists.some((list, i) => list !== combinedIndex.lists[i])) {
    const countries = Object.create(null), all = [];
    for (const list of lists) {
      for (const item of list || []) {
        (countries[item.country] || (countries[item.country] = [])).push(item);
        all.push(item);
      }
    }
    const counts = Object.create(null);
    for (const code of Object.keys(countries)) counts[code] = countries[code].length;
    combinedIndex = { lists, countries, all, counts };
  }
  const { countries, all, counts } = combinedIndex;
  const list = !wanted ? [] : wanted === '__ALL__' ? all : countries[wanted] || [];
  const limit = Math.max(1, Math.min(10000, parseInt(opts.limit, 10) || 500));
  const items = list.slice(offset, offset + limit);
  return { ok: true, counts, items, total: list.length, hasMore: offset + items.length < list.length };
}

// Index the saved schedule once per snapshot, so paging the guide does not
// repeatedly read and scan a large provider snapshot on the NAS.
async function scheduleFor(root, feed, wanted) {
  const path = snapshotPath(root, liveKey(feed, 'imported-live'));
  const info = await stat(path).catch(() => null);
  if (!info) return {};
  const stamp = [info.ino, info.size, info.mtimeMs].join(':');
  const old = schedules.get(path);
  if (old?.stamp === stamp && Date.now() - old.at < 300000) return old.events || {};
  let loading = scheduleLoads.get(path);
  if (!loading || loading.stamp !== stamp) {
    loading = { stamp };
    loading.promise = liveSnapshot(root, feed).then(data => {
      const events = lineupGuide(data?.guide, feed.id);
      const now = Date.now();
      let count = 0;
      for (const key of Object.keys(events)) {
        events[key] = events[key].filter(e => e.endUnix > now - 900000 && e.startUnix < now + 10800000);
        count += events[key].length;
        if (!events[key].length) delete events[key];
      }
      if (count <= 150000 && scheduleLoads.get(path) === loading) {
        schedules.delete(path);
        while (schedules.size >= 3) schedules.delete(schedules.keys().next().value);
        schedules.set(path, { stamp, at: now, events });
      }
      return { events, data, large: count > 150000 };
    }).finally(() => { if (scheduleLoads.get(path) === loading) scheduleLoads.delete(path); });
    scheduleLoads.set(path, loading);
  }
  const result = await loading.promise;
  return result.large ? lineupGuide(result.data?.guide, feed.id, wanted) : result.events;
}

async function programmes(root, feeds, expired, raw) {
  let pairs;
  try { pairs = JSON.parse(raw || '[]'); } catch { pairs = null; }
  if (!Array.isArray(pairs) || pairs.length > 60)
    throw Object.assign(new Error('Invalid channel page.'), { status: 422 });
  const result = Object.create(null);
  for (const feed of feeds) {
    if (expired(feed.id)) continue;
    const selected = pairs.filter(p => p && p.feed === feed.id && typeof p.id === 'string' && p.id.length <= 120);
    if (!selected.length) continue;
    const wanted = new Set(selected.map(p => stableId(feed.id, p.id)));
    const events = await scheduleFor(root, feed, wanted);
    const now = Date.now();
    const missing = [];
    for (const p of selected) {
      const rows = (events[stableId(feed.id, p.id)] || [])
        .filter(e => e.endUnix > now - 900000 && e.startUnix < now + 10800000)
        .sort((a,b) => a.startUnix-b.startUnix).slice(0, 60);
      const key = feed.id + ':' + p.id;
      result[key] = rows;
      if (!rows.length && typeof p.name === 'string' && typeof p.country === 'string')
        missing.push({ id: key, name: p.name.slice(0, 300), country: p.country, xmltvId: String(p.xmltvId || '').slice(0,160) });
    }
    if (missing.length) {
      const fallback = await cachedIptvGuide(join(root, 'data/live/epg_cache'), missing);
      for (const c of missing) if (fallback[c.id]) result[c.id] = fallback[c.id];
    }
  }
  return { ok: true, programmes: result };
}
module.exports = { lineup, programmes };
