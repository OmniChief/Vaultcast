<?php
if (!defined('STREAM_ROOT')) require_once dirname(__DIR__) . '/bootstrap.php';
require_once __DIR__ . '/stalker.php';


function iptv_cache_dir() {
    $dir = STREAM_DATA . '/live/iptv_cache';
    if (!is_dir($dir)) {
        @mkdir($dir, 0775, true);
    }
    return $dir;
}

/** Sources shipped with a fresh install. Seeded once (see iptv_seed_defaults); a removed default stays removed. */
const IPTV_DEFAULT_FEED_URL = 'https://iptv-org.github.io/iptv/index.m3u';
function iptv_default_feeds() {
    return array(
        array('id' => 'iptv-org', 'name' => 'iptv-org (free public channels)', 'url' => IPTV_DEFAULT_FEED_URL, 'enabled' => true, 'preinstalled' => true),
        array('id' => 'iptv-org-uk', 'name' => 'iptv-org United Kingdom', 'url' => 'https://iptv-org.github.io/iptv/countries/uk.m3u', 'enabled' => true, 'preinstalled' => true),
    );
}

/**
 * Add each default source exactly once per install. `seededDefaults` remembers what was
 * offered, so a user who deletes the source never gets it back on the next load or upgrade,
 * and an existing install that already has the same URL is not duplicated.
 */
function iptv_seed_defaults($state) {
    $seeded = isset($state['seededDefaults']) && is_array($state['seededDefaults']) ? $state['seededDefaults'] : array();
    foreach (iptv_default_feeds() as $def) {
        if (!empty($seeded[$def['id']])) continue;
        $seeded[$def['id']] = gmdate('c');
        $dupe = false;
        foreach ($state['feeds'] as $f) {
            if ((isset($f['id']) && $f['id'] === $def['id']) || (isset($f['url']) && rtrim(strtolower($f['url']), '/') === rtrim(strtolower($def['url']), '/'))) { $dupe = true; break; }
        }
        if (!$dupe) $state['feeds'][] = $def;
    }
    $state['seededDefaults'] = $seeded;
    return $state;
}

function iptv_default_state() {
    return array(
        'version' => 2,
        'numberStart' => 100,
        'epgUrls' => array(),
        'defaultCountry' => 'uk',
        'activeFeedId' => 'iptv-org',
        'lineupFeedId' => '',
        'lineupOrder' => 'uk',
        'feeds' => array(),
        'seededDefaults' => array(),
        'channels' => array(),
        'updatedAt' => null,
    );
}

function iptv_slug_id($name) {
    $id = strtolower(trim((string)$name));
    $id = preg_replace('/[^a-z0-9]+/', '-', $id);
    $id = trim($id, '-');
    if ($id === '') $id = 'feed';
    return substr($id, 0, 48);
}

function iptv_normalize_feed($incoming, $fallbackId = '') {
    if (!is_array($incoming)) {
        throw new InvalidArgumentException('Invalid feed');
    }
    $url = isset($incoming['url']) ? trim($incoming['url']) : '';
    $name = isset($incoming['name']) ? trim($incoming['name']) : '';
    if ($url === '') {
        throw new InvalidArgumentException('Feed needs a playlist URL (.m3u / .m3u8)');
    }
    if (!preg_match('#^https?://#i', $url)) {
        throw new InvalidArgumentException('Feed URL must be http(s)');
    }
    if ($name === '') {
        $host = parse_url($url, PHP_URL_HOST);
        $name = $host ? $host : 'Feed';
    }
    $id = isset($incoming['id']) ? trim((string)$incoming['id']) : '';
    if ($id === '') $id = $fallbackId !== '' ? $fallbackId : iptv_slug_id($name);
    $id = preg_replace('/[^A-Za-z0-9._-]+/', '-', $id);
    $id = trim($id, '-.');
    if ($id === '') $id = 'feed-' . substr(sha1($url), 0, 8);
    $extra = [];
    if (($incoming['type'] ?? '') === 'stalker') {
        stalker_validate_url($url);
        $mac = strtoupper(trim((string)($incoming['mac'] ?? '')));
        if (!preg_match('/^(?:[A-F0-9]{2}:){5}[A-F0-9]{2}$/D', $mac)) throw new InvalidArgumentException('Enter the MAC address registered with your provider (AA:BB:CC:DD:EE:FF).');
        $extra = ['type'=>'stalker','mac'=>$mac];
        foreach (['username','password','serial','deviceId','deviceId2'] as $key) {
            $value = (string)($incoming[$key] ?? '');
            if (strlen($value)>512 || preg_match('/[\r\n\x00]/', $value)) throw new InvalidArgumentException('Invalid portal device or account field.');
            $extra[$key] = $value;
        }
    }
    return array_merge($extra, array(
        'id' => $id,
        'name' => $name,
        'url' => $url,
        'enabled' => !isset($incoming['enabled']) || !!$incoming['enabled'],
        'preinstalled' => !empty($incoming['preinstalled']),
    ));
}

function iptv_migrate_state($state) {
    if (!is_array($state)) $state = iptv_default_state();
    if (!isset($state['channels']) || !is_array($state['channels'])) $state['channels'] = array();
    if (!isset($state['epgUrls']) || !is_array($state['epgUrls'])) $state['epgUrls'] = array();
    if (!isset($state['numberStart'])) $state['numberStart'] = 100;
    if (!isset($state['defaultCountry'])) $state['defaultCountry'] = 'uk';
    if (!isset($state['feeds']) || !is_array($state['feeds'])) {
        $state['feeds'] = array();
    } else {
        $norm = array();
        $seen = array();
        foreach ($state['feeds'] as $f) {
            try {
                $nf = iptv_normalize_feed($f);
                $base = $nf['id'];
                $n = 2;
                while (isset($seen[$nf['id']])) {
                    $nf['id'] = $base . '-' . $n;
                    $n++;
                }
                $seen[$nf['id']] = true;
                $norm[] = $nf;
            } catch (Exception $e) {
                // skip invalid
            }
        }
        $state['feeds'] = $norm;
    }
    $state = iptv_seed_defaults($state);
    if (!isset($state['lineupFeedId'])) $state['lineupFeedId'] = '';
    if (!isset($state['lineupOrder']) || !in_array($state['lineupOrder'], ['uk','source'], true)) $state['lineupOrder'] = 'uk';
    if ($state['lineupFeedId'] !== '' && !array_filter($state['feeds'], static function($feed) use ($state) {
        return $feed['id'] === $state['lineupFeedId'] && ($feed['type'] ?? '') !== 'stalker';
    })) $state['lineupFeedId'] = '';
    if (!isset($state['activeFeedId']) || $state['activeFeedId'] === '') {
        $state['activeFeedId'] = isset($state['feeds'][0]) ? $state['feeds'][0]['id'] : 'all';
    }
    if ($state['activeFeedId'] !== 'all') {
        $ok = false;
        foreach ($state['feeds'] as $f) {
            if ($f['id'] === $state['activeFeedId']) { $ok = true; break; }
        }
        if (!$ok) $state['activeFeedId'] = isset($state['feeds'][0]) ? $state['feeds'][0]['id'] : 'all';
    }
    if (!isset($state['version']) || (int)$state['version'] < 2) {
        $state['version'] = 2;
    }
    return $state;
}

function iptv_load() {
    $raw = \Vaultcast\Repository::document('live_iptv', null);
    $state = iptv_migrate_state(is_array($raw) ? $raw : iptv_default_state());
    // persist the one-time seed so a later removal is remembered
    if (!is_array($raw) || ($raw['seededDefaults'] ?? null) != $state['seededDefaults']) iptv_save($state);
    return $state;
}
function iptv_save($state) {
    $state = iptv_migrate_state($state);
    $state['updatedAt'] = gmdate('c');
    \Vaultcast\Repository::putDocument('live_iptv', $state);
    return $state;
}
function iptv_http_get($url, $timeout = 25) {
    if (function_exists('curl_init')) {
        $ch = curl_init($url);
        curl_setopt_array($ch, array(
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_FOLLOWLOCATION => true,
            CURLOPT_CONNECTTIMEOUT => 8,
            CURLOPT_TIMEOUT => $timeout,
            CURLOPT_USERAGENT => 'Vaultcast/' . STREAM_VERSION . ' (+iptv)',
            CURLOPT_SSL_VERIFYPEER => true,
            CURLOPT_HTTPHEADER => array('Accept: */*'),
        ));
        $body = curl_exec($ch);
        $status = (int)curl_getinfo($ch, CURLINFO_HTTP_CODE);
        curl_close($ch);
        if ($body === false || $status >= 400) throw new RuntimeException('IPTV request failed.');
        return $body;
    }
    $ctx = stream_context_create(array(
        'http' => array(
            'timeout' => $timeout,
            'header' => "User-Agent: Vaultcast/" . STREAM_VERSION . "\r\nAccept: */*\r\n",
            'follow_location' => 1,
        ),
        'ssl' => array('verify_peer' => true, 'verify_peer_name' => true),
    ));
    $body = @file_get_contents($url, false, $ctx);
    if ($body === false) {
        throw new RuntimeException('HTTP fetch failed: ' . $url);
    }
    return $body;
}

function iptv_feed_by_id($state, $id) {
    foreach ($state['feeds'] as $f) {
        if ($f['id'] === $id) return $f;
    }
    return null;
}

function iptv_enabled_feeds($state = null) {
    if ($state === null) $state = iptv_load();
    $out = array();
    foreach ($state['feeds'] as $f) {
        if (!isset($f['enabled']) || $f['enabled']) $out[] = $f;
    }
    return $out;
}

/** True for .m3u8 and extensionless/redirector HTTP(S) URLs; false for obvious non-HLS (.mpd etc.). */
function iptv_url_likely_hls($url) {
    $url = trim((string)$url);
    if ($url === '' || !preg_match('#^https?://#i', $url)) {
        return false;
    }
    if (preg_match('/\.m3u8(\?|$)/i', $url)) {
        return true;
    }
    if (preg_match('/\.(mpd|mp4|mkv|avi|mov|webm)(\?|$)/i', $url)) {
        return false;
    }
    return true;
}

/** Name/id search: substring with word-ish boundaries so "ITV" does not match every "*iTV" id. */
function iptv_channel_matches_query($ch, $q) {
    $q = trim((string)$q);
    if ($q === '') return true;
    $fields = array(
        isset($ch['name']) ? $ch['name'] : '',
        isset($ch['id']) ? $ch['id'] : '',
        isset($ch['tvgId']) ? $ch['tvgId'] : '',
        isset($ch['group']) ? $ch['group'] : '',
        isset($ch['sourceFeedName']) ? $ch['sourceFeedName'] : '',
    );
    $pattern = '/(^|[^A-Za-z0-9])' . preg_quote($q, '/') . '([^A-Za-z0-9]|$)/i';
    foreach ($fields as $f) {
        if ($f === '') continue;
        if (stripos($f, $q) === 0) return true;
        if (preg_match($pattern, $f)) return true;
    }
    return false;
}

function iptv_cache_path_feed($feedId) {
    $safe = preg_replace('/[^a-z0-9._-]+/i', '-', strtolower((string)$feedId));
    if ($safe === '') $safe = 'feed';
    return iptv_cache_dir() . '/feed-' . $safe . '.m3u';
}

/**
 * Legacy cache paths for iptv-org country/category subsets (optional).
 */
function iptv_cache_path($kind, $key = '') {
    $kind = strtolower(trim((string)$kind));
    if ($kind === 'master' || $kind === 'index' || $kind === 'all' || $kind === 'feed') {
        return iptv_cache_path_feed($key !== '' ? $key : 'iptv-org');
    }
    $safe = preg_replace('/[^a-z0-9_-]+/i', '', strtolower($key));
    return iptv_cache_dir() . '/' . $kind . '-' . $safe . '.m3u';
}

function iptv_playlist_url($kind, $key = '') {
    $kind = strtolower(trim((string)$kind));
    if ($kind === 'feed') {
        $state = iptv_load();
        $f = iptv_feed_by_id($state, $key);
        if (!$f) throw new InvalidArgumentException('Unknown feed: ' . $key);
        return $f['url'];
    }
    if ($kind === 'master' || $kind === 'index' || $kind === 'all') {
        $state = iptv_load();
        $f = iptv_feed_by_id($state, 'iptv-org');
        if ($f) return $f['url'];
        return 'https://iptv-org.github.io/iptv/index.m3u';
    }
    $key = strtolower(preg_replace('/[^a-z0-9_-]+/i', '', $key));
    if ($key === '') {
        throw new InvalidArgumentException('Missing playlist key');
    }
    if ($kind === 'country') {
        return 'https://iptv-org.github.io/iptv/countries/' . $key . '.m3u';
    }
    if ($kind === 'category') {
        return 'https://iptv-org.github.io/iptv/categories/' . $key . '.m3u';
    }
    if ($kind === 'language') {
        return 'https://iptv-org.github.io/iptv/languages/' . $key . '.m3u';
    }
    throw new InvalidArgumentException('Unknown playlist kind');
}

function iptv_refresh_m3u_cache($url, $path, $maxAge, $forceRefresh) {
    if (!$forceRefresh && is_file($path) && time() - filemtime($path) < $maxAge) return;
    $lock = fopen($path . '.lock', 'c');
    if (!$lock) throw new RuntimeException('Could not lock IPTV playlist cache.');
    $temporary = null;
    try {
        if (!flock($lock, LOCK_EX)) throw new RuntimeException('Could not lock IPTV playlist cache.');
        clearstatcache(true, $path);
        if (!$forceRefresh && is_file($path) && time() - filemtime($path) < $maxAge) return;
        $temporary = $path . '.' . bin2hex(random_bytes(8)) . '.tmp';
        $downloaded = false;
        try { $downloaded = NodeDownloads::playlist($url, $temporary); } catch (RuntimeException $ignored) {}
        if (!$downloaded && function_exists('curl_init')) {
            $file = fopen($temporary, 'wb');
            if (!$file) throw new RuntimeException('Could not write IPTV playlist cache.');
            $curl = curl_init($url);
            try {
                curl_setopt_array($curl, [CURLOPT_FILE=>$file, CURLOPT_FOLLOWLOCATION=>true, CURLOPT_CONNECTTIMEOUT=>8,
                    CURLOPT_TIMEOUT=>60, CURLOPT_USERAGENT=>'Vaultcast/' . STREAM_VERSION . ' (+iptv)',
                    CURLOPT_SSL_VERIFYPEER=>true, CURLOPT_HTTPHEADER=>['Accept: */*']]);
                $downloaded = curl_exec($curl) !== false && (int)curl_getinfo($curl, CURLINFO_HTTP_CODE) < 400;
            } finally { curl_close($curl); fclose($file); }
        } elseif (!$downloaded) {
            $body = iptv_http_get($url, 60);
            $downloaded = file_put_contents($temporary, $body) === strlen($body);
        }
        if (!$downloaded || !rename($temporary, $path)) throw new RuntimeException('IPTV playlist refresh failed.');
        clearstatcache(true, $path);
    } finally {
        if ($temporary !== null && is_file($temporary)) @unlink($temporary);
        fclose($lock);
    }
}

function iptv_fetch_feed_body($feed, $maxAge = 86400, $forceRefresh = false) {
    $path = iptv_cache_path_feed($feed['id']);
    iptv_refresh_m3u_cache($feed['url'], $path, $maxAge, $forceRefresh);
    return file_get_contents($path);
}

function iptv_fetch_playlist($kind, $key = '', $maxAge = 86400, $forceRefresh = false) {
    $kind = strtolower(trim((string)$kind));
    $path = iptv_cache_path($kind, $key);
    iptv_refresh_m3u_cache(iptv_playlist_url($kind, $key), $path, $maxAge, $forceRefresh);
    return file_get_contents($path);
}

function iptv_cache_meta_feed($feedId) {
    $path = iptv_cache_path_feed($feedId);
    if (!is_file($path)) {
        return array('cached' => false, 'path' => $path, 'ageSec' => null, 'bytes' => 0, 'mtime' => null);
    }
    $mtime = filemtime($path);
    return array(
        'cached' => true,
        'path' => $path,
        'ageSec' => time() - $mtime,
        'bytes' => filesize($path),
        'mtime' => gmdate('c', $mtime),
    );
}

function iptv_cache_meta($kind, $key = '') {
    $kind = strtolower(trim((string)$kind));
    if ($kind === 'feed' || $kind === 'master' || $kind === 'index' || $kind === 'all') {
        return iptv_cache_meta_feed($key !== '' ? $key : 'iptv-org');
    }
    $path = iptv_cache_path($kind, $key);
    if (!is_file($path)) {
        return array('cached' => false, 'path' => $path, 'ageSec' => null, 'bytes' => 0, 'mtime' => null);
    }
    $mtime = filemtime($path);
    return array(
        'cached' => true,
        'path' => $path,
        'ageSec' => time() - $mtime,
        'bytes' => filesize($path),
        'mtime' => gmdate('c', $mtime),
    );
}

function iptv_attr($line, $name) {
    if (preg_match('/' . preg_quote($name, '/') . '="([^"]*)"/', $line, $m)) {
        return $m[1];
    }
    return '';
}

function iptv_parse_m3u($text) {
    return iptv_parse_m3u_lines(preg_split("/\r\n|\n|\r/", $text));
}

function iptv_m3u_file_lines($path) {
    $file = fopen($path, 'rb');
    if (!$file) throw new RuntimeException('Could not open IPTV playlist cache.');
    $tail = '';
    try {
        while (!feof($file)) {
            $chunk = fread($file, 65536);
            if ($chunk === false) throw new RuntimeException('Could not read IPTV playlist cache.');
            $lines = preg_split('/[\r\n]/', $tail . $chunk);
            $tail = array_pop($lines);
            foreach ($lines as $line) yield $line;
        }
        if ($tail !== '') yield $tail;
    } finally {
        fclose($file);
    }
}

function iptv_parse_m3u_lines(iterable $lines) {
    $out = array();
    $epgUrls = array();
    $pending = null;
    foreach ($lines as $line) {
        $line = trim($line);
        if ($line === '') continue;
        if (stripos($line, '#EXTM3U') === 0) {
            if (preg_match('/(?:url-tvg|x-tvg-url)="([^"]+)"/i', $line, $m)) {
                foreach (preg_split('/\s*,\s*/', $m[1]) as $u) {
                    $u = trim($u);
                    if ($u !== '') $epgUrls[] = $u;
                }
            }
            continue;
        }
        if (stripos($line, '#EXTINF:') === 0) {
            $comma = strrpos($line, ',');
            $name = $comma !== false ? trim(substr($line, $comma + 1)) : '';
            $tvgId = iptv_attr($line, 'tvg-id');
            $logo = iptv_attr($line, 'tvg-logo');
            $group = iptv_attr($line, 'group-title');
            $country = iptv_attr($line, 'tvg-country');
            $ua = iptv_attr($line, 'http-user-agent');
            $ref = iptv_attr($line, 'http-referrer');
            if ($ref === '') $ref = iptv_attr($line, 'referrer');
            $channelId = $tvgId;
            $feed = '';
            if (strpos($tvgId, '@') !== false) {
                $parts = explode('@', $tvgId, 2);
                $channelId = $parts[0];
                $feed = isset($parts[1]) ? $parts[1] : '';
            }
            $pending = array(
                'id' => $channelId !== '' ? $channelId : ('stream-' . substr(sha1($name . $logo), 0, 10)),
                'tvgId' => $tvgId,
                'country' => $country,
                'feed' => $feed,
                'name' => $name,
                'logo' => $logo,
                'group' => $group,
                'userAgent' => $ua !== '' ? $ua : null,
                'referrer' => $ref !== '' ? $ref : null,
                'url' => '',
                'quality' => '',
                'labels' => array(),
            );
            if (preg_match('/\((\d+p|HD|SD|FHD|4K)\)/i', $name, $qm)) {
                $pending['quality'] = $qm[1];
            }
            if (preg_match_all('/\[([^\]]+)\]/', $name, $lm)) {
                $pending['labels'] = $lm[1];
            }
            continue;
        }
        if ($line[0] === '#') continue;
        if ($pending) {
            $pending['url'] = $line;
            $out[] = $pending;
            $pending = null;
        }
    }
    return array('channels' => $out, 'epgUrls' => array_values(array_unique($epgUrls)));
}

/** ISO country from tvg-country or the iptv-org tvg-id suffix (BBCOne.uk@HD -> UK). */
function iptv_channel_country($ch, $line = '') {
    $c = strtoupper(trim(explode(';', (string)($ch['country'] ?? ''))[0]));
    if (!preg_match('/^(?:[A-Z]{2}|INT)$/D', $c)) {
        $id = explode('@', (string)($ch['tvgId'] ?? $ch['id'] ?? ''), 2)[0];
        $c = preg_match('/\.([a-z]{2})$/i', $id, $m) ? strtoupper($m[1]) : '';
    }
    return $c === 'UK' ? 'GB' : $c;
}

function iptv_channel_categories($group) {
    $out = array();
    foreach (preg_split('/\s*;\s*/', (string)$group) as $g) {
        $g = trim($g);
        if ($g !== '' && strcasecmp($g, 'Undefined') !== 0) $out[] = $g;
    }
    return $out;
}

/**
 * Parsed + enriched channel list for a feed, cached as JSON next to the raw playlist so a
 * 10k-entry source (iptv-org) is parsed once per download, not on every browse page.
 */
function iptv_feed_index($feed, $forceRefresh = false) {
    if (($feed['type'] ?? '') === 'stalker') {
        return StalkerLiveBrowse::lineupIndex($feed);
    }
    $raw = iptv_cache_path_feed($feed['id']);
    iptv_refresh_m3u_cache($feed['url'], $raw, 86400, $forceRefresh);
    return iptv_playlist_index($raw,$forceRefresh);
}

function iptv_playlist_index(string $raw, bool $forceRefresh): array {
    $path=$raw.'.index.json';
    $read=static function(string $sig) use($path): ?array {
        if(!is_file($path))return null;
        $index=json_decode((string)@file_get_contents($path),true);
        return is_array($index) && ($index['sig']??'')===$sig && isset($index['channels'],$index['epgUrls'])?$index:null;
    };
    $sig='v2:'.filemtime($raw).':'.filesize($raw);
    if(!$forceRefresh && ($index=$read($sig))!==null)return $index;

    $lock=@fopen($path.'.lock','c');
    if(!$lock || !flock($lock,LOCK_EX))throw new RuntimeException('Could not lock IPTV playlist index.');
    $temporary=$path.'.'.bin2hex(random_bytes(6)).'.tmp';
    try {
        clearstatcache(true,$raw);
        $sig='v2:'.filemtime($raw).':'.filesize($raw);
        if(!$forceRefresh && ($index=$read($sig))!==null)return $index;

        $worker=STREAM_ROOT.'/src/Workers/playlist-index.js';
        $node=is_file($worker)?Process::nodeBinary():null;
        if($node!==null){
            $ack=Process::capture([$node,$worker,$raw,$temporary,$sig],60);
            clearstatcache(true,$raw);
            $currentSig='v2:'.filemtime($raw).':'.filesize($raw);
            if($ack==="indexed\n" && $sig===$currentSig && @rename($temporary,$path) && ($index=$read($sig))!==null)return $index;
            $sig=$currentSig;
            @unlink($temporary);
        }
        $parsed=iptv_parse_m3u_lines(iptv_m3u_file_lines($raw));
        foreach($parsed['channels'] as &$channel){
            $channel['country']=iptv_channel_country($channel);
            $channel['categories']=iptv_channel_categories($channel['group']);
        }
        unset($channel);
        $index=['sig'=>$sig,'builtAt'=>gmdate('c'),'channels'=>$parsed['channels'],'epgUrls'=>$parsed['epgUrls']];
        $payload=json_encode($index,JSON_UNESCAPED_SLASHES|JSON_UNESCAPED_UNICODE|JSON_INVALID_UTF8_SUBSTITUTE);
        if($payload!==false && @file_put_contents($temporary,$payload,LOCK_EX)===strlen($payload))@rename($temporary,$path);
        return $index;
    } finally {
        @unlink($temporary);
        fclose($lock);
    }
}

/** Count values for browse filters (countries / categories) across rows. */
function iptv_facets($rows) {
    $countries = array(); $cats = array();
    foreach ($rows as $ch) {
        $c = isset($ch['country']) ? $ch['country'] : '';
        $countries[$c === '' ? '?' : $c] = ($countries[$c === '' ? '?' : $c] ?? 0) + 1;
        foreach ((isset($ch['categories']) ? $ch['categories'] : array()) as $g) $cats[$g] = ($cats[$g] ?? 0) + 1;
    }
    arsort($countries); arsort($cats);
    $f = function ($m) { $o = array(); foreach ($m as $k => $n) $o[] = array('key' => (string)$k, 'count' => $n); return $o; };
    return array('countries' => $f($countries), 'categories' => $f($cats));
}

/**
 * Resolve which feeds to browse. $feedId: 'all' | feed id | empty (uses activeFeedId).
 */
function iptv_resolve_browse_feeds($opts, $state = null) {
    if ($state === null) $state = iptv_load();
    $feedId = isset($opts['feed']) ? trim((string)$opts['feed']) : '';
    if ($feedId === '') {
        $feedId = isset($state['activeFeedId']) ? $state['activeFeedId'] : 'all';
    }
    // Legacy kind=master → treat as active / iptv-org feed
    $kind = isset($opts['kind']) ? strtolower(trim($opts['kind'])) : '';
    if ($feedId === '' && ($kind === 'master' || $kind === 'index')) {
        $feedId = iptv_feed_by_id($state, 'iptv-org') ? 'iptv-org' : (isset($state['feeds'][0]['id']) ? $state['feeds'][0]['id'] : 'all');
    }
    if ($feedId === 'all') {
        return array('mode' => 'all', 'feeds' => array_values(array_filter(iptv_enabled_feeds($state),static function($f){return ($f['type'] ?? '')!=='stalker';})), 'feedId' => 'all');
    }
    $f = iptv_feed_by_id($state, $feedId);
    if (!$f) {
        throw new InvalidArgumentException('Unknown feed: ' . $feedId);
    }
    return array('mode' => 'one', 'feeds' => array($f), 'feedId' => $feedId);
}

function iptv_browse($opts) {
    $state = iptv_load();
    $requestedFeed=trim((string)($opts['feed'] ?? ''));
    if ($requestedFeed==='') $requestedFeed=$state['activeFeedId'] ?? 'all';
    foreach ($state['feeds'] as $feed) {
        if (($feed['type'] ?? '')==='stalker' && !empty($feed['enabled']) && $requestedFeed===$feed['id']) { Permissions::require('iptv_manage'); break; }
    }
    $kind = isset($opts['kind']) ? strtolower(trim($opts['kind'])) : '';
    $key = isset($opts['key']) ? $opts['key'] : '';
    $q = isset($opts['q']) ? trim($opts['q']) : '';
    $group = isset($opts['group']) ? trim($opts['group']) : '';
    $limit = isset($opts['limit']) ? max(1, min(200, (int)$opts['limit'])) : 80;
    $offset = isset($opts['offset']) ? max(0, (int)$opts['offset']) : 0;
    $hlsOnly = !isset($opts['hlsOnly']) || $opts['hlsOnly'];
    $activeOnly = !empty($opts['activeOnly']);
    $forceRefresh = !empty($opts['refresh']);

    // Legacy country/category browse (iptv-org CDN subsets)
    if ($kind === 'country' || $kind === 'category' || $kind === 'language') {
        if ($key === '') $key = ($kind === 'category') ? 'news' : 'uk';
        $source = iptv_playlist_url($kind, $key);
        $raw = iptv_cache_path($kind, $key);
        iptv_refresh_m3u_cache($source, $raw, 86400, $forceRefresh);
        $parsed = iptv_playlist_index($raw,$forceRefresh);
        $cache = iptv_cache_meta($kind, $key);
        $feedId = $kind;
        $feedLabel = $kind . '/' . $key;
        $channelsRaw = $parsed['channels'];
        foreach ($channelsRaw as &$ch) {
            $ch['sourceFeedId'] = $feedId;
            $ch['sourceFeedName'] = $feedLabel;
        }
        unset($ch);
        $epgUrls = $parsed['epgUrls'];
        $sources = array($source);
    } else {
        $resolved = iptv_resolve_browse_feeds($opts, $state);
        $feedErrors = array();
        $channelsRaw = array();
        $epgUrls = array();
        $sources = array();
        $seenUrl = array();
        $cacheParts = array();
        foreach ($resolved['feeds'] as $feed) {
            try {
                $parsed = iptv_feed_index($feed, $forceRefresh);
            } catch (Exception $e) {
                $feedErrors[$feed['id']] = $e->getMessage();
                continue;
            }
            $sources[] = $feed['url'];
            $cacheParts[$feed['id']] = iptv_cache_meta_feed($feed['id']);
            foreach ($parsed['epgUrls'] as $u) $epgUrls[] = $u;
            foreach ($parsed['channels'] as $ch) {
                $ch['sourceFeedId'] = $feed['id'];
                $ch['sourceFeedName'] = $feed['name'];
                $u = isset($ch['url']) ? $ch['url'] : '';
                if ($u !== '' && isset($seenUrl[$u])) continue;
                if ($u !== '') $seenUrl[$u] = true;
                $channelsRaw[] = $ch;
            }
        }
        $epgUrls = array_values(array_unique($epgUrls));
        $feedId = $resolved['feedId'];
        $cache = count($cacheParts) === 1 ? reset($cacheParts) : array('feeds' => $cacheParts);
        $source = count($sources) === 1 ? $sources[0] : ('all:' . count($sources) . ' feeds');
        $kind = 'feed';
        $key = $feedId;
    }

    $fav = $state;
    $favIds = array();
    foreach ($fav['channels'] as $c) {
        $favIds[$c['id'] . '|' . (isset($c['tvgId']) ? $c['tvgId'] : '')] = true;
        $favIds[$c['id']] = true;
    }

    $country = isset($opts['country']) ? strtoupper(trim((string)$opts['country'])) : '';
    if ($country === 'UK') $country = 'GB';
    $category = isset($opts['category']) ? trim((string)$opts['category']) : '';
    $rows = array();
    $facetRows = array();
    foreach ($channelsRaw as $ch) {
        if (!isset($ch['country'])) $ch['country'] = iptv_channel_country($ch);
        if (!isset($ch['categories'])) $ch['categories'] = iptv_channel_categories($ch['group']);
        if ($hlsOnly && !iptv_url_likely_hls($ch['url']) && strpos($ch['url'], '/api/live/stalker_stream?') === false) {
            continue;
        }
        if ($group !== '' && stripos($ch['group'], $group) === false) {
            continue;
        }
        if ($q !== '' && !iptv_channel_matches_query($ch, $q)) {
            continue;
        }
        $facetRows[] = $ch;
        if ($country !== '' && ($country === '?' ? $ch['country'] !== '' : $ch['country'] !== $country)) continue;
        if ($category !== '' && !in_array(strtolower($category), array_map('strtolower', $ch['categories']), true)) continue;
        $ch['inLineup'] = isset($favIds[$ch['id']]) || isset($favIds[$ch['id'] . '|' . $ch['tvgId']]);
        $rows[] = $ch;
    }

    // status lookup only for the page we return when no status filter is active (big feeds)
    if (!$activeOnly) {
        $page = iptv_attach_status(array_slice($rows, $offset, $limit));
        array_splice($rows, $offset, count($page), $page);
    } else {
        $rows = iptv_attach_status($rows);
    }
    if ($activeOnly) {
        $filtered = array();
        foreach ($rows as $ch) {
            if (isset($ch['streamStatus']) && $ch['streamStatus'] === 'bad') continue;
            $filtered[] = $ch;
        }
        $rows = $filtered;
    }

    $total = count($rows);
    $slice = array_slice($rows, $offset, $limit);
    return array(
        'ok' => true,
        'kind' => $kind !== '' ? $kind : 'feed',
        'key' => $key,
        'feed' => isset($feedId) ? $feedId : $key,
        'q' => $q,
        'group' => $group,
        'activeOnly' => $activeOnly,
        'refreshed' => $forceRefresh,
        'total' => $total,
        'offset' => $offset,
        'limit' => $limit,
        'playlistEpgUrls' => $epgUrls,
        'channels' => $slice,
        'country' => $country,
        'category' => $category,
        'facets' => iptv_facets($facetRows),
        'feedErrors' => isset($feedErrors) ? $feedErrors : array(),
        'source' => $source,
        'sources' => $sources,
        'cache' => $cache,
        'activeFeedId' => isset($state['activeFeedId']) ? $state['activeFeedId'] : 'all',
        'feeds' => array_map('stalker_public_feed', $state['feeds']),
    );
}

function iptv_find_fav($state, $id) {
    foreach ($state['channels'] as $ch) {
        if ($ch['id'] === $id || (isset($ch['tvgId']) && $ch['tvgId'] === $id)) {
            return $ch;
        }
    }
    return null;
}

function iptv_normalize_channel($incoming) {
    if (!is_array($incoming)) {
        throw new InvalidArgumentException('Invalid channel');
    }
    $url = isset($incoming['url']) ? trim($incoming['url']) : '';
    $name = isset($incoming['name']) ? trim($incoming['name']) : '';
    if ($url === '' || $name === '') {
        throw new InvalidArgumentException('Channel needs name and url');
    }
    $portalChannel = false;
    $query = []; parse_str((string)parse_url($url, PHP_URL_QUERY), $query);
    if (!empty($query['feed']) && !empty($query['channel']) && $url === stalker_channel_url((string)$query['feed'],(string)$query['channel'])) {
        // Preserve saved channels even while their provider is offline or removed.
        $portalChannel = true;
    }
    if (!$portalChannel && !preg_match('#^https?://#i', $url)) {
        throw new InvalidArgumentException('Channel url must be http(s)');
    }
    $tvgId = isset($incoming['tvgId']) ? trim($incoming['tvgId']) : '';
    $id = isset($incoming['id']) ? trim($incoming['id']) : '';
    if ($id === '' && $tvgId !== '') {
        $id = strpos($tvgId, '@') !== false ? explode('@', $tvgId, 2)[0] : $tvgId;
    }
    if ($id === '') {
        $id = 'iptv-' . substr(sha1($url), 0, 12);
    }
    $id = preg_replace('/[^A-Za-z0-9._@-]+/', '', $id);
    return array(
        'id' => $id,
        'tvgId' => $tvgId,
        'country' => iptv_channel_country(['country' => $incoming['country'] ?? '', 'tvgId' => $tvgId, 'id' => $id]),
        'epgId' => mb_substr(trim((string)($incoming['epgId'] ?? '')),0,240),
        'feed' => isset($incoming['feed']) ? $incoming['feed'] : '',
        'sourceFeedId' => isset($incoming['sourceFeedId']) ? $incoming['sourceFeedId'] : '',
        'name' => $name,
        'logo' => isset($incoming['logo']) ? $incoming['logo'] : '',
        'group' => isset($incoming['group']) ? $incoming['group'] : '',
        'url' => $url,
        'quality' => isset($incoming['quality']) ? $incoming['quality'] : '',
        'labels' => isset($incoming['labels']) && is_array($incoming['labels']) ? $incoming['labels'] : array(),
        'userAgent' => !empty($incoming['userAgent']) ? $incoming['userAgent'] : null,
        'referrer' => !empty($incoming['referrer']) ? $incoming['referrer'] : null,
        'enabled' => !isset($incoming['enabled']) || !!$incoming['enabled'],
        'addedAt' => isset($incoming['addedAt']) ? $incoming['addedAt'] : gmdate('c'),
    );
}

function iptv_add_channel($incoming) {
    $state = iptv_load();
    $ch = iptv_normalize_channel($incoming);
    $found = false;
    foreach ($state['channels'] as $i => $existing) {
        if ($existing['id'] === $ch['id'] && (string)(isset($existing['tvgId']) ? $existing['tvgId'] : '') === (string)$ch['tvgId']) {
            $ch['addedAt'] = isset($existing['addedAt']) ? $existing['addedAt'] : $ch['addedAt'];
            if(!array_key_exists('epgId',$incoming))$ch['epgId']=$existing['epgId'] ?? '';
            $state['channels'][$i] = $ch;
            $found = true;
            break;
        }
        if ($existing['id'] === $ch['id'] && $ch['tvgId'] === '') {
            $ch['addedAt'] = isset($existing['addedAt']) ? $existing['addedAt'] : $ch['addedAt'];
            if(!array_key_exists('epgId',$incoming))$ch['epgId']=$existing['epgId'] ?? '';
            $state['channels'][$i] = $ch;
            $found = true;
            break;
        }
    }
    if (!$found) {
        $state['channels'][] = $ch;
    }
    iptv_save($state);
    return array('ok' => true, 'channel' => $ch, 'count' => count($state['channels']));
}

function iptv_remove_channel($id) {
    $state = iptv_load();
    $before = count($state['channels']);
    $state['channels'] = array_values(array_filter($state['channels'], function ($c) use ($id) {
        return !($c['id'] === $id || (isset($c['tvgId']) && $c['tvgId'] === $id));
    }));
    iptv_save($state);
    return array('ok' => true, 'removed' => $before - count($state['channels']), 'count' => count($state['channels']));
}

function iptv_update_meta($incoming) {
    $state = iptv_load();
    $oldFeeds=$state['feeds'];
    $oldGuideSettings = [iptv_live_feeds($state), $state['epgUrls']];
    if (isset($incoming['epgUrls']) && is_array($incoming['epgUrls'])) {
        $urls = array();
        foreach ($incoming['epgUrls'] as $u) {
            $u = trim((string)$u);
            if ($u !== '' && preg_match('#^https?://#i', $u)) $urls[] = $u;
        }
        $state['epgUrls'] = array_values(array_unique($urls));
    }
    if (isset($incoming['defaultCountry'])) {
        $state['defaultCountry'] = strtolower(preg_replace('/[^a-z]/i', '', $incoming['defaultCountry']));
    }
    if (isset($incoming['numberStart'])) {
        $state['numberStart'] = max(1, (int)$incoming['numberStart']);
    }
    if (isset($incoming['feeds']) && is_array($incoming['feeds'])) {
        $norm = array();
        $seen = array();
        foreach ($incoming['feeds'] as $f) {
            $old = iptv_feed_by_id($state, (string)($f['id'] ?? ''));
            if ($old && ($f['type'] ?? '') === 'stalker' && empty($f['replaceCredentials'])) {
                foreach (['mac','username','password','serial','deviceId','deviceId2'] as $secret) {
                    if (!isset($f[$secret]) || $f[$secret] === '') $f[$secret] = $old[$secret] ?? '';
                }
            }
            $nf = iptv_normalize_feed($f);
            $base = $nf['id'];
            $n = 2;
            while (isset($seen[$nf['id']])) {
                $nf['id'] = $base . '-' . $n;
                $n++;
            }
            $seen[$nf['id']] = true;
            $norm[] = $nf;
        }
        // zero sources is allowed; removed defaults stay removed (seededDefaults is kept)
        $state['feeds'] = $norm;
    }
    if (isset($incoming['activeFeedId'])) {
        $aid = trim((string)$incoming['activeFeedId']);
        if ($aid === '') $aid = 'all';
        if ($aid !== 'all') {
            $ok = false;
            foreach ($state['feeds'] as $f) {
                if ($f['id'] === $aid) { $ok = true; break; }
            }
            if (!$ok) throw new InvalidArgumentException('activeFeedId not in feeds: ' . $aid);
        }
        $state['activeFeedId'] = $aid;
    }
    if (isset($incoming['lineupFeedId'])) {
        $id = trim((string)$incoming['lineupFeedId']);
        $feed = $id !== '' ? iptv_feed_by_id($state, $id) : null;
        if ($id !== '' && (!$feed || ($feed['type'] ?? '') === 'stalker')) throw new InvalidArgumentException('Select an M3U feed for the live lineup.');
        $state['lineupFeedId'] = $id;
    }
    if (isset($incoming['lineupOrder'])) {
        if (!in_array($incoming['lineupOrder'], ['uk','source'], true)) throw new InvalidArgumentException('Invalid lineup order.');
        $state['lineupOrder'] = $incoming['lineupOrder'];
    }
    if (isset($incoming['channels']) && is_array($incoming['channels'])) {
        $norm = array();
        foreach ($incoming['channels'] as $c) {
            $norm[] = iptv_normalize_channel($c);
        }
        $state['channels'] = $norm;
    }
    iptv_save($state);
    if ($oldGuideSettings !== [iptv_live_feeds($state), $state['epgUrls']]) {
        try { LiveGuideCache::queueEpg(false, true); }
        catch (Throwable $error) { error_log('Could not queue IPTV guide refresh.'); }
    }
    if(isset($incoming['feeds']))StalkerCatalogues::connectionsChanged($oldFeeds,$state['feeds']);
    return array('ok' => true, 'iptv' => stalker_public_state($state));
}

/** Give the main UK services priority within each guide group. */
function iptv_uk_lineup_priority(array $channel): int {
    $name = trim((string)($channel['name'] ?? ''));
    $name = preg_replace('/\s*[\[(](?:\d+p|HD|SD|FHD|4K|UK|United Kingdom|Geo-blocked|Not 24\/7)[\])]/i', '', $name);
    $name = trim(preg_replace('/\s+(?:HD|SD|FHD|4K)$/i', '', trim($name)));
    if (preg_match('/^BBC\s*(?:One|1)(?:\s+London)?$/i', $name)) return 0;
    if (preg_match('/^BBC\s*(?:Two|2)$/i', $name)) return 1;
    if (preg_match('/^ITV\s*1(?:\s+London)?$/i', $name)) return 2;
    if (preg_match('/^Channel\s*4$/i', $name)) return 3;
    if (preg_match('/^(?:Channel\s*5|Five|5)$/i', $name)) return 4;
    return 100;
}

/** Small index of the last programme end time for each XMLTV channel ID. */
function iptv_guide_coverage($programs = null): array {
    $dir = STREAM_DATA . '/live/epg_cache';
    $index = $dir . '/favourites.json';
    $summary = $dir . '/coverage.json';
    $signature = is_file($index) ? filemtime($index) . ':' . filesize($index) : '';
    if ($programs === null) {
        if ($signature === '') return [];
        $saved = is_file($summary) ? json_decode((string)@file_get_contents($summary), true) : null;
        if (is_array($saved) && ($saved['signature'] ?? null) === $signature) return $saved['ends'] ?? [];
        $data = json_decode((string)@file_get_contents($index), true);
        $programs = $data['programs'] ?? [];
    }
    $ends = [];
    foreach ($programs as $id => $rows) {
        foreach ($rows as $row) {
            $end = (int)($row['endUnix'] ?? 0);
            if ($end > ($ends[$id] ?? 0)) $ends[$id] = $end;
        }
    }
    $temporary = $summary . '.' . bin2hex(random_bytes(4));
    $encoded = json_encode(['signature' => $signature, 'ends' => $ends]);
    if ($encoded !== false && @file_put_contents($temporary, $encoded, LOCK_EX) !== false) {
        if (!@rename($temporary, $summary)) @unlink($temporary);
    }
    return $ends;
}

/** Sky UK Glass/Stream guide positions, from Sky's published channel list.
 * https://www.sky.com/help/articles/tv-channel-list-sky-glass
 * Exact normalized names avoid assigning a slot to unrelated +1 or streaming variants.
 */
function iptv_sky_uk_number(array $channel): int {
    if (iptv_channel_country($channel) !== 'GB') return 0;
    static $slots = [
        '4seven' => 163,
        '5' => 105,
        '5action' => 166,
        '5drama' => 165,
        '5star' => 128,
        '5usa' => 129,
        'aajtak' => 716,
        'animalplanet' => 141,
        'arydigital' => 724,
        'aryworld' => 725,
        'b4umovies' => 711,
        'b4umusic' => 712,
        'babytv' => 212,
        'bbcalba' => 174,
        'bbcfour' => 119,
        'bbcnews' => 502,
        'bbcone' => 101,
        'bbconechannelislands' => 963,
        'bbconeeast' => 958,
        'bbconeeastmidlands' => 957,
        'bbconeeastyorkslincs' => 955,
        'bbconelon' => 951,
        'bbconelondon' => 951,
        'bbconelondonhd' => 951,
        'bbconenortheastcumbria' => 952,
        'bbconenorthernireland' => 966,
        'bbconenorthwest' => 953,
        'bbconescotland' => 964,
        'bbconesouth' => 961,
        'bbconesoutheast' => 959,
        'bbconesouthwest' => 962,
        'bbconewales' => 965,
        'bbconewest' => 960,
        'bbconewestmidlands' => 956,
        'bbconeyorkshire' => 954,
        'bbcparliament' => 503,
        'bbcscotland' => 173,
        'bbcthree' => 118,
        'bbctwo' => 102,
        'bbctwoengland' => 967,
        'bbctwonorthernireland' => 969,
        'bbctwowales' => 968,
        'billiards' => 1021,
        'blaze' => 169,
        'bloomberg' => 505,
        'boomerang' => 210,
        'britasia' => 742,
        'cartoonito' => 211,
        'cartoonnetwork' => 209,
        'cbbc' => 201,
        'cbeebies' => 202,
        'challenge' => 159,
        'channel4' => 104,
        'channel5' => 105,
        'clublandtv' => 354,
        'cnbc' => 504,
        'cnninternational' => 506,
        'colors' => 708,
        'colorsgujarati' => 710,
        'colorsrishtey' => 709,
        'comedycentral' => 135,
        'comedyxtra' => 136,
        'crimeinvestigation' => 142,
        'cula4' => 214,
        'discovery' => 138,
        'discoveryhistory' => 147,
        'discoveryscience' => 148,
        'discoveryturbo' => 146,
        'disneycinema' => 305,
        'disneyjr' => 204,
        'dmax' => 151,
        'e4' => 126,
        'e4extra' => 164,
        'emergency247' => 1005,
        'euronews' => 510,
        'film4' => 312,
        'foodnetwork' => 152,
        'france24' => 512,
        'gbnews' => 509,
        'geonews' => 722,
        'geotv' => 723,
        'ginxesportstv' => 417,
        'greataction' => 317,
        'greatbritishmenu' => 1022,
        'greatmystery' => 318,
        'greatromance' => 319,
        'greattv' => 167,
        'homesunderthehammer' => 1023,
        'humeurope' => 721,
        'humnews' => 720,
        'id' => 140,
        'itv' => 103,
        'itv1' => 103,
        'itv1stvutv' => 103,
        'itv2' => 122,
        'itv3' => 123,
        'itv4' => 124,
        'itvquiz' => 125,
        'legend' => 156,
        'legendxtra' => 316,
        'lfctv' => 419,
        'more4' => 127,
        'movies24' => 313,
        'mtv' => 137,
        'mutv' => 418,
        'mysteryx' => 143,
        'nationalgeographic' => 144,
        'nationalgeographicwild' => 145,
        'nbcnewsnow' => 1020,
        'ndtvworld' => 511,
        'nickelodeon' => 205,
        'nickjr' => 207,
        'nickjrtoo' => 208,
        'nicktoons' => 206,
        'now70s' => 355,
        'now80s' => 356,
        'now90s00s' => 357,
        'nowrock' => 358,
        'pbsamerica' => 170,
        'pick' => 1004,
        'ptcpunjabi' => 740,
        'quest' => 149,
        'questred' => 150,
        'qvc' => 601,
        'qvcbeauty' => 603,
        'qvcextra' => 604,
        'qvcstyle' => 602,
        'really' => 153,
        'rteone' => 172,
        'rtetwo' => 173,
        'rtkidsjr' => 213,
        's4c' => 172,
        'skyaction' => 306,
        'skyartistoftheyear' => 1006,
        'skyarts' => 112,
        'skyatlantic' => 108,
        'skycomedy' => 109,
        'skycrime' => 111,
        'skydocumentaries' => 110,
        'skydrama' => 310,
        'skyfamily' => 304,
        'skygreats' => 307,
        'skyhistory' => 115,
        'skyhits' => 303,
        'skykids' => 203,
        'skymix' => 158,
        'skynature' => 113,
        'skynews' => 501,
        'skynewsarabia' => 750,
        'skynewsuk' => 501,
        'skyone' => 106,
        'skypremiere' => 301,
        'skyscifi' => 114,
        'skyscifihorror' => 311,
        'skyselect' => 302,
        'skysports' => 404,
        'skysportsaction' => 410,
        'skysportsclassics' => 1001,
        'skysportscricket' => 405,
        'skysportsf1' => 407,
        'skysportsf1uhd' => 902,
        'skysportsfootball' => 403,
        'skysportsgolf' => 406,
        'skysportsmainevent' => 401,
        'skysportsmaineventultrahdr' => 901,
        'skysportsmix' => 412,
        'skysportsnews' => 409,
        'skysportspremierleague' => 402,
        'skysportsracing' => 411,
        'skysportsstories' => 1003,
        'skysportstennis' => 408,
        'skysportsvault' => 1002,
        'skythriller' => 309,
        'skywitness' => 107,
        'sonymax' => 705,
        'sonymax2' => 707,
        'sonysab' => 706,
        'sonytv' => 704,
        'starbharat' => 701,
        'stargold' => 703,
        'starplus' => 702,
        'stv' => 103,
        'tg4' => 174,
        'tlc' => 139,
        'tntsports1' => 413,
        'tntsports2' => 414,
        'tntsports3' => 415,
        'tntsports4' => 416,
        'tntultimate' => 493,
        'togethertv' => 171,
        'truecrime' => 155,
        'truecrimextra' => 157,
        'ualibi' => 120,
        'udave' => 130,
        'udrama' => 132,
        'ueden' => 134,
        'ugold' => 121,
        'utv' => 103,
        'uw' => 131,
        'uyesterday' => 133,
        'zeecinema' => 713,
        'zeepunjabi' => 741,
        'zeetv' => 714,
    ];
    $name = preg_replace('/\s*[\[(](?:\d+p|HD|SD|FHD|UHD|4K|HEVC|UK|United Kingdom|Geo-blocked|Not 24\/7)[\])]/i', '', (string)($channel['name'] ?? ''));
    $name = preg_replace('/\s+(?:HD|SD|FHD|UHD|4K)$/i', '', trim($name));
    $key = strtolower(preg_replace('/[^a-z0-9]+/i', '', $name));
    return $slots[$key] ?? 0;
}

/** Prefer established national linear services where their identity is known. */
function iptv_traditional_rank(array $channel): int {
    $country = iptv_channel_country($channel);
    static $patterns = [
        'GB' => ['BBC One', 'BBC Two', 'ITV 1', 'Channel 4', 'Channel 5', 'BBC Three', 'BBC Four', 'BBC News', 'Sky News'],
        'US' => ['ABC', 'CBS', 'NBC', 'FOX', 'PBS', 'CNN'],
        'CA' => ['CBC', 'CTV', 'Global', 'Citytv', 'Télé-Québec', 'TVA'],
        'AU' => ['ABC TV', 'SBS', 'Seven', 'Nine', 'Ten', 'Network 10'],
        'NZ' => ['TVNZ 1', 'TVNZ 2', 'Three', 'Whakaata Māori'],
        'IE' => ['RTÉ One', 'RTÉ Two', 'Virgin Media One', 'TG4'],
        'DE' => ['Das Erste', 'ZDF', 'RTL', 'Sat.1', 'ProSieben'],
        'FR' => ['TF1', 'France 2', 'France 3', 'France 5', 'M6', 'Franceinfo'],
        'IN' => ['DD National', 'DD News', 'Star Plus', 'Zee TV', 'Sony Entertainment Television'],
    ];
    $name = preg_replace('/\s*[\[(](?:\d+p|HD|SD|FHD|4K|HEVC|Geo-blocked|Not 24\/7)[\])]/i', '', (string)($channel['name'] ?? ''));
    $name = trim(preg_replace('/\s+(?:HD|SD|FHD|4K)$/i', '', trim($name)));
    if (preg_match('/\+\s*\d|\b(?:FAST|Pluto|Xtra)\b|24\/7/i', $name)) return 100;
    foreach ($patterns[$country] ?? [] as $rank => $brand) {
        if (strcasecmp($name, $brand) === 0 || stripos($name, $brand . ' ') === 0) return $rank;
    }
    return 100;
}

/** Identify UK regional opt-outs when a national version is also present. */
function iptv_uk_regional_base(array $channel): array {
    if (iptv_channel_country($channel) !== 'GB') return ['', ''];
    $name = preg_replace('/\s*[\[(](?:\d+p|HD|SD|FHD|4K|HEVC|UK|United Kingdom|Geo-blocked|Not 24\/7)[\])]/i', '', (string)($channel['name'] ?? ''));
    $name = trim(preg_replace('/\s+(?:HD|SD|FHD|4K)$/i', '', trim($name)));
    if (!preg_match('/^(BBC One|BBC Two|ITV 1)(?:\s+(.+))?$/i', $name, $m)) return ['', ''];
    $suffix = trim($m[2] ?? '');
    if ($suffix === '') return [strtolower($m[1]), 'national'];
    if (preg_match('/^(?:East(?: Midlands)?|London|North(?: East(?: & Cumbria)?| West|ern Ireland)?|South(?: East| West)?|West(?: Midlands)?|Yorkshire(?: & Lincolnshire)?|Scotland|Wales|Northern Ireland|Channel Islands|Oxford|Cambridge|East Yorkshire(?: & Lincolnshire)?|Yorkshire and Lincolnshire|North East and Cumbria)$/i', $suffix)) {
        return [strtolower($m[1]), 'regional'];
    }
    return ['', ''];
}

/** Group variants by station and country, keeping preferred services first. */
function iptv_order_by_guide(array $channels): array {
    $ends = iptv_guide_coverage();
    $now = (int)round(microtime(true) * 1000);
    $national = [];
    foreach ($channels as $channel) {
        [$base, $type] = iptv_uk_regional_base($channel);
        if ($type === 'national') $national[$base] = true;
    }
    foreach ($channels as $i => &$ch) {
        [$base, $type] = iptv_uk_regional_base($ch);
        $ch['_regional'] = $type === 'regional' && isset($national[$base]);
        $tvg = strtolower(trim((string)($ch['tvgId'] ?? '')));
        $country = iptv_channel_country($ch);
        $parts = explode('@', $tvg, 2);
        $family = isset($parts[1]) && !in_array($parts[1], ['sd','hd','fhd','uhd','4k'], true) ? $tvg : $parts[0];
        $ch['_urlKey'] = !empty($ch['url']) ? sha1($ch['url']) : '';
        $ch['_family'] = $family !== '' ? $country . ':' . $family : '';
        $name = preg_replace('/\s*[\[(](?:\d+p|HD|SD|FHD|4K|UK|United Kingdom|Geo-blocked|Not 24\/7)[\])]/i', '', (string)$ch['name']);
        $name = preg_replace('/\s+(?:HD|SD|FHD|4K)$/i', '', trim($name));
        $nameKey = strtolower(preg_replace('/[^\pL\pN]+/u', '', $name));
        $ch['_nameKey'] = $nameKey !== '' ? $country . ':' . $nameKey : '';
        $ch['_listed'] = false;
        foreach ([$ch['epgId'] ?? '', $ch['id'] ?? '', $ch['tvgId'] ?? ''] as $key) {
            if ($key !== '' && ($ends[$key] ?? 0) > $now) { $ch['_listed'] = true; break; }
        }
        $ch['skyNumber'] = iptv_sky_uk_number($ch);
        $ch['_priority'] = $ch['skyNumber'] ?: 10000 + iptv_traditional_rank($ch);
        $ch['_countrySource'] = !empty($ch['countryLineup']) ? 0 : 1;
        // Red Button feeds carry parallel temporary events and belong with variants.
        $ch['_redButton'] = preg_match('/^BBC\s*Red\s*Button\s*\d+\b/i', (string)$ch['name']) ? 1 : 0;
        $ch['_blocked'] = stripos((string)$ch['name'], 'geo-blocked') !== false ? 1 : 0;
        $ch['_original'] = $i;
    }
    unset($ch);
    // Choose the representative before sorting duplicates to the end.
    usort($channels, static function($a, $b) {
        return ($a['_regional'] <=> $b['_regional']) ?: ($a['_priority'] <=> $b['_priority']) ?: ($b['_listed'] <=> $a['_listed'])
            ?: ($a['_blocked'] <=> $b['_blocked']) ?: ($a['_countrySource'] <=> $b['_countrySource'])
            ?: strnatcasecmp($a['name'], $b['name'])
            ?: ($a['_original'] <=> $b['_original']);
    });
    $families = $names = $urls = $skySlots = [];
    foreach ($channels as &$ch) {
        $duplicate = (!empty($ch['skyNumber']) && isset($skySlots[$ch['skyNumber']]))
            || ($ch['_urlKey'] !== '' && isset($urls[$ch['_urlKey']]))
            || ($ch['_family'] !== '' && isset($families[$ch['_family']]))
            || ($ch['_nameKey'] !== '' && isset($names[$ch['_nameKey']]));
        $ch['_groupOrder'] = ($duplicate || $ch['_redButton'] || $ch['_regional']) ? 1 : 0;
        if (!empty($ch['skyNumber'])) $skySlots[$ch['skyNumber']] = true;
        if ($ch['_urlKey'] !== '') $urls[$ch['_urlKey']] = true;
        if ($ch['_family'] !== '') $families[$ch['_family']] = true;
        if ($ch['_nameKey'] !== '') $names[$ch['_nameKey']] = true;
    }
    unset($ch);
    usort($channels, static function($a, $b) {
        return ($a['_groupOrder'] <=> $b['_groupOrder'])
            ?: (($a['_groupOrder'] === 1 ? 0 : $a['_priority']) <=> ($b['_groupOrder'] === 1 ? 0 : $b['_priority']))
            ?: strnatcasecmp($a['name'], $b['name']) ?: ($a['_original'] <=> $b['_original']);
    });
    foreach ($channels as &$ch) {
        $ch['lineupGroup'] = $ch['_groupOrder'] ? 'duplicates' : 'lineup';
        unset($ch['_regional'], $ch['_urlKey'], $ch['_family'], $ch['_nameKey'], $ch['_listed'], $ch['_priority'], $ch['_blocked'], $ch['_original'], $ch['_groupOrder'], $ch['_redButton'], $ch['_countrySource']);
    }
    unset($ch);
    return $channels;
}

/** Enabled M3U sources all contribute to Live. Portal sources retain their own browser. */
function iptv_live_feeds(array $state): array {
    return array_values(array_filter($state['feeds'] ?? [], static function ($feed) {
        return !empty($feed['enabled']) && ($feed['type'] ?? '') !== 'stalker';
    }));
}

/** Recognise country-specific playlist URLs so their lineups take precedence. */
function iptv_feed_country(array $feed): string {
    $path = strtolower((string)parse_url((string)($feed['url'] ?? ''), PHP_URL_PATH));
    if (preg_match('#/(?:countries/)?([a-z]{2})\.m3u8?$#D', $path, $m)) {
        return $m[1] === 'uk' ? 'GB' : strtoupper($m[1]);
    }
    return '';
}

function iptv_automatic_lineup($state): array {
    static $cache = [];
    $feeds = iptv_live_feeds($state);
    if (!$feeds) return [];
    $key = sha1(json_encode($feeds));
    if (isset($cache[$key])) return $cache[$key];
    $out = [];
    $queued = false;
    foreach ($feeds as $feed) {
        $id = (string)$feed['id'];
        $raw = iptv_cache_path_feed($id);
        try {
            if (PHP_SAPI !== 'cli') {
                if ((!is_file($raw) || time() - filemtime($raw) >= 86400) && !$queued) {
                    LiveGuideCache::queueEpg(); $queued = true;
                }
                if (!is_file($raw)) continue;
                $index = iptv_playlist_index($raw, false);
            } else {
                $index = iptv_feed_index($feed);
            }
        } catch (Throwable $error) {
            $path = $raw . '.index.json';
            $index = is_file($path) ? json_decode((string)@file_get_contents($path), true) : [];
            error_log('Automatic IPTV lineup refresh failed for feed ' . $id);
        }
        $feedCountry = iptv_feed_country($feed);
        $seen = [];
        foreach (($index['channels'] ?? []) as $ch) {
            $url = (string)($ch['url'] ?? '');
            if (!preg_match('#^https?://#i', $url)) continue;
            $identity = (string)($ch['tvgId'] ?? '');
            if ($identity === '') $identity = $url;
            if (isset($seen[$identity][$url])) continue;
            $channelKey = $identity;
            if (isset($seen[$identity])) $channelKey .= "\0" . sha1($url);
            $seen[$identity][$url] = true;
            $country = iptv_channel_country($ch);
            if ($country === '' && $feedCountry !== '') $country = $feedCountry;
            $ch['id'] = 'feed-' . substr(sha1($id . "\0" . $channelKey), 0, 24);
            $ch['country'] = $country;
            $ch['sourceFeedId'] = $id;
            $ch['sourceName'] = $feed['name'] ?? $id;
            $ch['countryLineup'] = $feedCountry !== '' && $feedCountry === $country;
            $ch['automaticLineup'] = true;
            $ch['kind'] = 'iptv';
            $out[] = $ch;
        }
    }
    return $cache[$key] = $out;
}

/** Read advertised XMLTV URLs without downloading or parsing whole playlists. */
function iptv_playlist_epg_urls(array $state): array {
    $urls = [];
    foreach (iptv_live_feeds($state) as $feed) {
        $raw = iptv_cache_path_feed($feed['id']);
        if (!is_file($raw)) continue;
        $handle = @fopen($raw, 'rb');
        if (!$handle) continue;
        try { $header = fgets($handle, 65536); } finally { fclose($handle); }
        if (!is_string($header) || !preg_match('/(?:url-tvg|x-tvg-url)="([^"]+)"/i', $header, $m)) continue;
        foreach (preg_split('/\s*,\s*/', $m[1]) as $url) {
            if (preg_match('#^https?://#i', $url)) $urls[$url] = true;
        }
    }
    return array_keys($urls);
}

/** Check logo membership without sorting or rebuilding the entire live lineup. */
function iptv_lineup_logo_allowed(string $url): bool {
    $state = iptv_load();
    foreach ($state['channels'] as $channel) {
        if ((!isset($channel['enabled']) || $channel['enabled']) && ($channel['logo'] ?? '') === $url) return true;
    }
    foreach (iptv_live_feeds($state) as $feed) {
        $raw = iptv_cache_path_feed($feed['id']);
        if (!is_file($raw)) continue;
        $signature = filemtime($raw) . ':' . filesize($raw);
        $path = $raw . '.logos.json';
        $saved = is_file($path) ? json_decode((string)@file_get_contents($path), true) : null;
        if (!is_array($saved) || ($saved['sig'] ?? '') !== $signature) {
            $index = iptv_playlist_index($raw, false);
            $logos = [];
            foreach ($index['channels'] as $channel) {
                $logo = (string)($channel['logo'] ?? '');
                if ($logo !== '') $logos[hash('sha256', $logo)] = true;
            }
            $saved = ['sig' => $signature, 'logos' => $logos];
            $tmp = $path . '.' . bin2hex(random_bytes(4)) . '.tmp';
            $body = json_encode($saved);
            if ($body !== false && @file_put_contents($tmp, $body, LOCK_EX) !== false) {
                if (!@rename($tmp, $path)) @unlink($tmp);
            }
        }
        if (!empty($saved['logos'][hash('sha256', $url)])) return true;
    }
    return false;
}

// Preparing a large combined playlist and XMLTV index belongs in the maintenance worker.
function iptv_guide_cache_signature(array $state): string {
    $parts = ['v2-sky-uk', \Vaultcast\Repository::revision('live_iptv')];
    foreach (iptv_live_feeds($state) as $feed) {
        $file = iptv_cache_path_feed($feed['id']);
        clearstatcache(true, $file);
        $parts[] = [$feed['id'], is_file($file) ? filemtime($file) : 0, is_file($file) ? filesize($file) : 0];
    }
    $file = STREAM_DATA . '/live/epg_cache/favourites.json';
    clearstatcache(true, $file);
    $parts[] = is_file($file) ? [filemtime($file), filesize($file)] : [];
    return hash('sha256', json_encode($parts));
}
function iptv_guide_cache_dir(): string {
    $dir = STREAM_DATA . '/live/iptv_cache/guide';
    if (!is_dir($dir)) @mkdir($dir, 0775, true);
    return $dir;
}
function iptv_guide_cache_write(string $path, array $data): void {
    $tmp = $path . '.' . bin2hex(random_bytes(5)) . '.tmp';
    $json = json_encode($data, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE);
    if ($json === false || file_put_contents($tmp, $json, LOCK_EX) === false || !@rename($tmp, $path)) {
        @unlink($tmp);
        throw new RuntimeException('Could not save the IPTV guide cache.');
    }
}
function iptv_guide_lineup(array $state): array {
    $dir = iptv_guide_cache_dir();
    $meta = is_file($dir . '/ready.json') ? json_decode((string)@file_get_contents($dir . '/ready.json'), true) : null;
    if (is_array($meta) && ($meta['signature'] ?? '') === iptv_guide_cache_signature($state)) {
        $data = json_decode((string)@file_get_contents($dir . '/lineup.json'), true);
        if (is_array($data)) {
            if (time() - (int)($meta['nearAt'] ?? 0) > 1800) LiveGuideCache::queueIptvPrepare();
            return $data;
        }
    }
    try { LiveGuideCache::queueIptvPrepare(); } catch (Throwable $ignored) {}
    return [];
}

function iptv_lineup_channels($state = null) {
    if ($state === null) $state = iptv_load();
    // Playback and logo requests also reuse the prepared lineup.
    if (PHP_SAPI !== 'cli') return iptv_guide_lineup($state);
    $start = (int)$state['numberStart'];
    $out = array();
    $n = 0;
    foreach ($state['channels'] as $ch) {
        if (isset($ch['enabled']) && !$ch['enabled']) continue;
        $out[] = array(
            'id' => $ch['id'],
            'tvgId' => isset($ch['tvgId']) ? $ch['tvgId'] : '',
            'country' => iptv_channel_country($ch),
            'epgId' => $ch['epgId'] ?? '',
            'number' => $start + $n,
            'name' => $ch['name'],
            'logo' => isset($ch['logo']) ? $ch['logo'] : '',
            'group' => isset($ch['group']) ? $ch['group'] : '',
            'url' => $ch['url'],
            'quality' => isset($ch['quality']) ? $ch['quality'] : '',
            'labels' => isset($ch['labels']) ? $ch['labels'] : array(),
            'userAgent' => isset($ch['userAgent']) ? $ch['userAgent'] : null,
            'referrer' => isset($ch['referrer']) ? $ch['referrer'] : null,
            'kind' => 'iptv',
        );
        $n++;
    }
    $automatic = iptv_automatic_lineup($state);
    $byUrl = $used = [];
    foreach ($out as $i => $ch) {
        if (!empty($ch['url'])) $byUrl[$ch['url']] = $i;
    }
    $combined = [];
    foreach ($automatic as $ch) {
        $existing = $byUrl[$ch['url']] ?? null;
        if ($existing !== null && !isset($used[$existing])) {
            $used[$existing] = true;
            $saved = $out[$existing];
            $saved['sourceName'] = $ch['sourceName'];
            $saved['countryLineup'] = $ch['countryLineup'];
            $combined[] = $saved;
        } else {
            $combined[] = $ch;
        }
    }
    foreach ($out as $i => $ch) if (!isset($used[$i])) $combined[] = $ch;
    $out = $combined;
    $out = iptv_order_by_guide($out);
    // Keep Sky positions when using the default numbering. Other services and
    // alternate streams follow the numbered UK lineup without collisions.
    $useSky = $start === 100 && (bool)array_filter($out, static function($ch) {
        return !empty($ch['skyNumber']) && ($ch['lineupGroup'] ?? '') === 'lineup';
    });
    $next = $useSky ? 1101 : $start;
    $assigned = [];
    foreach ($out as $i => &$ch) {
        unset($ch['_lineupOrder']);
        $sky = (int)($ch['skyNumber'] ?? 0);
        if ($useSky && $sky && ($ch['lineupGroup'] ?? '') === 'lineup' && !isset($assigned[$sky])) {
            $ch['number'] = $sky;
            $assigned[$sky] = true;
        } else {
            $ch['number'] = $next++;
        }
    }
    unset($ch);
    return $out;
}

function iptv_countries() {
    return array(
        array('code' => 'uk', 'name' => 'United Kingdom'),
        array('code' => 'us', 'name' => 'United States'),
        array('code' => 'ie', 'name' => 'Ireland'),
        array('code' => 'fr', 'name' => 'France'),
        array('code' => 'de', 'name' => 'Germany'),
        array('code' => 'es', 'name' => 'Spain'),
        array('code' => 'it', 'name' => 'Italy'),
        array('code' => 'nl', 'name' => 'Netherlands'),
        array('code' => 'au', 'name' => 'Australia'),
        array('code' => 'ca', 'name' => 'Canada'),
        array('code' => 'in', 'name' => 'India'),
        array('code' => 'jp', 'name' => 'Japan'),
        array('code' => 'kr', 'name' => 'South Korea'),
        array('code' => 'qa', 'name' => 'Qatar'),
        array('code' => 'int', 'name' => 'International'),
    );
}

function iptv_categories() {
    return array('news', 'sports', 'movies', 'music', 'documentary', 'entertainment', 'kids', 'education', 'culture', 'business', 'comedy', 'religious', 'weather', 'general');
}


function iptv_status_file() {
    return STREAM_DATA . '/live/iptv_status.json';
}

/** Channel probe/health status: DB document 'live_iptv_status' (was data/live/iptv_status.json). */
function iptv_status_load() {
    $empty = array('version' => 1, 'entries' => array());
    $state = \Vaultcast\Repository::document('live_iptv_status', null);
    if ($state === null) {
        // One-time import of the legacy file; Migrations does the same in bulk.
        $state = iptv_status_import_legacy();
    }
    if (!is_array($state) || !isset($state['entries']) || !is_array($state['entries'])) return $empty;
    return $state;
}

function iptv_status_import_legacy() {
    $file = iptv_status_file();
    if (!is_file($file)) return null;
    $state = json_decode((string)file_get_contents($file), true);
    if (!is_array($state) || !isset($state['entries']) || !is_array($state['entries'])) return null;
    if (\Vaultcast\Repository::document('live_iptv_status', null) === null) {
        \Vaultcast\Repository::putDocument('live_iptv_status', $state);
    }
    @rename($file, $file . '.migrated');
    return $state;
}

function iptv_status_save($state) {
    \Vaultcast\Repository::putDocument('live_iptv_status', $state);
    return $state;
}

function iptv_status_key($url) {
    return substr(sha1($url), 0, 24);
}

/**
 * On-demand probe of a single stream URL. HEAD first; GET Range fallback.
 * Runs only when an administrator requests a stream check.
 */
function iptv_probe_url($url, $timeout = 8) {
    $url = trim((string)$url);
    $displayUrl = $url;
    $query = []; parse_str((string)parse_url($url,PHP_URL_QUERY),$query);
    if (isset($query['feed'],$query['channel']) && $url===stalker_channel_url((string)$query['feed'],(string)$query['channel'])) {
        if (is_file(iptv_status_file())) iptv_status_load();
        $probe = stalker_node_post('iptv_probe', ['channels'=>[['url'=>$url]]]);
        if (empty($probe['results'][0])) throw new RuntimeException('The provider check returned no result.');
        return $probe['results'][0];
    }
    if ($url === '' || !preg_match('#^https?://#i', $url)) {
        throw new InvalidArgumentException('Invalid stream url');
    }
    $started = microtime(true);
    $ok = false;
    $code = 0;
    $method = 'HEAD';
    $err = '';
    $finalUrl = $url;

    if (function_exists('curl_init')) {
        $ch = curl_init($url);
        curl_setopt_array($ch, array(
            CURLOPT_NOBODY => true,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_FOLLOWLOCATION => true,
            CURLOPT_CONNECTTIMEOUT => 5,
            CURLOPT_TIMEOUT => $timeout,
            CURLOPT_USERAGENT => 'Vaultcast/' . STREAM_VERSION . ' (+iptv-probe)',
            CURLOPT_SSL_VERIFYPEER => true,
            CURLOPT_HTTPHEADER => array('Accept: */*'),
        ));
        $body = curl_exec($ch);
        $code = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
        if ($code === 405 || $code === 501) {
            $method = 'GET';
            $received = 0;
            curl_setopt_array($ch, array(
                CURLOPT_NOBODY => false,
                CURLOPT_RANGE => '0-1023',
                CURLOPT_WRITEFUNCTION => function ($handle, $chunk) use (&$received) {
                    $received += strlen($chunk);
                    return $received > 1024 ? 0 : strlen($chunk);
                },
            ));
            $body = curl_exec($ch);
            $code = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
            if ($received > 0 && $code >= 200 && $code < 400) $body = '';
        }
        $finalUrl = curl_getinfo($ch, CURLINFO_EFFECTIVE_URL);
        if ($body === false) $err = curl_error($ch);
        curl_close($ch);
        $ok = ($body !== false && $code >= 200 && $code < 400);
    } else {
        $method = 'GET';
        $ctx = stream_context_create(array(
            'http' => array(
                'method' => 'GET',
                'timeout' => $timeout,
                'header' => "User-Agent: Vaultcast/" . STREAM_VERSION . "\nAccept: */*\nRange: bytes=0-1023\n",
                'follow_location' => 1,
                'ignore_errors' => true,
            ),
            'ssl' => array('verify_peer' => true, 'verify_peer_name' => true),
        ));
        $body = @file_get_contents($url, false, $ctx, 0, 1024);
        if (isset($http_response_header) && is_array($http_response_header) && count($http_response_header)) {
            if (preg_match('/\s(\d{3})\s/', $http_response_header[0], $m)) {
                $code = (int)$m[1];
            }
        }
        $ok = ($body !== false && $code >= 200 && $code < 400) || ($body !== false && $code === 0);
        if ($body === false) $err = 'fetch failed';
    }

    $ms = (int) round((microtime(true) - $started) * 1000);
    $entry = array(
        'url' => $displayUrl,
        'ok' => $ok,
        'code' => $code,
        'ms' => $ms,
        'method' => $method,
        'error' => $err !== '' ? $err : null,
        'checkedAt' => gmdate('c'),
        'finalUrl' => $finalUrl,
    );

    $key = iptv_status_key($displayUrl);
    if (is_file(iptv_status_file())) iptv_status_load(); // Import existing health entries before the first write.
    \Vaultcast\Database::transaction(static function($pdo) use ($key,$displayUrl,$entry) {
        $pdo->exec("INSERT INTO vaultcast_documents(name,payload) VALUES ('live_iptv_status','{}') ON DUPLICATE KEY UPDATE name=VALUES(name)");
        $raw=$pdo->query("SELECT payload FROM vaultcast_documents WHERE name='live_iptv_status' FOR UPDATE")->fetchColumn();
        $state=json_decode($raw,true);
        if(!is_array($state)||!is_array($state['entries']??null))$state=['version'=>1,'entries'=>[]];
        $state['entries'][$key] = array(
            'ok' => $entry['ok'],
            'code' => $entry['code'],
            'ms' => $entry['ms'],
            'method' => $entry['method'],
            'error' => $entry['error'],
            'checkedAt' => $entry['checkedAt'],
            'url' => $displayUrl,
        );
        if (count($state['entries']) > 5000) {
            uasort($state['entries'], function ($a, $b) {
                return strcmp(isset($a['checkedAt']) ? $a['checkedAt'] : '', isset($b['checkedAt']) ? $b['checkedAt'] : '');
            });
            $state['entries'] = array_slice($state['entries'], -4000, null, true);
        }
        iptv_status_save($state);
    });
    $entry['key'] = $key;
    $entry['status'] = $ok ? 'ok' : 'bad';
    return $entry;
}

/** Probe selected channels only (max 25). Never the full catalogue. */
function iptv_probe_channels($items) {
    if (!is_array($items)) $items = array();
    $items = array_slice($items, 0, 25);
    $out = array();
    foreach ($items as $item) {
        $url = '';
        $id = '';
        if (is_string($item)) {
            $id = $item;
        } elseif (is_array($item)) {
            $id = isset($item['id']) ? $item['id'] : '';
            $url = isset($item['url']) ? $item['url'] : '';
        }
        if ($url === '' && $id !== '') {
            $fav = iptv_find_fav(iptv_load(), $id);
            if ($fav && !empty($fav['url'])) $url = $fav['url'];
        }
        if ($url === '') {
            $out[] = array('id' => $id, 'ok' => false, 'error' => 'Missing url', 'status' => 'bad');
            continue;
        }
        try {
            $r = iptv_probe_url($url);
            $r['id'] = $id;
            $out[] = $r;
        } catch (Exception $e) {
            $out[] = array('id' => $id, 'url' => $url, 'ok' => false, 'error' => $e->getMessage(), 'status' => 'bad', 'checkedAt' => gmdate('c'));
        }
    }
    return array('ok' => true, 'results' => $out, 'probed' => count($out));
}

function iptv_toggle_channel($id, $enabled) {
    $state = iptv_load();
    $found = false;
    foreach ($state['channels'] as $i => $ch) {
        if ($ch['id'] === $id || (isset($ch['tvgId']) && $ch['tvgId'] === $id)) {
            $state['channels'][$i]['enabled'] = !!$enabled;
            $found = true;
            $id = $ch['id'];
            break;
        }
    }
    if (!$found) {
        throw new RuntimeException('Channel not in favourites: ' . $id);
    }
    iptv_save($state);
    return array('ok' => true, 'id' => $id, 'enabled' => !!$enabled, 'iptv' => stalker_public_state($state));
}

function iptv_attach_status($channels) {
    $cache = iptv_status_load();
    $entries = $cache['entries'];
    foreach ($channels as &$ch) {
        $url = isset($ch['url']) ? $ch['url'] : '';
        $key = $url !== '' ? iptv_status_key($url) : '';
        if ($key !== '' && isset($entries[$key])) {
            $e = $entries[$key];
            $ch['streamStatus'] = !empty($e['ok']) ? 'ok' : 'bad';
            $ch['streamCheckedAt'] = isset($e['checkedAt']) ? $e['checkedAt'] : null;
            $ch['streamCode'] = isset($e['code']) ? $e['code'] : null;
            $ch['streamMs'] = isset($e['ms']) ? $e['ms'] : null;
        } else {
            $ch['streamStatus'] = 'unknown';
            $ch['streamCheckedAt'] = null;
            $ch['streamCode'] = null;
            $ch['streamMs'] = null;
        }
    }
    unset($ch);
    return $channels;
}


function iptv_favourites_with_status($state = null) {
    if ($state === null) $state = iptv_load();
    $chs = iptv_attach_status($state['channels']);
    $start = (int)$state['numberStart'];
    $n = 0;
    foreach ($chs as &$ch) {
        $ch['number'] = $start + $n;
        $n++;
        if (!isset($ch['enabled'])) $ch['enabled'] = true;
    }
    unset($ch);
    return $chs;
}
