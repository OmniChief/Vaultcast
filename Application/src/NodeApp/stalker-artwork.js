'use strict';
// Prefer English TMDB posters, then language-neutral artwork.
function englishPoster(data) {
  const posters = Array.isArray(data?.images?.posters) ? data.images.posters : [];
  const rank = p => p.iso_639_1 === 'en' ? 2 : p.iso_639_1 == null ? 1 : 0;
  const best = posters.filter(p => p.file_path && rank(p) > 0).sort((a,b) =>
    rank(b)-rank(a) || Number(b.vote_count || 0)-Number(a.vote_count || 0) ||
    Number(b.vote_average || 0)-Number(a.vote_average || 0))[0];
  const path = best?.file_path || data?.poster_path;
  return typeof path === 'string' && /^\/[A-Za-z0-9_.-]+$/.test(path) ? 'https://image.tmdb.org/t/p/w500' + path : '';
}
module.exports = { englishPoster };
