<?php
declare(strict_types=1);

/** Public metadata lookups; catalogue browsing never calls these providers. */
final class PublicMetadata
{
    private static function get(string $url, array $headers = []): array
    {
        $key = 'public-metadata-url:' . hash('sha256',$url . "\n" . implode("\n",$headers));
        $cached = \Vaultcast\Repository::cacheGet($key);
        if ($cached !== null) return $cached;
        $requestHeaders = array_merge(["User-Agent: Vaultcast/" . STREAM_VERSION, 'Accept: application/json'], $headers);
        $context = stream_context_create(['http' => ['timeout' => 6, 'header' => implode("\r\n", $requestHeaders) . "\r\n"]]);
        if (function_exists('curl_init')) {
            $ch = curl_init($url);
            curl_setopt_array($ch, [CURLOPT_RETURNTRANSFER => true, CURLOPT_CONNECTTIMEOUT => 3, CURLOPT_TIMEOUT => 6, CURLOPT_USERAGENT => 'Vaultcast/' . STREAM_VERSION, CURLOPT_HTTPHEADER => $headers]);
            $raw = curl_exec($ch);
            $status = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
            curl_close($ch);
            if ($status !== 200) return [];
        } else { $raw = @file_get_contents($url, false, $context); }
        $value = $raw ? json_decode($raw, true) : null;
        if (!is_array($value)) return [];
        \Vaultcast\Repository::cachePut($key, $value, 3600);
        return $value;
    }

    /** Metadata sources Fix Match can search, per kind. */
    const SOURCES = [
        'libretro' => ['label'=>'Libretro','kinds'=>['game']],
        'tmdb' => ['label'=>'TMDB','kinds'=>['movie','tv','anime'],'needs_key'=>true],
        'tvmaze'    => ['label' => 'TVmaze',    'kinds' => ['tv', 'anime']],
        'wikipedia' => ['label' => 'Wikipedia', 'kinds' => ['movie', 'tv', 'anime', 'game']],
        'itunes'    => ['label' => 'iTunes',    'kinds' => ['movie', 'tv']],
    ];

    /** Optional fetcher override (tests): fn(string $url): array. */
    public static $fetch = null;

    private static function tmdbKey(): string { return class_exists('CollectionDiscovery') ? CollectionDiscovery::tmdbKey() : ''; }

    public static function tmdbDetails(string $kind,string $id,string $query='',?int $year=null): array {
        $tv=in_array($kind,['tv','anime','series','episode'],true);$type=$tv?'tv':'movie';$id=preg_match('/^[1-9][0-9]{0,9}$/D',$id)?$id:'';
        $key=self::tmdbKey();if($key==='')return ['ok'=>false,'error'=>'Add a TMDB API key in Settings → Posters.'];
        $headers=[];$params=[];if(strlen($key)>60&&substr_count($key,'.')>=2)$headers[]='Authorization: Bearer '.$key;else$params['api_key']=$key;
        if($id===''){
            $title=trim(mb_substr($query,0,180));if($title==='')return ['ok'=>false,'error'=>'A title or TMDB ID is required.'];
            $params+=['query'=>$title,'include_adult'=>'false'];if($year)$params[$tv?'first_air_date_year':'year']=$year;
            $search=self::fetchJson('https://api.themoviedb.org/3/search/'.$type.'?'.http_build_query($params),$headers);
            $hits=(array)($search['results']??[]);$best=null;$score=-1;
            foreach($hits as $hit){if(!is_array($hit)||!empty($hit['adult']))continue;$name=$tv?($hit['name']??''):($hit['title']??'');$s=Matching::titleScore($title,(string)$name);$date=$tv?($hit['first_air_date']??''):($hit['release_date']??'');$hitYear=(int)substr((string)$date,0,4);if($year&&$hitYear)$s+=max(-20,20-abs($year-$hitYear)*10);if($s>$score){$score=$s;$best=$hit;}}
            if(!$best||$score<65)return ['ok'=>true,'found'=>false];$id=(string)(int)$best['id'];
        }
        $path='https://api.themoviedb.org/3/'.$type.'/'.$id.'?'.http_build_query($params+['append_to_response'=>'credits,external_ids']);
        $data=self::fetchJson($path,$headers);if(!$data||!empty($data['success'])&&$data['success']===false)return ['ok'=>true,'found'=>false];
        $title=$tv?(string)($data['name']??''):(string)($data['title']??'');$date=$tv?(string)($data['first_air_date']??''):(string)($data['release_date']??'');$credits=(array)($data['credits']??[]);$crew=(array)($credits['crew']??[]);
        return ['ok'=>true,'found'=>true,'id'=>(string)($data['id']??$id),'title'=>$title,'year'=>(int)substr($date,0,4)?:null,'overview'=>(string)($data['overview']??''),'poster'=>!empty($data['poster_path'])?'https://image.tmdb.org/t/p/w500'.$data['poster_path']:'','genres'=>array_values(array_filter(array_map(static function($g){return (string)($g['name']??'');},(array)($data['genres']??[])))),'rating'=>(float)($data['vote_average']??0),'runtime'=>(int)($data['runtime']??$data['episode_run_time'][0]??0),'cast'=>array_values(array_slice(array_map(static function($p){return (string)($p['name']??'');},(array)($credits['cast']??[])),0,12)),'director'=>array_values(array_slice(array_map(static function($p){return (string)($p['name']??'');},array_values(array_filter($crew,static function($p){return ($p['job']??'')==='Director';}))),0,5)),'url'=>'https://www.themoviedb.org/'.$type.'/'.$id];
    }

    /** Sources for a kind with availability and any required API key hint. */
    public static function sources(string $kind): array {
        $kind = in_array($kind, ['anime', 'tv', 'game'], true) ? $kind : 'movie';
        $out = [];
        foreach (self::SOURCES as $id => $def) {
            if (!in_array($kind, $def['kinds'], true)) continue;
            $ok = $id==='libretro'?GameMetadata::libretroEnabled():($id==='tmdb' ? self::tmdbKey() !== '' : true);
            $out[] = ['id' => $id, 'label' => $def['label'], 'available' => $ok,
                'hint' => $ok ? null : ($id==='libretro'?'Enable Libretro in Settings > Artwork. No API key is required.':'Needs a TMDB API key. Add it in Settings > Posters.')];
        }
        return $out;
    }

    private static function fetchJson(string $url,array $headers=[]): array {
        return self::$fetch ? (array)call_user_func(self::$fetch, $url) : self::get($url,$headers);
    }

    /** @param string|null $source one source id, or null/'all' for every available source. */
    public static function search(string $kind, string $query, ?string $source = null,array $context=[]): array
    {
        $query = mb_substr(trim($query), 0, 200);
        if($kind==='game')return self::searchGame($query,$source,$context);
        $year = null;
        $title = $query;
        if (preg_match('/^(.*?)\s+\(?((?:19|20)\d{2})\)?$/', $query, $m) && trim($m[1]) !== '') {
            $title = trim($m[1]); $year = (int)$m[2];
        }
        $sources = self::sources($kind);
        $want = [];
        foreach ($sources as $src) {
            if ($source !== null && $source !== '' && $source !== 'all' && $src['id'] !== $source) continue;
            if ($src['available']) $want[] = $src['id'];
        }
        if ($source && $source !== 'all' && !$want) {
            foreach ($sources as $src) if ($src['id'] === $source) {
                return ['ok' => true, 'kind' => $kind, 'query' => $query, 'source' => $source, 'sources' => $sources,
                    'results' => [], 'unavailable' => $src['hint'] ?? 'Source not available for this kind'];
            }
        }
        // Prefer TMDB for film and series metadata; TVmaze remains useful for show identity and schedules.
        if (!$source || $source === 'all') {
            $want = array_values(array_intersect($want, ($kind === 'game' ? ['wikipedia'] : ($kind === 'movie' ? ['tmdb', 'itunes', 'wikipedia'] : ['tmdb', 'tvmaze', 'wikipedia']))));
        }
        $rows = [];
        foreach ($want as $sid) {
            foreach (self::searchSource($sid, $kind, $title, $year) as $row) $rows[] = $row;
        }
        $unique = [];
        foreach ($rows as $row) {
            $row['source_label'] = self::SOURCES[$row['source']]['label'] ?? $row['source'];
            $row['match_score'] = Matching::titleScore($title, (string)$row['title']);
            if ($year && !empty($row['year'])) $row['match_score'] -= min(35, abs($year - (int)$row['year']) * 5);
            $unique[$row['source'] . ':' . $row['id']] = $row;
        }
        $rows = array_values($unique);
        usort($rows, function ($a, $b) { return $b['match_score'] <=> $a['match_score']; });
        return ['ok' => true, 'kind' => $kind, 'query' => $query, 'source' => $source ?: 'all', 'sources' => $sources, 'results' => array_slice($rows, 0, 20)];
    }

    private static function searchGame(string $query,?string $source,array $context): array {
        $sources=self::sources('game');$empty=['ok'=>true,'kind'=>'game','query'=>$query,'source'=>$source ?: 'all','sources'=>$sources,'results'=>[]];
        if($query==='')return $empty;
        if($source==='libretro'&&!GameMetadata::libretroEnabled())return $empty+['unavailable'=>'Enable Libretro in Settings > Artwork. No API key is required.'];
        if($source&&!in_array($source,['all','libretro','wikipedia'],true))return $empty;
        $item=$context;
        if(GameMetadata::key($query)!==GameMetadata::key((string)($context['title'] ?? '')))unset($item['path'],$item['rel']);
        unset($item['id']);$item['title']=$query;$rows=[];$art=[];
        if(!$source||$source==='all'||$source==='libretro')$art=GameMetadata::boxarts($item);
        $wiki=GameMetadata::wikipedia($item);$identity=GameMetadata::identity($item);$matched=null;
        foreach($wiki as $row)if(GameMetadata::key($row['page_title'] ?? $row['title'])===GameMetadata::key($identity['title'])){$matched=$row;break;}
        foreach($art as $row){if($matched){$row['summary']=$matched['summary'];$row['summary_provider']='wikipedia';$row['summary_url']=$matched['url'];$row['summary_id']=$matched['id'];}$row['match_score']=100;$rows[]=$row;}
        if(!$source||$source==='all'||$source==='wikipedia')$rows=array_merge($rows,$wiki);
        $out=['ok'=>true,'kind'=>'game','query'=>$query,'source'=>$source ?: 'all','sources'=>$sources,'results'=>array_slice($rows,0,20)];
        if($source==='libretro'&&!GameMetadata::libretroEnabled())$out['unavailable']='Enable Libretro in Settings > Artwork. No API key is required.';
        return $out;
    }
    private static function searchSource(string $sid, string $kind, string $title, ?int $year): array
    {
        $isTv = $kind === 'tv' || $kind === 'anime';
        $rows = [];
        if ($sid === 'tmdb') {
            $key = self::tmdbKey();
            if ($key === '') return [];
            $params = ['query' => $title, 'include_adult' => 'false'];
            if ($year) $params[$isTv ? 'first_air_date_year' : 'year'] = $year;
            $headers = [];
            if (strlen($key) > 60 && substr_count($key, '.') >= 2) $headers[] = 'Authorization: Bearer ' . $key;
            else $params['api_key'] = $key;
            $path = $isTv ? 'tv' : 'movie';
            $data = self::fetchJson('https://api.themoviedb.org/3/search/' . $path . '?' . http_build_query($params),$headers);
            foreach (array_slice((array)($data['results'] ?? []), 0, 12) as $hit) {
                if (!is_array($hit) || !empty($hit['adult'])) continue;
                $id = (string)(int)($hit['id'] ?? 0); if ($id === '0') continue;
                $name = $isTv ? ($hit['name'] ?? '') : ($hit['title'] ?? '');
                $date = $isTv ? ($hit['first_air_date'] ?? '') : ($hit['release_date'] ?? '');
                $image = !empty($hit['poster_path']) ? 'https://image.tmdb.org/t/p/w500' . $hit['poster_path'] : null;
                $rows[] = ['kind' => $isTv ? 'tv' : 'movie', 'source' => 'tmdb', 'id' => $id,
                    'title' => (string)$name, 'year' => (int)substr((string)$date, 0, 4) ?: null,
                    'summary' => (string)($hit['overview'] ?? ''), 'image' => $image,
                    'url' => 'https://www.themoviedb.org/' . $path . '/' . $id];
            }
        } elseif ($sid === 'tvmaze') {
            $rows = Matching::tvmazeSearch($title);
            if ($kind === 'anime' && count($rows) < 3) {
                $anime = self::fetchJson('https://api.jikan.moe/v4/anime?limit=3&q=' . rawurlencode($title));
                foreach ($anime['data'] ?? [] as $show) {
                    $alias = $show['title_english'] ?? $show['title'] ?? '';
                    if ($alias !== '' && strcasecmp($alias, $title) !== 0) {
                        foreach (Matching::tvmazeSearch($alias) as $row) { $row['matched_via'] = 'MyAnimeList / Jikan'; $rows[] = $row; }
                    }
                }
            }
        } elseif ($sid === 'itunes') {
            $entity = $isTv ? 'tvSeason' : 'movie';
            $apple = self::fetchJson('https://itunes.apple.com/search?entity=' . $entity . '&limit=12&term=' . rawurlencode($title));
            foreach ($apple['results'] ?? [] as $r) {
                $id = $isTv ? ($r['collectionId'] ?? null) : ($r['trackId'] ?? null);
                $name = $isTv ? ($r['artistName'] ?? $r['collectionName'] ?? '') : ($r['trackName'] ?? '');
                if (empty($id) || $name === '') continue;
                $img = $r['artworkUrl100'] ?? null;
                if ($img) $img = str_replace('100x100bb', '600x600bb', $img);
                $rows[] = ['kind' => $isTv ? 'tv' : 'movie', 'source' => 'itunes', 'id' => $id, 'title' => $name,
                    'year' => (int)substr($r['releaseDate'] ?? '', 0, 4) ?: null,
                    'summary' => $r['longDescription'] ?? $r['shortDescription'] ?? $r['description'] ?? '',
                    'image' => $img, 'url' => $r['trackViewUrl'] ?? $r['collectionViewUrl'] ?? null];
            }
        } elseif ($sid === 'wikipedia') {
            $word = $kind === 'game' ? 'video game' : ($isTv ? 'TV series' : 'film');
            // One request returns titles, descriptions and thumbnails for all results.
            $wiki = self::fetchJson('https://en.wikipedia.org/w/api.php?' . http_build_query([
                'action' => 'query', 'format' => 'json', 'formatversion' => 2, 'generator' => 'search',
                'gsrsearch' => $title . ' ' . $word, 'gsrlimit' => 8, 'gsrnamespace' => 0,
                'prop' => 'pageimages|extracts', 'piprop' => 'thumbnail|original', 'pithumbsize' => 320, 'pilicense' => 'any',
                'exintro' => 1, 'explaintext' => 1, 'exchars' => 600,
            ]));
            $re = $kind === 'game' ? '/\b(video game|videogame|game)\b/i' : ($isTv ? '/\b(series|television|TV|sitcom|show)\b/i' : '/\bfilm\b/i');
            foreach ($wiki['query']['pages'] ?? [] as $page) {
                $name = $page['title'] ?? '';
                $summary = $page['extract'] ?? '';
                if (!preg_match($re, $name . ' ' . $summary)) continue;
                preg_match('/\b(?:19|20)\d{2}\b/', $name . ' ' . $summary, $date);
                $rows[] = ['kind' => $kind === 'game' ? 'game' : ($isTv ? 'tv' : 'movie'), 'source' => 'wikipedia', 'id' => $page['pageid'],
                    'title' => preg_replace('/\s*\([^)]*\)$/', '', $name), 'page_title' => $name,
                    'year' => isset($date[0]) ? (int)$date[0] : null, 'summary' => $summary,
                    'image' => $page['thumbnail']['source'] ?? $page['original']['source'] ?? null,
                    'url' => 'https://en.wikipedia.org/wiki/' . rawurlencode(str_replace(' ', '_', $name))];
            }
        }
        return $rows;
    }
}
