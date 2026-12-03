import {estimateTokens,validateCounter} from './compression.js';
import {fingerprint,KEY} from './core.js';
import {hierarchyIndex} from './hierarchy.js';
import {automaticMemory} from './placement.js';
import {bounded} from './save-recovery.js';

const estimate={kind:'estimate'};
const defaultTimeout=5000;

async function roleCounter(host,timeout){
    try{return validateCounter(await bounded(()=>host.statisticsCounter(),timeout));}
    catch{return estimate;}
}

export async function countRoleTexts(host,texts,{timeout=defaultTimeout,counter}={}){
    counter??=await roleCounter(host,timeout);
    if(counter.kind!=='estimate'){
        const controller=new AbortController();
        try{
            const counts=await bounded(()=>Promise.all(texts.map(text=>host.countStatistic(text,counter,controller.signal))),timeout);
            if(counts.every(value=>Number.isSafeInteger(value)&&value>=0))return {counts,fallback:false};
        }catch{/* Use one method for both sides if the role tokenizer fails. */}
        controller.abort();
    }
    return {counts:texts.map(estimateTokens),fallback:true};
}

function coveredHistory(entries,chat,memory){
    const hierarchy=hierarchyIndex(entries),episodes=new Set();
    for(const root of memory.entries){
        for(const id of [root.id,...hierarchy.descendants(root)]){
            const record=hierarchy.byId.get(id);
            if(!record)return '';
            if(record.type!=='summary')continue;
            if(!record.sources.length||!memory.sourceEpisodes?.has(id))return '';
            episodes.add(id);
        }
    }
    if(!episodes.size)return '';
    // Memory's matched IDs are a set even when several descendant chapters cover one message.
    return chat.filter(message=>{
        const source=message.extra?.[KEY],exclusion=source?.exclusion;
        if(!memory.sourceIds?.has(source?.id))return false;
        return !message.is_system||exclusion?.previousHidden===false&&exclusion.owners?.some(id=>episodes.has(id));
    }).map(message=>message.mes??'').filter(text=>text.trim()).join('\n\n');
}

async function deliveryMode(host,memory){
    if(!memory.enabled)return 'disabled';
    if(memory.blocked)return 'blocked';
    let macro;
    try{macro=await bounded(()=>host.macroPresence(),2000);}catch{/* Preset inspection is optional. */}
    if(macro?.status==='present')return 'macro';
    if(macro?.status==='missing')return memory.placement===-1?'macro-missing':'automatic';
    return memory.placement===-1?'macro-unknown':'automatic-unknown';
}

export class ContextSavings {
    constructor(host){this.host=host;this.cached=null;}

    async measure({session,memory,entries,settings,timeout=defaultTimeout}){
        if(!memory?.text?.trim())return {state:'empty'};
        const source=coveredHistory(entries,session.chat,memory);
        if(!source)return {state:'unavailable'};
        const [delivery,counter]=await Promise.all([deliveryMode(this.host,memory),roleCounter(this.host,timeout)]);
        const text=delivery==='automatic'?automaticMemory(memory.text,settings):memory.text;
        const key=JSON.stringify([session.key,counter,fingerprint({mes:source}),fingerprint({mes:text})]);
        if(this.cached?.key!==key||this.cached.retryAt<=Date.now()){
            const cache={key,retryAt:Infinity,task:countRoleTexts(this.host,[source,text],{timeout,counter})};
            this.cached=cache;
            cache.task.then(result=>{if(result.fallback&&counter.kind!=='estimate')cache.retryAt=Date.now()+15000;});
        }
        const {counts:[before,after],fallback}=await this.cached.task,saved=before-after;
        return {state:'estimate',delivery,before,after,saved,percent:before?100*saved/before:null,ratio:before?Math.min(1,after/before):null,fallback};
    }
}
