'use strict';

const { cleanTitle, isCam } = require('./stalker-title');
const { englishGenres, cleanPage } = require('./stalker-genres');
const { enabled, parse, sha } = require('./account-data');
const { cached } = require('./profile-policy');
const { q, take, provider, groups, bound, doc, save } = require('./stalker-store');
const { configHash, phpJson, itemEntry } = require('./stalker-provider');
const libraryWriter = require('./stalker-library-write');

function cataloguePage(data) {
  if (!data) return data;
  return cleanPage({ ...data, items: (data.items || []).map(item => ({
    ...item,
    cam: !!item.cam || isCam(item.providerTitle) || isCam(item.quality) ||
      (item.sources || []).some(source => isCam(source.providerTitle) || isCam(source.quality)),
    name: cleanTitle(item.name),
  })) });
}

function sourceIsCam(source, raw, category) {
  return !!source?.cam || [source?.providerTitle, source?.name, source?.quality,
    raw?.name, raw?.o_name, raw?.quality, category].some(isCam);
}
function preferNonCam(sources) {
  const better = sources.filter(source => !sourceIsCam(source));
  return better.length ? better : sources;
}
// Resolve the preferred playable offer for each visible card, including older
// records whose quality tag survives only in the provider staging row.
async function recoverCam(pool, data, feeds) {
  if (!data?.items?.length) return data;
  const ids = data.items.map(item => item.catalogueId).filter(id => /^[a-f0-9]{32}$/.test(id));
  if (!ids.length) return data;
  const rows = await q(pool,
    'SELECT o.catalogue_id,o.feed_id,o.config,o.payload,s.payload AS raw,s.category FROM vaultcast_stalker_offers o FORCE INDEX (offer_title) ' +
    'LEFT JOIN vaultcast_stalker_staging s FORCE INDEX (PRIMARY) ON s.feed_id=o.feed_id AND s.kind=o.kind ' +
    'AND s.generation=o.generation AND s.item_id=o.item_id WHERE o.available=1 AND o.catalogue_id IN (' +
    ids.map(() => '?').join(',') + ')', ids);
  const active = new Map(feeds.map(feed => [feed.id, feed])), offers = new Map();
  const quality = { '2160P': 5, '4K': 5, UHD: 5, '1080P': 4, FHD: 4, '720P': 3, HD: 2, SD: 1 };
  for (const row of rows) {
    const feed = active.get(row.feed_id);
    if (!feed || configHash(feed) !== row.config) continue;
    const source = parse(row.payload), raw = parse(row.raw);
    if (!source?.id || source.feed !== feed.id) continue;
    source.cam = sourceIsCam(source, raw, row.category);
    source.connection = feed.name;
    if (!offers.has(row.catalogue_id)) offers.set(row.catalogue_id, []);
    offers.get(row.catalogue_id).push(source);
  }
  return { ...data, items: data.items.map(item => {
    const all = offers.get(item.catalogueId);
    if (!all?.length) return item;
    const preferred = preferNonCam(all).sort((a,b) =>
      (quality[String(b.quality).toUpperCase()] || 0) - (quality[String(a.quality).toUpperCase()] || 0));
    return { ...item, cam: preferred.every(source => sourceIsCam(source)), sources: preferred.slice(0,1) };
  }) };
}

const like = (value) => '%' + value.replace(/[!%_]/g, '!$&') + '%';

async function localMatches(pool, items, kind, title) {
  const entries = items.map(item => ({
    id: item.catalogueId, imdb: String(item.imdb_id || ''), tmdb: String(item.tmdb_id || ''),
    year: Number(item.year) || 0, key: item.year ? sha(title(item.o_name ?? item.name)) : '',
  }));
  const matched = new Set();
  const lookups = [
    ['local_imdb', 'imdb_id', [...new Set(entries.map(e => e.imdb).filter(Boolean))]],
    ['local_tmdb', 'tmdb_id', [...new Set(entries.map(e => e.tmdb).filter(Boolean))]],
    ['local_title', 'title_key', [...new Set(entries.map(e => e.key).filter(Boolean))]],
  ];
  for (const [index, field, values] of lookups) {
    if (!values.length) continue;
    const rows = await q(pool,
      'SELECT l.imdb_id,l.tmdb_id,l.title_key,l.year FROM vaultcast_stalker_local l FORCE INDEX (' + index +
      ') JOIN vaultcast_items i ON i.id=l.item_id WHERE l.kind=? AND l.' + field + ' IN (' +
      values.map(() => '?').join(',') + ')', [kind, ...values]);
    for (const row of rows) for (const entry of entries) {
      if ((entry.imdb && row.imdb_id && entry.imdb !== row.imdb_id) ||
          (entry.tmdb && row.tmdb_id && entry.tmdb !== row.tmdb_id)) continue;
      if ((entry.imdb && entry.imdb === row.imdb_id) || (entry.tmdb && entry.tmdb === row.tmdb_id) ||
          (entry.year && entry.year === Number(row.year) && entry.key === row.title_key)) matched.add(entry.id);
    }
  }
  return matched;
}

// Resolve a local item to one unambiguous published Stalker title. Provider
// credentials and playback commands never leave the server.
async function localSources(pool, feeds, itemId, expired) {
  if (!/^[a-f0-9]{8,64}$/.test(itemId)) return { ok: true, item: null };
  const matches = await q(pool,
    "SELECT c.id,c.payload,c.tmdb_id,c.imdb_id FROM vaultcast_stalker_local l " +
    "JOIN vaultcast_items i ON i.id=l.item_id JOIN vaultcast_stalker_library c ON c.kind=l.kind " +
    "AND ((l.tmdb_id<>'' AND c.tmdb_id=l.tmdb_id) OR (l.imdb_id<>'' AND c.imdb_id=l.imdb_id) " +
    "OR (l.year IS NOT NULL AND c.year=l.year AND c.title_key=l.title_key)) " +
    "AND (l.tmdb_id='' OR c.tmdb_id='' OR c.tmdb_id=l.tmdb_id) " +
    "AND (l.imdb_id='' OR c.imdb_id='' OR c.imdb_id=l.imdb_id) " +
    "WHERE l.item_id=? AND c.available=1 LIMIT 20", [itemId]);
  if (matches.length !== 1) return { ok: true, item: null };
  const rows = await q(pool,
    'SELECT o.feed_id,o.config,o.payload,s.payload AS raw,s.category FROM vaultcast_stalker_offers o LEFT JOIN vaultcast_stalker_staging s ON s.feed_id=o.feed_id AND s.kind=o.kind AND s.generation=o.generation AND s.item_id=o.item_id WHERE o.catalogue_id=? AND o.available=1 ORDER BY o.feed_id,o.item_id',
    [matches[0].id]);
  const active = new Map(feeds.filter(f => enabled(f.enabled) && !expired(f.id)).map(f => [f.id, f]));
  const sources = [];
  for (const row of rows) {
    const feed = active.get(row.feed_id), source = parse(row.payload);
    if (feed && configHash(feed) === row.config && source?.id && source.feed === feed.id)
      sources.push({ ...source, cam: sourceIsCam(source, parse(row.raw), row.category), connection: feed.name });
  }
  return { ok: true, item: sources.length ? { ...parse(matches[0].payload), sources: preferNonCam(sources) } : null };
}

// Cache the public TMDB ranking and the matching catalogue IDs for all viewers.
const rankingRequests = new Map();
async function rankedCatalogue(pool, kind, ranking, refresh = true) {
  const cacheKey = 'stalker-tmdb-' + ranking + '-v1-' + kind;
  const requestKey = ranking + ':' + kind;
  const cachedRank = await doc(pool, cacheKey);
  const time = Math.floor(Date.now() / 1000);
  if (!refresh) return Array.isArray(cachedRank.ids) ? cachedRank : { ids: [] };
  if (cachedRank.expires > time && Array.isArray(cachedRank.ids)) return cachedRank;
  if (rankingRequests.has(requestKey)) return rankingRequests.get(requestKey);
  const work = (async () => {
    const settings = await doc(pool, 'settings');
    const key = String(settings.posters?.tmdb_api_key || '').trim();
    if (!key) throw new Error('Add a TMDB API key in Settings → Posters to load ranked titles.');
    const bearer = key.length > 60 && key.split('.').length === 3;
    const media = kind === 'series' ? 'tv' : 'movie';
    const fetchPage = async page => {
      const endpoint = ranking === 'trending' ? 'trending/' + media + '/week' : media + '/popular';
      const url = new URL('https://api.themoviedb.org/3/' + endpoint);
      url.searchParams.set('page', String(page));
      if (!bearer) url.searchParams.set('api_key', key);
      const response = await fetch(url, {
        headers: bearer ? { Authorization: 'Bearer ' + key } : {},
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error('TMDB ranking is temporarily unavailable.');
      const data = await response.json();
      return Array.isArray(data.results) ? data.results : [];
    };
    const pages = [];
    const count = ranking === 'trending' ? 3 : 10;
    for (let first = 1; first <= count; first += 3) {
      pages.push(...await Promise.all(Array.from({ length: Math.min(3, count - first + 1) },
        (_, index) => fetchPage(first + index))));
    }
    const tmdbIds = [...new Set(pages.flat().filter(x => !x.adult).map(x => String(x.id)).filter(x => /^[1-9][0-9]{0,11}$/.test(x)))];
    const matches = tmdbIds.length ? await q(pool,
      'SELECT id,tmdb_id FROM vaultcast_stalker_library WHERE kind=? AND available=1 AND tmdb_id IN (' +
        tmdbIds.map(() => '?').join(',') + ')', [kind, ...tmdbIds]) : [];
    const byId = new Map();
    for (const row of matches) {
      const key = String(row.tmdb_id);
      if (!byId.has(key)) byId.set(key, []);
      if (/^[a-f0-9]{32}$/.test(row.id)) byId.get(key).push(row.id);
    }
    const ids = tmdbIds.flatMap(id => byId.get(id) || []);
    const result = { ids, expires: time + 900, updatedAt: time };
    await save(pool, cacheKey, result);
    return result;
  })();
  rankingRequests.set(requestKey, work);
  try { return await work; }
  catch (error) {
    if (cachedRank.updatedAt > time - 86400 && Array.isArray(cachedRank.ids)) return cachedRank;
    throw new Error(String(error.message || '').includes('Settings') ? error.message : 'Could not load the TMDB ranking. Try again later.');
  } finally { rankingRequests.delete(requestKey); }
}

const trendingCatalogue = (pool, kind) => rankedCatalogue(pool, kind, 'trending');
const popularCatalogue = (pool, kind) => rankedCatalogue(pool, kind, 'popular');

async function queryIndexed(pool, root, feeds, opts, libraryAllowed, decode) {
  const kind = opts.kind === 'series' ? 'series' : 'vod';
  const library = libraryWriter(decode);
  let ranking = null;
  if (['trending', 'popular'].includes(opts.sort)) {
    try {
      if (opts.sort === 'trending') {
        const trending = await rankedCatalogue(pool, kind, 'trending', false);
        const popular = await rankedCatalogue(pool, kind, 'popular', false);
        ranking = [...new Set([...trending.ids, ...popular.ids])];
      } else {
        ranking = (await rankedCatalogue(pool, kind, 'popular', false)).ids;
      }
    } catch (error) { return { ok: false, error: error.message }; }
  }
  const where = ['c.kind=?'],
    args = [kind],
    joinArgs = [];
  // Missing availability means playable titles only. An explicit 'all'
  // retains unavailable catalogue records for users who request them.
  if (opts.availability !== 'all') {
    where.push('c.available=?');
    args.push(Number(opts.availability !== 'unavailable'));
  }
  const term = take(library.text(opts.q), 160);
  if (term) {
    where.push("c.title LIKE ? ESCAPE '!'");
    args.push(like(term));
  }
  let join = '';
  if (opts.genre) {
    const requested = englishGenres([opts.genre]);
    const stored = await cached(root, 'stalker_library_filters_v3_' + kind);
    const aliases = [...new Set([...requested, ...(stored?.facets?.genres || [])
      .map(f => f.value).filter(value => englishGenres([value]).some(g => requested.includes(g)))])];
    if (!aliases.length) where.push('1=0');
    else {
      // Walk titles in display order and probe each title's facets by primary
      // key. LIMIT can then stop early without materialising every genre ID.
      where.push('(SELECT 1 FROM vaultcast_stalker_facets g FORCE INDEX (PRIMARY) WHERE g.catalogue_id=c.id AND g.facet=? AND g.value IN (' +
        aliases.map(() => '?').join(',') + ') LIMIT 1) IS NOT NULL');
      args.push('genres', ...aliases);
    }
  }
  for (const [param, facet] of Object.entries({
    language: 'languages',
    audience: 'audienceLanguages',
  })) {
    if (!enabled(opts[param])) continue;
    const value = take(library.text(opts[param]), 80);
    if (!join) {
      join = ' JOIN vaultcast_stalker_facets f ON f.catalogue_id=c.id AND f.facet=? AND f.value=?';
      joinArgs.push(facet, value);
    } else {
      where.push(
        'EXISTS (SELECT 1 FROM vaultcast_stalker_facets f WHERE f.catalogue_id=c.id AND f.facet=? AND f.value=?)',
      );
      args.push(facet, value);
    }
  }
  if (/^[A-Z]$/.test(opts.letter ?? '')) {
    where.push('c.title LIKE ?');
    args.push(opts.letter + '%');
  } else if (opts.letter === '#') {
    where.push("c.title NOT REGEXP '^[A-Za-z]'");
  }
  if (/^(19|20)\d{2}$/.test(opts.year ?? '')) {
    where.push('c.year=?');
    args.push(Number(opts.year));
  }
  // Rank matching titles first; the rest of the available catalogue remains
  // browsable in title order after the TMDB results.
  const rankedIds = (ranking ?? []).filter(id => /^[a-f0-9]{32}$/.test(id));
  const position = rankedIds.length ? 'FIELD(c.id,' + rankedIds.map(id => "'" + id + "'").join(',') + ')' : '';
  const order =
    (ranking ? 'c.available DESC,' : '') +
    (position ? '(' + position + '=0),' + position + ',' : '') +
    (opts.sort === 'newest' ? 'c.release_date IS NULL,c.release_date DESC,c.year DESC,' : opts.sort === 'oldest' ? 'c.release_date IS NULL,c.release_date ASC,c.year ASC,' : '') +
    'c.title ASC,c.id';
  const yearIndex = /^(19|20)\d{2}$/.test(opts.year ?? '') ? ' FORCE INDEX (library_year)' :
    opts.genre && !ranking && !['newest', 'oldest'].includes(opts.sort) ? ' FORCE INDEX (library_title_full)' : '';
  const page =
    'SELECT c.id FROM vaultcast_stalker_library c' + yearIndex +
    join +
    ' WHERE ' +
    where.join(' AND ') +
    ' ORDER BY ' +
    order +
    ' LIMIT 49 OFFSET ' +
    bound(opts.offset, 0, 1000000);
  const offset = bound(opts.offset, 0, 1000000);
  let rows;
  if (rankedPage(opts)) {
    // Rank a bounded set of primary keys in memory. Sorting the entire
    // library with FIELD forces a large disk sort for every page.
    const valid = rankedIds.length ? await q(pool,
      'SELECT id FROM vaultcast_stalker_library FORCE INDEX (PRIMARY) WHERE id IN (' +
        rankedIds.map(() => '?').join(',') + ') AND kind=? AND available=1', [...rankedIds, kind]) : [];
    const validSet = new Set(valid.map(row => row.id));
    const ranked = rankedIds.filter(id => validSet.has(id));
    let ids = ranked.slice(offset, offset + 49);
    if (ids.length < 49) {
      const exclusion = ranked.length ? ' AND id NOT IN (' + ranked.map(() => '?').join(',') + ')' : '';
      const remainingOffset = Math.max(0, offset - ranked.length);
      const extra = await q(pool,
        'SELECT id FROM vaultcast_stalker_library FORCE INDEX (library_title_full) WHERE kind=? AND available=1' +
          exclusion + ' ORDER BY title,id LIMIT ' + (49 - ids.length) + ' OFFSET ' + remainingOffset,
        [kind, ...ranked]);
      ids.push(...extra.map(row => row.id));
      if (ids.length < 49 && opts.availability === 'all') {
        // Only count the available remainder when paging beyond it.
        let unavailableOffset = 0;
        if (remainingOffset) {
          const [count] = await q(pool,
            'SELECT COUNT(*) AS n FROM vaultcast_stalker_library WHERE kind=? AND available=1' + exclusion,
            [kind, ...ranked]);
          unavailableOffset = Math.max(0, remainingOffset - Number(count.n));
        }
        const unavailable = await q(pool,
          'SELECT id FROM vaultcast_stalker_library FORCE INDEX (library_title_full) WHERE kind=? AND available=0' +
            ' ORDER BY title,id LIMIT ' + (49 - ids.length) + ' OFFSET ' + unavailableOffset, [kind]);
        ids.push(...unavailable.map(row => row.id));
      }
    }
    if (!ids.length) rows = [];
    else {
      const all = await q(pool,
        'SELECT id,available,unavailable_since,payload FROM vaultcast_stalker_library FORCE INDEX (PRIMARY) WHERE id IN (' +
          ids.map(() => '?').join(',') + ') AND kind=?', [...ids, kind]);
      const byId = new Map(all.map(row => [row.id, row]));
      rows = ids.map(id => byId.get(id)).filter(Boolean);
    }
  } else {
    rows = await q(
      pool,
      'SELECT c.id,c.available,c.unavailable_since,c.payload FROM (' +
        page +
        ') page_ids JOIN vaultcast_stalker_library c ON c.id=page_ids.id ORDER BY ' +
        order,
      [...joinArgs, ...args],
    );
  }
  const hasMore = rows.length > 48;
  if (hasMore) rows.pop();
  // The published catalogue already contains the preferred source. Fetch
  // alternate versions when opening a title, where playback resolves them.
  const active = new Map(feeds.map(feed => [feed.id, feed]));
  const missing = rows.filter(row => enabled(row.available) && !active.has(parse(row.payload).feed)).map(row => row.id);
  const replacements = new Map();
  if (missing.length) {
    const offers = await q(pool,
      'SELECT catalogue_id,feed_id,config,payload FROM vaultcast_stalker_offers FORCE INDEX (offer_title) ' +
        'WHERE available=1 AND catalogue_id IN (' + missing.map(() => '?').join(',') + ')', missing);
    for (const offer of offers) {
      const feed = active.get(offer.feed_id);
      if (feed && configHash(feed) === offer.config && !replacements.has(offer.catalogue_id))
        replacements.set(offer.catalogue_id, { ...parse(offer.payload), connection: feed.name });
    }
  }
  const items = rows.map((row) => {
    const item = parse(row.payload), available = enabled(row.available);
    const feed = active.get(item.feed);
    const source = feed ? { ...item, connection: feed.name } : replacements.get(row.id);
    const sources = available && source?.id ? [source] : [];
    return {
      ...item,
      catalogueId: row.id,
      sources,
      available,
      verificationPending: !sources.length && (available || row.unavailable_since == null),
      unavailableSince: row.unavailable_since,
    };
  });
  const local = libraryAllowed ? await localMatches(pool, items, kind, library.title) : new Set();
  for (const item of items) item.local = local.has(item.catalogueId);
  const importing = await q(pool,
    "SELECT 1 FROM vaultcast_stalker_jobs WHERE kind=? AND status IN ('queued','running','partial') LIMIT 1", [kind]);
  const xtreamState = await doc(pool, 'xtream-library-import-v1', { jobs: {} });
  const xtreamImporting = Object.values(xtreamState.jobs ?? {}).some(job =>
    job?.kind === kind && job.status === 'running');
  const filters = await cached(root, 'stalker_library_filters_v3_' + kind);
  return cataloguePage({ ok: true, items, hasMore, trending: opts.sort === 'trending', popular: opts.sort === 'popular',
    indexing: importing.length > 0 || xtreamImporting, facets: filters?.facets ?? [], years: filters?.years ?? [] });
}

// Shared pages are prepared in the worker. Hide library matches from viewers
// without library permission before returning a page.
function preparedKey(kind, sort, offset) {
  return 'stalker-prepared-v4:' + kind + ':' + sort + ':' + offset;
}
function feedSignature(feeds) {
  return sha(JSON.stringify(feeds.map(feed => [feed.id, configHash(feed)]).sort((a,b) => a[0].localeCompare(b[0]))));
}
function rankedPage(opts) {
  return ['trending', 'popular'].includes(opts.sort) &&
    !['q','language','audience','genre','year','letter'].some(key => opts[key]) &&
    (!opts.availability || opts.availability === 'all');
}
function commonPage(opts) {
  return rankedPage(opts) && !opts.availability && [0, 48, 96].includes(Number(opts.offset || 0));
}
// Prepared pages are shared by all viewers. Keep a short process cache too,
// including in-flight requests, so simultaneous opens share the same work.
const catalogueCache = new Map();
async function indexed(pool, root, feeds, opts, libraryAllowed, decode) {
  const key = JSON.stringify([feedSignature(feeds), !!libraryAllowed, opts.kind, opts.sort,
    Number(opts.offset || 0), ...['q','language','audience','genre','year','letter','availability'].map(k => String(opts[k] || ''))]);
  const cachedPage = catalogueCache.get(key);
  if (cachedPage && cachedPage.expires > Date.now()) return cachedPage.request;
  const entry = { expires: Date.now() + 60000 };
  entry.request = indexedPage(pool, root, feeds, opts, libraryAllowed, decode).then(data => {
    if (!data.ok && catalogueCache.get(key) === entry) catalogueCache.delete(key);
    return data;
  }, error => {
    if (catalogueCache.get(key) === entry) catalogueCache.delete(key);
    throw error;
  });
  catalogueCache.delete(key);
  catalogueCache.set(key, entry);
  while (catalogueCache.size > 24) catalogueCache.delete(catalogueCache.keys().next().value);
  return entry.request;
}
async function indexedPage(pool, root, feeds, opts, libraryAllowed, decode) {
  const kind = opts.kind === 'series' ? 'series' : 'vod';
  if (commonPage(opts)) {
    const page = await doc(pool, preparedKey(kind, opts.sort, Number(opts.offset || 0)));
    if (page.signature === feedSignature(feeds) && page.created > Date.now() - 1800000 && page.data?.ok) {
      let data = cataloguePage(page.data);
      if (!page.enriched) {
        data = await recoverCam(pool, data, feeds);
        await save(pool, preparedKey(kind, opts.sort, Number(opts.offset || 0)), { ...page, enriched: true, data }).catch(() => {});
      }
      if (!libraryAllowed) data = { ...data, items: data.items.map(item => ({ ...item, local: false })) };
      return data;
    }
  }
  // Published cards already carry the preferred source and CAM flag. Resolve
  // full provider/staging details when opening a title, outside the browse path.
  const data = await queryIndexed(pool, root, feeds, opts, libraryAllowed, decode);
  if (commonPage(opts) && libraryAllowed && data.ok) {
    await save(pool, preparedKey(kind, opts.sort, Number(opts.offset || 0)), {
      signature: feedSignature(feeds), created: Date.now(), enriched: true, data,
    }).catch(() => {});
  }
  return data;
}
async function prepareCatalogue(pool, root, feeds, kind, decode) {
  const signature = feedSignature(feeds);
  for (const sort of ['trending', 'popular']) {
    for (const offset of [0]) {
      const data = await recoverCam(pool, await queryIndexed(pool, root, feeds, { kind, sort, offset }, true, decode), feeds);
      if (data.ok) await save(pool, preparedKey(kind, sort, offset), { signature, created: Date.now(), enriched: true, data });
    }
  }
}

// Recover all published copies even when a TV opened a deep link without
// the catalogue card's in-memory source list.
async function vodVersions(pool, feeds, feed, id, expired) {
  const match = /^vod:([^:]{1,120})$/.exec(String(id ?? ''));
  if (!feed || !match) return { ok: true, sources: [] };
  const seeds = await q(pool,
    "SELECT c.id,c.tmdb_id,c.imdb_id,c.title_key,c.year FROM vaultcast_stalker_offers o JOIN vaultcast_stalker_library c ON c.id=o.catalogue_id WHERE o.feed_id=? AND o.kind='vod' AND o.item_id=? AND o.config=? LIMIT 1",
    [feed.id, match[1], configHash(feed)]);
  if (!seeds.length) return { ok: true, sources: [] };
  const seed = seeds[0], candidates = new Map([[seed.id, seed]]);
  const lookups = [];
  if (seed.tmdb_id) lookups.push(['library_tmdb', 'tmdb_id=?', [seed.tmdb_id]]);
  if (seed.imdb_id) lookups.push(['library_imdb', 'imdb_id=?', [seed.imdb_id]]);
  if (seed.year && seed.title_key) lookups.push(['library_match', 'title_key=? AND year=?', [seed.title_key, seed.year]]);
  for (const [index, condition, values] of lookups) {
    const matches = await q(pool, 'SELECT id,tmdb_id,imdb_id FROM vaultcast_stalker_library FORCE INDEX (' +
      index + ") WHERE kind='vod' AND " + condition + ' LIMIT 500', values);
    for (const match of matches) candidates.set(match.id, match);
  }
  const ids = [...candidates.keys()];
  const rows = await q(pool,
    'SELECT o.catalogue_id,o.feed_id,o.config,o.payload,s.payload AS raw,s.category FROM vaultcast_stalker_offers o FORCE INDEX (offer_title) ' +
      'LEFT JOIN vaultcast_stalker_staging s ON s.feed_id=o.feed_id AND s.kind=o.kind AND s.generation=o.generation AND s.item_id=o.item_id ' +
      'WHERE o.available=1 AND o.catalogue_id IN (' + ids.map(() => '?').join(',') + ') LIMIT 500', ids);
  const active = new Map(feeds.filter(f => !expired(f.id)).map(f => [f.id, f]));
  const sources = [];
  for (const row of rows) {
    const candidate = candidates.get(row.catalogue_id);
    const f = active.get(row.feed_id);
    if (!f || configHash(f) !== row.config ||
        (seed.tmdb_id && candidate.tmdb_id && String(seed.tmdb_id) !== String(candidate.tmdb_id)) ||
        (seed.imdb_id && candidate.imdb_id && seed.imdb_id !== candidate.imdb_id)) continue;
    const source = parse(row.payload);
    if (source?.id && source.feed === f.id) sources.push({ ...source, cam: sourceIsCam(source, parse(row.raw), row.category), connection: f.name });
  }
  return { ok: true, sources: preferNonCam(sources) };
}

async function providerPage(pool, feed, kind, category, term, page) {
  const args = [feed.id, kind, configHash(feed)];
  let where = 's.feed_id=? AND s.kind=? AND s.config=? AND s.available=1';
  if (category && category !== '*') {
    where +=
      ' AND EXISTS (SELECT 1 FROM vaultcast_stalker_folder_items f WHERE f.feed_id=s.feed_id AND f.kind=s.kind AND f.generation=s.generation AND f.item_id=s.item_id AND f.folder_id=?)';
    args.push(category);
  }
  if (term) {
    where += " AND c.title LIKE ? ESCAPE '!'";
    args.push(like(term));
  }
  const rows = await q(
    pool,
    'SELECT s.payload FROM vaultcast_stalker_offers s JOIN vaultcast_stalker_library c ON c.id=s.catalogue_id WHERE ' +
      where +
      ' ORDER BY c.title,s.item_id LIMIT 61 OFFSET ' +
      (page - 1) * 60,
    args,
  );
  return {
    items: rows.slice(0, 60).map((row) => parse(row.payload)),
    total: null,
    hasMore: rows.length > 60,
  };
}

async function direct(pool, root, feed, kind, opts) {
  const parent = take(opts.parent, 120);
  const page = bound(opts.page ?? Math.floor(bound(opts.offset, 0, 600000) / 60) + 1, 1, 10000);
  const categories = parent
    ? []
    : await q(
        pool,
        "SELECT f.folder_id AS id,f.title AS name FROM vaultcast_stalker_folders f JOIN vaultcast_stalker_jobs j ON j.feed_id=f.feed_id AND j.kind=f.kind AND j.generation=f.generation WHERE j.feed_id=? AND j.kind=? AND j.config=? AND f.folder_id<>'' AND f.status NOT IN ('skipped','failed') ORDER BY f.title",
        [feed.id, kind, configHash(feed)],
      );
  if (enabled(opts.categories_only))
    return {
      ok: true,
      items: [],
      total: null,
      hasMore: false,
      categories,
      selectedFeed: feed.id,
      shared: false,
    };
  let result;
  if (!parent)
    result = await providerPage(
      pool,
      feed,
      kind,
      take(opts.category, 120),
      take(String(opts.q ?? '').trim(), 160),
      page,
    );
  else result = { items: [], total: 0, hasMore: false };
  for (const item of result.items) {
    item.sources = [
      Object.fromEntries(
        ['id', 'feed', 'connection', 'kind', 'playable']
          .filter((key) => Object.hasOwn(item, key))
          .map((key) => [key, item[key]]),
      ),
    ];
  }
  return {
    ...result,
    ok: true,
    facets: { category: categories.map((row) => ({ value: row.id, name: row.name })) },
    categories,
    page,
    expandedEpisodes: false,
    catalogueLoading: result.catalogueLoading ?? false,
    connections: [
      { name: feed.name, scanned: result.items.length, total: result.total, done: true, error: '' },
    ],
    selectedFeed: feed.id,
    shared: false,
    indexing: false,
  };
}
async function detail(pool, root, feed, id, decode) {
  const { seriesMetadata } = libraryWriter(decode);
  function publicItem(stored, kind) {
    const row = stored.row,
      playable = kind === 'vod' && enabled(row.cmd) && !enabled(row.is_series) && !enabled(row.series);
    return {
      ...seriesMetadata(feed, row),
      ...stored.facets,
      id: (playable ? kind + ':' : '') + row.id,
      kind,
      playable,
      showId: kind === 'series' ? String(row.id) : null,
      feed: feed.id,
      connection: feed.name,
      category: stored.category,
    };
  }
  const entry = await itemEntry(pool, root, feed, id, async (stored, kind, episode, parent, generation) => {
    if (!episode) return publicItem(stored, kind);
    let show = await cached(root, 'stalker_show_v1_' + sha(phpJson([feed, parent, generation])));
    if (!show && parent) {
      const rows = await q(
        pool,
        "SELECT payload FROM vaultcast_stalker_titles WHERE fingerprint=? AND kind='series' AND item_id=? ORDER BY playable DESC,parent_id LIMIT 1",
        [generation, parent],
      );
      if (rows.length) show = publicItem(parse(rows[0].payload), 'series');
    }
    const row = stored.row,
      meta = seriesMetadata(feed, row, show ?? {});
    let season = [row.season_number, row.season].find(
      (v) => v != null && String(v).trim() !== '' && Number.isFinite(Number(v)),
    );
    season ??=
      /(?:season|сезон|^s)\s*(\d+)/iu.exec(meta.name)?.[1] ??
      /\bS(\d{1,2})E\d+\b/i.exec(episode)?.[1] ??
      /\b(?:season|saison|staffel)\s*(\d+)\b/iu.exec(row.name ?? '')?.[1];
    season = season == null ? null : Math.trunc(Number(season));
    const seasonName = season == null ? 'Season unknown' : season === 0 ? 'Specials' : 'Season ' + season;
    const episodeTitle = String(row.episode_titles?.[episode] ?? '').trim(),
      showName = show?.name ?? meta.name;
    return {
      ...meta,
      id,
      name: showName + ' · ' + seasonName + ' · ' + (episodeTitle || 'Episode ' + episode),
      showName,
      kind: 'vod',
      playable: true,
      season,
      seasonName,
      seasonId: String(row.id),
      episode,
      episodeTitle,
      showId: show?.showId ?? show?.id ?? '',
    };
  });
  if (!entry) return null;
  const item = entry.metadata ?? { id, name: 'Provider video', kind: 'vod', playable: true };
  // Playback metadata is a provider snapshot. Read the current shared title
  // separately so background TMDB enrichment is visible without another lookup.
  const match = /^(vod|series):([^:]+)$/.exec(id);
  if (match) {
    const rows = await q(pool,
      'SELECT c.title,c.year,c.tmdb_id,c.payload FROM vaultcast_stalker_offers o JOIN vaultcast_stalker_library c ON c.id=o.catalogue_id ' +
      'WHERE o.feed_id=? AND o.kind=? AND o.item_id=? AND o.config=? AND o.available=1 LIMIT 1',
      [feed.id, match[1], match[2], configHash(feed)]);
    if (rows.length) {
      const row = rows[0], saved = parse(row.payload);
      item.catalogueStored = true;
      item.tmdb_id = String(row.tmdb_id || '');
      if (row.year) item.year = row.year;
      if (saved.tmdbTitleResolved && /^[1-9]\d{0,11}$/.test(item.tmdb_id)) {
        const list = value => Array.isArray(value) ? value : String(value || '').split(',').map(s => s.trim()).filter(Boolean);
        item.cachedTmdb = { ok: true, found: true, id: item.tmdb_id, title: row.title, year: row.year,
          poster: saved.poster || '', overview: saved.description || '', genres: list(saved.genres),
          cast: list(saved.actors), director: list(saved.director),
          url: 'https://www.themoviedb.org/' + (match[1] === 'series' ? 'tv/' : 'movie/') + item.tmdb_id };
        item.name = row.title;
      }
    }
  }
  return item;
}

async function categoryExport(root, feed, kind) {
  const client = await provider(root, feed, AbortSignal.timeout(90000));
  const response = await client.call(kind, 'get_categories');
  groups(response);
  const art = [
    'logo',
    'icon',
    'image',
    'poster',
    'cover',
    'pic',
    'screenshot_uri',
    'movie_image',
    'thumbnail',
    'thumb',
    'image_url',
    'poster_url',
    'cover_url',
  ];
  const categories = [];
  for (const row of Object.values(response.data ?? response)) {
    const category = {};
    for (const key of ['id', 'title', 'name', 'description', ...art]) {
      if (row[key] == null || typeof row[key] === 'object') continue;
      let value = take(row[key], 1000);
      if (
        /(?:^|[/?&=])(?:token|auth|key|pass|password|session|mac|cookie|signature|access_token)[=/&]/i.test(
          value,
        )
      )
        value = '[redacted]';
      if (art.includes(key)) {
        try {
          const url = new URL(value.startsWith('//') ? 'https:' + value : value);
          value = url.host ? url.pathname + ' [host/query omitted]' : value.split('?')[0];
        } catch {
          value = value.split('?')[0];
        }
      }
      category[key] = value;
    }
    if (Object.keys(category).length) categories.push(category);
  }
  return { ok: true, kind, selectedFeed: feed.id, categories, count: categories.length };
}
module.exports = { localSources, indexed, direct, categoryExport, detail, trendingCatalogue, popularCatalogue, prepareCatalogue, vodVersions };
