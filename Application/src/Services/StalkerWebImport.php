<?php
declare(strict_types=1);

/** Import completed provider files using the installed web PHP runtime. */
final class StalkerWebImport
{
    public static function run(bool $finishResponse = true): void
    {
        $path = STREAM_DATA . '/runtime/stalker-web-import.lock';
        $lock = @fopen($path, 'c+');
        if (!$lock) return;
        try {
            if (!flock($lock, LOCK_EX | LOCK_NB)) return;
            $last = (int)stream_get_contents($lock);
            if ($last > time() - 10) return;
            rewind($lock);
            ftruncate($lock, 0);
            fwrite($lock, (string)time());
            fflush($lock);
            $rows = \Vaultcast\Repository::rows(
                "SELECT payload FROM vaultcast_documents WHERE name LIKE 'stalker-offline:%' "
                . "AND JSON_UNQUOTE(JSON_EXTRACT(payload,'$.status'))='ready' "
                . "AND (JSON_UNQUOTE(JSON_EXTRACT(payload,'$.webImportPending'))='true' "
                . "OR JSON_UNQUOTE(JSON_EXTRACT(payload,'$.autoImportError')) LIKE 'No usable PHP CLI%' "
                . "OR JSON_UNQUOTE(JSON_EXTRACT(payload,'$.autoImportError')) LIKE 'PHP CLI started%') LIMIT 1"
            );
            $id = (string)($rows[0]['id'] ?? '');
            if (!preg_match('/^[a-f0-9]{24}$/D', $id)) return;
            // Release the HTTP response before moving files or fetching metadata.
            if ($finishResponse && function_exists('fastcgi_finish_request')) @fastcgi_finish_request();
            ignore_user_abort(true);
            @set_time_limit(0);
            $key = 'stalker-offline:' . $id;
            try {
                StalkerOffline::autoImport($id);
            } catch (Throwable $error) {
                error_log('Vaultcast provider import could not complete.');
            }
            $job = \Vaultcast\Repository::document($key, []);
            if ($job) {
                unset($job['webImportPending']);
                if (($job['status'] ?? '') === 'ready' && empty($job['autoImportError'])) {
                    $job['autoImportError'] = 'Web PHP could not finish the library import. The saved video remains available.';
                    $job['autoImportVersion'] = 6;
                }
                \Vaultcast\Repository::putDocument($key, $job);
            }
        } catch (Throwable $error) {
            error_log('Vaultcast web provider import worker failed.');
        } finally {
            flock($lock, LOCK_UN);
            fclose($lock);
        }
    }
}
