<?php
declare(strict_types=1);

/** Cache guide responses before loading large station/EPG records. Scope by viewer. */
final class LiveGuideCache
{
    public static function read(int $hours, bool $slim, ?array $viewer, callable $build): array
    {
        $hours = max(1, min(48, $hours));
        $revision = [];
        foreach (['live_station','live_iptv','live_iptv_status','live_tvstudio','settings','live_epg_revision'] as $name) $revision[] = \Vaultcast\Repository::revision($name);
        $identity = ($viewer['role'] ?? '') === 'admin' ? ['admin'] : [$viewer['id'] ?? $viewer['user_id'] ?? '',$viewer['username'] ?? '',$viewer['role'] ?? ''];
        $key = 'live-guide-v6|' . hash('sha256', json_encode([$hours,$slim,$identity,$revision]));
        $data = \Vaultcast\Repository::cacheGet($key);
        if ($data === null) {
            // Compact builds retain a short programme window for advancing now/next.
            // Then current/next can advance accurately without rebuilding schedules.
            $data = $build($hours, $slim);
            if (empty($data['iptvPreparing'])) \Vaultcast\Repository::cachePut($key, $data, $slim ? 90 : 30);
        }
        $now = (int)round(microtime(true)*1000);
        if (!is_array($data['channels'] ?? null)) $data['channels']=[];
        foreach ($data['channels'] as &$channel) {
            if (!isset($channel['programs'])) continue;
            $current = null; $next = null;
            foreach ($channel['programs'] as $program) {
                if (($program['startUnix'] ?? PHP_INT_MAX) <= $now && ($program['endUnix'] ?? 0) > $now) $current = $program;
                elseif (($program['startUnix'] ?? 0) > $now && $next === null) $next = $program;
            }
            $channel['now']=$current; $channel['next']=$next;
            if ($slim && ($channel['kind'] ?? '') === 'iptv') unset($channel['programs']);
        }
        unset($channel);
        $data['slim']=$slim; $data['generatedAt']=$now;
        return $data;
    }

    public static function warm(): void
    {
        if (empty(Store::settings()['features']['live'])) return;
        require_once STREAM_ROOT . '/src/Live/store.php';
        require_once STREAM_ROOT . '/src/Live/epg.php';
        $station=relay_load_station();
        foreach ([null,['role'=>'admin']] as $viewer) self::read(2,true,$viewer,function($hours,$slim) use($station,$viewer){
            return epg_unified_guide($station,$hours,$slim,$viewer);
        });
    }

    public static function queueIptvPrepare(): void {
        $dir = STREAM_DATA . '/runtime';
        if (!is_dir($dir)) @mkdir($dir, 0775, true);
        $lock = @fopen($dir . '/iptv-guide-prepare.lock', 'c');
        if (!$lock) return;
        try {
            if (!flock($lock, LOCK_EX | LOCK_NB)) return;
            $last = \Vaultcast\Repository::document('iptv-guide-prepare-job', []);
            $job = !empty($last['id']) ? \Vaultcast\Repository::document('maintenance-job:' . $last['id'], []) : [];
            if (in_array($job['status'] ?? '', ['queued','running'], true)) return;
            if (time() - (int)($last['at'] ?? 0) < 60) return;
            \Vaultcast\Repository::putDocument('iptv-guide-prepare-job', ['at'=>time()]);
            $result = Maintenance::start('iptv-guide-prepare', 'Prepare IPTV guide');
            \Vaultcast\Repository::putDocument('iptv-guide-prepare-job', ['at'=>time(), 'id'=>$result['job']['id']]);
        } catch (Throwable $error) {
            error_log('IPTV guide preparation: ' . $error->getMessage());
        } finally { flock($lock, LOCK_UN); fclose($lock); }
    }

    public static function queueEpg(bool $force = false, bool $settingsChanged = false): array
    {
        $dir=STREAM_DATA . '/runtime'; if(!is_dir($dir)) @mkdir($dir,0775,true);
        $lock=@fopen($dir . '/epg-queue.lock','c');
        if (!$lock) return ['ok'=>false,'error'=>'Could not open the guide queue lock.'];
        try {
            if(!flock($lock,LOCK_EX|LOCK_NB)) return ['ok'=>true,'queued'=>true,'busy'=>true];
            $last=\Vaultcast\Repository::document('epg-refresh-job',[]);
            $job=!empty($last['id'])?\Vaultcast\Repository::document('maintenance-job:' . $last['id'],[]):[];
            if(in_array($job['status']??'',['queued','running'],true)) return ['ok'=>true,'queued'=>true,'job'=>$job];
            $backoff = ($job['status'] ?? '') === 'failed' ? 21600 : 300;
            if (!$force && !$settingsChanged && time()-(int)($last['at']??0)<$backoff)
                return ['ok'=>true,'queued'=>false,'retry_after'=>$backoff];
            // Also back off when starting the worker fails, rather than retrying on every view.
            \Vaultcast\Repository::putDocument('epg-refresh-job',['at'=>time()]);
            $result=Maintenance::start('epg',$force ? 'Requested EPG refresh' : 'Stale cached EPG',$force ? 'force' : null);
            \Vaultcast\Repository::putDocument('epg-refresh-job',['id'=>$result['job']['id'],'at'=>time()]);
            return ['ok'=>true,'queued'=>true,'job'=>$result['job']];
        } catch(Throwable $e) {
            error_log('Vaultcast EPG queue: ' . $e->getMessage());
            return ['ok'=>false,'error'=>'Could not start the guide refresh. Check the server log.'];
        }
        finally {flock($lock,LOCK_UN);fclose($lock);}
    }
}
