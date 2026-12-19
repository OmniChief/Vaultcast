'use strict';

// Provider genre labels vary by language. Keep catalogue facets in English.
const labels = {
  Action: ['Action', 'Acción', 'Ação', 'Aktion'],
  Adventure: ['Adventure', 'Aventura', 'Aventure', 'Abenteuer'],
  Animation: ['Animation', 'Animación', 'Animação', 'Animatie', 'Animazione', 'Zeichentrick'],
  Comedy: ['Comedy', 'Comedia', 'Comédie', 'Komödie', 'Comédia', 'Commedia', 'Komedi', 'Komedie', 'Komedia'],
  Crime: ['Crime', 'Crimen', 'Crimen', 'Criminal', 'Krimi', 'Kriminal', 'Policier'],
  Documentary: ['Documentary', 'Documentaire', 'Documental', 'Dokumentarfilm', 'Dokumentation', 'Documentario', 'Documentário', 'Belgesel'],
  Drama: ['Drama', 'Dram', 'Drame', 'Dramma', 'Drame'],
  Family: ['Family', 'Familia', 'Famille', 'Familie', 'Famiglia', 'Aile'],
  Fantasy: ['Fantasy', 'Fantaisie', 'Fantasía', 'Fantasia', 'Fantasie'],
  History: ['History', 'Historia', 'Histoire', 'Historie', 'História', 'Historisch'],
  Horror: ['Horror', 'Horreur', 'Terror', 'Horreur'],
  Music: ['Music', 'Música', 'Musique', 'Musik', 'Musica'],
  Mystery: ['Mystery', 'Misterio', 'Mystère', 'Mysterie', 'Geheimnis'],
  Romance: ['Romance', 'Romantik', 'Romantique', 'Romantico'],
  'Science Fiction': ['Science Fiction', 'Science-Fiction', 'Ciencia ficción', 'Fantascienza', 'Bilim Kurgu', 'Sci-Fi', 'Sci Fi'],
  Thriller: ['Thriller', 'Suspense', 'Suspenseful', 'Suspenso'],
  War: ['War', 'Guerra', 'Guerre', 'Krieg', 'Kriegsfilm'],
  Western: ['Western', 'Oeste'],
  Sport: ['Sport', 'Sports', 'Deporte', 'Sportivo'],
  Kids: ['Kids', 'Children', 'Kinder', 'Enfants', 'Niños'],
  'TV Movie': ['TV Movie', 'Telefilm', 'Téléfilm'],
};
function key(value) {
  return String(value || '').trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[-_]+/g, ' ').replace(/\s+/g, ' ');
}
const translations = {
  Action: ['حركة', 'Aksiyon', 'Δράση'],
  Adventure: ['مغامرة', 'Macera', 'Περιπέτεια'],
  Animation: ['رسوم متحركة', 'Animasyon', 'Κινούμενα Σχέδια'],
  Comedy: ['كوميديا', 'Komedi', 'Κωμωδία'],
  Crime: ['جريمة', 'Suç', 'Έγκλημα'],
  Documentary: ['وثائقي', 'Belgesel', 'Ντοκιμαντέρ'],
  Drama: ['دراما', 'Δράμα', 'Dram'],
  Family: ['عائلي', 'Aile', 'Aksiyon' + ' Aile', 'Οικογενειακή'],
  Fantasy: ['خيال', 'Fantastik', 'Φαντασία', 'Φαντασίας'],
  History: ['تاريخ', 'تاريخي', 'Tarih', 'Tarihi', 'Ιστορία', 'Ιστορικό'],
  Horror: ['رعب', 'Korku', 'Τρόμος'],
  Mystery: ['غموض', 'Gizem', 'Μυστήριο'],
  Romance: ['رومانسي', 'Romantik', 'Ρομαντική'],
  'Science Fiction': ['خيال علمي', 'Bilim Kurgu', 'Επιστημονική Φαντασία', 'Επ. Φαντασία'],
  Thriller: ['تشويق', 'إثارة', 'تشويق وإثارة', 'Gerilim', 'Θρίλερ'],
  War: ['حرب', 'Savaş', 'Πόλεμος'],
  Western: ['ويسترن', 'Vahşi Batı'],
  Kids: ['أطفال', 'Çocuk'],
  'TV Movie': ['فيلم تلفزيوني', 'TV Filmi'],
  Reality: ['تلفزيون الواقع', 'Reality-TV', 'Reality'],
  Talk: ['برنامج حواري', 'Talk Show', 'Talk'],
  Soap: ['Pembe Dizi', 'مسلسل تلفزيوني', 'Soap'],
  Program: ['برنامج', 'Program', 'برنامج ترفيهي'],
  Politics: ['Politik', 'Politics'],
};
const compounds = {
  'حركة ومغامرة': ['Action', 'Adventure'],
  'خيال علمي وفانتازيا': ['Science Fiction', 'Fantasy'],
  'تاريخ\\دراما': ['History', 'Drama'],
  'Aksiyon & Macera': ['Action', 'Adventure'],
  'Savaş & Politik': ['War', 'Politics'],
  'War & Politics': ['War', 'Politics'],
  'Sci-Fi & Fantasy': ['Science Fiction', 'Fantasy'],
  'Science-Fiction & Fantastique': ['Science Fiction', 'Fantasy'],
  'Action & Adventure': ['Action', 'Adventure'],
  'Action & Adventure': ['Action', 'Adventure'],
  'Περιπέτεια - Δράσης': ['Adventure', 'Action'],
};
const compoundLookup = new Map(Object.entries(compounds).map(([k,v]) => [key(k),v]));
const lookup = new Map();
for (const [english, variants] of Object.entries(translations)) if (!labels[english]) labels[english] = variants;
for (const [english, variants] of Object.entries(labels))
  for (const variant of [english, ...variants, ...(translations[english] || [])]) lookup.set(key(variant), english);
function englishGenres(values) {
  return [...new Set((Array.isArray(values) ? values : []).flatMap(v => {
    const k = key(v);
    if (compoundLookup.has(k)) return compoundLookup.get(k);
    if (lookup.has(k)) return [lookup.get(k)];
    return String(v || '').split(/[\\/;,&.]+/).map(part => lookup.get(key(part))).filter(Boolean);
  }))];
}
function englishFacets(facets) {
  if (!facets || !Array.isArray(facets.genres)) return facets;
  const values = englishGenres(facets.genres.map(f => f.value));
  return { ...facets, genres: values.sort().map(value => ({ value })) };
}
function cleanPage(data) {
  if (!data) return data;
  return { ...data, facets: englishFacets(data.facets),
    items: (data.items || []).map(item => ({ ...item, genres: englishGenres(item.genres) })) };
}
module.exports = { englishGenres, englishFacets, cleanPage };
