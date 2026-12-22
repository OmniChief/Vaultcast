'use strict';

const { now, sha, documents } = require('./account-data');
const { doc, save, q } = require('./stalker-store');

const controlKey = 'stalker-enrichment-control';
const activityKey = 'stalker-enrichment-activity';
const progressKey = 'stalker-enrichment-progress';
const counts = () => ({ total: 0, enriched: 0, pending: 0, retry: 0, noMatch: 0 });

async function status(pool) {
  const docs = await documents(pool, [controlKey, activityKey, progressKey, 'settings', 'stalker-enrichment-scan-error']);
  const control = docs[controlKey] || {}, activity = docs[activityKey] || {},
    progress = docs[progressKey] || {}, settings = docs.settings || {},
    scanError = docs['stalker-enrichment-scan-error'] || {};
  const jobs = await q(pool, "SELECT 1 FROM vaultcast_stalker_jobs WHERE status IN ('queued','running','partial','waiting') LIMIT 1");
  const configured = Boolean(String(settings.posters?.tmdb_api_key || '').trim());
  const enabled = control.enabled !== false;
  const running = activity.state === 'running' && Number(activity.started) > now() - 1800;
  const state = !enabled ? 'stopped' : !configured ? 'unconfigured' : jobs.length ? 'waiting' :
    running ? 'running' : activity.state === 'error' ? 'error' : 'idle';
  return { enabled, configured, state, activity, progress, scanError };
}

// Read a bounded slice in primary-key order. Browser polling reads only the
// saved summary. A completed pass is refreshed only after work or a new import.
async function scanProgress(pool) {
  const jobs = await q(pool, "SELECT feed_id,kind,generation,status FROM vaultcast_stalker_jobs WHERE kind IN ('vod','series') ORDER BY feed_id,kind");
  if (jobs.some(job => ['queued','running','partial','waiting'].includes(job.status))) return;
  const generation = sha(JSON.stringify(jobs.map(j => [j.feed_id,j.kind,j.generation])));
  const activity = await doc(pool, activityKey);
  let progress = await doc(pool, progressKey);
  if (!progress.generation || progress.generation !== generation ||
      (progress.complete &&
       (Number(activity.revision || 0) !== Number(progress.revision || 0) || activity.state === 'error') &&
       now() - Number(progress.updated || 0) >= 600)) {
    progress = { generation, revision: Number(activity.revision || 0), cursor: '', complete: false,
      movies: counts(), series: counts(), updated: now() };
  }
  if (progress.complete) return;
  const rows = await q(pool,
    "SELECT id,kind,tmdb_id,available," +
    "JSON_UNQUOTE(JSON_EXTRACT(payload,'$.tmdbTitleResolved')) title_ok," +
    "JSON_UNQUOTE(JSON_EXTRACT(payload,'$.tmdbDateChecked')) date_ok," +
    "JSON_UNQUOTE(JSON_EXTRACT(payload,'$.tmdbArtworkChecked')) art_ok," +
    "JSON_UNQUOTE(JSON_EXTRACT(payload,'$.catalogueCompact')) compact," +
    "JSON_UNQUOTE(JSON_EXTRACT(payload,'$.tmdbDetailsChecked')) details_ok," +
    "JSON_UNQUOTE(JSON_EXTRACT(payload,'$.tmdbSearchRetryAfter')) search_retry," +
    "JSON_UNQUOTE(JSON_EXTRACT(payload,'$.tmdbTitleRetryAfter')) title_retry," +
    "JSON_UNQUOTE(JSON_EXTRACT(payload,'$.tmdbMatchOutcome')) match_outcome " +
    "FROM vaultcast_stalker_library WHERE id>? ORDER BY id LIMIT 400", [progress.cursor]);
  for (const row of rows) {
    if (!Number(row.available) || !['vod','series'].includes(row.kind)) continue;
    const group = row.kind === 'vod' ? progress.movies : progress.series;
    group.total++;
    const done = row.tmdb_id && row.title_ok === '1' && row.date_ok === '1' &&
      row.art_ok === '1' && (row.compact !== '1' || row.details_ok === '1');
    if (done) group.enriched++;
    else if (row.match_outcome === 'no_match') group.noMatch++;
    else if (Number(row.search_retry || 0) > now() || Number(row.title_retry || 0) > now()) group.retry++;
    else group.pending++;
  }
  progress.cursor = rows.at(-1)?.id ?? progress.cursor;
  progress.complete = rows.length < 400;
  progress.updated = now();
  await save(pool, progressKey, progress);
}

module.exports = { controlKey, activityKey, status, scanProgress };
