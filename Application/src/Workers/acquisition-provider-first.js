'use strict';

const { open } = require('fs').promises;
const { join } = require('path');
const { locksAvailable, lockFile } = require('./file-lock');
const { documents, parse, enabled, now } = require('../NodeApp/account-data');
const { savedFeeds } = require('../NodeApp/stalker-feeds');
const { configHash } = require('../NodeApp/stalker-provider');
const { episodeBrowse } = require('../NodeApp/stalker-episodes');
const { enqueueOffline } = require('../NodeApp/stalker-offline');

const normalize = value => String(value || '').normalize('NFKC').toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const pending = entry => entry && ['queued','queued_local','scheduled','retry_wait'].includes(entry.status) &&
  entry.show && Number.isInteger(Number(entry.season)) && Number(entry.episode) > 0 &&
  !entry.magnet && !entry.url && !entry.provider_checked &&
  Number(entry.eligible_at || 0) <= now() && Number(entry.next_attempt_at || 0) <= now();

async function findEpisodes(pool, root, feed, parent) {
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
          if (item.id) branches.push({ id: String(item.id), season });
        } else if ((season != null || branch.id === parent) && /^\d+$/.test(String(item.episode)) && Number(item.episode) > 0) {
          const key = (season ?? 1) + ':' + Number(item.episode);
          if (!found.has(key)) found.set(key, item);
        }
      }
      if (!result.hasMore) break;
    }
  }
  return found;
}

async function tick(pool, root) {
  if (!locksAvailable()) return;
  const { acquire_queue: initial, live_iptv: live, settings } =
    await documents(pool, ['acquire_queue','live_iptv','settings']);
  if (!enabled(settings?.features?.downloads) || !initial || typeof initial !== 'object') return;
  const due = Object.values(initial).filter(pending);
  if (!due.length) return;
  const feeds = (savedFeeds(live) || []).filter(feed => enabled(feed.enabled));
  const show = due[0].show;
  const entries = due.filter(entry => normalize(entry.show) === normalize(show)).slice(0, 100);
  let candidates = [];
  if (feeds.length) {
    const [rows] = await pool.execute(
      "SELECT c.id,c.title,o.feed_id,o.config,o.item_id FROM vaultcast_stalker_library c " +
      "JOIN vaultcast_stalker_offers o ON o.catalogue_id=c.id " +
      "WHERE c.kind='series' AND c.available=1 AND o.available=1 AND c.title=? LIMIT 100", [show]);
    candidates = rows.filter(row => feeds.some(feed => feed.id === row.feed_id && configHash(feed) === row.config));
    // A title shared by different catalogue records needs a manual match.
    if (new Set(candidates.map(row => row.id)).size > 1) candidates = [];
  }
  const matches = new Map();
  for (const row of candidates) {
    const feed = feeds.find(f => f.id === row.feed_id);
    try {
      const episodes = await findEpisodes(pool, root, feed, String(row.item_id));
      for (const [key, item] of episodes) {
        if (!matches.has(key)) matches.set(key, { feed, item });
      }
    } catch {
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
          entry.next_attempt_at = now() + 60;
          entry.message = result.error || 'Waiting for Stalker download queue';
          changed = true;
          continue;
        }
        entry.status = 'stalker_queued';
        entry.stalker_offline_id = result.id;
        entry.message = 'Queued from Stalker / streaming';
      } else {
        entry.message = 'No available Stalker match; waiting for RSS search';
      }
      entry.provider_checked = true;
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
