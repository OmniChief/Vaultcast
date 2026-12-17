<?php
declare(strict_types=1);

final class Maintenance
{
    private static $active;
    private static $checked = 0.0;
    /** Background-only tasks started by the app itself (not listed in the maintenance UI). */
    const INTERNAL = ['iptv-guide-prepare' => 'Prepare IPTV guide cache', 'ingest' => 'Import reviewed download', 'acquisition-tick' => 'Process due acquisition searches', 'metadata-items' => 'Prepare changed artwork and synopses'];
    const TASKS = ['versions'=>'Check and merge DirectPlay copies','site-artwork'=>'Optimise site and theme posters (WebP)','segments'=>'Match TV / anime intros and credits, and movie credits','browse'=>'Prepare search and show summaries','search' => 'Prepare live search index', 'views' => 'Prepare browsing pages', 'epg' => 'Refresh programme guide', 'metadata' => 'Prepare artwork and synopses', 'game-metadata' => 'Refresh game posters and synopses', 'scan' => 'Scan library folders', 'collections' => 'Match collections', 'downloads' => 'Import completed downloads', 'durations' => 'Fill Live media durations', 'facts' => 'Probe new media codecs and store show guides', 'drop-cleanup' => 'Delete expired Drop files', 'calendar-episodes' => 'Refresh episode release calendars', 'age-ratings' => 'Look up age ratings for films and shows', 'smart-index' => 'Index genres, cast and resolution for smart collections', 'extras' => 'Probe trailers and extras (running times and thumbnails)', 'achievements' => 'Count achievements from past activity'];

    public static function runCommand(string $task, ?string $target = null): array
    {
        if (PHP_SAPI !== 'cli' || !isset(self::TASKS[$task])) throw new RuntimeException('Invalid maintenance command.');
        $id = date('YmdHis') . '-' . bin2hex(random_bytes(6));
        \Vaultcast\Repository::putDocument('maintenance-job:' . $id, ['id' => $id, 'task' => $task, 'target' => $target, 'status' => 'queued', 'requested_by' => 'Administrator CLI / OS schedule', 'created_at' => date('c')]);
        return self::run($id);
    }

    public static function status(): array
    {
        $jobs = \Vaultcast\Repository::rows("SELECT payload FROM vaultcast_documents WHERE name LIKE 'maintenance-job:%' ORDER BY name DESC LIMIT 50");
        $details = [];
        try { $r = Drop::reclaimable(); $details['drop-cleanup'] = $r['items'] ? number_format($r['items']) . ' unavailable item' . ($r['items'] === 1 ? '' : 's') . ' · ' . round($r['bytes'] / 1048576, 1) . ' MB reclaimable' : 'Nothing to reclaim right now'; } catch (Throwable $ignored) {}
        return ['ok' => true, 'tasks' => self::TASKS, 'jobs' => $jobs, 'details' => $details, 'requirements'=>MaintenanceRequirements::status()['required']];
    }

    public static function start(string $task, string $actor, ?string $target = null, ?array $payload = null): array
    {
        if (!isset(self::TASKS[$task]) && !isset(self::INTERNAL[$task])) throw new InvalidArgumentException('Unknown maintenance task.');
        $id = date('YmdHis') . '-' . bin2hex(random_bytes(6));
        $job = ['id' => $id, 'task' => $task, 'target' => $target, 'status' => 'queued', 'requested_by' => $actor, 'created_at' => date('c')];
        $script = STREAM_ROOT . '/src/Console.php';
        $php = Store::settings()['tools']['php_cli'] ?? '';
        if ($php === '' || !is_file($php)) {
            $php = PHP_OS_FAMILY === 'Windows' ? dirname(PHP_BINARY) . '/php.exe' : PHP_BINDIR . '/php';
        }
        if (!is_file($php) && PHP_OS_FAMILY !== 'Windows') {
            // Servers whose PHP CLI is not in PHP_BINDIR (e.g. NAS app packages): use php from the service PATH.
            foreach (explode(PATH_SEPARATOR, (string)getenv('PATH')) as $dir) {
                if ($dir !== '' && is_file($dir . '/php') && is_executable($dir . '/php')) { $php = $dir . '/php'; break; }
            }
        }
        if (!is_file($php)) throw new RuntimeException('Configure the PHP CLI path in Settings before starting maintenance.');
        if ($payload !== null) \Vaultcast\Repository::putDocument($task . '-request:' . $id, $payload);
        self::saveJob($id, $job);
        if ($task !== 'acquisition-tick' && PHP_OS_FAMILY === 'Linux' && NodeRuntime::maintenanceQueueReady() && self::enqueue($id, $php)) {
            return ['ok'=>true, 'job'=>$job];
        }
        $log = STREAM_DATA . '/maintenance.log';
        if (PHP_OS_FAMILY === 'Windows') {
            $quote = function ($value) { return "'" . str_replace("'", "''", $value) . "'"; };
            $args = [];
            if (php_ini_loaded_file()) { $args[] = $quote('-c'); $args[] = $quote('"' . php_ini_loaded_file() . '"'); }
            $args[] = $quote('"' . $script . '"'); $args[] = $quote('maintenance'); $args[] = $quote($id);
            $result = Process::powershell('$p=Start-Process -WindowStyle Hidden -FilePath ' . $quote($php) . ' -ArgumentList @(' . implode(',', $args) . ') -PassThru; $p.Id');
        } else {
            $result = shell_exec('nohup ' . escapeshellarg($php) . ' ' . escapeshellarg($script) . ' maintenance ' . escapeshellarg($id) . ' >> ' . escapeshellarg($log) . ' 2>&1 < /dev/null & echo $!');
        }
        if (!(int)$result) {
            $job['status'] = 'failed'; $job['error'] = 'Could not start the PHP maintenance worker.';
            self::saveJob($id, $job);
            throw new RuntimeException($job['error']);
        }
        return ['ok' => true, 'job' => $job];
    }

    private static function enqueue(string $id, string $php): bool
    {
        $php = realpath($php);
        if ($php === false || !is_executable($php)) return false;
        $dir = STREAM_DATA . '/runtime/maintenance-queue';
        if (!is_dir($dir) && !@mkdir($dir, 0700, true) && !is_dir($dir)) return false;
        $path = $dir . '/' . $id . '.json';
        $temporary = $path . '.part';
        $data = json_encode(['php'=>$php, 'ini'=>php_ini_loaded_file() ?: '', 'created'=>microtime(true)]);
        if ($data !== false && @file_put_contents($temporary, $data, LOCK_EX) === strlen($data)
            && @rename($temporary, $path)) return true;
        @unlink($temporary);
        return false;
    }

    public static function cancel(string $id): array
    {
        if (!preg_match('/^\d{14}-[a-f0-9]{12}$/D', $id)) throw new InvalidArgumentException('Invalid task ID.');
        \Vaultcast\Repository::putDocument('maintenance-cancel:' . $id, true);
        return ['ok' => true, 'message' => 'Cancellation requested. The current file or database transaction will finish first.'];
    }

    private static function saveJob(string $id, array $job): void
    {
        \Vaultcast\Repository::putDocument('maintenance-job:' . $id, $job);
        NodeEvents::signal('maintenance-' . $id);
    }

    public static function checkpoint(): void
    {
        if (!self::$active || microtime(true) - self::$checked < 0.5) return;
        self::$checked = microtime(true);
        if (\Vaultcast\Repository::document('maintenance-cancel:' . self::$active, false)) throw new RuntimeException('Cancelled by administrator.');
    }

    public static function run(string $id, bool $managed = false): array
    {
        if (PHP_SAPI !== 'cli' || !preg_match('/^\d{14}-[a-f0-9]{12}$/D', $id)) throw new RuntimeException('Invalid maintenance worker.');
        // Children (including probes and artwork encoders) inherit the lower CPU priority.
        if (PHP_OS_FAMILY !== 'Windows') {
            if (function_exists('proc_nice')) @proc_nice(10);
            // Optional system utility; no installation or administrator access required.
            foreach (['/usr/bin/ionice','/bin/ionice'] as $ionice) if (is_executable($ionice)) {
                Process::capture([$ionice,'-c','3','-p',(string)getmypid()],2);break;
            }
        }
        $lock = fopen(STREAM_DATA . '/maintenance.lock', 'c');
        if (!$lock) throw new RuntimeException('Cannot open maintenance lock.');
        if ($managed && !flock($lock, LOCK_EX | LOCK_NB)) {
            fclose($lock);
            return ['ok'=>true, 'busy'=>true];
        }
        $job = \Vaultcast\Repository::document('maintenance-job:' . $id);
        if (!$job || $job['status'] !== 'queued') {
            if ($managed && ($job['status'] ?? '') === 'running') {
                $job['status'] = 'failed';
                $job['error'] = 'The maintenance worker stopped before reporting completion.';
                $job['finished_at'] = date('c');
                self::saveJob($id, $job);
            }
            fclose($lock);
            if ($managed) return ['ok'=>true, 'already_handled'=>true];
            throw new RuntimeException('Task is no longer queued.');
        }
        self::$active = $id;
        register_shutdown_function(function () use ($id) {
            if (self::$active !== $id) return;
            try {
                $interrupted = \Vaultcast\Repository::document('maintenance-job:' . $id);
                $interrupted['status'] = 'failed';
                $interrupted['error'] = 'The maintenance worker stopped unexpectedly. Check the PHP server log.';
                $interrupted['finished_at'] = date('c');
                self::saveJob($id, $interrupted);
            } catch (Throwable $ignored) {}
        });
        try {
            // Opportunistic acquisition must never accumulate CLI workers waiting
            // behind long-running maintenance on a low-memory NAS.
            if ($job['task'] === 'acquisition-tick' && !flock($lock, LOCK_EX | LOCK_NB)) {
                $job['result'] = ['ok' => true, 'skipped' => true, 'reason' => 'Maintenance worker busy'];
                $job['status'] = 'complete';
                return ['ok' => true, 'job' => $job];
            }
            if (!$managed) while (!flock($lock, LOCK_EX | LOCK_NB)) { self::checkpoint(); usleep(250000); }
            self::checkpoint();
            $job['status'] = 'running'; $job['started_at'] = date('c');
            self::saveJob($id, $job);
            switch ($job['task']) {
                case 'versions': $job['result']=Convert::mergeExistingCopies(); break;
                case 'browse': BrowseIndex::warm(); $job['result']=['ok'=>true]; break;
                case 'search': SearchIndex::warm(); $job['result']=['ok'=>true]; break;
                case 'scan':
                    $job['result'] = Catalogue::rescan();
                    if (!isset($job['result']['ok']) || $job['result']['ok']) Catalogue::warmBrowseViews();
                    // Probe only new/changed files afterwards (queued; waits for this lock).
                    if (!isset($job['result']['ok']) || $job['result']['ok']) { try { self::start('facts', 'scan'); self::start('metadata', 'scan'); } catch (Throwable $ignored) {} }
                    break;
                case 'game-metadata':
                    $lastProgress = 0.0;
                    $job['result'] = GameMetadataRefresh::run($job['target'] ?? null, function ($done, $total, $file) use (&$job, $id, &$lastProgress) {
                        if ($done !== $total && microtime(true) - $lastProgress < 1) return;
                        $lastProgress = microtime(true);
                        $job['progress'] = ['phase'=>'Game posters and synopses', 'done'=>$done, 'total'=>$total, 'file'=>$file, 'at'=>date('c')];
                        self::saveJob($id, $job);
                    });
                    break;
                case 'metadata-items':
                case 'metadata':
                    $scoped=$job['task']==='metadata-items';
                    $request=[];
                    if($scoped){
                        $scheduleLock=fopen(STREAM_DATA.'/runtime/sidecar-schedule.lock','c');
                        if(!$scheduleLock||!flock($scheduleLock,LOCK_EX))throw new RuntimeException('Cannot read the targeted metadata request safely.');
                        try{$request=\Vaultcast\Repository::document('metadata-items-request:'.$id,[]);}
                        finally{flock($scheduleLock,LOCK_UN);fclose($scheduleLock);}
                    }
                    $scope=$scoped?(array)($request['scope']??[]):null;
                    $cursor=$scoped?(string)($request['cursor']??$id):'';
                    $lastProgress = 0.0;
                    $job['result'] = MetadataWarmup::run(function ($phase, $done, $total, $file) use (&$job, $id, &$lastProgress) {
                        if ($done !== $total && microtime(true) - $lastProgress < 1) return;
                        $lastProgress = microtime(true);
                        $job['progress'] = ['phase'=>$phase, 'done'=>$done, 'total'=>$total, 'file'=>$file, 'at'=>date('c')];
                        self::saveJob($id, $job);
                    }, 120, 120, ($job['target'] ?? '') === 'resume' || strpos((string)($job['requested_by'] ?? ''), 'Continuation of ') === 0, $scope, $cursor);
                    self::checkpoint();
                    // Do not let checkpoint throttling miss a cancellation at
                    // the boundary where a fast pass schedules its successor.
                    if (\Vaultcast\Repository::document('maintenance-cancel:' . $id, false)) throw new RuntimeException('Cancelled by administrator.');
                    // Yield the global maintenance lock between bounded passes.
                    // Persisted attempts and existing WebP files make the next pass resume.
                    if ($job['result']['deferred'] || $job['result']['artwork_deferred'] || !empty($job['result']['sidecars']['deferred'])) {
                        $next = self::start($scoped?'metadata-items':'metadata', 'Continuation of ' . $id, 'resume', $scoped?['scope'=>$scope,'cursor'=>$cursor]:null);
                        $job['result']['continuation'] = $next['job']['id'];
                    }
                    break;
                case 'site-artwork':
                    $lastProgress=0.0;
                    $job['result']=SiteArtwork::optimise(function($done,$total,$file)use(&$job,$id,&$lastProgress){
                        if($done!==$total&&microtime(true)-$lastProgress<1)return;$lastProgress=microtime(true);
                        $job['progress']=['phase'=>'Site and theme artwork','done'=>$done,'total'=>$total,'file'=>$file,'at'=>date('c')];
                        self::saveJob($id, $job);
                    });
                    break;
                case 'segments':
                    $lastProgress=0.0;
                    $job['result']=SegmentWarmup::run(function($done,$total,$file)use(&$job,$id,&$lastProgress){
                        if($done!==$total&&microtime(true)-$lastProgress<1)return;$lastProgress=microtime(true);
                        $job['progress']=['phase'=>'Intro / credits timings','done'=>$done,'total'=>$total,'file'=>$file,'at'=>date('c')];
                        self::saveJob($id, $job);
                    });
                    break;
                case 'facts':
                    $job['result'] = MediaFacts::refresh(function () { self::checkpoint(); });
                    $backup = MetadataSidecars::schedule();
                    if (empty($backup['ok'])) $job['result']['warning'] = $backup['warning'];
                    // Fresh guides feed the episode-release calendars straight away (database only, quick).
                    try { $job['result']['calendar'] = Calendar::refreshEpisodes(function () { self::checkpoint(); }); } catch (Throwable $e) { error_log('Vaultcast calendar episodes: ' . $e->getMessage()); }
                    // Age ratings for new titles (parental controls); queued so it waits for this lock.
                    try { self::start('age-ratings', 'facts'); } catch (Throwable $ignored) {}
                    try { self::start('smart-index', 'facts'); } catch (Throwable $ignored) {}
                    try { if (Extras::waiting()) self::start('extras', 'facts'); } catch (Throwable $ignored) {}
                    break;
                case 'extras':
                    $job['result'] = Extras::probe(function () { self::checkpoint(); }, 150);
                    if (!empty($job['result']['deferred'])) { $next = self::start('extras', 'Continuation of ' . $id); $job['result']['continuation'] = $next['job']['id'] ?? null; }
                    break;
                case 'achievements':
                    $job['result'] = Achievements::backfill(function () { self::checkpoint(); }, 600);
                    if (!empty($job['result']['deferred'])) { $next = self::start('achievements', 'Continuation of ' . $id); $job['result']['continuation'] = $next['job']['id'] ?? null; }
                    break;
                case 'calendar-episodes':
                    $job['result'] = Calendar::refreshEpisodes(function () { self::checkpoint(); });
                    break;
                case 'smart-index':
                    $job['result'] = SmartCollections::index(function () { self::checkpoint(); }, 3000);
                    if (!empty($job['result']['deferred'])) { $next = self::start('smart-index', 'Continuation of ' . $id); $job['result']['continuation'] = $next['job']['id'] ?? null; }
                    break;
                case 'age-ratings':
                    $job['result'] = ContentRatings::warm(function () { self::checkpoint(); }, 120);
                    // Bounded passes: hand the lock back and carry on in a fresh job.
                    if (!empty($job['result']['deferred'])) { $next = self::start('age-ratings', 'Continuation of ' . $id); $job['result']['continuation'] = $next['job']['id'] ?? null; }
                    break;
                case 'drop-cleanup':
                    $lastProgress=0.0;
                    $job['result']=Drop::cleanup(function($done,$total,$file)use(&$job,$id,&$lastProgress){
                        if($done!==$total&&microtime(true)-$lastProgress<1)return;$lastProgress=microtime(true);self::checkpoint();
                        $job['progress']=['phase'=>'Expired Drop files','done'=>$done,'total'=>$total,'file'=>$file,'at'=>date('c')];
                        self::saveJob($id, $job);
                    });
                    break;
                case 'views':
                    Catalogue::warmBrowseViews(); Catalogue::homeLibrary(); Collections::publicList();
                    LiveGuideCache::warm(); $job['result']=['ok'=>true]; break;
                case 'iptv-guide-prepare':
                    require_once STREAM_ROOT . '/src/Live/epg.php';
                    $job['result'] = epg_prepare_iptv_guide(); break;
                case 'epg':
                    if (empty(Store::settings()['features']['live'])) throw new RuntimeException('Live channels are disabled.');
                    require_once STREAM_ROOT . '/src/Live/epg.php';
                    $job['result'] = epg_refresh(($job['target'] ?? '') === 'force'); break;
                case 'collections': $job['result'] = Collections::refresh($job['target'] ?? null); break;
                case 'acquisition-tick':
                    $job['result'] = Acquisition::processPendingSearches(['limit' => 2]); break;
                case 'downloads':
                    if (empty(Store::settings()['features']['downloads'])) throw new RuntimeException('Downloads are disabled.');
                    $job['result'] = Acquisition::processCompletedDownloads(['source' => 'admin', 'limit' => 3]); break;
                case 'ingest':
                    $req = \Vaultcast\Repository::document('ingest-request:' . $id);
                    if (!is_array($req)) throw new RuntimeException('Import request missing.');
                    $job['result'] = Ingest::commit($req, function ($done, $total, $file) use (&$job, $id) {
                        $job['progress'] = ['done' => (int)$done, 'total' => (int)$total, 'file' => (string)$file, 'at' => date('c')];
                        self::saveJob($id, $job);
                    });
                    // Per-file errors are reported in the result; the job itself completed
                    if (isset($job['result']['ok']) && !$job['result']['ok'] && !empty($job['result']['results'])) $job['result']['partial'] = true;
                    break;
                case 'durations':
                    if (empty(Store::settings()['features']['live'])) throw new RuntimeException('Live channels are disabled.');
                    require_once STREAM_ROOT . '/src/Live/durations.php'; relay_run_duration_backfill(); break;
                default: throw new RuntimeException('Unknown task.');
            }
            if (isset($job['result']['ok']) && !$job['result']['ok'] && empty($job['result']['partial'])) {
                throw new RuntimeException($job['result']['error'] ?? $job['result']['reason'] ?? 'The task could not finish.');
            }
            $job['status'] = 'complete';
            MaintenanceRequirements::completed($job);
        } catch (Throwable $error) {
            $job['status'] = \Vaultcast\Repository::document('maintenance-cancel:' . $id, false) ? 'cancelled' : 'failed';
            $job['error'] = $error->getMessage();
        } finally {
            $job['finished_at'] = date('c');
            self::saveJob($id, $job);
            self::$active = null; flock($lock, LOCK_UN); fclose($lock);
        }
        return ['ok' => $job['status'] === 'complete', 'job' => $job];
    }
}
