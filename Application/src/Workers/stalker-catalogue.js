'use strict';

const { join } = require('path');
const { writeFile, unlink } = require('fs').promises;
const { randomInt } = require('crypto');
const { now, sha, enabled } = require('../NodeApp/account-data');
const { cached } = require('../NodeApp/profile-policy');
const { configHash, phpJson } = require('../NodeApp/stalker-provider');
const store = require('../NodeApp/stalker-store');
const {
  q,
  doc,
  save,
  pending,
  take,
  transaction,
  locked,
  provider,
  notify,
  queue,
  selected,
  folderSelected,
  folderLanguage,
  groups,
  page,
} = store;
const { savedFeeds } = require('../NodeApp/stalker-feeds');
const libraryWriter = require('../NodeApp/stalker-library-write');

const key = (job) => [job.feed_id, job.kind, job.generation];
const scope = (job) => [job.feed_id, job.kind];
// A portal can have multiple MACs and jobs. Only one of them may scan that
// upstream at a time, while unrelated portals can make requests concurrently.
function portalKey(feed) {
  try {
    const url = new URL(feed.url);
    return url.origin + url.pathname.replace(/\/+$/, '').replace(/\/(?:c|portal\.php|server\/load\.php)$/, '');
  } catch (_) {
    return configHash(feed);
  }
}
module.exports = function catalogueWorker(db, root) {
  const library = libraryWriter(db.services().decode);
  const lastJob = new Map();
  const bulkUnavailable = new Set();
  const dirtyFilters = new Set();
  // Keep MariaDB writes serialized on small NAS installations. Provider I/O
  // happens outside this queue, so it still runs across all distinct portals.
  let databaseTail = Promise.resolve();
  const database = (operation) => {
    const task = databaseTail.then(() => db.run(operation));
    databaseTail = task.catch(() => {});
    return task;
  };
  let lastMaintenance = 0,
    lastFilters = 0;
  async function commit(job, operation) {
    return database((pool) =>
      transaction(pool, async (connection) => {
        if (!(await locked(connection, job))) return false;
        await operation(connection);
        return true;
      }),
    );
  }
  async function deleteStaged(connection, job, rows) {
    if (rows.length)
      await q(
        connection,
        'DELETE FROM vaultcast_stalker_staging WHERE feed_id=? AND kind=? AND generation=? AND item_id IN (' +
          rows.map(() => '?').join(',') +
          ')',
        [...key(job), ...rows.map((row) => row.item_id)],
      );
  }
  async function step(feed, job, client) {
    let folder;
    try {
      const state = await database(async (pool) => {
        await q(
          pool,
          "INSERT IGNORE INTO vaultcast_stalker_folders(feed_id,kind,generation,folder_id,title) VALUES(?,?,?,'','Folder discovery')",
          key(job),
        );
        const staged = await q(
          pool,
          'SELECT item_id,category,payload FROM vaultcast_stalker_staging WHERE feed_id=? AND kind=? AND generation=? ORDER BY item_id LIMIT 50',
          key(job),
        );
        return {
          staged,
          folder: staged.length
            ? null
            : (
                await q(
                  pool,
                  "SELECT * FROM vaultcast_stalker_folders WHERE feed_id=? AND kind=? AND generation=? AND status NOT IN ('complete','skipped') ORDER BY (status='failed'),(next_run>UNIX_TIMESTAMP()),(folder_id<>'' AND folder_id<>'*'),next_run,folder_id LIMIT 1",
                  key(job),
                )
              )[0],
        };
      });
      if (state.staged.length) {
        await commit(job, async (connection) => {
          await library.publish(connection, feed, job.kind, job.generation, state.staged);
          await deleteStaged(connection, job, state.staged);
          dirtyFilters.add(job.kind);
          await q(
            connection,
            "UPDATE vaultcast_stalker_jobs SET status='partial',last_hash='publish',error='',next_run=? WHERE feed_id=? AND kind=?",
            [now(), ...scope(job)],
          );
        });
        return;
      }
      folder = state.folder;
      if (folder) {
        if (folder.status === 'failed' || Number(folder.next_run) > now()) {
          await commit(job, (connection) => q(connection,
            'UPDATE vaultcast_stalker_jobs SET status=?,next_run=?,error=? WHERE feed_id=? AND kind=?',
            [folder.status === 'failed' ? 'failed' : 'waiting', folder.next_run, folder.error, ...scope(job)]));
          return;
        }
        if (folder.folder_id === '') {
          const discovered = [...groups(await client.call(job.kind, 'get_categories'))];
          await commit(job, async (connection) => {
            const selection = await selected(connection, feed.id, job.kind);
            for (let offset = 0; offset < discovered.length; offset += 100) {
              const batch = discovered.slice(offset, offset + 100);
              await q(connection,
                'INSERT IGNORE INTO vaultcast_stalker_folders(feed_id,kind,generation,folder_id,title,status) VALUES ' +
                  batch.map(() => '(?,?,?,?,?,?)').join(','),
                batch.flatMap(([id, title]) => [...key(job), id, title, folderSelected(selection, id, title) ? 'pending' : 'skipped']));
            }
            await q(
              connection,
              "UPDATE vaultcast_stalker_folders SET status='complete',last_success=?,error='',failures=0 WHERE feed_id=? AND kind=? AND generation=? AND folder_id=''",
              [now(), ...key(job)],
            );
            await q(
              connection,
              "UPDATE vaultcast_stalker_jobs SET status='running',last_hash='scan',processed=0,error='',next_run=? WHERE feed_id=? AND kind=?",
              [now(), ...scope(job)],
            );
          });
          return;
        }
        if (Number(folder.next_page) > 10000) throw new Error('Folder page safety limit reached.');
        const params = { sortby: 'name', category: folder.folder_id, search: '' };
        const bulkKey = configHash(feed) + '/' + job.kind;
        let result;
        // Ask for the provider's entire declared folder in one response. A
        // resumed folder already has its total; a new one needs a size probe.
        // Keep existing checkpoints unless the full response can be verified.
        if (!bulkUnavailable.has(bulkKey)) {
          try {
            let total = folder.total == null ? null : Number(folder.total);
            let candidate;
            if (total == null) {
              candidate = page(await client.call(job.kind, 'get_ordered_list', {
                ...params, p: 0, max_page_items: 1000,
              }));
              total = candidate.total;
            }
            if (total > 0 && (!candidate || candidate.rows.length !== total))
              candidate = page(await client.ordered(job.kind, { ...params, max_page_items: total }, 1, page));
            if (candidate && total > 0 && candidate.total === total && candidate.rows.length === total) {
              const seen = await database(pool => q(pool,
                'SELECT item_id FROM vaultcast_stalker_folder_items WHERE feed_id=? AND kind=? AND generation=? AND folder_id=?',
                [...key(job), folder.folder_id]));
              const ids = new Set(candidate.rows.map(row => String(row.id)));
              if (seen.length === Number(folder.processed) && seen.every(row => ids.has(String(row.item_id)))) {
                const existing = new Set(seen.map(row => String(row.item_id)));
                result = { total, rows: candidate.rows.filter(row => !existing.has(String(row.id))) };
              }
            }
            if (!result) bulkUnavailable.add(bulkKey);
          } catch (error) {
            if (client.signal?.aborted || error.retryAt || (error.authentication && !error.emptyReply)) throw error;
            if (error.status && ![400,404,405,413,416,422,501].includes(error.status) &&
                !/exceeds the size limit/.test(error.message)) throw error;
            bulkUnavailable.add(bulkKey);
          }
        }
        let pages = 1;
        if (!result) {
          const window = await client.orderedWindow(job.kind, params, Number(folder.next_page), page, Number(folder.processed));
          pages = window.pages.length;
          result = {
            total: window.pages[0].total,
            rows: window.pages.flatMap(part => part.rows),
          };
        }
        // Some portals change their page numbering after the initial probe.
        // Recover only from an alternate page containing entirely unseen IDs.
        const already = Number(folder.processed);
        const expected = Number(folder.total);
        if (!result.rows.length && already > 0 && folder.total != null && already < expected) {
          for (const offset of [0, 1]) {
            let alternative;
            try {
              alternative = page(await client.call(job.kind, 'get_ordered_list', {
                ...params, p: Number(folder.next_page) - 1 + offset,
              }));
            } catch (error) {
              if (client.signal?.aborted || error.retryAt || error.authentication) throw error;
              continue;
            }
            if (!alternative.rows.length || alternative.total !== expected ||
                alternative.rows.length > expected - already) continue;
            const ids = alternative.rows.map(row => String(row.id));
            let overlaps = false;
            for (let i = 0; i < ids.length; i += 100) {
              const batch = ids.slice(i, i + 100);
              const seen = await database(pool => q(pool,
                'SELECT item_id FROM vaultcast_stalker_folder_items WHERE feed_id=? AND kind=? AND generation=? AND folder_id=? AND item_id IN (' +
                  batch.map(() => '?').join(',') + ')',
                [...key(job), folder.folder_id, ...batch]));
              if (seen.length) { overlaps = true; break; }
            }
            if (overlaps) continue;
            await client.rememberPagingOffset(job.kind, params, offset);
            result = alternative;
            break;
          }
        }
        const rows = result.rows;
        let total = result.total;
        if (
          folder.total != null &&
          total != null &&
          Number(folder.total) !== total &&
          !(!rows.length && total === 0)
        )
          throw new Error('Provider folder total changed during enumeration. Refresh this connection.');
        total =
          !rows.length && folder.total != null
            ? Number(folder.total)
            : (total ?? (folder.total == null ? null : Number(folder.total)));
        const processed = Number(folder.processed) + rows.length;
        if (!rows.length && total != null && processed < total)
          throw new Error('Provider stopped before the advertised folder total.');
        if (!rows.length && processed === 0 && total !== 0)
          throw new Error('Empty folder without an explicit zero total; absence is unverified.');
        await commit(job, async (connection) => {
          const [checkpoint] = await q(connection,
            'SELECT status,next_page FROM vaultcast_stalker_folders WHERE feed_id=? AND kind=? AND generation=? AND folder_id=? FOR UPDATE',
            [...key(job), folder.folder_id]);
          if (!checkpoint || ['complete','skipped'].includes(checkpoint.status) ||
              Number(checkpoint.next_page) !== Number(folder.next_page)) return;
          let added = 0;
          for (let offset = 0; offset < rows.length; offset += 100) {
            const batch = rows.slice(offset, offset + 100);
            const result = await q(
              connection,
              'INSERT IGNORE INTO vaultcast_stalker_folder_items(feed_id,kind,generation,folder_id,item_id) VALUES ' +
                batch.map(() => '(?,?,?,?,?)').join(','),
              batch.flatMap((row) => [...key(job), folder.folder_id, String(row.id)]),
            );
            if (result.affectedRows !== batch.length)
              throw new Error('Overlapping provider folder pages; completeness is unverified.');
            // A title can belong to several named folders and to All. Record
            // every membership, but publish each provider ID once per scan.
            const known = await q(connection,
              'SELECT item_id FROM vaultcast_stalker_offers FORCE INDEX (PRIMARY) WHERE feed_id=? AND kind=? AND generation=? AND item_id IN (' +
                batch.map(() => '?').join(',') + ')',
              [...key(job), ...batch.map(row => String(row.id))]);
            const published = new Set(known.map(row => String(row.item_id)));
            let staged = [], bytes = 0;
            const flush = async () => {
              if (!staged.length) return;
              const result = await q(
                connection,
                'INSERT IGNORE INTO vaultcast_stalker_staging(feed_id,kind,generation,item_id,category,payload) VALUES ' +
                  staged.map(() => '(?,?,?,?,?,?)').join(','),
                staged.flat(),
              );
              added += result.affectedRows;
              staged = [];
              bytes = 0;
            };
            for (const row of batch) {
              if (published.has(String(row.id))) continue;
              const value = row.category_name ?? row.category_title ?? folder.title,
                category =
                  typeof value === 'object'
                    ? folder.title
                    : take(
                        String(value)
                          .replace(/<[^>]*>/g, '')
                          .trim(),
                        500,
                      );
              const payload = JSON.stringify(row);
              const size = Buffer.byteLength(payload);
              if (staged.length >= 40 || (staged.length && bytes + size > 256 * 1024)) await flush();
              staged.push([...key(job), String(row.id), category, payload]);
              bytes += size;
            }
            await flush();
          }
          await q(
            connection,
            "UPDATE vaultcast_stalker_folders SET status=?,next_page=next_page+?,processed=?,total=?,last_success=?,error='',failures=0,next_run=0 WHERE feed_id=? AND kind=? AND generation=? AND folder_id=?",
            [!rows.length || (total != null && processed === total) ? 'complete' : 'partial', pages, processed, total, now(), ...key(job), folder.folder_id],
          );
          await q(
            connection,
            "UPDATE vaultcast_stalker_jobs SET status='partial',last_hash='scan',processed=processed+?,next_run=?,error='' WHERE feed_id=? AND kind=?",
            [added, now(), ...scope(job)],
          );
        });
        return;
      }
      let completed = false;
      await commit(job, async (connection) => {
        const unfinished = await q(connection,
          "SELECT 1 FROM vaultcast_stalker_folders WHERE feed_id=? AND kind=? AND generation=? AND status NOT IN ('skipped','complete') LIMIT 1",
          key(job));
        if (unfinished.length) return;
        const staged = await q(
          connection,
          'SELECT item_id,category,payload FROM vaultcast_stalker_staging WHERE feed_id=? AND kind=? AND generation=? ORDER BY item_id LIMIT 50',
          key(job),
        );
        if (staged.length) {
          await library.publish(connection, feed, job.kind, job.generation, staged);
          await deleteStaged(connection, job, staged);
          await q(
            connection,
            "UPDATE vaultcast_stalker_jobs SET status='partial',last_hash='publish',next_page=1,error='',next_run=? WHERE feed_id=? AND kind=?",
            [now(), ...scope(job)],
          );
        } else if (
          (await selected(connection, feed.id, job.kind)).mode !== 'all' ||
          (await library.reconcile(connection, job))
        ) {
          await q(
            connection,
            "UPDATE vaultcast_stalker_jobs SET status='complete',last_hash=?,error='',next_run=0 WHERE feed_id=? AND kind=?",
            [job.kind === 'series' ? 'titles_complete' : 'complete', ...scope(job)],
          );
          completed = true;
        }
      });
      if (completed) {
        await database((pool) => library.filters(pool, root, job.kind));
        dirtyFilters.delete(job.kind);
      }
    } catch (error) {
      if (client.signal?.aborted) return;
      await commit(job, async (connection) => {
        if (folder) {
          const [current] = await q(connection,
            'SELECT status,next_page FROM vaultcast_stalker_folders WHERE feed_id=? AND kind=? AND generation=? AND folder_id=? FOR UPDATE',
            [...key(job), folder.folder_id]);
          if (!current || ['complete','skipped'].includes(current.status) ||
              Number(current.next_page) !== Number(folder.next_page)) return;
        }
        const folderOnly = folder && folder.folder_id !== '' && !error.authentication &&
          (!error.retryAt || error.folderLimited);
        const failures = folder ? Number(folder.failures) + 1 : Math.max(1, Number(job.next_page));
        const retryAt =
            error.retryAt ?? now() + Math.min(3600, 60 * 2 ** Math.min(6, failures - 1)) + randomInt(31),
          failed = !error.retryAt && (error.authentication || failures >= 8);
        let message = error.retryAt
          ? (error.folderLimited ? 'Provider rate limited this folder. Its page will be retried.' :
              'Provider rate limited this connection. Import will resume after the cooldown.')
          : error.authentication
            ? 'Authentication rejected; check this connection.'
            : 'Folder/page could not be verified. Checkpoint retained; refresh this connection if provider contents changed.';
        if (!folder && !error.retryAt && !error.authentication && !error.status && error.code &&
            /^[A-Z0-9_]{1,48}$/.test(error.code))
          message = 'Catalogue publication failed (' + error.code + '). Checkpoint retained; retrying.';
        if (error.status >= 400 && error.status <= 599 && !error.retryAt)
          message = 'Provider HTTP ' + error.status + '; checkpoint retained.';
        if (
          /^(?:Invalid provider (?:folder response|folder|page response|item|total)|Unsupported provider folder ID|Repeated IDs in provider page|Folder page safety limit reached|Provider folder total changed during enumeration\. Refresh this connection|Provider stopped before the advertised folder total|Empty folder without an explicit zero total; absence is unverified|Overlapping provider folder pages; completeness is unverified)\.$/.test(
            error.message,
          )
        )
          message = error.message;
        if (folder)
          await q(
            connection,
            'UPDATE vaultcast_stalker_folders SET status=?,error=?,failures=?,next_run=? WHERE feed_id=? AND kind=? AND generation=? AND folder_id=?',
            [
              failed ? 'failed' : 'waiting',
              message,
              error.retryAt ? Number(folder.failures) : failures,
              retryAt,
              ...key(job),
              folder.folder_id,
            ],
          );
        await q(
          connection,
          'UPDATE vaultcast_stalker_jobs SET status=?,error=?,next_run=?,next_page=? WHERE feed_id=? AND kind=?',
          [
            folderOnly ? 'partial' : failed ? 'failed' : 'waiting',
            message,
            folderOnly ? now() : retryAt,
            error.retryAt ? Number(job.next_page) : failures + 1,
            ...scope(job),
          ],
        );
        if (error.retryAt && !error.folderLimited)
          await q(
            connection,
            "UPDATE vaultcast_stalker_jobs SET next_run=GREATEST(next_run,?) WHERE feed_id=? AND config=? AND status IN ('queued','running','partial','waiting')",
            [retryAt, job.feed_id, job.config],
          );
      });
    }
  }

  const live = require('./stalker-live-import')(root, database, commit);

  async function maintenance(_feeds, jobs) {
    await database(async (pool) => {
      for (const job of jobs)
        await transaction(pool, async (connection) => {
          const current = (
            await q(
              connection,
              'SELECT generation,config,status FROM vaultcast_stalker_jobs WHERE feed_id=? AND kind=? FOR UPDATE',
              scope(job),
            )
          )[0];
          if (current?.generation !== job.generation || current.config !== job.config) return;
          const state = await doc(connection, 'live_iptv');
          const feed = (savedFeeds(state) ?? []).find(
            (feed) => feed.id === job.feed_id && feed.type === 'stalker' && enabled(feed.enabled),
          );
          const account = feed ? await doc(connection, 'stalker-account-' + configHash(feed)) : {};
          if (feed && configHash(feed) !== job.config) {
            await q(
              connection,
              "UPDATE vaultcast_stalker_jobs SET status='scan_required',next_run=0 WHERE feed_id=? AND kind=?",
              scope(job),
            );
          } else if (!feed || (account.expires && Number(account.expires) <= now())) {
            const expired = Boolean(feed);
            if (expired && current.status !== 'expired') await notify(connection, feed, true);
            const records = await q(
              connection,
              'SELECT item_id,catalogue_id FROM vaultcast_stalker_offers WHERE feed_id=? AND kind=? AND available=1 LIMIT 100',
              scope(job),
            );
            const changed = new Set();
            for (const row of records) {
              await q(
                connection,
                'UPDATE vaultcast_stalker_offers SET available=0 WHERE feed_id=? AND kind=? AND item_id=?',
                [...scope(job), row.item_id],
              );
              changed.add(row.catalogue_id);
            }
            for (const id of changed) await library.aggregate(connection, id);
            await q(
              connection,
              'UPDATE vaultcast_stalker_jobs SET status=?,next_run=0 WHERE feed_id=? AND kind=?',
              [expired ? 'expired' : 'removed', ...scope(job)],
            );
          }
          for (const table of [
            'vaultcast_stalker_staging',
            'vaultcast_stalker_folder_items',
            'vaultcast_stalker_folders',
          ]) {
            const removed = !feed || (job.kind === 'live' && current.status === 'complete' &&
              table === 'vaultcast_stalker_staging');
            await q(
              connection,
              'DELETE FROM ' +
                table +
                ' WHERE feed_id=? AND kind=?' +
                (removed ? '' : ' AND generation<>?') +
                ' LIMIT 500',
              removed ? scope(job) : key(job),
            );
          }
        });
      await library.refreshLocal(pool);
      const expired = await q(
        pool,
        "SELECT c.id FROM vaultcast_stalker_library c WHERE c.available=0 AND c.unavailable_since<=? AND NOT EXISTS(SELECT 1 FROM vaultcast_stalker_offers s JOIN vaultcast_stalker_jobs j ON j.feed_id=s.feed_id AND j.kind=s.kind WHERE s.catalogue_id=c.id AND j.status NOT IN ('complete','removed','expired')) LIMIT 100",
        [now() - 15 * 86400],
      );
      for (const { id } of expired)
        await transaction(pool, async (connection) => {
          const row = (
            await q(
              connection,
              'SELECT available,unavailable_since FROM vaultcast_stalker_library WHERE id=? FOR UPDATE',
              [id],
            )
          )[0];
          if (
            row &&
            !Number(row.available) &&
            row.unavailable_since != null &&
            Number(row.unavailable_since) <= now() - 15 * 86400
          ) {
            for (const table of [
              'vaultcast_stalker_offers',
              'vaultcast_stalker_facets',
              'vaultcast_stalker_aliases',
            ])
              await q(connection, 'DELETE FROM ' + table + ' WHERE catalogue_id=?', [id]);
            await q(connection, 'DELETE FROM vaultcast_stalker_library WHERE id=?', [id]);
          }
        });
    });
  }
  async function tick(signal) {
    const initial = await database(async (pool) => ({
      state: await doc(pool, 'live_iptv'),
      reset: await doc(pool, 'stalker-catalogue-reset', { state: 'idle' }),
      jobs: await q(pool, 'SELECT * FROM vaultcast_stalker_jobs'),
    }));
    const feeds = new Map(
      (savedFeeds(initial.state) ?? [])
        .filter((feed) => feed.type === 'stalker' && enabled(feed.enabled))
        .map((feed) => [feed.id, feed]),
    );
    if (initial.reset.state === 'purging') {
      await unlink(join(root, 'data/runtime/stalker-library.active')).catch(() => {});
      const tables = [
          'vaultcast_stalker_staging',
          'vaultcast_stalker_folder_items',
          'vaultcast_stalker_folders',
          'vaultcast_stalker_offers',
          'vaultcast_stalker_facets',
          'vaultcast_stalker_aliases',
          'vaultcast_stalker_library',
        ],
        index = Math.max(0, Math.trunc(Number(initial.reset.table) || 0));
      await database((pool) =>
        transaction(pool, async (connection) => {
          const reset = await doc(connection, 'stalker-catalogue-reset');
          if (reset.state !== 'purging' || Number(reset.table ?? 0) !== index) return;
          if (index < tables.length) {
            const mediaScope = index < 3 ? " WHERE kind IN ('vod','series')" : '';
            if (!(await q(connection, 'DELETE FROM ' + tables[index] + mediaScope + ' LIMIT 500')).affectedRows)
              await save(connection, 'stalker-catalogue-reset', { ...reset, table: index + 1 });
          } else {
            await q(connection, "DELETE FROM vaultcast_stalker_jobs WHERE kind IN ('vod','series')");
            for (const feed of feeds.values())
              for (const kind of ['vod', 'series']) await queue(connection, root, feed, kind, true);
            await save(connection, 'stalker-catalogue-reset', { state: 'complete', finished: now() });
          }
        }),
      );
      return { busy: true };
    }
    // Recover a reset whose purge completed before any titles were imported.
    // Queue once without deleting catalogue data or changing folder choices.
    if (initial.reset.state === 'complete' && !initial.reset.recoveryQueued && feeds.size) {
      await database(pool => transaction(pool, async connection => {
        const reset = await doc(connection, 'stalker-catalogue-reset');
        if (reset.state !== 'complete' || reset.recoveryQueued) return;
        const existing = await q(connection, 'SELECT id FROM vaultcast_stalker_library LIMIT 1');
        if (existing.length) return;
        for (const feed of feeds.values()) {
          for (const kind of ['vod', 'series']) {
            const jobs = await q(connection, 'SELECT status FROM vaultcast_stalker_jobs WHERE feed_id=? AND kind=? FOR UPDATE', [feed.id, kind]);
            if (!jobs.length || !['queued','running','partial','waiting'].includes(jobs[0].status))
              await queue(connection, root, feed, kind, true);
          }
        }
        await save(connection, 'stalker-catalogue-reset', { ...reset, recoveryQueued: now() });
      }));
    }
    if (now() - lastMaintenance >= 60) {
      await maintenance(feeds, initial.jobs);
      lastMaintenance = now();
    }
    const jobs = await database((pool) =>
      q(
        pool,
        "SELECT * FROM vaultcast_stalker_jobs WHERE status IN ('queued','running','partial','waiting') AND next_run<=? ORDER BY next_run,feed_id,kind",
        [now()],
      ),
    );
    const lanes = new Map();
    for (const job of jobs) {
      const feed = feeds.get(job.feed_id);
      if (!feed || configHash(feed) !== job.config) continue;
      const lane = portalKey(feed);
      if (!lanes.has(lane)) lanes.set(lane, []);
      lanes.get(lane).push({ job, feed });
    }
    const selected = [];
    for (const [lane, options] of lanes) {
      const previous = lastJob.get(lane);
      const index = options.findIndex(({ job }) => key(job).join('\0') === previous);
      const choice = options[index < 0 ? 0 : (index + 1) % options.length];
      lastJob.set(lane, key(choice.job).join('\0'));
      selected.push(choice);
    }
    if (dirtyFilters.size && now() - lastFilters >= 600) {
      const kind = dirtyFilters.values().next().value;
      await database(pool => library.filters(pool, root, kind));
      dirtyFilters.delete(kind);
      lastFilters = now();
    }
    if (!selected.length) {
      await unlink(join(root, 'data/runtime/stalker-library.active')).catch(() => {});
      if (now() - lastFilters > 30) {
        await database(async (pool) => {
          for (const kind of ['vod', 'series'])
            if (!(await cached(root, 'stalker_library_filters_v3_' + kind)))
              await library.filters(pool, root, kind);
        });
        lastFilters = now();
      }
      return { busy: false };
    }
    // Multiple active tuples are understood by the Node status API. Each
    // provider appears at most once, even with several configured MACs.
    const active = selected.map(({ job }) => key(job));
    await writeFile(join(root, 'data/runtime/stalker-library.active'), JSON.stringify(active.length === 1 ? active[0] : active), {
      mode: 0o600,
    });
    await Promise.all(selected.map(async ({ job, feed }) => {
      try {
        // Reuse the MAG session and make several bounded checkpoints while
        // other portals are in flight. Re-read the job between checkpoints
        // so a pause, refresh or delayed folder takes effect immediately.
        const client = await provider(root, feed, signal);
        await advance(feed, job, signal, client);
        const until = Date.now() + 10000;
        for (let i = 0; i < 30 && Date.now() < until; i++) {
          signal?.throwIfAborted();
          const [next] = await database(pool => q(pool,
            'SELECT * FROM vaultcast_stalker_jobs WHERE feed_id=? AND kind=? AND generation=?',
            key(job)));
          if (!next || !pending(next.status) || Number(next.next_run) > now()) break;
          if (next.kind === 'live') {
            if (next.last_hash !== 'live_pages') break;
            await live(feed, next, client);
          } else await step(feed, next, client);
        }
      } catch (error) {
        if (signal?.aborted) return;
        // An unexpected failure in one provider must not stop other providers
        // or busy-loop the same failed job on the next scheduler pass.
        await commit(job, (connection) => q(
          connection,
          "UPDATE vaultcast_stalker_jobs SET status='waiting',next_run=?,error=? WHERE feed_id=? AND kind=?",
          [now() + 60, 'Catalogue operation interrupted; retrying automatically.', ...scope(job)],
        ));
      }
    }));
    return { busy: true };
  }
  async function advance(feed, job, signal, client) {
    signal?.throwIfAborted();
    const cooldown = await cached(root, 'stalker_cooldown_' + sha(phpJson([feed.url, feed.mac])));
    if (Number(cooldown?.until) > now()) {
      await commit(job, (connection) =>
        q(
          connection,
          "UPDATE vaultcast_stalker_jobs SET next_run=GREATEST(next_run,?),status='waiting',error=? WHERE feed_id=? AND config=? AND status IN ('queued','running','partial','waiting')",
          [
            Number(cooldown.until),
            'Provider rate limited requests. Import will resume after the cooldown.',
            feed.id,
            job.config,
          ],
        ),
      );
      return;
    }
    const accountKey = 'stalker-account-' + configHash(feed);
    let account = await database((pool) => doc(pool, accountKey, null));
    if (account == null) {
      try {
        account = await client.accountExpiry();
      } catch (error) {
        if (error.retryAt) {
          await commit(job, (connection) =>
            q(
              connection,
              "UPDATE vaultcast_stalker_jobs SET status='waiting',next_run=?,error=? WHERE feed_id=? AND kind=?",
              [error.retryAt, 'Provider rate limited requests. Checkpoint retained.', ...scope(job)],
            ),
          );
          return;
        }
        throw error;
      }
      await database(async (pool) => {
        if ((await doc(pool, accountKey, null)) == null) await save(pool, accountKey, account);
      });
    }
    if (account.expires && Number(account.expires) <= now()) {
      await commit(job, async (connection) => {
        await notify(connection, feed, true);
        await q(
          connection,
          "UPDATE vaultcast_stalker_jobs SET status='expired',next_run=0 WHERE feed_id=? AND config=?",
          [feed.id, job.config],
        );
      });
      return;
    }
    if (job.kind === 'live') await live(feed, job, client);
    else await step(feed, job, client);
  }
  async function control(body) {
    const operation = String(body.operation ?? 'load'),
      kind = String(body.kind ?? 'all'),
      feedId = String(body.feed ?? '');
    const bad = (message) => Object.assign(new Error(message), { userError: true });
    if (!['load', 'refresh', 'pause', 'folders', 'discover', 'auto_english', 'reset_rebuild'].includes(operation))
      throw bad('Unknown catalogue operation.');
    if (!['all', 'live', 'vod', 'series'].includes(kind))
      throw bad('Choose Live TV, Movies, Series, or all.');
    const initial = await database(async (pool) => ({
      state: await doc(pool, 'live_iptv'),
      reset: await doc(pool, 'stalker-catalogue-reset', { state: 'idle' }),
    }));
    if (initial.reset.state === 'purging')
      throw bad('Catalogue reset is in progress. Wait for it to finish.');
    let discovered;
    if (operation === 'discover') {
      const feed = (savedFeeds(initial.state) ?? []).find(
        (feed) => feed.type === 'stalker' && feed.id === feedId && enabled(feed.enabled),
      );
      if (!feed || !['vod', 'series'].includes(kind))
        throw bad('Choose one enabled connection and Movies or Series to discover folders.');
      const jobs = await database((pool) =>
        q(pool, 'SELECT status FROM vaultcast_stalker_jobs WHERE feed_id=? AND kind=?', [feedId, kind]),
      );
      if (pending(jobs[0]?.status))
        throw bad('Pause the current catalogue scan before rediscovering provider folders.');
      const client = await provider(root, feed, AbortSignal.timeout(120000));
      discovered = groups(await client.call(kind, 'get_categories'));
    }
    await database((pool) =>
      transaction(pool, async (connection) => {
        await q(
          connection,
          "SELECT name FROM vaultcast_documents WHERE name IN ('live_iptv','stalker-catalogue-reset','stalker-catalogue-folder-selection') ORDER BY name FOR UPDATE",
        );
        if ((await doc(connection, 'stalker-catalogue-reset')).state === 'purging')
          throw bad('Catalogue reset is in progress. Wait for it to finish.');
        const state = await doc(connection, 'live_iptv'),
          feeds = (savedFeeds(state) ?? []).filter((feed) => feed.type === 'stalker' && enabled(feed.enabled));
        if (operation === 'reset_rebuild') {
          if (feedId || kind !== 'all' || body.confirmation !== 'RESET STALKER CATALOGUE')
            throw bad('Confirm a full Stalker Movies and Series reset.');
          await q(
            connection,
            "UPDATE vaultcast_stalker_jobs SET status='paused',next_run=0 WHERE kind IN ('vod','series')",
          );
          await save(connection, 'stalker-catalogue-reset', { state: 'purging', table: 0, started: now() });
          return;
        }
        const chosen = feeds.filter((feed) => !feedId || feed.id === feedId);
        if (feedId && !chosen.length) throw bad('Unknown or disabled Stalker connection.');
        if (operation === 'auto_english') {
          const saved = { ...await doc(connection, 'stalker-catalogue-folder-selection') };
          saved.sources = { ...saved.sources };
          if (!feedId && kind === 'all') saved.autoEnglish = true;
          for (const feed of chosen) for (const type of (kind === 'all' ? ['vod','series'] : [kind])) {
            if (!['vod','series'].includes(type)) continue;
            saved.sources[feed.id + '/' + type] = { mode: 'english', ids: [] };
            const job = (await q(connection,
              'SELECT config,generation,status FROM vaultcast_stalker_jobs WHERE feed_id=? AND kind=? FOR UPDATE',
              [feed.id, type]))[0];
            if (!job || job.config !== configHash(feed)) {
              await queue(connection, root, feed, type, true);
              continue;
            }
            const folders = await q(connection,
              "SELECT folder_id,title,status FROM vaultcast_stalker_folders WHERE feed_id=? AND kind=? AND generation=? AND folder_id<>''",
              [feed.id, type, job.generation]);
            if (!folders.length) {
              await queue(connection, root, feed, type, true);
              continue;
            }
            const skip = [], resume = [];
            for (const folder of folders) {
              const include = folderSelected({ mode: 'english' }, folder.folder_id, folder.title);
              if (!include && !['complete','skipped'].includes(folder.status)) skip.push(folder.folder_id);
              if (include && ['skipped','failed'].includes(folder.status)) resume.push(folder.folder_id);
            }
            for (const [values, status] of [[skip,'skipped'],[resume,'pending']])
              for (let i = 0; i < values.length; i += 100) {
                const batch = values.slice(i, i + 100);
                await q(connection,
                  'UPDATE vaultcast_stalker_folders SET status=?,next_run=0,failures=0,error=\'\' WHERE feed_id=? AND kind=? AND generation=? AND folder_id IN (' +
                    batch.map(() => '?').join(',') + ')',
                  [status, feed.id, type, job.generation, ...batch]);
              }
            await q(connection,
              "UPDATE vaultcast_stalker_jobs SET status='queued',next_run=?,error='' WHERE feed_id=? AND kind=?",
              [now(), feed.id, type]);
          }
          await save(connection, 'stalker-catalogue-folder-selection', saved);
          return;
        }
        if (['folders', 'discover'].includes(operation)) {
          if (!feedId || !['vod', 'series'].includes(kind))
            throw bad('Choose one connection and Movies or Series.');
          const feed = chosen[0];
          if (operation === 'discover') {
            const old = (savedFeeds(initial.state) ?? []).find((feed) => feed.id === feedId);
            if (configHash(old) !== configHash(feed))
              throw bad('The connection changed. Discover its folders again.');
            const jobs = await q(
              connection,
              'SELECT status FROM vaultcast_stalker_jobs WHERE feed_id=? AND kind=? FOR UPDATE',
              [feedId, kind],
            );
            if (pending(jobs[0]?.status))
              throw bad('Pause the current catalogue scan before rediscovering provider folders.');
            await queue(connection, root, feed, kind, true);
            const job = (
                await q(
                  connection,
                  'SELECT generation FROM vaultcast_stalker_jobs WHERE feed_id=? AND kind=?',
                  [feedId, kind],
                )
              )[0],
              selection = await selected(connection, feedId, kind);
            await q(
              connection,
              "INSERT INTO vaultcast_stalker_folders(feed_id,kind,generation,folder_id,title,status,last_success) VALUES(?,?,?,'','Folder discovery','complete',?)",
              [feedId, kind, job.generation, now()],
            );
            for (const [id, title] of discovered)
              await q(
                connection,
                'INSERT INTO vaultcast_stalker_folders(feed_id,kind,generation,folder_id,title,status,last_success) VALUES(?,?,?,?,?,?,NULL)',
                [
                  feedId,
                  kind,
                  job.generation,
                  id,
                  title,
                  folderSelected(selection, id, title) ? 'pending' : 'skipped',
                ],
              );
            await q(
              connection,
              "UPDATE vaultcast_stalker_jobs SET status='paused',last_hash='discovered',error='',next_run=? WHERE feed_id=? AND kind=?",
              [now(), feedId, kind],
            );
            return;
          }
          if (
            !['all', 'include'].includes(body.mode) ||
            !Array.isArray(body.folders) ||
            body.folders.length > 5000
          )
            throw bad('Invalid folder selection.');
          const ids = body.mode === 'all' ? [] : [...new Set(body.folders)];
          const previousJob = (
            await q(connection, 'SELECT config,generation,status,last_hash FROM vaultcast_stalker_jobs WHERE feed_id=? AND kind=? FOR UPDATE', [feedId, kind])
          )[0];
          const currentFolders = previousJob ? await q(connection,
            "SELECT folder_id FROM vaultcast_stalker_folders WHERE feed_id=? AND kind=? AND generation=? AND folder_id NOT IN ('','*')",
            [feedId, kind, previousJob.generation]) : [];
          // Prefer the current generation. Older installations may still have
          // a queued generation with no rows after an earlier selection edit.
          const knownFolders = currentFolders.length ? currentFolders : await q(connection,
            "SELECT DISTINCT folder_id FROM vaultcast_stalker_folders WHERE feed_id=? AND kind=? AND folder_id NOT IN ('','*')",
            [feedId, kind]);
          const allowed = new Set(knownFolders.map((row) => row.folder_id));
          if (ids.some((id) => typeof id !== 'string' || !allowed.has(id)))
            throw bad('Unknown provider folder. Reload the catalogue folder list.');
          // An empty PHP associative array is stored as JSON []. Properties
          // assigned to a JS array disappear when JSON.stringify serializes it.
          const saved = { ...await doc(connection, 'stalker-catalogue-folder-selection') };
          saved.sources = { ...saved.sources };
          const previous = saved.sources[feedId + '/' + kind];
          const previousIds = previous?.mode === 'include'
            ? Object.values(previous.ids ?? {}).filter((id) => typeof id === 'string') : [];
          const unchanged = previous && previousJob && previousJob.last_hash !== 'discovered' &&
            (previous.mode ?? 'all') === body.mode &&
            previousIds.length === ids.length && ids.every((id) => previousIds.includes(id));
          saved.sources[feedId + '/' + kind] = { mode: body.mode, ids };
          await save(connection, 'stalker-catalogue-folder-selection', saved);
          // Saving an unchanged selection must not discard a running scan.
          if (unchanged) return;
          if (!previousJob || previousJob.config !== configHash(feed) || !currentFolders.length) {
            await queue(connection, root, feed, kind, true);
            return;
          }
          // Reuse verified pages. Keep the generation and per-folder cursor so
          // changing one checkbox does not trigger a full provider rescan.
          const included = new Set(ids);
          const folders = await q(connection,
            "SELECT folder_id,status FROM vaultcast_stalker_folders WHERE feed_id=? AND kind=? AND generation=? AND folder_id<>''",
            [feedId, kind, previousJob.generation]);
          const skip = [], resume = [];
          for (const folder of folders) {
            const include = body.mode === 'all' || included.has(folder.folder_id);
            if (!include && !['skipped','complete'].includes(folder.status)) skip.push(folder.folder_id);
            if (include && ['skipped','failed'].includes(folder.status)) resume.push(folder.folder_id);
          }
          for (const [values, status] of [[skip, 'skipped'], [resume, 'pending']]) {
            for (let i = 0; i < values.length; i += 100) {
              const batch = values.slice(i, i + 100);
              await q(connection,
                'UPDATE vaultcast_stalker_folders SET status=?,next_run=0,failures=0,error=\'\' WHERE feed_id=? AND kind=? AND generation=? AND folder_id IN (' +
                  batch.map(() => '?').join(',') + ')',
                [status, feedId, kind, previousJob.generation, ...batch]);
            }
          }
          await q(connection,
            "UPDATE vaultcast_stalker_jobs SET status='queued',next_run=?,next_page=1,error='' WHERE feed_id=? AND kind=?",
            [now(), feedId, kind]);
          return;
        }
        for (const feed of chosen)
          for (const type of kind === 'all' ? ['live', 'vod', 'series'] : [kind]) {
            await q(
              connection,
              'SELECT status FROM vaultcast_stalker_jobs WHERE feed_id=? AND kind=? FOR UPDATE',
              [feed.id, type],
            );
            if (operation === 'pause')
              await q(
                connection,
                "UPDATE vaultcast_stalker_jobs SET status='paused' WHERE feed_id=? AND kind=?",
                [feed.id, type],
              );
            else await queue(connection, root, feed, type, operation === 'refresh');
          }
      }),
    );
    await writeFile(join(root, 'data/runtime/stalker-library.enabled'), '1', { mode: 0o600 });
    return { ok: true };
  }
  return { tick, control };
};
module.exports.groups = groups;
