<?php
declare(strict_types=1);

final class StalkerOffline {
    private static function root(): string { $p=STREAM_DATA.'/stalker-offline';if(!is_dir($p)&&!@mkdir($p,0700,true))throw new RuntimeException('Cannot create offline storage.');return $p; }
    private static function job(string $id): array {if(!preg_match('/^[a-f0-9]{24}$/D',$id))throw new InvalidArgumentException('Invalid offline download.');$j=\Vaultcast\Repository::document('stalker-offline:'.$id,[]);if(!$j)throw new RuntimeException('Offline download not found.');return $j;}
    private static function rawName(array $job): string {
        $name=(string)($job['raw_file']??'video.mkv');
        return preg_match('/^video\.(?:mkv|mp4|webm|avi|ts|mpeg|flv)$/D',$name)?$name:'video.mkv';
    }
    private static function save(array $j): void {if(is_file(self::root().'/'.$j['id'].'.delete'))return;\Vaultcast\Repository::putDocument('stalker-offline:'.$j['id'],$j);}
    public static function listing(): array {
        $rows=\Vaultcast\Repository::rows("SELECT payload FROM vaultcast_documents WHERE name LIKE 'stalker-offline:%'");
        foreach($rows as &$row){
            if(!in_array($row['status']??'', ['queued','downloading'],true))continue;
            $dir=self::root().'/'.$row['id'];$bytes=0;
            foreach(glob($dir.'/*')?:[] as $file)if(is_file($file)&&preg_match('/^(?:source(?:\.part)?|segment-\d+(?:\.part)?|video(?:\.part)?\.mkv)$/',basename($file)))$bytes+=(int)filesize($file);
            $progressMeta=$dir.'/source.part.json';if(!is_file($progressMeta))$progressMeta=$dir.'/source.json';
            $meta=is_file($progressMeta)?json_decode((string)file_get_contents($progressMeta),true):[];
            $row['bytes']=max((int)($row['bytes']??0),$bytes,(int)($meta['downloaded_bytes']??0));
            $row['speedBytesPerSecond']=time()-(int)($meta['progress_at']??0)<=5?(int)($meta['speed_bytes_per_second']??0):0;
            $row['providerHttpStatus']=(int)($meta['http_status']??0);
            $row['percent']=null;$row['totalBytes']=0;
            if(!empty($row['is_hls'])&&(int)($row['segments_total']??0)>0)$row['percent']=(int)floor(min(1,(int)($row['segments_done']??0)/(int)$row['segments_total'])*100);
            else{
                $row['totalBytes']=(int)($meta['total_bytes']??0);if($row['totalBytes']>0)$row['percent']=(int)floor(min(1,$row['bytes']/$row['totalBytes'])*100);
            }
        }unset($row);
        usort($rows,static function($a,$b){return strcmp($b['created']??'',$a['created']??'');});
        return array_map(static function($j){
            $item=is_array($j['item']??null)?$j['item']:[];$season=$item['seasonName']??'';
            if($season===''&&is_numeric($item['season']??null))$season=(int)$item['season']===0?'Specials':'Season '.(int)$item['season'];
            return array_merge(array_intersect_key($j,array_flip(['id','name','status','bytes','error','autoImportError','webImportPending','created','updated','destination','stage','connection','delete_requested'])),[
                'error'=>$j['autoImportError']??$j['error']??null,'percent'=>$j['status']==='ready'||$j['status']==='imported'?100:($j['percent']??null),'totalBytes'=>(int)($j['totalBytes']??0),'speedBytesPerSecond'=>(int)($j['speedBytesPerSecond']??0),'providerHttpStatus'=>(int)($j['providerHttpStatus']??0),'elapsedSeconds'=>$j['status']==='downloading'?max(0,time()-(int)(strtotime($j['created']??'now')?:time())):0,
                'showName'=>(string)($item['showName']??$item['seriesName']??''),'season'=>is_numeric($item['season']??null)?(int)$item['season']:null,'seasonName'=>(string)$season,
                'episode'=>(string)($item['episode']??$item['episode_number']??''),'episodeTitle'=>(string)($item['episodeTitle']??$item['episode_title']??'')
            ]);
        },$rows);
    }
    public static function torrents(): array {
        $rows=\Vaultcast\Repository::rows("SELECT payload FROM vaultcast_documents WHERE name LIKE 'stalker-offline:%'");$out=[];
        foreach($rows as $j)if(($j['destination']??'library')!=='browser'&&in_array($j['status'],['ready','imported'],true)&&preg_match('/^[a-f0-9]{24}$/D',$j['id'])){$dir=self::root().'/'.$j['id'];$raw=self::rawName($j);$file=$dir.'/'.$raw;if(is_file($file))$out[]=['stalker_offline'=>$j['id'],'hashString'=>'stalker-'.$j['id'],'id'=>0,'name'=>$j['name'],'percentDone'=>1,'downloadDir'=>$dir,'files'=>[['name'=>$raw,'length'=>filesize($file)]]];}
        return $out;
    }
    public static function files(array $tor): array {
        $id=(string)($tor['stalker_offline']??'');$job=self::job($id);$raw=self::rawName($job);$path=self::root().'/'.$id.'/'.$raw;
        return is_file($path)?[['path'=>$path,'rel'=>$raw,'name'=>$tor['name'].'.'.pathinfo($raw,PATHINFO_EXTENSION),'ext'=>pathinfo($raw,PATHINFO_EXTENSION),'size'=>filesize($path)]]:[];
    }
    /** Import an explicitly requested library copy using its stored catalogue match. */
    public static function autoImport(string $id): array {
        $job=self::job($id);
        if(($job['destination']??'library')!=='library'||($job['status']??'')!=='ready')
            return ['ok'=>true,'skipped'=>true];
        $dir=self::root().'/'.$id;
        $lock=fopen($dir.'/import.lock','c');
        if(!$lock||!flock($lock,LOCK_EX|LOCK_NB)){if($lock)fclose($lock);return ['ok'=>true,'skipped'=>true];}
        try {
            $job=self::job($id);
            if(($job['status']??'')!=='ready'||($job['destination']??'library')!=='library')return ['ok'=>true,'skipped'=>true];
            $file=$dir.'/'.self::rawName($job);
            if(!is_file($file)||is_link($file))throw new RuntimeException('The completed video file is missing.');
            $private=is_array($job['item']??null)?$job['item']:[];
            $item=is_array($private['metadata']??null)?$private['metadata']:$private;
            $meta=!empty($job['catalogue'])&&is_array($job['catalogue'])?$job['catalogue']:$item;
            $tmdb=(string)($meta['tmdb_id']??'');
            $isEpisode=!empty($item['showName'])||!empty($item['seriesName']);
            // Resolve metadata by the handed-over ID, without another title search.
            if(preg_match('/^[1-9][0-9]*$/D',$tmdb)){
                try{
                    $details=PublicMetadata::tmdbDetails($isEpisode?'tv':'movie',$tmdb);
                    if(!empty($details['found'])){
                        $meta['name']=$details['title'];$meta['year']=$details['year']??null;
                        $meta['poster']=$details['poster']??'';$meta['description']=$details['overview']??'';
                    }
                }catch(Throwable $ignored){}
            }
            $show=trim((string)($item['showName']??$item['seriesName']??''));
            $episode=$show!=='';
            $title=trim((string)($episode?(!empty($job['catalogue']['name'])?$job['catalogue']['name']:$show):($meta['name']??$job['name']??'')));
            if($title==='')throw new RuntimeException('The provider title is missing.');
            if($episode&&(!is_numeric($item['season']??null)||!is_numeric($item['episode']??null)||
                (int)$item['season']<0||(int)$item['episode']<1))
                throw new RuntimeException('The episode number or season is missing.');
            $sections=Ingest::sectionsByKind()[$episode?'tv':'movie'];
            $section=$sections[0]['id']??'';
            if($section==='')throw new RuntimeException('No enabled '.($episode?'TV':'movie').' library is configured.');
            $body=['path'=>$file,'section_id'=>$section,'title'=>$title,'year'=>$meta['year']??null];
            if($episode){$body['show']=$title;$body['season']=(int)$item['season'];$body['episode']=(int)$item['episode'];
                $body['episode_title']=(string)($item['episodeTitle']??$item['episode_title']??'');}
            $result=Library::apply($body);
            if(empty($result['ok']))throw new RuntimeException((string)($result['error']??'Library import failed.'));
            $job['status']='imported';$job['stage']='Added to local library';$job['library_item_id']=$result['item_id']??null;
            unset($job['autoImportError']);self::save($job);@unlink(STREAM_SHM.'/ingest_count.json');
            // Pin the exact catalogue match so subsequent metadata lookups retain it.
            if(preg_match('/^[1-9][0-9]*$/D',$tmdb)){
                $match=['source'=>'tmdb','id'=>$tmdb,'title'=>$title,'image'=>(string)($meta['poster']??''),
                    'summary'=>(string)($meta['description']??'')];
                try {
                    if(!$episode&&!empty($result['item_id']))Matching::rematchMovie((string)$result['item_id'],
                        ['title'=>$title,'year'=>$meta['year']??null,'match'=>$match,'image'=>$match['image']]);
                    elseif($episode){
                        $key=Catalogue::showKey($section,Catalogue::fixText($title));
                        $pin=Matching::chosenShowMeta($match);if($pin)MetadataPins::put('show_meta',$key,$pin);
                    }
                }catch(Throwable $e){error_log('Stalker metadata pin: '.$e->getMessage());}
            }
            return ['ok'=>true,'item_id'=>$result['item_id']??null];
        }catch(Throwable $e){
            $job['autoImportError']=$e->getMessage();$job['autoImportVersion']=5;$job['stage']='Library import needs attention';self::save($job);
            return ['ok'=>false,'error'=>$e->getMessage()];
        }finally{flock($lock,LOCK_UN);fclose($lock);}
    }
    public static function imported(array $tor): array {
        $j=self::job($tor['stalker_offline']);$j['status']='imported';self::save($j);
        $dir=self::root().'/'.$j['id'];
        // This is a flat, owned staging folder. Keep any completed copy that the
        // import left behind; only its now-unneeded download intermediates go.
        foreach(glob($dir.'/*')?:[] as $file)if(is_file($file)&&!is_link($file)&&basename($file)!==self::rawName($j))@unlink($file);
        return ['ok'=>true,'removed'=>false,'left'=>0,'message'=>'Offline video imported into the library.'];
    }
}
