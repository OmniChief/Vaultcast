'use strict';

const { randomBytes } = require('crypto');
const { cached } = require('./profile-policy');
const { cache } = require('./stalker-store');
const { decodeSubtitle, subtitleFormat, toVtt, maxBytes } = require('./subtitles');

const fail = message => Object.assign(new Error(message), { userError: true });
const base = 'https://api.opensubtitles.com/api/v1';
async function limited(response, limit) {
  if (Number(response.headers.get('content-length')) > limit) throw fail('Subtitle response is too large.');
  const reader = response.body.getReader(), chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw fail('Subtitle response is too large.');
      chunks.push(Buffer.from(value));
    }
  } finally { await reader.cancel().catch(() => {}); }
  return Buffer.concat(chunks);
}
async function operation(root, settings, user, body) {
  const config = settings.opensubtitles ?? {}, key = String(config.api_key ?? '').trim();
  if (user.role !== 'admin' && ![true, 1, '1'].includes(config.allow_users)) throw fail('Subtitle search is unavailable for this account.');
  if (!key) throw fail('Configure OpenSubtitles in Settings → Streaming first.');
  const headers = { 'Api-Key': key, 'User-Agent': String(config.user_agent || 'Vaultcast'), Accept: 'application/json' };
  async function api(path, data, token) {
    const res = await fetch(base + path, { method: data ? 'POST' : 'GET', redirect: 'error',
      headers: { ...headers, ...(data ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      ...(data ? { body: JSON.stringify(data) } : {}), signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw fail(res.status === 406 ? 'OpenSubtitles download limit reached.' : 'OpenSubtitles request failed (HTTP ' + res.status + ').');
    return JSON.parse((await limited(res, 2 * 1024 * 1024)).toString());
  }
  if (body.operation === 'search') {
    if (!/^\d{1,10}$/.test(String(body.tmdb ?? ''))) throw fail('A matched TMDB title is required.');
    const lang = String(body.language || 'en').toLowerCase();
    if (!/^[a-z]{2,3}(?:-[a-z]{2})?(?:,[a-z]{2,3}(?:-[a-z]{2})?){0,4}$/.test(lang)) throw fail('Enter valid language codes.');
    const query = new URLSearchParams({ tmdb_id: String(body.tmdb), languages: lang });
    if (body.kind === 'episode') {
      if (!/^\d{1,4}$/.test(String(body.season)) || !/^\d{1,4}$/.test(String(body.episode))) throw fail('Episode numbers are required.');
      query.delete('tmdb_id'); query.set('parent_tmdb_id', body.tmdb);
      query.set('season_number', body.season); query.set('episode_number', body.episode); query.set('type', 'episode');
    } else query.set('type', 'movie');
    const data = await api('/subtitles?' + query);
    const results = (data.data ?? []).slice(0, 40).flatMap(row => {
      const a = row.attributes ?? {}, f = a.files?.[0];
      return Number.isSafeInteger(f?.file_id) ? [{ file_id: f.file_id, language: String(a.language || ''),
        release: String(a.release || f.file_name || 'Subtitle').slice(0, 300), downloads: Number(a.download_count) || 0,
        hearing_impaired: !!a.hearing_impaired, machine_translated: !!(a.machine_translated || a.ai_translated) }] : [];
    });
    results.sort((a,b) => b.downloads - a.downloads);
    const ticket = randomBytes(24).toString('hex');
    await cache(root, 'stalker-subs:' + ticket, { user: String(user.id), files: results.map(r => r.file_id) }, 900);
    return { ok: true, results, ticket };
  }
  if (body.operation !== 'download' || !/^[a-f0-9]{48}$/.test(String(body.ticket || ''))) throw fail('Search for subtitles first.');
  const grant = await cached(root, 'stalker-subs:' + body.ticket);
  if (grant?.user !== String(user.id) || !grant.files.includes(body.file_id)) throw fail('Search for subtitles again.');
  let token;
  if (config.username && config.password) {
    const tokenKey = 'stalker-os-login:' + require('./account-data').sha(JSON.stringify([key, config.username, config.password]));
    token = (await cached(root, tokenKey))?.token;
    if (!token) {
      token = (await api('/login', { username: config.username, password: config.password })).token;
      if (!token) throw fail('OpenSubtitles login failed.');
      await cache(root, tokenKey, { token }, 3600);
    }
  }
  const result = await api('/download', { file_id: body.file_id, sub_format: 'srt' }, token);
  let url;
  try { url = new URL(result.link); } catch { throw fail('Invalid subtitle download link.'); }
  if (url.protocol !== 'https:' || url.username || url.password ||
      !/(^|\.)(opensubtitles\.com|opensubtitles\.org)$/.test(url.hostname)) throw fail('Unexpected subtitle download host.');
  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw fail('Subtitle download failed.');
  const text = decodeSubtitle(await limited(res, maxBytes)), format = subtitleFormat(text);
  const vtt = format && toVtt(text, format);
  if (!vtt || !vtt.includes('-->')) throw fail('Invalid subtitle file.');
  return { ok: true, vtt };
}
module.exports = { operation };
