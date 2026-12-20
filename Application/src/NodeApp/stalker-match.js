'use strict';
const { q, transaction, doc } = require('./stalker-store');
const { parse, sha } = require('./account-data');
const { englishPoster } = require('./stalker-artwork');
const { cleanTitle } = require('./stalker-title');
const titleKey = require('./stalker-library-write') (v => v).title;
const normalized = value => titleKey(value);
const validId = value => /^[1-9][0-9]{0,9}$/.test(String(value || ''));
const dateOf = data => {
  const date = data.release_date || data.first_air_date;
  return /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) && !String(date).startsWith('0000') ? date : null;
};

// Normalized edit similarity, expressed as a percentage of the longer title.
function titleSimilarity(a, b) {
  const x = Array.from(normalized(a)), y = Array.from(normalized(b));
  if (!x.length || !y.length || x.length > 250 || y.length > 250) return 0;
  let previous = Array.from({ length: y.length + 1 }, (_, i) => i);
  for (let i = 1; i <= x.length; i++) {
    const current = [i];
    for (let j = 1; j <= y.length; j++) current[j] = Math.min(current[j - 1] + 1,
      previous[j] + 1, previous[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
    previous = current;
  }
  return 100 * (1 - previous[y.length] / Math.max(x.length, y.length));
}

// Resolve a catalogue entry before handing it to the local library importer.
async function ensureCatalogueTmdb(pool, catalogueId, selectedId, force = false) {
  const row = (await q(pool, 'SELECT id,kind,title,year,tmdb_id FROM vaultcast_stalker_library WHERE id=?', [catalogueId]))[0];
  if (!row) return { error: 'Streaming catalogue entry not found.' };
  if (!force && validId(row.tmdb_id)) return { id: String(row.tmdb_id) };
  const settings = await doc(pool, 'settings');
  const key = String(settings.posters?.tmdb_api_key || '').trim();
  if (!key) return { error: 'Add a TMDB key in Settings → Posters to match this title.' };
  const bearer = key.length > 60 && key.split('.').length === 3;
  const type = row.kind === 'series' ? 'tv' : 'movie';
  async function request(path, params = {}) {
    const url = new URL('https://api.themoviedb.org/3/' + path);
    for (const [k,v] of Object.entries({ ...params, language: 'en-GB', ...(bearer ? {} : { api_key: key }) }))
      url.searchParams.set(k, String(v));
    const response = await fetch(url, { headers: bearer ? { Authorization: 'Bearer ' + key } : {},
      signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error('TMDB is unavailable. Try matching again.');
    return response.json();
  }
  let chosen;
  try {
    if (selectedId != null && selectedId !== '') {
      if (!validId(selectedId)) return { error: 'Enter a valid TMDB ID.' };
      chosen = await request(type + '/' + selectedId, { append_to_response: 'images', include_image_language: 'en,null' });
    } else {
      const name = cleanTitle(row.title).replace(/\s*\((?:19|20)\d{2}\)\s*$/, '').trim();
      const params = { query: name, include_adult: 'false' };
      if (row.year) params[type === 'tv' ? 'first_air_date_year' : 'year'] = row.year;
      const first = await request('search/' + type, { ...params, page: 1 });
      let results = first.results || [];
      if (first.total_pages >= 2) results = results.concat((await request('search/' + type, { ...params, page: 2 })).results || []);
      const ranked = [...new Map(results.filter(r => validId(r.id)).map(r => [String(r.id), r])).values()]
        .filter(r => !row.year || String(dateOf(r) || '').slice(0, 4) === String(row.year))
        .map(r => ({ r, score: Math.max(...[r.title, r.name, r.original_title, r.original_name]
          .filter(Boolean).map(t => titleSimilarity(name, t)), 0) })).sort((a, b) => b.score - a.score);
      const best = ranked[0];
      if (normalized(name).length >= 5 && first.total_pages <= 2 && best && best.score > 95 &&
        (!ranked[1] || best.score > ranked[1].score))
        chosen = await request(type + '/' + best.r.id, { append_to_response: 'images', include_image_language: 'en,null' });
      else return { matchRequired: true, title: name, candidates: results.filter(r => validId(r.id)).slice(0, 12).map(r => ({
        id: String(r.id), title: r.title || r.name || '', year: String(dateOf(r) || '').slice(0,4),
        poster: r.poster_path ? 'https://image.tmdb.org/t/p/w185' + r.poster_path : ''
      })) };
    }
  } catch (error) { return { error: error.message || 'TMDB is unavailable.' }; }
  if (!validId(chosen?.id) || !(chosen.title || chosen.name)) return { error: 'TMDB could not verify that ID.' };
  return transaction(pool, async connection => {
    const current = (await q(connection, 'SELECT tmdb_id,payload FROM vaultcast_stalker_library WHERE id=? FOR UPDATE', [row.id]))[0];
    if (!current) return { error: 'Streaming catalogue entry no longer exists.' };
    if (!force && validId(current.tmdb_id)) return { id: String(current.tmdb_id) };
    const entry = parse(current.payload), name = chosen.title || chosen.name, date = dateOf(chosen);
    Object.assign(entry, { name, tmdb_id: String(chosen.id), release_date: date,
      tmdbTitleResolved: 1, tmdbDateChecked: 1 });
    if (chosen.original_title || chosen.original_name) entry.o_name = chosen.original_title || chosen.original_name;
    const poster = englishPoster(chosen);
    entry.tmdbArtworkChecked = 1;
    if (poster) {
      if (!force && entry.poster && entry.poster !== poster && !entry.providerPoster) entry.providerPoster = entry.poster;
      entry.poster = poster;
    } else if (force) entry.poster = entry.providerPoster || '';
    delete entry.tmdbSearchRetryAfter; delete entry.tmdbTitleRetryAfter;
    await q(connection, 'UPDATE vaultcast_stalker_library SET tmdb_id=?,title=?,release_date=COALESCE(?,release_date),payload=? WHERE id=?',
      [String(chosen.id), name, date, JSON.stringify(entry), row.id]);
    if (row.year) await q(connection,
      'INSERT IGNORE INTO vaultcast_stalker_aliases(catalogue_id,title_key,year) VALUES(?,?,?)',
      [row.id, sha(normalized(name)), row.year]);
    return { id: String(chosen.id) };
  });
}
module.exports = { ensureCatalogueTmdb };
