'use strict';

const { open, readFile } = require('fs').promises;
const { join } = require('path');
const { locksAvailable, lockFile } = require('./file-lock');
const { documents, sha, enabled, now } = require('../NodeApp/account-data');
const { savedFeeds } = require('../NodeApp/stalker-feeds');
const { configHash } = require('../NodeApp/stalker-provider');
const { episodeBrowse } = require('../NodeApp/stalker-episodes');
const titleKey = require('../NodeApp/stalker-library-write')(String).title;
const { enqueueOffline } = require('../NodeApp/stalker-offline');

const normalize = value => String(value || '').normalize('NFKC').toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const pending = entry => entry && ['queued','queued_local','scheduled','retry_wait'].includes(entry.status) &&
  entry.show && Number.isInteger(Number(entry.season)) && Number(entry.episode) > 0 &&
  !entry.magnet && !entry.url && entry.provider_first_version !== 1 &&
  Number(entry.eligible_at || 0) <= now() && Number(entry.provider_retry_after || 0) <= now();

async function findEpisodes(pool, root, feed, parent, wanted) {
  const found = new Map(), visited = new Set(), branches = [{ id: parent, season: null }];
  const deadline = Date.now() + 90000;
  const response = { status() { return this; }, json(value) { return value; } };
  const network = (_, run) => run();
  while (branches.length && visited.size < 200) {
    const branch = branches.shift();
    if (visited.has(branch.id)) continue;
    visited.add(branch.id);
    for (let page = 1; page <= 30; page++) {
      if (Date.now() >= deadline) throw new Error('Provider episode lookup timed out');
      const result = await episodeBrowse(pool, root, feed, branch.id, page, false, String, network, response);
      if (!result?.ok) throw new Error('Provider episode list unavailable');
      for (const item of result.items || []) {
        const label = String(item.seasonName || item.name || '');
        const match = /(?:\bseason\s*|\bS)(\d{1,3})(?=\b|E\d)/i.exec(label);
        const season = item.season != null && /^\d+$/.test(String(item.season)) ? Number(item.season) :
          match ? Number(match[1]) : branch.season;
        if (!item.playable) {
          if (item.id && (season == null || [...wanted].some(key => key.startsWith(season + ':')))) branches.push({ id: String(item.id), season });
        } else if ((season != null || branch.id === parent) && /^\d+$/.test(String(item.episode)) && Number(item.episode) > 0) {
          const key = (season ?? 1) + ':' + Number(item.episode);
          if (wanted.has(key) && !found.has(key)) found.set(key, item);
          if (found.size === wanted.size) return found;
        }
      }
      if (!result.hasMore) break;
    }
  }
  return found;
}

async function syncDownloads(pool, root, queue) {
  const tracked = Object.values(queue).filter(e => e?.status === 'stalker_queued' &&
    /^[a-f0-9]{24}$/.test(String(e.stalker_offline_id || ''))).slice(0, 200);
  if (!tracked.length) return;
  const names = [...new Set(tracked.map(e => 'stalker-offline:' + e.stalker_offline_id))];
  const jobs = await documents(pool, names);
  const terminal = new Set(['imported', 'failed', 'cancelled']);
  const updates = new Map(tracked.filter(e => terminal.has(jobs['stalker-offline:' + e.stalker_offline_id]?.status))
    .map(e => [e.id, jobs['stalker-offline:' + e.stalker_offline_id]]));
  if (!updates.size) return;
  const handle = await open(join(root, 'data/acquire_search.lock'), 'a+');
  try {
    await lockFile(handle, 0);
    const current = (await documents(pool, ['acquire_queue'])).acquire_queue;
    if (!current || typeof current !== 'object') return;
    let changed = false;
    for (const entry of Object.values(current)) {
      const job = updates.get(entry?.id);
      if (!job || entry.status !== 'stalker_queued' || entry.stalker_offline_id !== job.id) continue;
      entry.status = job.status === 'imported' ? 'done' : job.status === 'cancelled' ? 'cancelled' : 'retry_wait';
      entry.message = job.status === 'imported' ? 'Added to library from Stalker' :
        job.status === 'cancelled' ? 'Stalker download cancelled' : 'Stalker download failed; waiting for RSS fallback';
      if (entry.status === 'retry_wait') entry.next_attempt_at = now();
      entry.updated_at = new Date().toISOString();
      changed = true;
    }
    if (changed) await pool.execute(
      "UPDATE vaultcast_documents SET payload=?,revision=revision+1 WHERE name='acquire_queue'", [JSON.stringify(current)]);
  } finally { await handle.close(); }
}

async function tick(pool, root) {
  if (!locksAvailable()) return;
  const { acquire_queue: initial, live_iptv: live, settings } =
    await documents(pool, ['acquire_queue','live_iptv','settings']);
  if (!initial || typeof initial !== 'object') return;
  // Match PHP's managed Transmission default for older installations.
  let downloadsEnabled = enabled(settings?.features?.downloads);
  if (!downloadsEnabled && !enabled(settings?.features_explicit?.downloads)) {
    const ini = await readFile(join(root, 'data/runtime/transmission.ini'), 'utf8').catch(() => '');
    const section = ini.match(/^\[transmission\][^\S\r\n]*\r?\n([^[]*)/m)?.[1] ?? '';
    downloadsEnabled = /^port\s*=\s*"?[1-9]\d*/m.test(section) && /^username\s*=\s*"?[^"\s]/m.test(section);
  }
  if (!downloadsEnabled) return;
  await syncDownloads(pool, root, initial);
  const due = Object.values(initial).filter(pending);
  if (!due.length) return;
  const feeds = (savedFeeds(live) || []).filter(feed => enabled(feed.enabled));
  const show = due[0].show;
  const entries = due.filter(entry => normalize(entry.show) === normalize(show)).slice(0, 100);
  let candidates = [];
  if (feeds.length) {
    const key = sha(titleKey(show));
    const [rows] = await pool.execute(
      "SELECT DISTINCT c.id,c.title,o.feed_id,o.config,o.item_id FROM vaultcast_stalker_library c " +
      "JOIN vaultcast_stalker_offers o ON o.catalogue_id=c.id " +
      "LEFT JOIN vaultcast_stalker_aliases a ON a.catalogue_id=c.id AND a.title_key=? " +
      "WHERE c.kind='series' AND c.available=1 AND o.available=1 " +
      "AND (c.title_key=? OR c.title=? OR a.title_key IS NOT NULL) LIMIT 100", [key, key, show]);
    candidates = rows.filter(row => feeds.some(feed => feed.id === row.feed_id && configHash(feed) === row.config));
    // A title shared by different catalogue records needs a manual match.
    if (new Set(candidates.map(row => row.id)).size > 1) candidates = [];
  }
  const matches = new Map();
  const wanted = new Set(entries.map(entry => Number(entry.season) + ':' + Number(entry.episode)));
  let lookupFailed = false;
  for (const row of candidates) {
    const feed = feeds.find(f => f.id === row.feed_id);
    try {
      const episodes = await findEpisodes(pool, root, feed, String(row.item_id), wanted);
      for (const [key, item] of episodes) {
        if (!matches.has(key)) matches.set(key, { feed, item });
      }
    } catch {
      lookupFailed = true;
      // An unavailable portal must not block the RSS fallback.
    }
  }

  const handle = await open(join(root, 'data/acquire_search.lock'), 'a+');
  try {
    await lockFile(handle, 0);
    const current = (await documents(pool, ['acquire_queue'])).acquire_queue;
    if (!current || typeof current !== 'object') return;
    const ids = new Set(entries.map(entry => entry.id));
    let changed = false;
    for (const entry of Object.values(current)) {
      if (!ids.has(entry.id) || !pending(entry)) continue;
      const match = matches.get(Number(entry.season) + ':' + Number(entry.episode));
      if (match) {
        const result = await enqueueOffline(pool, root, match.feed, {
          id: match.item.id, name: match.item.name, showName: show,
          destination: 'library', auto_import: true
        }, 'acquisition');
        if (!result.ok) {
          // Queue congestion is temporary. Retry the provider before falling back.
          entry.provider_retry_after = now() + 60;
          entry.message = result.error || 'Waiting for Stalker download queue';
          changed = true;
          continue;
        }
        entry.status = 'stalker_queued';
        entry.next_attempt_at = null;
        entry.stalker_offline_id = result.id;
        entry.message = 'Queued from Stalker / streaming';
      } else {
        entry.message = lookupFailed ? 'Stalker episode lookup unavailable; waiting for RSS search' :
          'No available Stalker match; waiting for RSS search';
      }
      entry.provider_checked = true;
      entry.provider_first_version = 1;
      entry.updated_at = new Date().toISOString();
      changed = true;
    }
    if (changed) await pool.execute(
      "UPDATE vaultcast_documents SET payload=?,revision=revision+1 WHERE name='acquire_queue'", [JSON.stringify(current)]);
  } catch (error) {
    if (error.code !== 'ENOENT' && !/lock unavailable/i.test(error.message))
      console.error('Provider-first acquisition pass failed.');
  } finally { await handle.close(); }
}

function start(db, root) {
  let running = false;
  const poll = async () => {
    if (running || !db.ready()) return;
    running = true;
    try {
      const maintenance = await require('fs').promises.readFile(join(root, 'data/runtime/maintenance.json'), 'utf8')
        .then(JSON.parse).catch(() => null);
      if (Number(maintenance?.since) > now() - 900) return;
      await db.runBackground(pool => tick(pool, root));
    } catch { /* Retry when the database or catalogue is available. */ }
    finally { running = false; }
  };
  setInterval(poll, 15000).unref();
}
module.exports = { start };
