'use strict';

const fs = require('fs').promises;
const { join } = require('path');
const { locksAvailable } = require('./file-lock');
const { jobLock } = require('./stalker-download');
const { now } = require('../NodeApp/account-data');
const { doc, save, q, enabled } = require('../NodeApp/stalker-store');
const enrichment = require('../NodeApp/stalker-enrichment');

module.exports = function startStalkerWorkers(root, db) {
  const runtime = join(root, 'data/runtime'),
    versionFile = join(root, 'VERSION');
  const workers = [
    {
      name: 'catalogue',
      flag: 'stalker-library.enabled',
      lock: 'stalker-library.worker.lock',
      delay: 30000,
      next: 0,
    },
    {
      name: 'updates',
      flag: 'stalker-updates.enabled-v2',
      lock: 'stalker-updates.worker.lock',
      delay: 60000,
      next: 0,
    },
    {
      name: 'xtream',
      flag: 'xtream-library.enabled',
      lock: 'xtream-library.worker.lock',
      delay: 30000,
      next: 0,
    },
  ];
  let engines,
    revision,
    running = false,
    nextTrending = 0,
    trendingRunning = false,
    nextTitles = 0,
    titlesRunning = false,
    enrichmentEnabled = true,
    enrichmentLoaded = false,
    titleController,
    progressRunning = false,
    nextProgress = 0,
    nextCatalogueCheck = 0,
    cataloguePending = false,
    first = 0,
    operations = 0;
  let flagsInitialized = false;
  const loadedVersion = fs
    .readFile(versionFile, 'utf8')
    .then((value) => value.trim())
    .catch(() => null);
  const guarded = {
    ...db,
    run: (operation) =>
      (db.runBackground || db.run)(async (...args) => {
        if ((await fs.readFile(versionFile, 'utf8')).trim() !== (await loadedVersion))
          throw new Error('Stalker worker is waiting for the updated service.');
        return operation(...args);
      }),
  };
  const ensure = () =>
    (engines ??= {
      catalogue: require('./stalker-catalogue')(guarded, root),
      updates: require('../NodeApp/stalker-updates')(guarded, root),
      xtream: require('./xtream-library')(guarded, root),
    });
  async function heartbeats(version) {
    for (const worker of workers) {
      const path = join(runtime, 'node-stalker-' + worker.name + '.heartbeat');
      if (await fs.stat(join(runtime, worker.flag)).catch(() => null))
        await fs.writeFile(path, version, { mode: 0o600 });
      else await fs.unlink(path).catch(() => {});
    }
  }
  async function tick() {
    if (running || !locksAvailable() || !db?.ready()) return;
    running = true;
    try {
      const version = (await fs.readFile(versionFile, 'utf8')).trim();
      if (revision && revision !== version) return;
      revision = version;
      const maintenance = await fs
        .readFile(join(runtime, 'maintenance.json'), 'utf8')
        .then(JSON.parse)
        .catch(() => null);
      if (Number(maintenance?.since) > now() - 900) return;
      ensure();
      await fs.mkdir(runtime, { recursive: true, mode: 0o700 });
      if (!flagsInitialized) {
        const state = await guarded.run(async (pool) => ({
          settings: await doc(pool, 'stalker-update-settings'),
          xtream: await doc(pool, 'xtream-connections'),
          xtreamImport: await doc(pool, 'xtream-library-import-v1', { jobs: {} }),
          jobs: await q(
            pool,
            "SELECT 1 FROM vaultcast_stalker_jobs WHERE status IN ('queued','running','partial','waiting') LIMIT 1",
          ),
        }));
        const updatesFlag = join(runtime, 'stalker-updates.enabled-v2');
        if (state.settings.url && !enabled(state.settings.paused)) {
          if (!(await fs.stat(updatesFlag).catch(() => null)))
            await fs.writeFile(updatesFlag, '1', { mode: 0o600 });
        } else await fs.unlink(updatesFlag).catch(() => {});
        await fs.unlink(join(runtime, 'stalker-updates.enabled')).catch(() => {});
        const catalogueFlag = join(runtime, 'stalker-library.enabled');
        if (state.jobs.length && !(await fs.stat(catalogueFlag).catch(() => null)))
          await fs.writeFile(catalogueFlag, '1', { mode: 0o600 });
        const xtreamFlag = join(runtime, 'xtream-library.enabled');
        const hasXtream = Object.values(state.xtream?.connections ?? {}).some(feed => feed && enabled(feed.enabled));
        const enabledXtreamIds = new Set(Object.values(state.xtream?.connections ?? {})
          .filter(feed => feed && enabled(feed.enabled)).map(feed => String(feed.id)));
        const needsXtreamCleanup = Object.values(state.xtreamImport.jobs ?? {}).some(job =>
          job && !enabledXtreamIds.has(String(job.feedId)) && job.status !== 'cleaned');
        if ((hasXtream || needsXtreamCleanup) && !(await fs.stat(xtreamFlag).catch(() => null)))
          await fs.writeFile(xtreamFlag, '1', { mode: 0o600 });
        else if (!hasXtream && !needsXtreamCleanup) await fs.unlink(xtreamFlag).catch(() => {});
        flagsInitialized = true;
      }
      await heartbeats(version);
      // Resolve existing catalogue titles even when no import is running.
      const catalogueActivity = await fs.stat(join(runtime, 'stalker-library.active')).catch(() => null);
      const recentActivity = catalogueActivity && Date.now() - catalogueActivity.mtimeMs < 180000;
      if (!recentActivity && Date.now() >= nextCatalogueCheck &&
          (Date.now() >= nextTitles || Date.now() >= nextTrending)) {
        nextCatalogueCheck = Date.now() + 30000;
        cataloguePending = await guarded.run(async pool => {
          const jobs = await q(pool, "SELECT 1 FROM vaultcast_stalker_jobs WHERE status IN ('queued','running','partial','waiting') LIMIT 1");
          const xtream = await doc(pool, 'xtream-library-import-v1', { jobs: {} });
          return jobs.length > 0 || Object.values(xtream.jobs ?? {}).some(job => job?.status === 'running');
        }).catch(() => true);
      }
      const catalogueBusy = !!recentActivity || cataloguePending;
      if (!enrichmentLoaded) {
        enrichmentEnabled = (await guarded.run(pool => doc(pool, enrichment.controlKey))).enabled !== false;
        enrichmentLoaded = true;
      }
      if (enrichmentEnabled && !catalogueBusy && !progressRunning && Date.now() >= nextProgress) {
        nextProgress = Date.now() + 6000;
        progressRunning = true;
        void guarded.run(async pool => {
          try {
            await enrichment.scanProgress(pool);
            const previous = await doc(pool, 'stalker-enrichment-scan-error');
            if (previous.code) await save(pool, 'stalker-enrichment-scan-error', {});
          } catch (error) {
            const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,60}$/.test(error.code)
              ? error.code : 'ERROR';
            nextProgress = Date.now() + 60000;
            console.warn('Stalker enrichment progress scan failed', { code });
            await save(pool, 'stalker-enrichment-scan-error', { code, at: now() });
          }
        }).catch(() => {}).finally(() => { progressRunning = false; });
      }
      if (enrichmentEnabled && !titlesRunning && !catalogueBusy && Date.now() >= nextTitles) {
        nextTitles = Date.now() + 60000;
        titlesRunning = true;
        titleController = new AbortController();
        const signal = titleController.signal;
        void guarded.run(async pool => {
          const previous = await doc(pool, enrichment.activityKey);
          const activity = { ...previous, state: 'running', started: now() };
          await save(pool, enrichment.activityKey, activity);
          let changed = false;
          const enriched = { movies: 0, series: 0 };
          let lastEnriched = 0;
          const failures = [];
          const failure = (stage, error) => {
            const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,60}$/.test(error.code)
              ? error.code : error?.name === 'TypeError' ? 'TypeError' : 'ERROR';
            failures.push({ stage, code });
            console.warn('Stalker enrichment stage failed', { stage, code });
          };
          try {
            signal.throwIfAborted();
            const library = require('../NodeApp/stalker-library-write')(db.services().decode);
            // A legacy title repair must not prevent TMDB matching or enrichment.
            for (const [stage, work] of [
              ['title cleanup', () => library.cleanExistingTitles(pool)],
              ['TMDB matching', () => library.matchMissingTmdb(pool, signal)],
              ['TMDB metadata', () => library.refreshTitles(pool, signal, kind => {
                enriched[kind === 'vod' ? 'movies' : 'series']++;
                lastEnriched = now();
              })],
            ]) {
              signal.throwIfAborted();
              try { if (await work()) changed = true; }
              catch (error) { if (signal.aborted) throw error; failure(stage, error); }
            }
            activity.state = failures.length ? 'error' : 'idle';
            if (!changed || failures.length) {
              const delay = failures.some(f => f.code === 'TMDB_AUTH') ? 900000 :
                failures.some(f => f.code === 'TMDB_RATE_LIMIT') ? 300000 : failures.length ? 60000 : 900000;
              nextTitles = Date.now() + delay;
            }
          } catch (error) {
            activity.state = signal.aborted ? 'stopped' : 'error';
            if (!signal.aborted) failure('worker', error);
          } finally {
            activity.failures = failures;
            activity.finished = now();
            activity.batchEnriched = enriched;
            if (lastEnriched) activity.lastSuccess = { at: lastEnriched, ...enriched };
            activity.revision = Number(previous.revision || 0) + (changed || failures.length ? 1 : 0);
            await save(pool, enrichment.activityKey, activity);
          }
        }).catch(() => {}).finally(() => { titlesRunning = false; titleController = null; });
      }
      // Refresh shared rankings independently of viewer requests and catalogue scans.
      if (!trendingRunning && !catalogueBusy && Date.now() >= nextTrending) {
        nextTrending = Date.now() + 900000;
        trendingRunning = true;
        void guarded.run(async pool => {
            const settings = await doc(pool, 'settings');
            if (!String(settings.posters?.tmdb_api_key || '').trim()) return;
            const { trendingCatalogue, popularCatalogue, prepareCatalogue } = require('../NodeApp/stalker-browse');
            const { savedFeeds } = require('../NodeApp/stalker-feeds');
            const feeds = savedFeeds(await doc(pool, 'live_iptv')).filter(feed => enabled(feed.enabled));
            const xtream = await doc(pool, 'xtream-connections');
            const catalogueFeeds = feeds.concat(Object.values(xtream.connections ?? {}).filter(feed => feed && enabled(feed.enabled))
              .map(feed => ({ ...feed, id: 'xtream:' + feed.id, provider: 'xtream' })));
            for (const kind of ['vod', 'series']) {
              const rows = await q(pool, 'SELECT 1 FROM vaultcast_stalker_library WHERE kind=? AND available=1 LIMIT 1', [kind]);
              if (rows.length) {
                await trendingCatalogue(pool, kind).catch(() => {});
                await popularCatalogue(pool, kind).catch(() => {});
                await prepareCatalogue(pool, root, catalogueFeeds, kind, db.services().decode).catch(() => {});
              }
            }
          }).catch(() => {}).finally(() => { trendingRunning = false; });
      }
      const start = first;
      for (let index = 0; index < workers.length; index++) {
        const slot = (start + index) % workers.length,
          worker = workers[slot],
          heartbeat = join(runtime, 'node-stalker-' + worker.name + '.heartbeat');
        const flag = await fs.stat(join(runtime, worker.flag)).catch(() => null);
        if (!flag) {
          worker.next = 0;
          await fs.unlink(heartbeat).catch(() => {});
          continue;
        }
        // Publishing ownership makes the legacy loop exit before its lock is claimed.
        await fs.writeFile(heartbeat, version, { mode: 0o600 });
        if (worker.changed !== flag.mtimeMs) {
          worker.changed = flag.mtimeMs;
          worker.next = 0;
        }
        if (worker.next > Date.now()) continue;
        first = (slot + 1) % workers.length;
        const lock = await jobLock(join(runtime, worker.lock));
        if (!lock) {
          worker.next = Date.now() + 3000;
          continue;
        }
        const controller = new AbortController();
        let checking = false,
          pending = Promise.resolve();
        const timer = setTimeout(
          () => controller.abort(new Error('Stalker worker slice timed out.')),
          120000,
        );
        const pulse = setInterval(() => {
          if (checking) return;
          checking = true;
          pending = (async () => {
            const maintenance = await fs
              .readFile(join(runtime, 'maintenance.json'), 'utf8')
              .then(JSON.parse)
              .catch(() => null);
            if (
              Number(maintenance?.since) > now() - 900 ||
              (await fs.readFile(versionFile, 'utf8')).trim() !== version
            )
              controller.abort(new Error('Stalker worker paused for the application update.'));
            else await heartbeats(version);
          })()
            .catch((error) => controller.abort(error))
            .finally(() => {
              checking = false;
            });
        }, 15000);
        try {
          const result = await engines[worker.name].tick(controller.signal);
          // Leave a short interval for interactive requests between catalogue slices.
          worker.next = Date.now() + (['catalogue', 'xtream'].includes(worker.name) && result.busy ? 3000 : worker.delay);
        } catch (error) {
          worker.next = Date.now() + worker.delay;
        } finally {
          clearTimeout(timer);
          clearInterval(pulse);
          await pending;
          await lock.close();
        }
        return;
      }
    } catch (error) {
      /* Bootstrap and database availability are retried automatically. */
    } finally {
      running = false;
    }
  }
  setInterval(tick, 3000).unref();
  return {
    active: () => running || operations > 0,
    wake: () => {
      flagsInitialized = false;
      for (const worker of workers) worker.next = 0;
      void tick();
    },
    async updates(body, owner) {
      operations++;
      try {
        const result = await ensure().updates.operation(body, owner);
        for (const worker of workers) worker.next = 0;
        void tick();
        return result;
      } finally {
        operations--;
      }
    },
    async catalogueControl(body) {
      operations++;
      try {
        if (['enrichment_start', 'enrichment_stop'].includes(body.operation)) {
          const enable = body.operation === 'enrichment_start';
          await guarded.run(pool => save(pool, enrichment.controlKey, { enabled: enable, changed: now() }));
          enrichmentEnabled = enable;
          enrichmentLoaded = true;
          nextTitles = 0;
          nextProgress = 0;
          if (!enable) titleController?.abort();
          else void tick();
          return { ok: true };
        }
        const result = await ensure().catalogue.control(body);
        for (const worker of workers) worker.next = 0;
        void tick();
        return result;
      } finally {
        operations--;
      }
    },
  };
};
