'use strict';

const { randomBytes } = require('crypto');
const fs = require('fs').promises;
const { join } = require('path');
const { now, sha, enabled } = require('../NodeApp/account-data');
const { doc, save } = require('../NodeApp/stalker-store');
const { catalogueApi } = require('../NodeApp/xtream');
const libraryWriter = require('../NodeApp/stalker-library-write');

const STATE = 'xtream-library-import-v1';
const HOUR = 60 * 60;
const objectRows = value => Object.values(value ?? {}).filter(row => row && typeof row === 'object');
const keyFor = feed => 'xtream:' + feed.id;
const folderKey = name => 'folder:' + sha(String(name ?? 'Other').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase());

module.exports = function xtreamLibraryWorker(db, root) {
  const library = libraryWriter(db.services().decode);
  let running = false;

  async function tick(signal) {
    if (running) return { busy: false };
    running = true;
    let activeJobKey = '';
    try {
      signal.throwIfAborted();
      const snapshot = await db.run(async pool => ({
        connections: await doc(pool, 'xtream-connections'),
        selection: await doc(pool, 'xtream-folder-selection', {}),
        state: await doc(pool, STATE, { jobs: {} }),
      }));
      const allFeeds = objectRows(snapshot.connections?.connections);
      const feeds = allFeeds.filter(feed => enabled(feed.enabled));
      const jobs = { ...(snapshot.state.jobs ?? {}) };
      const force = Number(snapshot.state.forceAt) || 0;
      const expected = new Set();
      for (const feed of feeds) for (const kind of ['vod', 'series']) {
        const key = keyFor(feed) + '/' + kind;
        expected.add(key);
        const selection = snapshot.selection?.[kind] ?? {};
        const selected = selection.configured === true ? [...new Set(selection.selected ?? [])].sort() : null;
        const signature = sha(JSON.stringify([feed.id, feed.url, feed.username, feed.password, kind, selected]));
        const old = jobs[key];
        if (!old || old.signature !== signature || old.status !== 'running' &&
            (Number(old.completedAt) < now() - 24 * HOUR || force > Number(old.forceAt))) {
          jobs[key] = { signature, feedId: feed.id, kind, status: 'running', phase: 'categories',
            generation: randomBytes(16).toString('hex'), cursor: 0, categories: [], processed: 0,
            startedAt: now(), forceAt: force, error: '' };
        }
      }
      for (const [key, old] of Object.entries(jobs)) {
        if (expected.has(key) || old?.status === 'cleaned') continue;
        if (old?.status !== 'running' || !old.cleanup) jobs[key] = { ...old, status: 'running', phase: 'reconcile',
          generation: randomBytes(16).toString('hex'), cleanup: true, categories: [], cursor: 0, retryAt: 0 };
      }
      const pendingKey = Object.keys(jobs).find(key => (expected.has(key) || jobs[key]?.cleanup) && jobs[key]?.status === 'running');
      if (!pendingKey) {
        if (Object.keys(jobs).length !== expected.size) {
          for (const [key, job] of Object.entries(jobs)) if (!expected.has(key) && job?.status === 'cleaned') delete jobs[key];
          await db.run(pool => save(pool, STATE, { ...snapshot.state, jobs }));
        }
        if (!feeds.length) await fs.unlink(join(root, 'data/runtime/xtream-library.enabled')).catch(() => {});
        return { busy: false };
      }
      activeJobKey = pendingKey;
      let job = jobs[pendingKey];
      if (Number(job.retryAt) > now()) return { busy: false };
      const connection = allFeeds.find(feed => feed.id === job.feedId);
      if (!connection && !job.cleanup) return { busy: false };
      const feed = connection ? { ...connection, id: keyFor(connection), provider: 'xtream' } :
        { id: keyFor({ id: job.feedId }), name: 'Removed Xtream connection', provider: 'xtream' };
      const persist = async () => db.run(pool => save(pool, STATE, { ...snapshot.state, jobs }));
      const kindName = job.kind === 'vod' ? 'get_vod_streams' : 'get_series';

      if (job.phase === 'categories') {
        signal.throwIfAborted();
        const response = await catalogueApi.api(root, connection,
          'get_' + job.kind + '_categories', {}, false, signal);
        const selected = snapshot.selection?.[job.kind] ?? {};
        const allowed = selected.configured === true ? new Set(selected.selected ?? []) : null;
        job.categories = objectRows(response).map(row => ({
          id: String(row.category_id ?? ''), name: String(row.category_name ?? 'Other'),
        })).filter(row => /^\d+$/.test(row.id) && (!allowed || allowed.has(folderKey(row.name))));
        job.phase = job.categories.length ? 'scan' : 'reconcile';
        job.cursor = 0;
        job.retryAt = 0;
        job.error = '';
        await persist();
        return { busy: true };
      }

      if (job.phase === 'scan' && job.cursor < job.categories.length) {
        const category = job.categories[job.cursor];
        signal.throwIfAborted();
        const response = await catalogueApi.api(root, connection, kindName,
          { category_id: category.id }, false, signal);
        const rows = objectRows(response).flatMap(row => {
          const id = String(row.stream_id ?? row.series_id ?? row.id ?? '');
          return /^\d+$/.test(id) ? [{ item_id: id, category: category.name,
            payload: JSON.stringify({ ...row, id }) }] : [];
        });
        if (rows.length) await db.run(pool => library.publish(pool, feed, job.kind, job.generation, rows));
        job.processed += rows.length;
        job.cursor++;
        job.retryAt = 0;
        if (job.cursor >= job.categories.length) job.phase = 'reconcile';
        job.error = '';
        await persist();
        return { busy: true };
      }

      if (job.phase === 'reconcile') {
        signal.throwIfAborted();
        const complete = await db.run(pool => library.reconcile(pool, {
          feed_id: feed.id, kind: job.kind, generation: job.generation,
        }));
        if (complete) {
          job.status = job.cleanup ? 'cleaned' : 'complete';
          job.completedAt = now();
          job.phase = 'complete';
        }
        job.retryAt = 0;
        await persist();
        return { busy: !complete };
      }
      return { busy: false };
    } catch (error) {
      if (!signal.aborted) {
        try {
          const state = await db.run(pool => doc(pool, STATE, { jobs: {} }));
          const key = activeJobKey && state.jobs?.[activeJobKey]?.status === 'running'
            ? activeJobKey
            : '';
          if (key) {
            const jobs = { ...state.jobs, [key]: { ...state.jobs[key], error: String(error.message || 'Provider import failed.').slice(0, 180), retryAt: now() + 60 } };
            await db.run(pool => save(pool, STATE, { ...state, jobs }));
          }
        } catch (_) {}
      }
      throw error;
    } finally { running = false; }
  }

  return { tick };
};
