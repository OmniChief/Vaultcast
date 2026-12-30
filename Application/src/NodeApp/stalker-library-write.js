'use strict';

const { englishPoster } = require('./stalker-artwork');
const { cleanTitle, isCam } = require('./stalker-title');
const { englishGenres } = require('./stalker-genres');
const { randomBytes } = require('crypto');
const { q, take, cache, doc, save, transaction } = require('./stalker-store');
const { sha, now, parse, enabled, documents } = require('./account-data');
const { configHash, portalEndpoint } = require('./stalker-provider');

module.exports = function libraryWriter(decode) {
  const endpoints = new WeakMap();
  const text = (value) =>
    value == null || typeof value === 'object' ? '' : decode(String(value).replace(/<[^>]*>/g, '')).trim();
  const displayTitle = (value) => cleanTitle(text(value));
  const title = (value) =>
    displayTitle(value)
      .toLowerCase()
      .replace(/\s*[\[(](?:(?:19|20)\d{2}|4k|uhd|fhd|hd|sd|1080p|720p|2160p)[\])]\s*/giu, ' ')
      .replace(/\s+(?:4k|uhd|fhd|1080p|720p|2160p)$/iu, '')
      .replace(/\s+(?:19|20)\d{2}$/u, '')
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
  function ids(row) {
    let imdb = text(row.imdb_id ?? row.imdb ?? ''),
      tmdb = text(row.tmdb_id ?? row.tmdb ?? '');
    if (/^\d{1,12}$/.test(imdb) && Number(imdb) > 0) imdb = 'tt' + imdb.padStart(7, '0');
    return [
      /^(?:https?:\/\/(?:www\.)?imdb\.com\/title\/)?(tt\d{5,12})\/?$/i.exec(imdb)?.[1].toLowerCase() ?? '',
      /^[1-9]\d{0,11}$/.test(tmdb) ? tmdb : '',
    ];
  }
  const unique = (values) => [...new Set(values)];
  // Keep provider credentials out of diagnostics and stop a batch when TMDB
  // rejects the key or is unavailable.
  async function tmdbFetch(url, options) {
    let response;
    try { response = await fetch(url, options); }
    catch (error) {
      if (options.signal?.aborted && error?.name !== 'TimeoutError') throw error;
      throw Object.assign(new Error('TMDB connection failed.'), { code: 'TMDB_NETWORK' });
    }
    const code = [401, 403].includes(response.status) ? 'TMDB_AUTH' :
      response.status === 429 ? 'TMDB_RATE_LIMIT' : response.status >= 500 ? 'TMDB_UNAVAILABLE' : '';
    if (code) throw Object.assign(new Error('TMDB request failed.'), { code });
    return response;
  }

  function names(value) {
    const values = Array.isArray(value)
      ? value
      : value && typeof value === 'object'
        ? Object.values(value)
        : text(value).split(/[,;|/]+/);
    return unique(
      values
        .map((value) => text(value && typeof value === 'object' ? (value.name ?? value.title ?? '') : value))
        .filter((value) => value && !Number.isFinite(Number(value)))
        .map((value) => take(value, 80)),
    );
  }
  const languageMap = {};
  for (const [name, codes] of Object.entries({
    English: 'en eng uk us english',
    French: 'fr fra fre french',
    German: 'de deu ger german',
    Spanish: 'es spa spanish',
    Italian: 'it ita italian',
    Portuguese: 'pt por portuguese',
    Dutch: 'nl nld dut dutch',
    Greek: 'el gr gre greek',
    Russian: 'ru rus russian',
    Arabic: 'ar ara arabic',
    Hindi: 'hi hin hindi',
    Turkish: 'tr tur turkish',
    Japanese: 'ja jp jpn japanese',
    Korean: 'ko kor korean',
    Chinese: 'zh chi zho chinese',
  }))
    for (const code of codes.split(' ')) languageMap[code] = name;
  function languages(value, knownOnly = false) {
    return unique(
      names(value).flatMap((name) => {
        let key = name
          .replace(/\s*\[[^\]]*\]\s*/g, '')
          .trim()
          .toLowerCase();
        key = /^([a-z]{2,3})[-_][a-z]{2}$/i.exec(key)?.[1] ?? key;
        return languageMap[key]
          ? [languageMap[key]]
          : !knownOnly && !['unknown', 'multi', 'multilingual', 'n/a', 'none', 'null'].includes(key)
            ? [name]
            : [];
      }),
    );
  }
  function seriesMetadata(feed, row, parent = {}) {
    const locations = [],
      seen = new Set(),
      sections = [row, row.info ?? {}, row.movie_info ?? {}];
    for (const section of sections)
      for (const field of [
        'screenshot_uri',
        'cover',
        'poster',
        'movie_image',
        'pic',
        'image',
        'icon',
        'logo',
        'cover_big',
        'cover_url',
        'poster_url',
        'image_url',
        'screenshot',
        'thumbnail',
        'thumb',
      ]) {
        const value = section[field];
        if (value == null || typeof value === 'object' || !String(value).trim() || locations.length >= 8)
          continue;
        try {
          if (!endpoints.has(feed)) endpoints.set(feed, portalEndpoint(feed.url));
          const url = new URL(String(value).trim(), endpoints.get(feed));
          if (
            !['http:', 'https:'].includes(url.protocol) ||
            url.username ||
            url.password ||
            url.href.length > 2048 ||
            /[\r\n]/.test(String(value)) ||
            seen.has(url.href) ||
            /^https?:\/\/image\.tmdb\.org\/t\/p\/[^/?#]+\/?(?:[?#].*)?$/i.test(url.href)
          )
            continue;
          seen.add(url.href);
          locations.push({ field, url: url.href });
        } catch (error) {}
      }
    let description = '';
    for (const section of sections) {
      for (const field of ['description', 'descr', 'plot', 'summary', 'overview']) {
        const value = text(section[field]);
        if (value && !/^(?:n\/?a|none|null|unknown|no description)$/i.test(value)) {
          description = value;
          break;
        }
      }
      if (description) break;
    }
    const original = String(row.name ?? row.o_name ?? row.id ?? 'Provider show');
    const display = original
      .replace(/(?<=[\p{L}\p{N}])\.(?=[\p{L}\p{N}])/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim();
    let year = '';
    for (const field of ['year', 'movie_year', 'release_date', 'premiered']) {
      year = /^((?:19|20)\d{2})(?:$|[-/])/.exec(String(row[field] ?? ''))?.[1] ?? '';
      if (year) break;
    }
    if (!year) year = /(?:^|[\s.(])((?:19|20)\d{2})(?:[\s.)]|$)/.exec(original)?.[1] ?? '';
    return {
      name: display || original,
      poster: locations[0]?.url || parent.poster || '',
      posterCandidates: locations,
      description: take(description || parent.description || '', 5000),
      year: year || parent.year || '',
    };
  }
  function descriptive(row) {
    const fields = [
      'o_name',
      'genres_str',
      'genre',
      'genres',
      'director',
      'actors',
      'cast',
      'country',
      'language',
      'original_language',
      'rating_imdb',
      'rating_mpaa',
      'rating_kinopoisk',
      'age',
      'added',
      'imdb_id',
      'tmdb_id',
      'kinopoisk_id',
      'movie_year',
      'release_date',
      'premiered',
      'duration',
      'category_id',
      'category',
      'genre_id',
      'genre_id_1',
      'genre_id_2',
      'genre_id_3',
      'genre_id_4',
      'cat_genre_id_1',
      'cat_genre_id_2',
      'cat_genre_id_3',
      'cat_genre_id_4',
      'rating',
      'time',
      'hd',
      'high_quality',
      'low_quality',
      'season',
      'season_number',
      'series_number',
      'episodes_count',
      'seasons_count',
      'year_end',
      'audio_languages',
      'subtitle_languages',
    ];
    const out = {};
    for (const section of [row, row.info ?? {}, row.movie_info ?? {}, row.video_info ?? {}])
      for (const field of fields) {
        if (Object.hasOwn(out, field) || !Object.hasOwn(section, field)) continue;
        let value = section[field];
        if (value == null) continue;
        if (
          typeof value === 'object' &&
          ['actors', 'cast', 'director', 'genres', 'audio_languages', 'subtitle_languages'].includes(field)
        ) {
          value = unique(
            Object.values(value)
              .slice(0, 20)
              .map((entry) =>
                take(text(entry && typeof entry === 'object' ? (entry.name ?? '') : entry), 120),
              )
              .filter(Boolean),
          ).join(', ');
        }
        if (typeof value === 'object') continue;
        value = text(value);
        if (
          !value ||
          /^(?:n\/?a|none|null|unknown|undefined|not available)$/i.test(value) ||
          /(?:https?:\/\/|[a-z0-9+.-]+:\/\/|(?:token|auth|password|cookie|session|mac)[=:])/i.test(value)
        )
          continue;
        if (/^(?:genre_id(?:_[1-4])?|cat_genre_id_[1-4])$/.test(field) && value === '0') continue;
        out[field] = take(
          value.replace(/[\x00-\x1f\x7f]/g, ' '),
          ['actors', 'cast', 'director'].includes(field) ? 3000 : 300,
        );
      }
    return out;
  }
  function metadata(feed, input, kind, category) {
    let row = input;
    for (const section of ['info', 'movie_info', 'video_info'])
      if (row[section] && typeof row[section] === 'object') row = { ...row[section], ...row };
    const m = { ...seriesMetadata(feed, row), ...descriptive(row) };
    [m.imdb_id, m.tmdb_id] = ids(row);
    if (!m.year) m.year = /[\[(]((?:19|20)\d{2})[\])]/.exec(m.name)?.[1] ?? '';
    m.year = /^(19|20)\d{2}$/.test(String(m.year)) ? Number(m.year) : null;
    m.languages = languages(row.audio_languages ?? row.audio_language ?? row.language ?? '');
    m.languageEvidence = m.languages.length ? 'provider audio metadata' : 'unknown';
    const audience = category
      .replace(/\b(?:with\s+)?(?:english|en|eng)\s+(?:subtitles?|subs?)\b/gi, '')
      .replace(/^\s*(?:4k|uhd|fhd|hd|sd)\s*[-|:]?\s*/i, '');
    m.audienceLanguages = unique(
      [
        ...audience.matchAll(
          /(?:^|[|:\[(])\s*([A-Za-z]{2,3})\s*(?=[-|:\])]|$)|\b(English|French|German|Spanish|Italian|Portuguese|Dutch|Greek|Russian|Arabic|Hindi|Turkish|Japanese|Korean|Chinese)\b/gi,
        ),
      ].flatMap((match) => languages(match[1] || match[2], true)),
    );
    m.subtitleLanguages = languages(row.subtitle_languages ?? '');
    m.genres = englishGenres(names(row.genres ?? row.genres_str ?? row.genre_name ?? row.genre ?? ''));
    if (!m.genres.length)
      for (const genre of [
        'Action',
        'Adventure',
        'Animation',
        'Comedy',
        'Crime',
        'Documentary',
        'Drama',
        'Family',
        'Fantasy',
        'History',
        'Horror',
        'Music',
        'Mystery',
        'Romance',
        'Science Fiction',
        'Thriller',
        'War',
        'Western',
        'Sport',
      ])
        if (new RegExp('\\b' + genre + '\\b', 'i').test(category)) m.genres.push(genre);
    m.quality = text(row.quality ?? row.resolution ?? '');
    m.quality =
      /\b(2160p|4k|uhd|1080p|fhd|720p|hd|sd)\b/i
        .exec(m.quality + ' ' + m.name + ' ' + category)?.[1]
        .toUpperCase() ?? m.quality;
    m.providerTitle = text(row.name ?? row.o_name ?? m.name);
    m.cam = [row.name, row.o_name, row.quality, category].some(isCam);
    m.name = displayTitle(m.name);
    m.category = category;
    m.kind = kind;
    // Xtream VOD entries arrive as API records, so they have no Stalker `cmd`.
    // Keep both provider types in the same indexed shape while preserving the
    // provider tag needed by the shared catalogue's playback path.
    m.provider = feed.provider === 'xtream' ? 'xtream' : 'stalker';
    m.categoryId = String(row.category_id ?? '');
    m.playable = kind === 'vod' && (feed.provider === 'xtream' || enabled(row.cmd)) &&
      !enabled(row.is_series) && !enabled(row.series);
    m.id = m.playable ? kind + ':' + row.id : String(row.id);
    m.feed = feed.id;
    m.connection = feed.name;
    return m;
  }
  const compatible = (a, b) => ['imdb_id', 'tmdb_id'].every((key) => !a[key] || !b[key] || a[key] === b[key]);
  // Keep provider playback and matching evidence. Descriptive metadata is
  // populated from TMDB after import, when a verified ID is available.
  function compactMetadata(m) {
    const fields = ['name','o_name','providerTitle','year','imdb_id','tmdb_id','quality','cam','provider','categoryId',
      'languages','languageEvidence','audienceLanguages','subtitleLanguages','genres','poster',
      'category','kind','playable','id','feed','connection'];
    return { ...Object.fromEntries(fields.filter(field => m[field] !== undefined).map(field => [field, m[field]])),
      catalogueCompact: 1 };
  }
  async function identity(pool, m, kind, previous) {
    let candidates = new Map();
    for (const field of ['imdb_id', 'tmdb_id']) {
      if (!m[field]) continue;
      for (const row of await q(
        pool,
        'SELECT * FROM vaultcast_stalker_library WHERE kind=? AND ' + field + '=? LIMIT 101',
        [kind, m[field]],
      ))
        if (compatible(m, row)) candidates.set(row.id, row);
      if (candidates.size) break;
    }
    const normal = title(m.o_name ?? m.name),
      key = sha(normal),
      displayKey = sha(title(m.name));
    if (!candidates.size && m.year && normal)
      for (const row of await q(
        pool,
        'SELECT c.* FROM vaultcast_stalker_aliases a FORCE INDEX (alias_match) STRAIGHT_JOIN vaultcast_stalker_library c ON c.id=a.catalogue_id WHERE c.kind=? AND a.title_key IN (?,?) AND a.year=? LIMIT 101',
        [kind, key, displayKey, m.year],
      ))
        if (compatible(m, row)) candidates.set(row.id, row);
    // Providers often omit the year. Merge an exact title only when the
    // catalogue has one yearless match; ambiguous remakes stay separate.
    if (!candidates.size && !m.year && normal) {
      const rows = await q(pool,
        'SELECT * FROM vaultcast_stalker_library WHERE kind=? AND title_key=? AND year IS NULL LIMIT 2',
        [kind, key]);
      if (rows.length === 1 && compatible(m, rows[0])) candidates.set(rows[0].id, rows[0]);
    }
    if (candidates.size > 100) candidates = new Map();
    if (previous) {
      const row = (
        await q(pool, 'SELECT * FROM vaultcast_stalker_library WHERE id=?', [previous.catalogue_id])
      )[0];
      if (row) candidates.set(row.id, row);
    }
    candidates = new Map([...candidates].filter(([, row]) => compatible(m, row)));
    const evidence = { ...m };
    let consistent = true;
    for (const row of candidates.values()) {
      if (!compatible(evidence, row)) {
        consistent = false;
        break;
      }
      for (const field of ['imdb_id', 'tmdb_id']) if (!evidence[field]) evidence[field] = row[field];
    }
    if (candidates.size && consistent) {
      const id =
        previous && candidates.has(previous.catalogue_id)
          ? previous.catalogue_id
          : [...candidates.keys()].sort()[0];
      for (const other of candidates.keys())
        if (other !== id) {
          await q(pool, 'UPDATE vaultcast_stalker_offers SET catalogue_id=? WHERE catalogue_id=?', [
            id,
            other,
          ]);
          await q(
            pool,
            'INSERT IGNORE INTO vaultcast_stalker_aliases(catalogue_id,title_key,year) SELECT ?,title_key,year FROM vaultcast_stalker_aliases WHERE catalogue_id=?',
            [id, other],
          );
          for (const table of ['vaultcast_stalker_facets', 'vaultcast_stalker_aliases'])
            await q(pool, 'DELETE FROM ' + table + ' WHERE catalogue_id=?', [other]);
          await q(pool, 'DELETE FROM vaultcast_stalker_library WHERE id=?', [other]);
        }
      await q(
        pool,
        "UPDATE vaultcast_stalker_library SET imdb_id=IF(imdb_id='',?,imdb_id),tmdb_id=IF(tmdb_id='',?,tmdb_id) WHERE id=?",
        [evidence.imdb_id, evidence.tmdb_id, id],
      );
      return id;
    }
    if (previous) return previous.catalogue_id;
    const id = randomBytes(16).toString('hex');
    await q(
      pool,
      'INSERT INTO vaultcast_stalker_library(id,kind,title,title_key,year,imdb_id,tmdb_id,payload,unavailable_since) VALUES(?,?,?,?,?,?,?,?,?)',
      [id, kind, take(m.name, 500), key, m.year, m.imdb_id, m.tmdb_id, JSON.stringify(m), now()],
    );
    return id;
  }
  async function aggregate(pool, id) {
    const rows = await q(
      pool,
      'SELECT available,payload FROM vaultcast_stalker_offers FORCE INDEX (offer_title) WHERE catalogue_id=? ORDER BY available DESC,last_seen DESC,feed_id,item_id',
      [id],
    );
    let available = false,
      m = null;
    const sets = { languages: [], audienceLanguages: [], subtitleLanguages: [], genres: [] };
    for (const row of rows) {
      const item = parse(row.payload);
      m ??= { ...item };
      for (const field of [
        'description',
        'poster',
        'director',
        'actors',
        'year',
        'imdb_id',
        'tmdb_id',
        'rating_imdb',
      ])
        if (!enabled(m[field]) && enabled(item[field])) m[field] = item[field];
      if (Number(row.available)) {
        available = true;
        for (const field of Object.keys(sets)) sets[field].push(...(item[field] ?? []));
      }
    }
    const previousRows = await q(pool, 'SELECT payload FROM vaultcast_stalker_library WHERE id=?', [id]),
      previous = previousRows.length ? parse(previousRows[0].payload) : {};
    if (m)
      for (const field of ['description', 'poster', 'director', 'actors', 'year', 'rating_imdb'])
        if (!enabled(m[field]) && enabled(previous[field])) m[field] = previous[field];
    if (!available && m) sets.genres = m.genres ?? [];
    if (m) {
      for (const field of Object.keys(sets)) m[field] = field === 'genres' ? englishGenres(sets[field]) : unique(sets[field]);
      m.cam = !!m.cam || !!previous.cam;
      // Preserve IDs and lookup progress obtained independently of the provider.
      if (!m.tmdb_id && previous.tmdb_id) m.tmdb_id = previous.tmdb_id;
      if (previous.tmdbDetailsChecked && previous.tmdb_id && String(previous.tmdb_id) === String(m.tmdb_id)) {
        m.tmdbDetailsChecked = 1;
        for (const field of ['description','genres','actors','director'])
          if (previous[field]?.length) m[field] = previous[field];
        if (previous.genres?.length) sets.genres = previous.genres;
      }
      if (previous.tmdbArtworkChecked && previous.tmdb_id && String(previous.tmdb_id) === String(m.tmdb_id)) {
        m.tmdbArtworkChecked = 1;
        if (previous.poster) m.poster = previous.poster;
        if (previous.providerPoster) m.providerPoster = previous.providerPoster;
      }
      if (previous.tmdbDateChecked) { m.tmdbDateChecked = 1; m.release_date = previous.release_date || null; }
      if (previous.tmdbSearchRetryAfter) m.tmdbSearchRetryAfter = previous.tmdbSearchRetryAfter;
      if (previous.tmdbTitleRetryAfter) m.tmdbTitleRetryAfter = previous.tmdbTitleRetryAfter;
      // Provider refreshes must retain a title already resolved by TMDB.
      if (previous.tmdbTitleResolved && previous.tmdb_id && String(previous.tmdb_id) === String(m.tmdb_id)) {
        m.name = previous.name;
        m.tmdbTitleResolved = 1;
      }
      await q(
        pool,
        'UPDATE vaultcast_stalker_library SET title=?,year=COALESCE(?,year),payload=?,available=?,unavailable_since=IF(?=1,NULL,COALESCE(unavailable_since,?)) WHERE id=?',
        [
          take(m.name, 500),
          m.year ?? null,
          JSON.stringify(m),
          available ? 1 : 0,
          available ? 1 : 0,
          now(),
          id,
        ],
      );
    } else
      await q(
        pool,
        'UPDATE vaultcast_stalker_library SET available=0,unavailable_since=COALESCE(unavailable_since,?) WHERE id=?',
        [now(), id],
      );
    const desired = new Map();
    for (const [field, values] of Object.entries(sets))
      for (const value of unique(values)) desired.set(field + '\0' + value, [field, value]);
    const existing = await q(pool, 'SELECT facet,value FROM vaultcast_stalker_facets WHERE catalogue_id=?', [
      id,
    ]);
    if (
      existing.length === desired.size &&
      existing.every((row) => desired.has(row.facet + '\0' + row.value))
    )
      return;
    await q(pool, 'DELETE FROM vaultcast_stalker_facets WHERE catalogue_id=?', [id]);
    const entries = [...desired.values()];
    for (let offset = 0; offset < entries.length; offset += 40) {
      const batch = entries.slice(offset, offset + 40);
      await q(
        pool,
        'INSERT IGNORE INTO vaultcast_stalker_facets(catalogue_id,facet,value) VALUES ' +
          batch.map(() => '(?,?,?)').join(','),
        batch.flatMap(([field, value]) => [id, field, value]),
      );
    }
  }
  async function resolveTitles(pool, kind, entries, signal) {
    const settings = await doc(pool, 'settings');
    const key = String(settings.posters?.tmdb_api_key || '').trim();
    if (!key) return new Map();
    const bearer = key.length > 60 && key.split('.').length === 3;
    const pending = new Map();
    const ids = [...new Set(entries.map(entry => entry.tmdb_id).filter(Boolean))];
    const fresh = [];
    const cacheKey = id => 'stalker-tmdb-title-v4:' + kind + ':' + id;
    // Read cached metadata in one query per batch, shared across feeds.
    const saved = ids.length ? await documents(pool, ids.map(cacheKey)) : {};
    for (const id of ids) {
      const value = saved[cacheKey(id)];
      if (value?.title && value.expires > now()) pending.set(id, value);
      else fresh.push(id);
    }
    async function resolve(id) {
      const url = new URL('https://api.themoviedb.org/3/' + (kind === 'series' ? 'tv' : 'movie') + '/' + id);
      url.searchParams.set('language', 'en-GB');
      url.searchParams.set('append_to_response', 'images,credits');
      url.searchParams.set('include_image_language', 'en,null');
      if (!bearer) url.searchParams.set('api_key', key);
      const timeout = AbortSignal.timeout(6000);
      const response = await tmdbFetch(url, { headers: bearer ? { Authorization: 'Bearer ' + key } : {},
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      if (!response.ok) return null;
      const data = await response.json();
      const title = take(data.title || data.name, 500);
      if (!title) return null;
      const date = kind === 'series' ? data.first_air_date : data.release_date;
      const releaseDate = /^\d{4}-\d{2}-\d{2}$/.test(String(date || '')) && !String(date).startsWith('0000') ? date : null;
      return { title, releaseDate, poster: englishPoster(data), original: data.original_title || data.original_name || '',
        description: take(data.overview || '', 5000), genres: englishGenres(names(data.genres || [])),
        actors: take((data.credits?.cast || []).slice(0, 15).map(person => text(person.name)).filter(Boolean).join(', '), 3000),
        director: take((data.credits?.crew || []).filter(person => person.job === 'Director').map(person => text(person.name)).filter(Boolean).join(', '), 3000),
        expires: now() + 2592000 };
    }
    for (let i = 0; i < fresh.length; i += 4) {
      signal?.throwIfAborted();
      const results = await Promise.all(fresh.slice(i, i + 4).map(async id => {
        try { return [id, await resolve(id)]; } catch (error) { if (error.code?.startsWith('TMDB_')) throw error; return [id, null]; }
      }));
      signal?.throwIfAborted();
      const writes = results.filter(([, value]) => value);
      if (writes.length) {
        await q(pool, 'INSERT INTO vaultcast_documents(name,payload) VALUES ' +
          writes.map(() => '(?,?)').join(',') +
          ' ON DUPLICATE KEY UPDATE payload=VALUES(payload),revision=revision+1',
          writes.flatMap(([id, value]) => [cacheKey(id), JSON.stringify(value)]));
      }
      for (const [id, value] of results) pending.set(id, value);
    }
    for (const entry of entries) {
      const match = pending.get(entry.tmdb_id);
      if (match) {
        entry.name = match.title;
        if (match.original) entry.o_name = match.original;
      }
    }
    return pending;
  }
  // Repair older provider-prefixed titles in bounded batches. Keep matching IDs
  // intact and queue TMDB resolution for affected titles with a known ID.
  async function cleanTitleBatch(pool, checkpoint, filter = '') {
    const cursor = await doc(pool, checkpoint, { id: '', complete: false });
    if (cursor.complete) return 0;
    const rows = await q(pool,
      "SELECT id,title FROM vaultcast_stalker_library WHERE id>? AND kind IN ('vod','series') " + filter + ' ORDER BY id LIMIT 500',
      [cursor.id || '']);
    for (const row of rows) {
      if (cleanTitle(row.title) === row.title) continue;
      await transaction(pool, async connection => {
        const current = (await q(connection,
          'SELECT title,payload,tmdb_id,year FROM vaultcast_stalker_library WHERE id=? FOR UPDATE', [row.id]))[0];
        if (!current) return;
        const name = cleanTitle(current.title);
        if (name === current.title) return;
        const entry = parse(current.payload);
        entry.cam = !!entry.cam || isCam(current.title) || isCam(entry.providerTitle);
        if (!entry.providerTitle) entry.providerTitle = current.title;
        entry.name = name;
        delete entry.tmdbSearchRetryAfter;
        if (current.tmdb_id) {
          delete entry.tmdbTitleResolved;
          delete entry.tmdbTitleRetryAfter;
        }
        await q(connection, 'UPDATE vaultcast_stalker_library SET title=?,payload=? WHERE id=?',
          [take(name, 500), JSON.stringify(entry), row.id]);
        if (current.year) await q(connection,
          'INSERT IGNORE INTO vaultcast_stalker_aliases(catalogue_id,title_key,year) VALUES(?,?,?)',
          [row.id, sha(title(name)), current.year]);
      });
    }
    await save(pool, checkpoint, { id: rows.length < 500 ? '' : rows.at(-1).id, complete: rows.length < 500 });
    return rows.length;
  }
  async function cleanExistingTitles(pool) {
    const repaired = await cleanTitleBatch(pool, 'stalker-clean-titles-disney-v2',
      "AND (title LIKE '%D+%' OR title LIKE '%Disney+%')");
    return repaired + await cleanTitleBatch(pool, 'stalker-clean-titles-v1');
  }
  // Search only titles without an ID. Require an exact normalized name and,
  // when known, the release year. Ambiguous results retain the provider title.
  async function matchMissingTmdb(pool, signal) {
    let recordFailure = null;
    const settings = await doc(pool, 'settings');
    const key = String(settings.posters?.tmdb_api_key || '').trim();
    if (!key) return 0;
    const rows = await q(pool,
      "SELECT id,kind,title,year FROM vaultcast_stalker_library WHERE tmdb_id='' AND kind IN ('vod','series') AND COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(payload,'$.tmdbSearchRetryAfter')) AS UNSIGNED),0)<=? ORDER BY id LIMIT 20",
      [now()]);
    const bearer = key.length > 60 && key.split('.').length === 3;
    async function search(row) {
      const name = cleanTitle(row.title).replace(/\s*\((?:19|20)\d{2}\)\s*$/, '').trim();
      const normalized = title(name);
      if (normalized.length < 5) return null;
      const url = new URL('https://api.themoviedb.org/3/search/' + (row.kind === 'series' ? 'tv' : 'movie'));
      url.searchParams.set('query', name);
      url.searchParams.set('language', 'en-GB');
      url.searchParams.set('include_adult', 'false');
      if (row.year) url.searchParams.set(row.kind === 'series' ? 'first_air_date_year' : 'year', String(row.year));
      if (!bearer) url.searchParams.set('api_key', key);
      const candidates = new Map();
      for (let page = 1; page <= 2; page++) {
        url.searchParams.set('page', String(page));
        const timeout = AbortSignal.timeout(8000);
        const response = await tmdbFetch(url, { headers: bearer ? { Authorization: 'Bearer ' + key } : {},
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
        if (!response.ok) throw new Error('TMDB search unavailable');
        const data = await response.json();
        if (data.total_pages > 2) return null;
        for (const result of data.results || []) {
          const year = String(result.release_date || result.first_air_date || '').slice(0, 4);
          if (row.year && year !== String(row.year)) continue;
          if (![result.title, result.name, result.original_title, result.original_name].some(v => v && title(v) === normalized)) continue;
          if (Number.isSafeInteger(result.id) && result.id > 0) candidates.set(result.id, result);
        }
        if (page >= (data.total_pages || 1)) break;
      }
      return candidates.size === 1 ? String(candidates.keys().next().value) : null;
    }
    for (const row of rows) {
      signal?.throwIfAborted();
      let id = null, outcome = 'no_match', retry = now() + 7 * 86400;
      try { id = await search(row); }
      catch (error) { if (error.code?.startsWith('TMDB_')) throw error; outcome = 'request_error'; retry = now() + 3600; }
      signal?.throwIfAborted();
      try {
        await transaction(pool, async connection => {
          const current = (await q(connection,
            'SELECT tmdb_id,title,payload FROM vaultcast_stalker_library WHERE id=? FOR UPDATE', [row.id]))[0];
          if (!current || current.tmdb_id || current.title !== row.title) return;
          const entry = parse(current.payload);
          if (id) {
            entry.tmdb_id = id;
            delete entry.tmdbTitleResolved;
            delete entry.tmdbTitleRetryAfter;
            delete entry.tmdbSearchRetryAfter;
            delete entry.tmdbMatchOutcome;
            await q(connection, 'UPDATE vaultcast_stalker_library SET tmdb_id=?,payload=? WHERE id=?',
              [id, JSON.stringify(entry), row.id]);
            // A different provider may already have resolved this TMDB title.
            // Keep the current catalogue ID and attach all matching offers to it.
            const catalogueId = await identity(connection, entry, row.kind, { catalogue_id: row.id });
          await aggregate(connection, catalogueId);
        } else {
          entry.tmdbSearchRetryAfter = retry;
          entry.tmdbMatchOutcome = outcome;
          await q(connection, 'UPDATE vaultcast_stalker_library SET payload=? WHERE id=?',
            [JSON.stringify(entry), row.id]);
        }
      });
      } catch (error) {
        // A single conflicting record must not block every later title.
        signal?.throwIfAborted();
        recordFailure = error;
        await q(pool, "UPDATE vaultcast_stalker_library SET payload=JSON_SET(payload,'$.tmdbSearchRetryAfter',?,'$.tmdbMatchOutcome','request_error') WHERE id=?",
          [now() + 900, row.id]);
      }
    }
    if (recordFailure) {
      const code = typeof recordFailure.code === 'string' && /^[A-Z][A-Z0-9_]{1,60}$/.test(recordFailure.code)
        ? recordFailure.code : 'CATALOGUE_RECORD';
      throw Object.assign(new Error('Some catalogue records were deferred for retry.'), { code });
    }
    return rows.length;
  }
  // Resolve titles outside the catalogue import transaction so provider
  // requests cannot hold database locks while an administrator controls jobs.
  async function refreshTitles(pool, signal, onEnriched) {
    let recordFailure = null;
    const settings = await doc(pool, 'settings');
    if (!String(settings.posters?.tmdb_api_key || '').trim()) return 0;
    const rows = await q(pool,
      "SELECT id,kind,tmdb_id,payload FROM vaultcast_stalker_library WHERE tmdb_id<>'' AND kind IN ('vod','series') AND (COALESCE(JSON_UNQUOTE(JSON_EXTRACT(payload,'$.tmdbTitleResolved')),'')<>'1' OR COALESCE(JSON_UNQUOTE(JSON_EXTRACT(payload,'$.tmdbDateChecked')),'')<>'1' OR COALESCE(JSON_UNQUOTE(JSON_EXTRACT(payload,'$.tmdbArtworkChecked')),'')<>'1' OR (JSON_UNQUOTE(JSON_EXTRACT(payload,'$.catalogueCompact'))='1' AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(payload,'$.tmdbDetailsChecked')),'')<>'1')) AND COALESCE(CAST(JSON_UNQUOTE(JSON_EXTRACT(payload,'$.tmdbTitleRetryAfter')) AS UNSIGNED),0)<=? ORDER BY id LIMIT 40",
      [now()]);
    for (const kind of ['vod','series']) {
      const batch = rows.filter(row => row.kind === kind).map(row => ({...row, entry: {...parse(row.payload), tmdb_id: String(row.tmdb_id)}}));
      if (!batch.length) continue;
      signal?.throwIfAborted();
      const matches = await resolveTitles(pool, kind, batch.map(row => row.entry), signal);
      for (const row of batch) {
        signal?.throwIfAborted();
        const match = matches.get(String(row.tmdb_id));
        try {
          const enriched = await transaction(pool, async connection => {
            const current = (await q(connection, 'SELECT title,payload,tmdb_id,year FROM vaultcast_stalker_library WHERE id=? FOR UPDATE', [row.id]))[0];
            if (!current || String(current.tmdb_id) !== String(row.tmdb_id)) return;
            const entry = parse(current.payload);
            if (entry.tmdbTitleResolved && entry.tmdbDateChecked && entry.tmdbArtworkChecked &&
                (!entry.catalogueCompact || entry.tmdbDetailsChecked)) return;
            if (!match?.title) {
              // Failed IDs should not block the rest of the catalogue.
              entry.tmdbTitleRetryAfter = now() + 900;
              await q(connection, 'UPDATE vaultcast_stalker_library SET payload=? WHERE id=?', [JSON.stringify(entry), row.id]);
              return;
            }
            // Inspect the full provider title before replacing its display name.
            entry.cam = !!entry.cam || [entry.providerTitle, entry.providerTitle ? '' : current.title,
              entry.quality, entry.category].some(isCam);
            if (!entry.providerTitle) entry.providerTitle = current.title;
            entry.name = match.title;
            entry.tmdbTitleResolved = 1;
            entry.tmdbDateChecked = 1;
            entry.tmdbArtworkChecked = 1;
            if (entry.catalogueCompact) {
              entry.tmdbDetailsChecked = 1;
              for (const field of ['description','genres','actors','director'])
                if (match[field]?.length) entry[field] = match[field];
            }
            if (match.poster) {
              if (entry.poster && entry.poster !== match.poster && !entry.providerPoster) entry.providerPoster = entry.poster;
              entry.poster = match.poster;
            }
            entry.release_date = match.releaseDate || null;
            delete entry.tmdbTitleRetryAfter;
            delete entry.tmdbMatchOutcome;
            if (match.original) entry.o_name = match.original;
            await q(connection, 'UPDATE vaultcast_stalker_library SET title=?,release_date=COALESCE(?,release_date),payload=? WHERE id=?',
              [take(entry.name, 500), match.releaseDate || null, JSON.stringify(entry), row.id]);
            if (entry.catalogueCompact && match.genres?.length) {
              await q(connection, "DELETE FROM vaultcast_stalker_facets WHERE catalogue_id=? AND facet='genres'", [row.id]);
              await q(connection, 'INSERT IGNORE INTO vaultcast_stalker_facets(catalogue_id,facet,value) VALUES ' +
                match.genres.map(() => '(?,?,?)').join(','), match.genres.flatMap(value => [row.id, 'genres', value]));
            }
            if (current.year) await q(connection,
              'INSERT IGNORE INTO vaultcast_stalker_aliases(catalogue_id,title_key,year) VALUES(?,?,?)',
              [row.id, sha(title(entry.name)), current.year]);
            return true;
          });
          if (enriched) onEnriched?.(kind);
        } catch (error) {
          signal?.throwIfAborted();
          // A schema error affects every title. Do not defer individual records.
          if (error.code === 'ER_BAD_FIELD_ERROR' || error.code === 'ER_NO_SUCH_TABLE') throw error;
          recordFailure = error;
          await q(pool, "UPDATE vaultcast_stalker_library SET payload=JSON_SET(payload,'$.tmdbTitleRetryAfter',?) WHERE id=?",
            [now() + 900, row.id]);
        }
      }
    }
    if (recordFailure) {
      const code = typeof recordFailure.code === 'string' && /^[A-Z][A-Z0-9_]{1,60}$/.test(recordFailure.code)
        ? recordFailure.code : 'CATALOGUE_RECORD';
      throw Object.assign(new Error('Some catalogue records were deferred for retry.'), { code });
    }
    return rows.length;
  }
  // Insert genuinely new, unambiguous titles in sets. Existing identities and
  // collisions go through identity() and aggregate() as before.
  async function publishNew(pool, feed, kind, generation, records, previous, config, seen) {
    if (records.every(({ row }) => previous.has(String(row.id)))) return new Set();
    const owners = new Map(), blocked = new Set();
    const candidates = [];
    for (const record of records) {
      const { row, m } = record;
      const aliases = m.year ? unique([sha(title(m.o_name ?? m.name)), sha(title(m.name))]) : [];
      const tokens = [m.imdb_id && 'i:' + m.imdb_id, m.tmdb_id && 't:' + m.tmdb_id,
        ...aliases.map(key => 'a:' + key + ':' + m.year)].filter(Boolean);
      record.aliases = aliases;
      record.tokens = tokens;
      for (const token of tokens) {
        if (owners.has(token)) { blocked.add(record); blocked.add(owners.get(token)); }
        else owners.set(token, record);
      }
      if (previous.has(String(row.id))) blocked.add(record);
      candidates.push(record);
    }
    const lookup = (prefix) => [...owners.keys()].filter(token => token.startsWith(prefix)).map(token => token.slice(2));
    for (const [prefix, field] of [['i:', 'imdb_id'], ['t:', 'tmdb_id']]) {
      const values = lookup(prefix);
      if (!values.length) continue;
      const matches = await q(pool, 'SELECT ' + field + ' FROM vaultcast_stalker_library WHERE kind=? AND ' + field +
        ' IN (' + values.map(() => '?').join(',') + ')', [kind, ...values]);
      for (const match of matches) blocked.add(owners.get(prefix + match[field]));
    }
    const aliasKeys = unique(candidates.flatMap(record => record.aliases));
    if (aliasKeys.length) {
      const matches = await q(pool, 'SELECT a.title_key,a.year FROM vaultcast_stalker_aliases a FORCE INDEX (alias_match) STRAIGHT_JOIN vaultcast_stalker_library c ON c.id=a.catalogue_id ' +
        'WHERE c.kind=? AND a.title_key IN (' + aliasKeys.map(() => '?').join(',') + ')', [kind, ...aliasKeys]);
      for (const match of matches) blocked.add(owners.get('a:' + match.title_key + ':' + match.year));
    }
    const fresh = candidates.filter(record => !blocked.has(record));
    if (!fresh.length) return new Set();
    const titles = [], aliases = [], offers = [], facets = [], inserted = new Set();
    for (const record of fresh) {
      const { row, m } = record, id = randomBytes(16).toString('hex');
      const payload = JSON.stringify(m);
      const playback = JSON.stringify({ cmd: row.cmd == null || typeof row.cmd === 'object' ? '' : String(row.cmd),
        series: String(row.series_number ?? ''), metadata: m });
      titles.push([id, kind, take(m.name, 500), sha(title(m.o_name ?? m.name)), m.year, m.imdb_id, m.tmdb_id, payload]);
      offers.push([feed.id, kind, String(row.id), id, config, generation, seen, payload, playback]);
      for (const key of record.aliases) aliases.push([id, key, m.year]);
      for (const field of ['languages','audienceLanguages','subtitleLanguages','genres'])
        for (const value of unique(field === 'genres' ? englishGenres(m[field] ?? []) : (m[field] ?? [])))
          facets.push([id, field, value]);
      inserted.add(String(row.id));
    }
    const insert = async (sql, values, width) => {
      for (let i = 0; i < values.length; i += 100) {
        const batch = values.slice(i, i + 100);
        await q(pool, sql + batch.map(() => '(' + Array(width).fill('?').join(',') + ')').join(','), batch.flat());
      }
    };
    await insert('INSERT INTO vaultcast_stalker_library(id,kind,title,title_key,year,imdb_id,tmdb_id,payload,available) VALUES ',
      titles.map(row => [...row, 1]), 9);
    await insert('INSERT INTO vaultcast_stalker_offers(feed_id,kind,item_id,catalogue_id,config,generation,last_seen,payload,playback) VALUES ', offers, 9);
    await insert('INSERT INTO vaultcast_stalker_aliases(catalogue_id,title_key,year) VALUES ', aliases, 3);
    await insert('INSERT INTO vaultcast_stalker_facets(catalogue_id,facet,value) VALUES ', facets, 3);
    return inserted;
  }
  async function publish(pool, feed, kind, generation, rows) {
    if (!rows.length) return;
    const changed = new Set(), unchanged = [];
    const originals = await q(
      pool,
      'SELECT s.item_id,s.catalogue_id,s.available,s.payload,s.playback,c.imdb_id,c.tmdb_id,c.title_key,c.year ' +
        'FROM vaultcast_stalker_offers s JOIN vaultcast_stalker_library c ON c.id=s.catalogue_id ' +
        'WHERE s.feed_id=? AND s.kind=? AND s.item_id IN (' + rows.map(() => '?').join(',') + ')',
      [feed.id, kind, ...rows.map((row) => String(row.item_id))],
    );
    const previous = new Map(originals.map((row) => [String(row.item_id), row]));
    const config = configHash(feed), seen = now();
    const records = rows.map(stored => {
      const row = parse(stored.payload), old = previous.get(String(row.id));
      const m = metadata(feed, row, kind, stored.category);
      return { row, m: !old || parse(old.payload).catalogueCompact ? compactMetadata(m) : m };
    });
    const inserted = await publishNew(pool, feed, kind, generation, records, previous, config, seen);
    for (const [index, stored] of rows.entries()) {
      const { row, m } = records[index];
      if (inserted.has(String(row.id))) continue;
      const old = previous.get(String(row.id));
      const key = sha(title(m.o_name ?? m.name)),
        oldMetadata = old ? parse(old.payload) : {};
      const same =
        old &&
        compatible(m, old) &&
        (sha(title(oldMetadata.o_name ?? oldMetadata.name)) === key ||
          (m.imdb_id && m.imdb_id === old.imdb_id) ||
          (m.tmdb_id && m.tmdb_id === old.tmdb_id)) &&
        (!m.year || !old.year || Number(old.year) === m.year);
      const privateItem = {
        cmd: row.cmd == null || typeof row.cmd === 'object' ? '' : String(row.cmd),
        series: String(row.series_number ?? ''),
        metadata: m,
      };
      const payload = JSON.stringify(m),
        playback = JSON.stringify(privateItem);
      if (
        same &&
        JSON.stringify(parse(old.payload)) === payload &&
        JSON.stringify(parse(old.playback)) === playback
      ) {
        unchanged.push(String(row.id));
        if (!Number(old.available)) changed.add(old.catalogue_id);
        continue;
      }
      const id = await identity(pool, m, kind, same ? old : null);
      if (m.year)
        for (const alias of unique([key, sha(title(m.name))]))
          await q(
            pool,
            'INSERT IGNORE INTO vaultcast_stalker_aliases(catalogue_id,title_key,year) VALUES(?,?,?)',
            [id, alias, m.year],
          );
      await q(
        pool,
        `INSERT INTO vaultcast_stalker_offers(feed_id,kind,item_id,catalogue_id,config,generation,available,last_seen,payload,playback) VALUES(?,?,?,?,?,?,1,?,?,?)
        ON DUPLICATE KEY UPDATE catalogue_id=VALUES(catalogue_id),config=VALUES(config),generation=VALUES(generation),available=1,last_seen=VALUES(last_seen),payload=VALUES(payload),playback=VALUES(playback)`,
        [feed.id, kind, String(row.id), id, config, generation, seen, payload, playback],
      );
      if (old && old.catalogue_id !== id) changed.add(old.catalogue_id);
      changed.add(id);
    }
    if (unchanged.length) await q(
      pool,
      'UPDATE vaultcast_stalker_offers SET config=?,generation=?,available=1,last_seen=? ' +
        'WHERE feed_id=? AND kind=? AND item_id IN (' + unchanged.map(() => '?').join(',') + ')',
      [config, generation, seen, feed.id, kind, ...unchanged],
    );
    for (const id of changed) await aggregate(pool, id);
  }
  async function reconcile(pool, job) {
    const rows = await q(
      pool,
      'SELECT item_id,catalogue_id FROM vaultcast_stalker_offers WHERE feed_id=? AND kind=? AND generation<>? LIMIT 100',
      [job.feed_id, job.kind, job.generation],
    );
    const changed = new Set();
    for (const row of rows) {
      await q(
        pool,
        'UPDATE vaultcast_stalker_offers SET available=0,generation=? WHERE feed_id=? AND kind=? AND item_id=?',
        [job.generation, job.feed_id, job.kind, row.item_id],
      );
      changed.add(row.catalogue_id);
    }
    for (const id of changed) await aggregate(pool, id);
    return !rows.length;
  }
  async function filters(pool, root, kind) {
    const facets = {};
    for (const row of await q(
      pool,
      'SELECT f.facet,f.value,COUNT(*) AS count FROM vaultcast_stalker_facets f JOIN vaultcast_stalker_library c ON c.id=f.catalogue_id WHERE c.kind=? GROUP BY f.facet,f.value ORDER BY f.value',
      [kind],
    ))
      (facets[row.facet] ??= []).push({ value: row.value, count: Number(row.count) });
    const years = (
      await q(
        pool,
        'SELECT DISTINCT year FROM vaultcast_stalker_library WHERE kind=? AND year IS NOT NULL ORDER BY year DESC',
        [kind],
      )
    ).map((row) => row.year);
    await cache(root, 'stalker_library_filters_v3_' + kind, { facets, years }, 0);
  }
  async function refreshLocal(pool) {
    const key = 'stalker-library-local-backfill-v1',
      cursor = await doc(pool, key, { id: '', complete: false });
    if (cursor.complete) return;
    await transaction(pool, async (connection) => {
      const rows = await q(
        connection,
        'SELECT id,payload FROM vaultcast_items WHERE id>? ORDER BY id LIMIT 200 FOR UPDATE',
        [cursor.id],
      );
      for (const row of rows) {
        const item = parse(row.payload);
        if (!item?.id) continue;
        if (item.media_kind !== 'video') {
          await q(connection, 'DELETE FROM vaultcast_stalker_local WHERE item_id=?', [item.id]);
          continue;
        }
        const show = text(item.show ?? item.show_title ?? ''),
          kind = show ? 'series' : 'vod',
          [imdb, tmdb] = ids(item),
          rawYear = Number(item.year),
          year = rawYear >= 1900 && rawYear <= 2099 ? Math.trunc(rawYear) : null;
        await q(
          connection,
          `INSERT INTO vaultcast_stalker_local(item_id,kind,title_key,year,imdb_id,tmdb_id) VALUES(?,?,?,?,?,?) ON DUPLICATE KEY UPDATE kind=VALUES(kind),title_key=VALUES(title_key),year=VALUES(year),imdb_id=VALUES(imdb_id),tmdb_id=VALUES(tmdb_id)`,
          [item.id, kind, sha(title(show || item.title || '')), year, imdb, tmdb],
        );
      }
      const complete = rows.length < 200;
      if (complete)
        await q(
          connection,
          'DELETE l FROM vaultcast_stalker_local l LEFT JOIN vaultcast_items i ON i.id=l.item_id WHERE i.id IS NULL',
        );
      await save(connection, key, { id: complete ? '' : rows.at(-1).id, complete });
    });
  }
  return {
    text,
    title,
    seriesMetadata,
    descriptive,
    metadata,
    aggregate,
    matchMissingTmdb,
    cleanExistingTitles,
    refreshTitles,
    publish,
    reconcile,
    filters,
    refreshLocal,
  };
};
