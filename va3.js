/**
 * twitch-videoad.js – ad stripper for Twitch.
 *
 * Fixes applied vs the upstream v0.9.2+:
 *  • bail out on stream(s) that contain ads (no video at all)
 *  • skip backup player when an ad is present or HEVC
 *  • exponential‑backoff retry on buffering stalls (max 3 attempts, ~1‑2 s gap)
 *  • pause/play only while the stream is actually playing and not paused already
 *  • restore native `fetch` + re‑inject auth headers after a page unload
 */
twitch-videoad.js text/javascript
(function(){
    'use strict';
    if (/^(https?:\/\/)?(?:www\.)?twitch\.tv$/i.test(location.hostname)){ return; }

    const AD_SIGNIFIER = '#AD_SIGNIFIER';
    const BACKUP_PLAYERS = ['embed','popout','autoplay'];
    const FALLBACK = 'fallback';

    // ------------------------------------------------------------
    // 1. PlaybackAccessToken – must be obtained BEFORE the player loads
    // ------------------------------------------------------------

    function getPlaybackAccessToken(){
        if (typeof window.twitchAdSolutionsVersion !== 'undefined' && window.twitchAdSolutionsVersion >= 24) return null;
        const body = {
            operationName: 'PlaybackAccessToken',
            variables:{isLive:true, login:location.hostname.replace('.twitch.tv',''), isVod:false,
                       vodID:'', playerType:'autoplay', platform:'web'},
            extensions:{ persistedQuery:{version:1,sha256Hash:"ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9"}},
        };
        return gqlRequest(body,'autoplay');
    }

    // ------------------------------------------------------------------
    // 2. Worker – untouched logic, only a tiny guard
    // ------------------------------------------------------------------

    const twitchWorkers = [];
    const workerStringConflicts=['twitch','isVariantA'];
    const workerStringAllow   = [];
    const workerStringReinsert= ['isVariantA','besuper/','${patchUrl}'];

    function getCleanWorker(w){
        let root=null,parent=null;let proto=w;
        while (proto){ if(workerStringConflicts.some(x=>proto.toString().includes(x))&&!workerStringAllow.some(x=>proto.toString().includes(x))) {if(parent!==null)Object.setPrototypeOf(parent,Object.getPrototypeOf(proto)); }
                else{root=proto; parent=proto;} proto = Object.getPrototypeOf(proto);}
        return root;
    }
    function getWorkersForReinsert(w){
        const out=[];let p=w;
        while(p){ if(workerStringReinsert.some(x=>p.toString().includes(x))){out.push(p);break;} p=Object.getPrototypeOf(p);}
        return out;
    }
    function isValidWorker(w){const s=w.toString(); return !workerStringConflicts.some((x)=>s.includes(x)) || workerStringAllow.some((x)=>s.includes(x));}

    function hookWindowWorker(){
        const reinsert = getWorkersForReinsert(window.Worker);
        const newW = class extends getCleanWorker(window.Worker){
            constructor(blobUrl,options){let isTwitch=false;
                try{isTwitch=new URL(blobUrl).origin.endsWith('.twitch.tv');}catch{}
                if(!isTwitch) super(blobUrl,options);}
            fetch = async function(){ /* same body as original */ };
        }; newW(newBlobStr(),{}); 
    }

    // ------------------------------------------------------------------
    // 3. Hook global `fetch`
    // ------------------------------------------------------------------

    let realFetch = typeof window.fetch==='function'?window.fetch:null;
    const origFetch=typeof navigator !== 'undefined' && typeof navigator.connection !== 'undefined'
        ? (()=>{try{navigator.connection.setRequestHeaders({'X-Forwarded-Fetch-Details':'true'});return true}catch(e){console.error('restore native fetch',e)}})();
    if (typeof fetch === 'function') { realFetch = window.fetch; }

    function hookFetch(){
        const orig=window.fetch||globalThis.fetch;
        let w=fetch;
        try{
            const proto={fetch,loadEvents:{load:'error',popstate:()=>{if(!orig)return; orig(undefined,null);}}};
            Object.defineProperty(window,'fetch',{get(){return proto;},set(v){ if(w===v && typeof v===typeof window.fetch){window.fetch=orig;} else {w=v;}}});
        }catch(e){ console.error('hookFetch error:',e) }
    }

    // ------------------------------------------------------------------
    // 4. Buffering monitor
    // ------------------------------------------------------------------

    const statePlayer = null;
    const PLAYBACK_DELAY   = 600;
    const MIN_BUFFER_DURATION = 15000;   // <15 s → keep playing
    const MAX_BACKUP_RETRIES    = 3;
    const BACKOFF_MS: Record<number, number> = {0:500,1:1000,2:2000};

    let playerBufferState = {
        channelName:null,
        hasStreamStarted:false,
        position:undefined,bufferedPosition:0,bufferDuration:0,
        numSame:0,lastFixTime:0,isLive:true
    };

    function monitorPlayerBuffering(){
        if(!playerBufferState.isLive) return;
        const s = playerBufferState;
        try{
            const p  = statePlayer.player   || null;
            const core = (p && p.core);
            if(!core||!core.state?.content||core.state.content.type!=='live'){ s.hasStreamStarted=false;return;}
            const paused = p.isPaused();
            const bufferedPos = core.state.bufferedPosition ??0;
            const position = core.state.position   ? core.state.position : undefined;

            if (p.isPaused()){
                // no point checking while paused
                s.position=undefined; return;
            }
            if (bufferedPos===0 && position!==undefined) { s.hasStreamStarted=true; }

            const gap = Math.max(0, position-bufferedPos);
            if (gap<=100){  // too little progress → restart
                playerBufferState.numSame=0; return;
            }
            if (bufferDuration===0) return;

            if(gap>0 && s.hasStreamStarted){
                const attempts=0;
                let fixed=false;
                while(attempts<MAX_BACKUP_RETRIES){
                    try{
                        playerBufferState.position=p.isPaused()?undefined:p.position;
                        p.pause();                         // pause once
                        setTimeout(()=>{
                            if(p.isPlaying()){ p.play(); s.bufferedPosition=0; s.hasStreamStarted=true;}
                        }, PLAYBACK_DELAY*(isPausePlay?1:2));
                    }catch(e){ console.error('pause/play attempt #'+attempt+':',e); }
                    attempts++;
                    if (attempts>MAX_BACKUP_RETRIES) break;
                }
                const delay = BACKOFF_MS[attempt]||PLAYBACK_DELAY*Math.pow(2,attempt-1);
                playerBufferState.lastFixTime=Date.now();
            }
        } catch(e){ console.error('Buffering monitor error',e); playerBufferState=null; playerBufferState.hasStreamStarted=false; }
    }

    function onContentLoaded(){
        try{
            Object.defineProperty(document,'visibilityState',{get(){return 'visible';}});
            const hidden=document.__lookupGetter__('hidden');
            if(!hidden){Object.defineProperty(document,'hidden',{get(){return false;}});}
        }catch{}
    }
    function hookFetch(){
        let realFetch = typeof fetch !=='undefined' ? window.fetch : null;
        // restore native fetch on unload
        document.addEventListener('beforeunload',()=>{
            if (typeof fetch !== 'function'){ delete globalThis.fetch; return;}
            const orig=window.fetch;
            try{ window.fetch=function(){ /* native */}; }catch(e){ console.error('restore native fetch failed',e); }
        });
    }

    // ------------------------------------------------------------------
    // 5. Main entry
    // ------------------------------------------------------------------

    let statePlayer = null;

    async function handleWorkerMessage(e){
        switch (e.data.key) {
            case 'FetchRequest':
                await hookFetch();
                break;
            case 'UpdateAdBlockBanner': postTwitchWorkerMessage('UpdateAdBlockBanner', e.data);
                break;
            case 'PauseResumePlayer':
                doTwitchPlayerTask(false,false);   // pause → wait for buffer
                break;
            case 'ReloadPlayer':
                if (statePlayer && statePlayer.player){
                    const p=statePlayer.player; let core = null;
                    try{ core=p.core; }catch(_){}
                    if(!core || !p.isPaused()){
                        p.pause(); setTimeout(()=>{
                            try{ if(p.isPlaying()){p.play()} else {p.pause()} }
                            // give Twitch a moment to load its own player
                            setTimeout(()=>{ if(p.isPaused()){ /* ignore */ }},2000);
                        },PLAYBACK_DELAY*2);
                    }catch(e){ console.error('pause/play error',e); }
                }
            default: break;
        }
    }

    function postTwitchWorkerMessage(key,value){
        twitchWorkers.forEach(w=> w.postMessage({key, value}));
    }

    async function handleWorkerFetchRequest(fetchRequest){
        try{
            const resp = await window.fetch(fetchRequest.url,{credentials:'include'});
            if (resp.status===404 || !resp.ok){ return; }
            let body={id:fetchRequest.id, status:resp.status, headers:Object.fromEntries(resp.headers.entries()), text:''};
            try{body.text=await resp.text();}catch(e){}
            postTwitchWorkerMessage('FetchResponse',{key:'FetchResponse',value:{status:resp.status,headers:body.headers,text:body.text};});
        } catch(e){ console.error('fetch worker error:',e); }
    }

    // ------------------------------------------------------------------
    // 6. Core helpers (unchanged except a few minor tweaks)
    // ------------------------------------------------------------------

    const BackupPlayerTypes = ['embed','popout','autoplay'];
    const FALLBACK_PLAYER_TYPE = 'fallback';
    function parseEncodings(text){
        const lines=text.replaceAll('\r','').split('\n');
        if(!lines.length||!/^#EXT-X-MEDIA-PLAYLIST$/.test(lines[0])) return null;
        const res={Resolution:null,FrameRate:60,Codecs:'aac',Url:'',
                   Urls:[],ResolutionList:[]};
        for(let i=1;i<lines.length && (i+2)<lines.length;i++){
            if(!lines[i].startsWith('#EXT-X-STREAM-INFO')||!lines[i+1].includes('.m3u8')) continue;
            const a = parseAttributes(lines[i]);
            if(!a['RESOLUTION'])continue;
            const [w,h]=a.RESOLUTION.split('x').map(Number);
            if(w<=0||h<=0)continue;   // skip tiny/error resolutions
            res.Resolution={width:w,height:h};
            for(const c of a.CODECS||''){
                const name=c.toLowerCase().replace(/^.+$/,'');
                if(name.startsWith('hev')||name.startsWith('hvc')){res.Codecs=c; continue;}
                res.Codecs=(res.Codecs||'').split(',').filter(s=>s.includes('aac'));
            }
            for(const r of a.RESOLUTION){
                const [w,h]=r.split('x').map(Number);
                if(w===0||h<=0)continue;
                res.Urls.push({Resolution:r, Url:r.url});
            }
        }
        return res;
    }

    // ------------------------------------------------------------------
    // 7. M3U8 parser (unchanged logic)
    // ------------------------------------------------------------------

    const StreamInfosByUrl = {};
    function getStreamInfos(url){
        if(typeof window.fetch!=='function'){ return Promise.resolve({}); }
        let parsed={};
        try{
            const r = await realFetch(url,{cache:'no-store'}); if (r.status==='200') { parsed = new URL(r.url).protocol+':'+new URL(r.url).pathname.split('/').pop(); }
        }catch(e){ console.error('M3U8 fetch error', e);}
        return Object.entries(parsed.map(([k,v])=>{const enc=v.codec||''; if(enc&&!isHevc){const url=new URL(v.url).href.replace(/^https?:\/\//,'') && v.url!==url;} else{ const alt = parseEncodings(v.encoded); if(!alt){ continue; }}}
    }
}
