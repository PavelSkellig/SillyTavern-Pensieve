import {trace,tagError,errorMeta} from './diagnostics.js';
import {normalisePromptPresets,mergePromptGroups} from './prompt-presets.js';
import {automaticMemory,DEFAULT_INJECTION_TEMPLATE} from './placement.js';
import {KEY, defaults, emptyArchive, clone, bytes, MAX_ARCHIVE_BYTES, WARN_ARCHIVE_BYTES, captureRange, sourceRecord, chapterRangeKey, chapterSourceKey, fingerprint, matchesSourceFingerprint, inspectSources, findOverlaps, chronological, memoryText, memoryEntries, memoryConflicts, reviseEntry, mergeArchives, resolveImportedChapterNumbers} from './core.js';
import {narrativeOrder} from './order.js';
import {childrenIds,hierarchyIndex,LEVELS,entryNumber,nextNumber,displayTitle} from './hierarchy.js';
import {parseBackup,planRestore,validatePromptGroups,validateBackupSettings} from './backup.js';
import {importedSourceConflicts,hasDetachedSources,selectedMemoryText,translationForSave,translationSourceHash} from './core.js';
import {memorySources,stripMemorySources} from './source-links.js';
import {SAVE_POLICY,bounded,verifyWrite,SaveJournal,archiveStamp,sameSavedValue,archiveBody,captureSourceState,sourceProof,matchesSourceProof,sourceOutcome,chatStamp,sourceStamp,inspectSourceRange,deletionChatStamp,exclusionAfterDeletion} from './save-recovery.js';
import {createCompression,editCompression,estimateTokens} from './compression.js';
import {appendContinuation,continuationRequest,distinctParagraphs,inputBudget,planSegments,SEGMENT_PROMPT,SYNTHESIS_PROMPT} from './generation.js';
import {parseCoverage,planCoverage} from './coverage.js';
import {originalLanguage,planTranslation,translationResponse,TRANSLATION_PROMPT} from './summary-language.js';

const entryIn=(archive,id)=>archive?.entries?.find(entry=>entry.id===id);
const dependency=entry=>({id:entry.id,version:entry.version,hash:fingerprint({name:entry.title,mes:selectedMemoryText(entry)})});
const receiptEntry=note=>entryIn(note.archive,note.entryId);

export class Engine {
    constructor(host) {this.host=host;this.busy=false;this.cancelled=false;this.memoryEpoch=0;this.diagnosticState='idle';this.operation={state:'idle',stage:'idle',outcome:null};this.operationListeners=new Set();this.recovery=host.recovery??=new SaveJournal();this.nativeWrites=host.saveWrites??=new Map();host.setEngine?.(this);}
    subscribeOperation(listener){this.operationListeners.add(listener);return()=>this.operationListeners.delete(listener);}
    setOperation(patch){Object.assign(this.operation,patch);for(const listener of this.operationListeners)try{listener({...this.operation});}catch(error){this.host.report?.(error,{code:'UI-001',stage:'ui',operation:'ui',severity:'warning'});}}
    policy(){return {...SAVE_POLICY,...this.host.savePolicy};}
    settings() {
        const c=this.host.context();
        c.extensionSettings[KEY]??=defaults();const settings=c.extensionSettings[KEY];
        let changed=false;if(settings.prompts&&!Object.hasOwn(settings.prompts,'volume')){settings.prompts.volume=defaults().prompts.volume;changed=true;}
        if(!Object.hasOwn(settings,'previewEpisodes')){settings.previewEpisodes=true;changed=true;}
        for(const [key,value]of Object.entries({position:-1,depth:4,role:0,template:'',showMessageLabels:true}))if(!Object.hasOwn(settings,key)){settings[key]=value;changed=true;}
        if(!settings.templateDefaultsVersion){if(typeof settings.template==='string'&&!settings.template.trim())settings.template=DEFAULT_INJECTION_TEMPLATE;settings.templateDefaultsVersion=1;changed=true;}
        if(normalisePromptPresets(settings))changed=true;
        if(changed)c.saveSettingsDebounced?.();
        return settings;
    }
    key(c=this.host.context()) {return JSON.stringify([c.groupId??null,c.characters[c.characterId]?.avatar??null,c.chatId]);}
    session() {
        const c=this.host.context();
        if(!c.chatId||!Array.isArray(c.chat)||!c.chatMetadata)throw tagError(Error('Сначала откройте сохранённый чат персонажа или группы.'),{code:'MEM-001',stage:'chat',reason:'no-chat'});
        return {key:this.key(c),chat:c.chat,metadata:c.chatMetadata};
    }
    optionalSession() {try{return this.session();}catch(error){if(errorMeta(error).reason==='no-chat')return null;throw tagError(error,{code:'MEM-001',stage:'chat'});}}
    assert(s) {
        const c=this.host.context();
        if(s.key!==this.key(c)||s.chat!==c.chat||s.metadata!==c.chatMetadata)throw tagError(Error('Чат изменился. Операция остановлена; вернитесь в исходный чат.'),{code:'MEM-001',stage:'chat',reason:'chat-changed'});
    }
    archive(s=this.session()) {return s.metadata[KEY]??emptyArchive(s.key);}
    memoryArchive(s) {return this.editWrite?.metadata===s.metadata?this.editWrite.archive:this.archive(s);}
    memoryStamp(s) {
        const {enabled,inject,position,depth,role,template,pastNoteEnabled,pastNote,tokenLimit}=this.settings();
        const archive=s?this.memoryArchive(s):null,target=entryIn(archive,archive?.pending?.entryId);
        return fingerprint({name:'memory',mes:JSON.stringify([archive?.revision,archive?.pending?.type,target?sourceProof(s.chat,target):null,enabled,inject,position,depth,role,template,pastNoteEnabled,pastNote,tokenLimit])});
    }
    countMemoryText(text) {
        if(!text)return Promise.resolve(0);
        return bounded(async()=>{
            const tokens=await this.host.count(text);
            if(!Number.isFinite(tokens)||tokens<=0)throw tagError(Error('Недоступен подсчёт токенов памяти.'),{code:'MEM-005',stage:'tokens',reason:'count-invalid'});
            return Math.ceil(tokens);
        },this.policy().tokensTimeout);
    }
    async estimateMemoryText(text) {
        try{return await this.countMemoryText(text);}catch{return estimateTokens(text);}
    }
    async run(fn,{allowOutstanding=false}={}) {
        const current=this.optionalSession();if(!allowOutstanding&&current&&this.nativeWrites.has(this.recovery.key(current.key)))throw this.receiptError();
        if(this.busy)throw tagError(Error('Другая операция уже выполняется. Дождитесь её завершения.'),{code:'INT-003',stage:'handler',reason:'busy'});
        this.busy=true;this.cancelled=false;this.cancelReason='cancel-user';this.diagnosticState='running';this.setOperation({state:'running',stage:'running',outcome:null,attempt:0,lastCheck:null,type:null,title:null,entryId:null,recordConfirmed:false});
        try{return await fn();}catch(error){if(this.operation.state!=='waiting')this.setOperation({state:this.cancelled?'canceled':'error'});throw tagError(error,{snapshot:{generation:this.diagnosticState}});}finally{this.activeReceipt=null;this.saveGuard=null;this.busy=false;this.cancelled=false;this.diagnosticState='idle';this.setOperation({state:['running','saving','confirming','recovering'].includes(this.operation.state)?this.operation.outcome==='saved'?'saved':'idle':this.operation.state});try{this.host.refresh?.();}catch(error){this.host.report?.(error,{code:'UI-001',stage:'ui',operation:'ui',severity:'warning'});}if(this.reconcileQueued){this.reconcileQueued=false;queueMicrotask(()=>this.requestReconciliation());}}
    }
    cancel(reason='cancel-user') {this.cancelled=true;this.cancelReason=reason==='chat-changed'?'chat-changed':'cancel-user';this.host.cancel?.(this.cancelReason);}
    prompt(type) {
        const settings=this.settings(),p=settings.prompts[type],preset=p.presets.find(x=>x.id===settings.prompts.summary.selected);
        if(!preset?.text.trim())throw tagError(Error(`Сначала сохраните свой промпт ${LEVELS[type].genitive} в разделе «Промпты».`),{code:'DATA-006',stage:'validation',reason:'missing-prompt'});
        return preset;
    }
    async savePromptPresets(prompts){
        if(this.promptWrite||this.busy)throw Error('Дождитесь завершения текущей операции и повторите сохранение.');
        const settings=this.settings(),before=settings.prompts,next=validatePromptGroups(prompts);
        this.promptWrite=true;
        try{
            await this.host.saveSettings({prompts:next},{staged:true});
            if(this.settings()!==settings||settings.prompts!==before)throw Error('Настройки промптов изменились. Откройте редактор повторно.');
            settings.prompts=next;
        }finally{this.promptWrite=false;}
    }
    checkRange(s,range) {
        this.assert(s);
        for(const source of range)if(!s.chat.includes(source.ref)||!matchesSourceFingerprint(source.ref,source.hash))throw Error('Исходные сообщения изменились после выбора или генерации. Создайте предварительный просмотр заново.');
        const first=s.chat.indexOf(range[0].ref);
        if(range.some((source,i)=>s.chat[first+i]!==source.ref))throw Error('Порядок или непрерывность выбранного диапазона изменились. Выберите сообщения заново.');
    }
    async generateDraft(draft,{continuing=false,retry=false,previousText=draft.text}={}) {
        const s=draft.session;this.assert(s);
        if(!continuing)draft.recoveryBase=clone(this.archive(s));
        const configuration=this.host.configuration?.();
        if(draft.replaceId){
            const old=this.archive(s).entries.find(entry=>entry.id===draft.replaceId&&entry.type===draft.type);
            if(!old||draft.replaceVersion!==undefined&&old.version!==draft.replaceVersion)throw Error('Заменяемая запись изменилась. Откройте её заново.');
            draft.original??={title:old.title,text:old.text,...(old.translation?{translation:clone(old.translation)}:{})};
        }
        let blocks,offset=1;
        if(draft.type==='summary') {
            if(draft.replaceId){
                const entry=this.chapterTarget(s,draft.replaceId,draft.replaceVersion);
                draft.range=this.originalChapterRange(s,entry);
            }else this.checkRange(s,draft.range);
            blocks=draft.range.map(({name,text})=>`${name}:\n${text}`);
            offset=s.chat.indexOf(draft.range[0].ref)+1;
        }
        else {
            const entries=this.archive(s).entries;
            const chosen=childrenIds(draft).map(id=>entries.find(e=>e.id===id));
            if(chosen.some((e,i)=>!e||e.version!==draft.sourceVersions[i]))throw Error('Исходные записи изменились. Выберите их заново.');
            draft.dependencies=chosen.map(dependency);
            blocks=chosen.map(e=>`${e.title}\n${selectedMemoryText(e)}`);
        }
        this.setOperation({stage:'tokens',type:draft.type,title:draft.title,owner:s.key,scope:this.recovery.key(s.key)});
        const connection=await this.host.prepareGeneration?.();
        this.checkGeneration(s,configuration);
        const preset=this.prompt(draft.type),limits=trace({code:'MEM-005',stage:'tokens'},()=>this.host.limits(connection));
        if(!Number.isFinite(limits.context)||!Number.isFinite(limits.output)||limits.output<1)
            throw tagError(Error('Не удалось проверить лимиты контекста и ответа модели.'),{code:'MEM-005',stage:'tokens',reason:'limits-unavailable'});
        const count=async (prompt,body)=>{
            const text=prompt+'\n\n'+body;
            const value=await trace({code:'MEM-005',stage:'tokens'},()=>bounded(
                ()=>this.host.countGeneration?this.host.countGeneration(text,connection):this.host.count(text),this.policy().tokensTimeout));
            this.checkGeneration(s,configuration);
            if(!Number.isFinite(value)||value<0)throw tagError(Error('Не удалось подсчитать объём запроса.'),{code:'MEM-005',stage:'tokens',reason:'count-invalid'});
            return Math.ceil(value);
        };
        const state=continuing?{...draft.generationBatch}:{
            index:0,resume:false,preset:preset.text,phase:'draft',reductions:0,
            chunks:await planSegments(preset.text,blocks,limits,count,preset.text+'\n\n'+SEGMENT_PROMPT),
        };
        if(continuing&&state.preset!==preset.text)throw Error('Промпт изменился. Запустите генерацию заново, чтобы применить его.');
        const generationId=continuing?draft.generationId:this.host.uuid?.(),sourceCount=blocks.length;
        const meta={id:generationId,kind:continuing?'continue':draft.replaceId||retry?'regenerate':'create',level:draft.type,
            target:draft.replaceId,number:draft.chapterNumber,sourceCount,rangeStart:offset,rangeEnd:offset+sourceCount-1};
        const context={session:s,configuration,connection,limits,count,meta};
        let text=continuing&&!state.showFallback?previousText:'',finish='unknown',interrupted=false,reasoningAmbiguous=continuing&&draft.reasoningAmbiguous;
        if(continuing&&state.showFallback)state.fallback=previousText;
        state.showFallback=false;
        let synthesisFailed=false;
        for(;;){
            const result=await this.generateSegments(state,text,context,continuing);
            ({text,finish,interrupted}=result);
            reasoningAmbiguous=reasoningAmbiguous||result.reasoningAmbiguous;
            if(state.index<state.chunks.length||state.phase==='synthesis'||state.phase==='draft'&&state.chunks.length===1)break;
            if(state.phase==='draft')state.fallback=distinctParagraphs(text).join('\n\n');
            let next=false;
            try{next=await this.prepareSynthesis(state,text,context);}
            catch(error){
                this.checkGeneration(s,configuration);
                this.host.report?.(error,{severity:'warning',notify:false});
            }
            if(!next){text=state.fallback;synthesisFailed=true;break;}
            text='';
        }
        const truncated=state.index<state.chunks.length;
        if(truncated&&!text&&state.fallback){text=state.fallback;state.showFallback=true;}
        const coverage=truncated?{status:'skipped-incomplete',missing:[]}:
            await this.checkCoverage({summary:text,requirements:preset.text,blocks,offset},context);
        this.host.diagnostics?.markCoverage?.(generationId,coverage.status);
        Object.assign(draft,{text,finish,truncated,interrupted,reasoningAmbiguous,synthesisFailed,coverage,preset:preset.name,
            compressionSource:blocks.join('\n\n'),generationId,generationBatch:state});
        return draft;
    }
    async generateSegments(state,text,{session,configuration,connection,limits,count,meta},recount){
        let finish='unknown',interrupted=false,reasoningAmbiguous=false;
        while(state.index<state.chunks.length){
            const chunk=state.chunks[state.index];
            const request=state.resume?await continuationRequest(chunk,text,limits.context,count):
                {...chunk,tokens:recount?await count(chunk.prompt,chunk.source):chunk.tokens};
            if(!request)throw Error('Не хватает места в контексте для продолжения этого фрагмента. Увеличьте контекст или запустите генерацию заново.');
            const original=state.phase==='draft';
            let result;
            try{
                result=await this.requestGeneration(session,configuration,{...request,outputLimit:chunk.outputLimit},limits,
                    {...meta,phase:state.phase,inputFirst:original?meta.rangeStart+chunk.first:null,inputLast:original?meta.rangeStart+chunk.last:null,
                        segment:state.index+1,segments:state.chunks.length},connection);
            }catch(error){
                this.checkGeneration(session,configuration);
                const failure=errorMeta(error);
                if(!(text.trim()||state.fallback)||failure.code==='GEN-006'||failure.stage!=='api'&&failure.stage!=='response')throw error;
                finish=error.name==='TimeoutError'||failure.code==='GEN-003'?'timeout':'error';
                interrupted=true;break;
            }
            const appended=state.resume?distinctParagraphs(appendContinuation(text,result.text)).join('\n\n'):
                text?text+'\n\n'+result.text:result.text;
            if(state.resume&&appended===distinctParagraphs(text).join('\n\n')){
                finish='no-progress';interrupted=true;break;
            }
            text=appended;
            reasoningAmbiguous=reasoningAmbiguous||result.ambiguous;
            finish=result.finish;
            if(result.truncated||result.interrupted){state.resume=true;interrupted=result.interrupted;break;}
            state.resume=false;state.index++;
        }
        return {text,finish,interrupted,reasoningAmbiguous};
    }
    async prepareSynthesis(state,text,{limits,count}){
        const blocks=distinctParagraphs(text),source=blocks.join('\n\n'),prompt=state.preset+'\n\n'+SYNTHESIS_PROMPT;
        const tokens=await count(prompt,source);
        const reserve=Math.min(limits.output,Math.max(64,Math.floor(limits.context/4)));
        if(inputBudget(limits.context,tokens)>=reserve){
            Object.assign(state,{phase:'synthesis',index:0,resume:false,chunks:[{prompt,source,tokens}]});
            return true;
        }
        if(state.reductions>=3||state.reductionInput!=null&&tokens>=state.reductionInput)return false;
        const outputLimit=Math.min(limits.output,Math.max(64,Math.floor(limits.context/8)));
        const chunks=await planSegments(prompt,blocks,{...limits,output:outputLimit},count);
        if(chunks.some(chunk=>inputBudget(limits.context,chunk.tokens)<Math.min(24,outputLimit)))return false;
        Object.assign(state,{phase:'reduce',index:0,resume:false,reductions:state.reductions+1,reductionInput:tokens,
            chunks:chunks.map(chunk=>({...chunk,outputLimit}))});
        return true;
    }
    async checkCoverage(input,{session,configuration,connection,limits,count,meta}){
        const result={status:'unavailable',missing:[]};
        if(!this.host.reviewCoverage)return result;
        let checked=0,all=0;
        const missing=new Map();
        try{
            this.setOperation({stage:'coverage',segment:0,segments:0});
            const plan=await planCoverage({...input,limits,count}),windows=plan.windows;
            all=plan.all;
            for(const [i,request] of windows.entries()){
                if(inputBudget(limits.context,request.tokens)<24)continue;
                const inputFirst=input.offset+request.first,inputLast=input.offset+request.last;
                const review=await this.requestGeneration(session,configuration,request,limits,
                    {...meta,phase:'coverage',inputFirst,inputLast,segment:i+1,segments:all},connection);
                const findings=!review.truncated&&!review.interrupted&&!review.ambiguous&&parseCoverage(review.text,inputFirst,inputLast);
                if(!findings)continue;
                checked++;
                for(const item of findings)missing.set(`${item.position}/${item.kind}`,item);
            }
        }catch(error){
            this.checkGeneration(session,configuration);
            if(errorMeta(error).code==='GEN-006')throw error;
            this.host.report?.(error,{severity:'warning',notify:false});
        }
        if(missing.size)return {status:'possible-omission',missing:[...missing.values()].sort((a,b)=>a.position-b.position).slice(0,12)};
        if(checked&&checked===all)return {status:'no-omissions-found',missing:[]};
        return result;
    }
    checkGeneration(session,configuration){
        this.assert(session);
        if(this.cancelled)throw tagError(Error('Генерация отменена.'),{code:'GEN-006',stage:'api',reason:this.cancelReason??'cancel-user'});
        if(configuration!==this.host.configuration?.())throw Error('Подключение к модели изменилось во время запроса. Повторите генерацию.');
    }
    async requestGeneration(session,configuration,{prompt,source,tokens,outputLimit},limits,meta,connection){
        const responseLength=Math.min(Math.floor(limits.output),outputLimit??Infinity,inputBudget(limits.context,tokens));
        if(responseLength<1)throw tagError(Error('В контексте не осталось места для ответа. Уменьшите диапазон или число записей.'),{code:'MEM-005',stage:'tokens',reason:'context-local'});
        this.checkGeneration(session,configuration);
        const unlock=this.host.lock?.(connection);
        let request={},metrics={...meta,context:limits.context,configuredOutput:limits.output,input:tokens,requestedOutput:responseLength};
        try {
            this.setOperation({stage:meta.phase==='coverage'?'coverage':'api',phase:meta.phase,segment:meta.segment,segments:meta.segments});
            const generate=()=>this.host[meta.phase==='coverage'?'reviewCoverage':'generate'](prompt,source,
                {responseLength,phase:meta.phase,onRequest:parameters=>request=parameters,...(connection?{connection}:{})});
            const translation=meta.phase==='translation';
            const generated=await trace({code:'GEN-001',stage:'api',operation:translation?'translate':'generate-'+meta.level,snapshot:{macroUsed:false,generation:'running'}},
                ()=>translation&&!connection?bounded(generate,130000,()=>this.host.cancel?.('cancel-unknown')):generate());
            this.checkGeneration(session,configuration);
            const raw=typeof generated==='string'?generated:generated?.text;
            const finish=generated?.finish??(generated?.truncated?'length':'unknown');
            const incomplete=generated?.truncated===true||generated?.interrupted===true;
            metrics={...metrics,finish,technical:incomplete?true:finish==='unknown'?null:false,
                received:generated?.received,reportedInput:generated?.reportedInput,stream:generated?.stream??request.stream};
            if(typeof raw!=='string')throw tagError(Error('Модель вернула некорректный формат ответа.'),{code:'GEN-005',stage:'response',reason:'invalid-response'});
            const cleaned=await this.host.cleanReasoning?.(raw)??{text:raw,ambiguous:false};
            this.checkGeneration(session,configuration);
            if(!cleaned.text.trim())throw tagError(Error('Модель вернула пустой текст воспоминания.'),{code:generated?.truncated?'GEN-007':'GEN-004',stage:'response',reason:generated?.truncated?'truncated':'empty'});
            return {...cleaned,finish,truncated:generated?.truncated===true,interrupted:generated?.interrupted===true};
        }catch(error){
            metrics.finish??=request.finish??(this.cancelled||error.name==='AbortError'?'canceled':error.name==='TimeoutError'?'timeout':'error');
            metrics.technical=metrics.finish!=='canceled';
            throw error;
        }finally{
            this.host.diagnostics?.recordGeneration?.({...request,...metrics});
            try{unlock?.();}catch(error){this.host.report?.(tagError(error,{code:'INT-004',stage:'unlock',reason:'release'}),{severity:'warning'});try{this.host.emergencyUnlock?.();}catch(failure){this.host.report?.(failure,{code:'INT-004',stage:'unlock',reason:'release',notify:false});}}
        }
    }
    chapterTarget(session,id,version){
        const entry=this.archive(session).entries.find(item=>item.id===id&&item.type==='summary');
        if(!entry||version!=null&&entry.version!==version)throw Error('Глава изменилась или удалена. Откройте её заново.');
        return entry;
    }
    originalChapterRange(session,entry){
        const sourceChat=entry.sourceChat??entry.origin?.chat;
        if(hasDetachedSources(entry)||sourceChat&&sourceChat!==session.key)throw Error('Исходные сообщения этой главы относятся к другому чату. Сохранённая глава остаётся в архиве.');
        const {matches,issues}=inspectSources(session.chat,entry.sources);
        const first=matches[0]?.index;
        if(issues.length||first===undefined||matches.some(({index},offset)=>index!==first+offset))
            throw Error('Не удалось восстановить исходный диапазон главы: сообщения изменены, удалены или идут в другом порядке. Сохранённая глава остаётся в архиве.');
        return captureRange(session.chat,first,matches.at(-1).index).map((source,i)=>({...source,hash:entry.sources[i].hash}));
    }
    chapterSlotsForRange(archive,range,chat=this.session().chat){
        if(!archive.chapterSlots?.length)return [];
        const rangeKey=chapterRangeKey(range),sourceKey=chapterSourceKey(range);
        const chapters=archive.entries.filter(entry=>entry.type==='summary');
        const numbers=new Map(chapters.map(entry=>[entry.id,Number(entryNumber(entry,archive.entries))]));
        const occupied=new Set(numbers.values());
        const {ranges}=narrativeOrder(chapters,archive.entries,chat),start=chat.indexOf(range[0].ref),end=chat.indexOf(range.at(-1).ref);
        const fits=slot=>!chapters.some(entry=>{
            const position=ranges.get(entry.id),number=numbers.get(entry.id);
            if(!position||position.historical||!Number.isSafeInteger(number))return true;
            return position.end<start?number>=slot.number:position.start>end?number<=slot.number:true;
        });
        const free=(archive.chapterSlots??[]).filter(slot=>!occupied.has(slot.number));
        const exact=free.filter(slot=>slot.rangeKey===rangeKey);
        if(exact.length)return exact.map(slot=>({...slot,ambiguous:exact.length>1||!fits(slot)}));
        const sameIds=free.filter(slot=>slot.sourceKey&&slot.sourceKey===sourceKey);
        if(sameIds.length)return sameIds.map(slot=>({...slot,ambiguous:sameIds.length>1||!fits(slot)}));
        return free.filter(slot=>!slot.sourceKey&&sourceKey&&fits(slot)).map(slot=>({...slot,ambiguous:true}));
    }
    async regenerateChapter(id,{session=null,version=null}={}){
        return this.run(async()=>{
            const s=session??this.session();this.assert(s);
            if(this.archive(s).pending||await this.pendingReceipt(s))throw Error('Сначала завершите незавершённую операцию в настройках.');
            const entry=this.chapterTarget(s,id,version),chapterNumber=Number(entryNumber(entry,this.archive(s).entries));
            return this.generateDraft({session:s,type:'summary',replaceId:id,replaceVersion:entry.version,chapterNumber,title:entry.title});
        });
    }
    async generateSummary(start,end,{allowOverlap=false,replaceId=null,replaceVersion=null,restoreNumber=null,newChapterNumber=false}={}) {
        return this.run(async()=>{
            const s=this.session();
            if(this.archive(s).pending||await this.pendingReceipt(s))throw Error('Сначала завершите или восстановите незавершённую операцию в настройках.');
            const archive=this.archive(s);
            const range=captureRange(s.chat,start,end),overlaps=findOverlaps(archive.entries,range);
            const old=replaceId?this.chapterTarget(s,replaceId,replaceVersion):null;
            if(old&&(hasDetachedSources(old)||old.sources.length!==range.length||old.sources.some((source,i)=>source.id!==range[i].id||!matchesSourceFingerprint(range[i].ref,source.hash))))
                throw Error('Исходный диапазон главы изменился. Сохранённая глава не будет заменена.');
            if(overlaps.length&&!allowOverlap&&!old)throw Error('Диапазон пересекается с уже обработанными сообщениями. Разрешите отдельную версию или выберите запись для замены.');
            const slots=old?[]:this.chapterSlotsForRange(archive,range,s.chat);
            const slot=restoreNumber!==null?slots.find(item=>item.number===restoreNumber):slots.find(item=>!item.ambiguous);
            if(restoreNumber!==null&&!slot)throw Error('Прежний номер не соответствует этому диапазону или уже занят.');
            if(!slot&&slots.length&&!newChapterNumber)throw Error('Выберите и подтвердите номер главы перед генерацией.');
            const held=(await this.recovery.reviews(s.key)).map(receiptEntry).filter(entry=>entry.type==='summary');
            this.assert(s);
            const number=old?Number(entryNumber(old,archive.entries)):slot?.number??Math.max(nextNumber('summary',archive.entries),
                ...(archive.chapterSlots??[]).map(item=>item.number+1),...held.map(entry=>(Number(entry.chapterNumber)||0)+1));
            return this.generateDraft({session:s,type:'summary',range,replaceId,replaceVersion:old?.version,chapterNumber:number,restoreNumber:slot?.number??null,ambiguousChapterSlot:slot?.ambiguous===true,title:old?.title??`Глава №${number}`,order:start});
        });
    }
    generateArc(ids,options={}) {return this.generateCollection('arc',ids,options);}
    generateVolume(ids,options={}) {return this.generateCollection('volume',ids,options);}
    async generateCollection(type,ids,{replaceId=null,replaceVersion}={}) {
        return this.run(async()=>{
            const s=this.session(),entries=this.archive(s).entries;
            if(this.archive(s).pending||await this.pendingReceipt(s))throw Error('Сначала завершите незавершённую операцию.');
            if(!Array.isArray(ids)||ids.length<2||new Set(ids).size!==ids.length)throw Error('Выберите не менее двух разных исходных записей.');
            const chosen=ids.map(id=>entries.find(e=>e.id===id));
            if(chosen.some(e=>e?.type!==LEVELS[type].sourceType))throw Error('Выбран неверный уровень или отсутствующая исходная запись.');
            const old=entries.find(entry=>entry.id===replaceId);
            if(replaceId&&(!old||old.type!==type||replaceVersion!==undefined&&old.version!==replaceVersion||!sameSavedValue(childrenIds(old),ids)))
                throw Error('Заменяемая запись или её источники изменились. Откройте её заново.');
            const links=type==='volume'?{chapterIds:[...ids],summaryIds:[]}:{summaryIds:[...ids]};
            return this.generateDraft({session:s,type,...links,sourceVersions:chosen.map(e=>e.version),replaceId,replaceVersion:old?.version,title:old?.title??`${LEVELS[type].name} №${nextNumber(type,entries)}`,order:Math.min(...chosen.map(e=>e.order))});
        });
    }
    async regenerate(draft) {
        return this.run(async()=>{
            this.assert(draft.session);
            if(draft.commitId||this.archive(draft.session).pending||await this.pendingReceipt(draft.session))throw Error('Сначала проверьте результат предыдущего сохранения.');
            return this.generateDraft(draft,{retry:true});
        });
    }
    async translateSummary(text,{session,entryId=null,version,type,number}={}) {
        let identity;
        try{
            return await this.run(async()=>{
                identity=this.host.generationIdentity?.();
                const original=entryId?entryIn(this.archive(session),entryId):null;
                const assertTarget=()=>{
                    this.assert(session);
                    const saved=entryId?entryIn(this.archive(session),entryId):null;
                    if(entryId&&(!saved||saved.version!==version||saved.text!==original?.text))
                        throw tagError(Error('Воспоминание изменилось. Откройте его заново.'),{code:'DATA-006',stage:'validation',reason:'state-changed'});
                };
                assertTarget();
                if(typeof text!=='string'||!text.trim())throw tagError(Error('Введите текст сводки для перевода.'),{code:'DATA-006',stage:'validation',reason:'invalid-data'});
                if(originalLanguage(text)==='en')return null;
                const configuration=this.host.configuration?.();
                const connection=await trace({code:'GEN-001',stage:'api'},()=>this.host.prepareGeneration?.());
                identity=this.host.generationIdentity?.(connection)??identity;
                this.checkGeneration(session,configuration);
                this.setOperation({stage:'tokens',type});
                const tokenStage={code:'MEM-005',stage:'tokens'};
                const limits=trace(tokenStage,()=>this.host.limits(connection));
                if(!Number.isFinite(limits?.context)||!Number.isFinite(limits?.output)||limits.output<1)
                    throw tagError(Error('Не удалось проверить лимиты перевода.'),{...tokenStage,reason:'limits-unavailable'});
                const count=async(prompt,source)=>{
                    const input=prompt+'\n\n'+source;
                    const tokens=await trace({...tokenStage,reason:'count-invalid'},()=>bounded(
                        ()=>this.host.countGeneration?this.host.countGeneration(input,connection):this.host.count(input),this.policy().tokensTimeout));
                    this.checkGeneration(session,configuration);
                    if(!Number.isFinite(tokens)||tokens<0)throw tagError(Error('Не удалось подсчитать объём перевода.'),{...tokenStage,reason:'count-invalid'});
                    return Math.ceil(tokens);
                };
                const parts=await planTranslation(text,limits,count);
                if(!parts)throw tagError(Error('Текст полностью не помещается в контекст для перевода. Увеличьте лимиты подключения.'),{...tokenStage,reason:'context-local'});
                const id=this.host.uuid(),translated=[];
                for(const [index,part] of parts.entries()){
                    assertTarget();
                    const result=await this.requestGeneration(session,configuration,{prompt:TRANSLATION_PROMPT,source:part.source,tokens:part.tokens},limits,
                        {id,kind:'translate',level:type,number,phase:'translation',segment:index+1,segments:parts.length},connection);
                    assertTarget();
                    const response=translationResponse(result);
                    if(response.reason)throw tagError(Error('Перевод не завершён. Исходный текст сохранён.'),{
                        code:response.reason==='truncated'?'GEN-007':'GEN-009',stage:'response',reason:response.reason});
                    if(!response.text.trim())throw tagError(Error('Модель вернула пустой перевод.'),{code:'GEN-004',stage:'response',reason:'empty'});
                    translated.push(part.before+response.text);
                }
                const result=translated.join('');
                if(result.trim().replace(/\s+/gu,' ')===text.trim().replace(/\s+/gu,' '))return null;
                return {text:result,sourceHash:translationSourceHash(text),language:'original'};
            });
        }catch(error){
            const tagged=tagError(error,{operation:'translate',translation:{...identity,level:type,number}});
            this.host.report?.(tagged,{notify:false});
            throw tagged;
        }
    }
    async continueDraft(draft,previousText){
        return this.run(async()=>{
            this.assert(draft.session);
            if(!draft.truncated||!draft.generationBatch||typeof previousText!=='string'||!previousText.trim())throw Error('Нет частичного текста для продолжения.');
            if(draft.commitId||this.archive(draft.session).pending||await this.pendingReceipt(draft.session))throw Error('Сначала проверьте результат предыдущего сохранения.');
            return this.generateDraft(draft,{continuing:true,previousText});
        });
    }
    journalKey(s,note=null){return note?.__journalKey??this.recovery.key(s.key);}
    pinReceipt(note,key){if(note&&!note.__journalKey)Object.defineProperty(note,'__journalKey',{value:key});return note;}
    receiptError(reason='save-unconfirmed'){this.setOperation({state:'waiting',outcome:'unknown'});return tagError(Error('Предыдущая запись ещё не подтверждена. Данные сохранены для проверки в настройках.'),{stage:'save',reason,saveOutcome:'unknown'});}
    sameChatForWrite(s,note,messages){
        if(messages.length>s.chat.length)return false;
        const local=s.chat.slice(0,messages.length),stamp=chat=>chatStamp(chat,note);
        if(stamp(local)===stamp(messages))return true;
        const normalize=this.host.normaliseSavedChat;
        return !!normalize&&stamp(normalize(local))===stamp(normalize(messages));
    }
    sourceCheck(note,archive,chat){
        const entry=receiptEntry(note);
        if(this.isPlainEdit(note)||note.intent==='activation'&&!entry.active||hasDetachedSources(entry))return {expected:0,found:0,issues:[]};
        if(note.intent==='activation')return this.activationSources(entry,archive,chat);
        if(entry.type==='summary'){
            const {matches,issues}=inspectSourceRange(chat,entry.sources);
            return {expected:entry.sources.length,found:matches.length,issues};
        }
        const ids=childrenIds(entry),index=hierarchyIndex(archive.entries),saved=new Map((note.dependencies??[]).map(item=>[item.id,item])),issues=[];
        let found=0;
        for(const id of ids){
            const child=index.byId.get(id),proof=saved.get(id);
            if(child?.type!==LEVELS[entry.type].sourceType)issues.push({id,reason:'missing'});
            else if(proof&&!sameSavedValue(proof,dependency(child)))issues.push({id,reason:'changed'});
            else found++;
        }
        return {expected:ids.length,found,issues};
    }
    receiptProblem(note,reason,check=null){
        const entry=receiptEntry(note);
        this.setOperation({state:'waiting',stage:reason==='source-changed'?'sources':'confirm',outcome:'unknown',entryId:entry.id,type:entry.type,title:entry.title});
        const message=reason==='source-changed'
            ?'Источники изменились. Сводка сохранена в журнале. Проверьте расхождения в разделе «Восстановление» и выберите исходники заново.'
            :'На сервере или в чате обнаружена другая версия записи. Сводка сохранена в журнале для проверки.';
        return tagError(Error(message),{code:'DATA-011',stage:reason==='source-changed'?'sources':'confirm',reason,
            operation:'record-recovery',recordRecovery:{id:entry.id,operationId:note.operationId,level:entry.type,version:entry.version,
                expected:check?.expected,found:check?.found,action:reason==='source-changed'?'rebind':'inspect'}});
    }
    guardLive(s,note,disk,{allowSourceConflict=false}={}){
        this.assert(s);this.checkReceiptOwner(this.archive(s),note);
        const local=this.archive(s),stored=disk.metadata?.[KEY]??emptyArchive(s.key);
        const sameBody=sameSavedValue(archiveBody(local),archiveBody(stored));
        const localCandidate=sameSavedValue(archiveBody(local),archiveBody(note.archive)),storedCandidate=sameSavedValue(archiveBody(stored),archiveBody(note.archive));
        if(!sameBody&&!(archiveStamp(local)===note.base&&storedCandidate)&&!(archiveStamp(stored)===note.base&&localCandidate))throw this.receiptProblem(note,'state-changed');
        if(!allowSourceConflict&&note.intent!=='restore'){
            const check=this.sourceCheck(note,local,s.chat);
            if(check.issues.length)throw this.receiptProblem(note,'source-changed',check);
        }
        if(!this.sameChatForWrite(s,note,disk.messages))throw this.receiptError('state-changed');
        this.saveGuard={key:this.journalKey(s,note),archive:s.metadata[KEY],chat:sourceStamp(s.chat,note)};
    }
    guardWrite(s,archive,note){
        this.assert(s);if(this.journalKey(s,note)!==this.recovery.key(s.key))throw this.receiptError('chat-changed');
        if(note.intent==='delete'){
            if(!sameSavedValue(archiveBody(archive),archiveBody(note.archive))
                ||this.saveGuard&&this.saveGuard.archive!==s.metadata[KEY]
                ||deletionChatStamp(s.chat,note.entryId)!==note.deleteChat
                ||!this.deletionSourceProof(s.chat,note))throw this.receiptError('state-changed');
            return;
        }
        if(this.saveGuard&&(this.saveGuard.archive!==s.metadata[KEY]||this.saveGuard.chat!==sourceStamp(s.chat,note)))throw this.receiptError('state-changed');
        if(note.intent!=='restore'){
            const check=this.sourceCheck(note,archive,s.chat);
            if(check.issues.length)throw this.receiptProblem(note,'source-changed',check);
        }
        const wanted=note.archive.entries.find(e=>e.id===note.entryId),actual=archive.entries.find(e=>e.id===note.entryId),view=e=>note.intent==='restore'&&e?Object.fromEntries(Object.entries(e).filter(([key])=>!['active','restored','needsReview'].includes(key))):e;
        if(!sameSavedValue(view(actual),view(wanted)))throw this.receiptError('state-changed');
    }
    trackedWrite(s,archive,kind,fn,override=new Map()){
        const note=this.activeReceipt,key=this.journalKey(s,note);if(this.nativeWrites.has(key))throw this.receiptError();
        const deleting=note?.intent==='delete',target=note?.archive.entries.find(e=>e.id===note.entryId),task={timedOut:false,settled:false,started:false};this.nativeWrites.set(key,task);
        const descriptor=note?{id:this.host.uuid(),state:'pending',kind,archive:archiveStamp(archive),chat:deleting?note.deleteChat:sourceStamp(s.chat,note),scope:'sources',sources:deleting?note.sourceState:sourceProof(s.chat,target,override)}:null;
        let promise;task.run=()=>promise??=(async()=>{
            try{
                if(note){note.write=descriptor;await this.keepReceipt(s,note);this.guardWrite(s,archive,note);}
                if(task.timedOut)throw Object.assign(Error('Запись не запущена после истечения времени проверки.'),{name:'TimeoutError'});
                task.started=true;return await this.recovery.writeExclusive(key,()=>{
                    if(note){
                        if(task.timedOut)throw this.receiptError();
                        this.guardWrite(s,archive,note);
                    }
                    return fn();
                });
            }finally{
                task.settled=true;if(this.nativeWrites.get(key)===task)this.nativeWrites.delete(key);
                if(note&&note.write?.id===descriptor.id){note.write.state='settled';try{await bounded(()=>this.recovery.settle(s.key,note.operationId,descriptor.id,key),this.policy().saveTimeout);}catch(error){this.host.report?.(error,{code:'UI-001',stage:'ui',operation:'ui',severity:'warning',notify:false});}}
                if(task.timedOut){try{this.assert(s);if(key===this.recovery.key(s.key))queueMicrotask(()=>this.requestReconciliation());}catch{}}
            }
        })();return task;
    }
    writeProof(note,disk){
        if(!note.write||archiveStamp(disk.metadata?.[KEY])!==note.write.archive)return false;
        if(note.intent==='delete')return !this.hasChapterOwner(disk.messages,note.entryId);
        const stamp=note.write.scope==='sources'?sourceStamp:chatStamp;
        return stamp(disk.messages,note)===note.write.chat&&matchesSourceProof(disk.messages,note.write.sources);
    }
    async settledReceipt(s,note,disk){
        const key=this.journalKey(s,note);if(this.nativeWrites.has(key))throw this.receiptError();
        if(note.write?.state==='pending'){
            if(await this.recovery.writeHeld(key)||!this.writeProof(note,disk))throw this.receiptError();
            await bounded(()=>this.recovery.settle(s.key,note.operationId,note.write.id,key),this.policy().saveTimeout);note.write.state='settled';this.assert(s);
        }
    }
    async persist(s,archive,verify=null) {
        this.assert(s);const note=this.activeReceipt;
        if(note)this.guardWrite(s,archive,note);
        if(note?.intent==='restore'){note.archive=clone(archive);note.archive.owner=s.key;note.archive.pending??={type:'restore',entryId:note.entryId,operationId:note.operationId};await this.keepReceipt(s,note);this.guardWrite(s,archive,note);}
        if(bytes(archive)>MAX_ARCHIVE_BYTES&&bytes(archive)>=bytes(this.archive(s)))throw Error('Архив достиг 20 MiB. Экспортируйте его и освободите место перед добавлением.');
        archive.owner=s.key;archive.revision=(archive.revision||0)+1;s.metadata[KEY]=archive;if(this.saveGuard)this.saveGuard.archive=archive;
        const expected=clone(archive),task=this.trackedWrite(s,archive,'save',()=>trace({stage:'save'},()=>this.host.save()));
        this.setOperation({state:'saving',stage:'write',owner:s.key,scope:this.recovery.key(s.key)});const target=archive.pending?.entryId??this.operation.entryId;
        try{
            const verified=await verifyWrite({write:task.run,onWriteTimeout:()=>task.timedOut=true,read:()=>trace({code:'DATA-005',stage:'read'},()=>this.host.read()),assert:()=>this.assert(s),policy:this.policy(),
                exists:disk=>!!target&&!!disk.metadata?.[KEY]?.entries?.some(e=>e.id===target),
                check:disk=>(!target||disk.metadata?.[KEY]?.entries?.some(e=>e.id===target&&e.version===archive.entries.find(x=>x.id===target)?.version))&&sameSavedValue(disk.metadata?.[KEY],expected)&&(!note||matchesSourceProof(disk.messages,note.write.sources))&&(!verify||verify(disk)),
                onCheck:check=>this.setOperation({state:'confirming',stage:'confirm',...check}),
            });if(target&&verified.metadata?.[KEY]?.entries?.some(e=>e.id===target))this.setOperation({recordConfirmed:true});
            if(!task.settled)throw this.receiptError();
        }catch(error){if(!archive.pending&&note?.owner===s.key&&note.intent!=='delete')archive.pending=clone(note.archive.pending);this.setOperation({state:'waiting',stage:'confirm',outcome:errorMeta(error).saveOutcome??'unknown',lastCheck:errorMeta(error).lastCheck??Date.now()});throw error;}
        if(bytes(archive)>WARN_ARCHIVE_BYTES)try{this.host.notify?.('warning','Архив больше 5 MiB. Рекомендуется экспортировать резервную копию.');}catch(error){this.host.report?.(error,{code:'UI-001',stage:'ui',severity:'warning'});}
    }
    async refreshAfterSave(s,entry){
        this.assert(s);this.setOperation({state:'saved',stage:'saved',outcome:'saved',recordConfirmed:true,entryId:entry.id,type:entry.type,title:entry.title});
        this.host.diagnostics?.markGeneration?.(null,'saved',entry.id);
        bounded(()=>this.refreshMemory(),this.policy().tokensTimeout).catch(error=>this.host.report?.(tagError(error,{code:'MEM-005',stage:'tokens'}),{operation:'save-'+entry.type,severity:'warning'}));return entry;
    }
    async pendingReceipt(s){const key=this.recovery.key(s.key),note=await bounded(()=>this.recovery.get(s.key,key),this.policy().readTimeout);this.assert(s);return this.pinReceipt(note,key);}
    requestReconciliation(){if(this.busy){this.reconcileQueued=true;return;}return this.reconcilePending().catch(error=>this.host.report?.(error,{operation:'backup-restore'}));}
    async keepReceipt(s,note){const key=this.journalKey(s,note);this.pinReceipt(note,key);await trace({stage:'save',reason:'storage'},()=>bounded(()=>this.recovery.put(s.key,note,key),this.policy().saveTimeout));this.assert(s);this.activeReceipt=note;if(!this.saveGuard)this.saveGuard={key,archive:s.metadata[KEY],chat:note.intent==='delete'?note.deleteChat:sourceStamp(s.chat,note)};return note;}
    async clearReceipt(s,note){
        const key=this.journalKey(s,note);
        if(this.nativeWrites.has(key))throw this.receiptError();
        try{
            await bounded(()=>this.recovery.removeReview(s.key,note.operationId,key),this.policy().saveTimeout);
            await bounded(()=>this.recovery.remove(s.key,note.operationId,key),this.policy().saveTimeout);
        }catch(error){
            if(errorMeta(error).reason==='pending')throw this.receiptError();
            this.host.report?.(error,{code:'UI-001',stage:'ui',operation:'ui',severity:'warning'});
        }
        this.assert(s);
    }
    makeReceipt(s,archive,operationId,base,previousActive=null){const snapshot=clone(archive);snapshot.owner=s.key;const entry=entryIn(snapshot,snapshot.pending.entryId);return {version:1,owner:s.key,operationId,entryId:entry.id,entryVersion:entry.version,base,archive:snapshot,sourceState:captureSourceState(entry,s.chat,true),previousActive:previousActive??snapshot.entries.filter(e=>e.id!==entry.id).map(e=>({id:e.id,version:e.version,active:e.active})),createdAt:new Date().toISOString()};}
    isRecordRevision(note){return ['record-edit','activation'].includes(note?.intent)||this.isChapterEditReceipt(note);}
    isPlainEdit(note){return note?.intent==='record-edit'&&note.dependencies===undefined;}
    async recoveryItems(s=this.session()){
        const key=this.recovery.key(s.key),active=await this.pendingReceipt(s);
        const parked=await bounded(()=>this.recovery.reviews(s.key,key),this.policy().readTimeout);
        this.assert(s);
        return [...(active?[active]:[]),...parked.filter(note=>note.operationId!==active?.operationId).map(note=>this.pinReceipt(note,key))];
    }
    async parkReceipt(s,note,reason,check=null){
        note.review=reason==='source-changed'?'sources':'version';
        const key=this.journalKey(s,note);this.pinReceipt(note,key);
        await trace({stage:'save',reason:'storage'},()=>bounded(()=>this.recovery.putReview(s.key,note,key),this.policy().saveTimeout));
        this.assert(s);
        throw this.receiptProblem(note,reason,check);
    }
    bindDraftRange(s,range){
        for(const source of range){
            const index=s.chat.indexOf(source.ref);
            if(index>=0){
                const data=(source.ref.extra??={})[KEY]??= {};
                data.id??=source.id??this.host.uuid();
                source.id=data.id;source.index=index;source.previousHidden=!!source.ref.is_system;
            }else source.id??=this.host.uuid();
        }
        return range.map(sourceRecord);
    }
    updateBoundPositions(s,note,archive){
        const entry=entryIn(archive,note.entryId);
        if(entry.type!=='summary'||!entry.sources.length||this.isPlainEdit(note)||note.intent==='activation'||hasDetachedSources(entry))return;
        const check=inspectSourceRange(s.chat,entry.sources);
        if(check.issues.length)throw this.receiptProblem(note,'source-changed',{expected:entry.sources.length,found:check.matches.length});
        entry.sources=check.matches.map(({source,index})=>({...source,index}));
        entry.order=entry.sources[0].index;
        const expected=receiptEntry(note);
        expected.sources=clone(entry.sources);expected.order=entry.order;
    }
    isChapterEditReceipt(note){
        return note?.intent==='chapter-edit'||note?.intent===undefined&&note?.archive.pending?.type==='commit'
            &&note.entryVersion>1&&note.archive.entries.some(entry=>entry.id===note.entryId&&entry.type==='summary');
    }
    checkReceiptOwner(archive,note){if(archive.pending&&(archive.pending.entryId!==note.entryId||archive.pending.type!==note.archive.pending.type||archive.pending.operationId&&archive.pending.operationId!==note.operationId))throw Error('Незавершённая операция отличается от этого результата. Откройте восстановление в настройках; повторный запрос не требуется.');}
    receiptMatches(note,archive,messages){
        const expected=receiptEntry(note),entry=entryIn(archive,note.entryId),view=e=>note.intent==='restore'&&e?Object.fromEntries(Object.entries(e).filter(([key])=>!['active','restored','needsReview'].includes(key))):e;
        if(!sameSavedValue(view(entry),view(expected))||archive.pending&&(archive.pending.entryId!==note.entryId||archive.pending.type!==note.archive.pending.type||archive.pending.operationId&&archive.pending.operationId!==note.operationId))return false;
        if(!archive.pending){if(note.intent==='restore'){if(entry.active||entry.restored&&!sourceOutcome(note,messages,true))return false;}else if(!this.isPlainEdit(note)&&note.intent!=='activation'&&!hasDetachedSources(entry)&&!sourceOutcome(note,messages))return false;}
        if(note.intent!=='restore'&&note.dependencies?.length&&this.sourceCheck(note,archive,messages).issues.length)return false;
        return true;
    }
    async inspectReceipt(s,note){
        const expected=note.archive.entries.find(e=>e.id===note.entryId);let disk=null;
        this.setOperation({state:'recovering',stage:'confirm',type:expected.type,title:expected.title,entryId:expected.id,owner:s.key,scope:this.recovery.key(s.key)});
        try{await verifyWrite({write:async()=>{},read:()=>trace({code:'DATA-005',stage:'read'},()=>this.host.read()),assert:()=>this.assert(s),policy:this.policy(),exists:d=>d.metadata?.[KEY]?.entries?.some(e=>e.id===note.entryId),
            check:d=>{disk=d;return this.receiptMatches(note,d.metadata?.[KEY],d.messages);},onCheck:check=>this.setOperation({stage:'confirm',...check}),
        });return {status:'saved',disk};}catch(error){this.assert(s);const stored=disk?.metadata?.[KEY],entry=stored?.entries?.find(e=>e.id===note.entryId),baseline=disk&&archiveStamp(stored??emptyArchive(s.key))===note.base,status=!errorMeta(error).readAccepted?'unknown':baseline?'missing':entry||stored?.pending&&stored.pending.entryId!==note.entryId?'conflict':disk?'missing':'unknown';this.setOperation({state:'waiting',stage:'confirm',outcome:status==='missing'?'missing':'unknown'});return {status,disk,error};}
    }
    async confirmReceiptRecord(s,note){
        if(note.checkpoint==='record')return;
        note.checkpoint='record';
        await this.keepReceipt(s,note);
    }
    async finishReceipt(s,note,disk){
        await this.settledReceipt(s,note,disk);
        await this.confirmReceiptRecord(s,note);
        this.guardLive(s,note,disk);
        const stored=disk.metadata[KEY];
        s.metadata[KEY]=clone(stored);this.saveGuard.archive=s.metadata[KEY];this.activeReceipt=note;
        if(this.archive(s).pending){this.archive(s).pending.operationId=note.operationId;await this.completePending(s,{confirmed:true});}
        await this.clearReceipt(s,note);const result=this.archive(s).entries.find(e=>e.id===note.entryId);await this.refreshAfterSave(s,result);return {status:'saved',entry:result};
    }
    async reconcilePending(){
        const s=this.optionalSession();if(!s||this.busy)return null;const pending=this.archive(s).pending;if(pending&&!['hide','commit'].includes(pending.type))return null;
        let note=await this.pendingReceipt(s);if(!note&&!pending||this.busy||note?.intent==='restore')return null;
        return this.run(async()=>{
            if(note?.intent==='delete')return this.resumeChapterDeletion(s,note,'check');
            if(!note){const archive=clone(this.archive(s)),operationId=archive.pending.operationId??this.host.uuid();archive.pending.operationId=operationId;note=await this.keepReceipt(s,this.makeReceipt(s,archive,operationId,'legacy'));}
            this.checkReceiptOwner(this.archive(s),note);const checked=await this.inspectReceipt(s,note);
            if(checked.status==='saved'){const result=await this.finishReceipt(s,note,checked.disk);this.host.notify?.('success','Незавершённое сохранение подтверждено. Воспоминание сохранено.');return result;}
            this.host.report?.(tagError(checked.error??Error('Запись ещё не подтверждена. Выполните восстановление в настройках.'),{code:'DATA-002',stage:'save',reason:'save-unconfirmed'}),{operation:'save-'+note.archive.entries.find(e=>e.id===note.entryId).type});return checked;
        },{allowOutstanding:true});
    }
    async saveDraft(draft,{title,text,translation}) {
        return this.run(async()=>{
            this.diagnosticState='saving';const s=draft.session;this.assert(s);
            if(!title?.trim()||!text?.trim())throw Error('Введите название и непустой текст.');
            if(draft.replaceId&&(draft.truncated||draft.interrupted||draft.synthesisFailed))throw Error('Неполную сводку нельзя использовать для замены. Продолжите или повторите генерацию.');
            const savedTranslation=translationForSave(text,translation);
            let archive=clone(this.archive(s));
            const previousReceipt=await this.pendingReceipt(s);
            if(draft.operationId){
                const parked=(await this.recoveryItems(s)).find(note=>note.operationId===draft.operationId&&note.review);
                if(parked){
                    const candidate=receiptEntry(parked);
                    candidate.title=title;candidate.text=text;
                    if(savedTranslation)candidate.translation=savedTranslation;else delete candidate.translation;
                    await this.parkReceipt(s,parked,parked.review==='sources'?'source-changed':'state-changed',this.sourceCheck(parked,archive,s.chat));
                }
            }
            const committed=draft.commitId&&(previousReceipt&&previousReceipt.operationId===draft.operationId
                ? previousReceipt.archive.entries.find(e=>e.id===draft.commitId)
                : archive.entries.find(e=>e.id===draft.commitId));
            if(committed&&committed.version>=draft.commitVersion){
                if(committed.version!==draft.commitVersion||committed.type!==draft.type||committed.title!==title||committed.text!==text||
                    !sameSavedValue(committed.translation,savedTranslation))throw Error('Этот результат уже записан. Завершите проверку сохранения с прежним текстом; изменения внесите через архив.');
                if(previousReceipt&&(previousReceipt.entryId!==committed.id||previousReceipt.operationId!==draft.operationId))throw Error('Предыдущая запись ожидает восстановления. Не сохраняйте её повторно.');
                const operationId=draft.operationId??this.host.uuid(),kind=!draft.replaceId&&committed.type==='summary'&&s.chat.some(m=>m.extra?.[KEY]?.exclusion?.owners?.includes(committed.id))?'hide':'commit';
                const note=previousReceipt??this.makeReceipt(s,{...archive,pending:{type:kind,entryId:committed.id,operationId}},operationId,'legacy');this.checkReceiptOwner(archive,note);
                const checked=await this.inspectReceipt(s,note);return (await this.resumeReceipt(s,note,checked)).entry;
            }
            if(archive.pending||previousReceipt)throw Error('Предыдущая запись ожидает восстановления. Не сохраняйте её повторно.');
            const prior=archive,base=archiveStamp(archive);
            const nowEntry=entryIn(archive,draft.replaceId),versionConflict=!!draft.replaceId&&(!nowEntry||nowEntry.version!==draft.replaceVersion);
            const missingChildren=draft.type!=='summary'&&childrenIds(draft).some(id=>!entryIn(archive,id));
            if(versionConflict||missingChildren)archive=clone(draft.recoveryBase??archive);
            const old=entryIn(archive,draft.replaceId),previousEntry=old?clone(old):null;
            if(draft.replaceId&&!old)throw Error('Не удалось найти ожидаемую версию записи. Черновик остаётся доступен в редакторе.');
            const previousActive=archive.entries.filter(e=>e.id!==draft.commitId&&e.id!==draft.replaceId).map(e=>({id:e.id,version:e.version,active:e.active}));
            if(draft.type==='summary'&&!old&&draft.chapterNumber!==undefined){
                if(archive.entries.some(entry=>entry.type==='summary'&&Number(entryNumber(entry,archive.entries))===draft.chapterNumber))throw Error('Номер главы уже занят. Создайте новый черновик.');
                if(draft.restoreNumber!=null){
                    const slot=this.chapterSlotsForRange(archive,draft.range,s.chat).find(item=>item.number===draft.restoreNumber);
                    if(!slot)throw Error('Прежний номер больше не доступен для этого диапазона.');
                    if(slot.ambiguous&&!draft.ambiguousChapterSlot)throw Error('Положение главы изменилось. Выберите диапазон и подтвердите номер заново.');
                }
            }
            const sources=draft.type==='summary'?this.bindDraftRange(s,draft.range):null;
            this.setOperation({stage:'tokens',type:draft.type,title});
            const compression=typeof draft.compressionSource==='string'?await createCompression(draft.compressionSource,text,this.compressionOptions()):null;
            this.assert(s);if(archiveStamp(this.archive(s))!==base)throw Error('Архив изменился во время подсчёта статистики. Повторите сохранение.');
            const chapterNumber=draft.type==='summary'
                ? (old?Number(entryNumber(old,archive.entries)):draft.chapterNumber)
                : undefined;
            const now=new Date().toISOString();
            const entry=old?reviseEntry(archive.entries,old.id,{title,text,translation:savedTranslation}):{
                id:draft.commitId??this.host.uuid(),type:draft.type,title,text,createdAt:now,updatedAt:now,order:draft.order,version:1,history:[],active:true,
                sources:[],summaryIds:[],needsReview:false,restored:false,preset:draft.preset,
            };
            if(!old&&savedTranslation)entry.translation=savedTranslation;
            if(!old)entry.active=true;
            entry.preset=draft.preset;if(compression)entry.compression=compression;
            if(draft.type==='summary'){
                if(Number.isSafeInteger(chapterNumber)&&chapterNumber>0)entry.chapterNumber=chapterNumber;
                const priorSources=new Map(previousEntry?.sources.map(source=>[source.id,source])??[]);
                entry.sources=sources.map(source=>({...source,previousHidden:priorSources.get(source.id)?.previousHidden??source.previousHidden}));
                if(draft.restoreNumber!=null)archive.chapterSlots=archive.chapterSlots.filter(slot=>slot.number!==draft.restoreNumber);
            }
            else {
                if(draft.type==='volume')entry.chapterIds=[...draft.chapterIds];else entry.summaryIds=[...draft.summaryIds];
                entry.needsReview=entry.needsReview||childrenIds(entry).some(id=>archive.entries.find(e=>e.id===id)?.needsReview);
                const replaced=draft.type==='volume'?hierarchyIndex(archive.entries).descendants(entry):new Set(childrenIds(entry));
                if(!old)for(const e of archive.entries)if(replaced.has(e.id))e.active=false;
            }
            if(!old)archive.entries.push(entry);
            const revision=!!old||draft.type==='summary'&&draft.restoreNumber!=null;
            this.setOperation({type:entry.type,title:entry.title,entryId:entry.id});
            draft.operationId??=this.host.uuid();archive.pending={type:!revision&&draft.type==='summary'&&this.settings().exclude?'hide':'commit',entryId:entry.id,operationId:draft.operationId};
            const note=this.makeReceipt(s,archive,draft.operationId,base,previousActive);
            note.previousEntry=previousEntry;
            note.dependencies=draft.dependencies??[];
            if(revision)note.intent=draft.type==='summary'?'chapter-edit':'record-edit';
            const check=this.sourceCheck(note,prior,s.chat);
            if(versionConflict||check.issues.length){
                draft.commitId=entry.id;draft.commitVersion=entry.version;
                return this.parkReceipt(s,note,versionConflict?'state-changed':'source-changed',check);
            }
            if(revision)return (await this.persistRevision(s,note,draft)).entry;
            draft.commitId=entry.id;draft.commitVersion=entry.version;
            return this.commitRecord(s,note,archive);
        });
    }
    async commitRecord(s,note,archive){
        const receipt=await this.keepReceipt(s,note);
        await this.persist(s,archive,disk=>!this.sourceCheck(note,disk.metadata[KEY],disk.messages).issues.length);
        await this.confirmReceiptRecord(s,note);
        if(archive.pending)await this.completePending(s,{confirmed:true});
        await this.clearReceipt(s,receipt);
        return this.refreshAfterSave(s,entryIn(this.archive(s),note.entryId));
    }
    async completePending(s,{confirmed=false}={}) {
        this.assert(s);
        const archive=this.archive(s),pending=archive.pending;if(!pending)return {issues:[]};
        if(pending.type==='backup'){await this.persist(s,archive);await this.saveBackupGlobals(s,pending.globals);archive.pending=null;await this.persist(s,archive);return {issues:[]};}
        const entry=archive.entries.find(e=>e.id===pending.entryId);if(!entry)throw Error('Журнал ссылается на отсутствующую запись. Экспортируйте архив и обратитесь за восстановлением.');
        if(pending.type==='restore')return this.restoreInternal(s,entry);
        if(this.activeReceipt)this.updateBoundPositions(s,this.activeReceipt,archive);
        // Recovery must pass the same durability gate as the first attempt.
        if(!confirmed)await this.persist(s,archive,disk=>!entry.active||inspectSources(disk.messages,entry.sources).issues.length===0);
        if(pending.type==='commit') {archive.pending=null;await this.persist(s,archive);return {issues:[]};}
        const {matches,issues}=inspectSources(s.chat,entry.sources);
        if(issues.length)throw Error('Исходники незавершённой операции изменены или недоступны. Используйте восстановление; сообщения не будут скрыты автоматически.');
        // All ownership metadata exists before the first native save. Repeating this step is idempotent.
        for(const {message:m} of matches) {
            const data=m.extra[KEY];
            if(data.exclusion) {if(!data.exclusion.owners.includes(entry.id))data.exclusion.owners.push(entry.id);}
            else if(!m.is_system)data.exclusion={owners:[entry.id],previousHidden:!!m.is_system};
        }
        let remaining=entry.sources;
        while(remaining.length) {
            this.assert(s);
            const current=inspectSources(s.chat,remaining);
            if(current.issues.length)throw Error('Источники изменились во время исключения. Операция сохранена для восстановления.');
            const candidates=current.matches.filter(x=>x.message.extra[KEY].exclusion?.owners.includes(entry.id)&&!x.message.is_system).sort((a,b)=>a.index-b.index);
            if(!candidates.length)break;
            const group=[candidates[0]];
            for(const next of candidates.slice(1)){if(next.index!==group.at(-1).index+1)break;group.push(next);}
            // The native function changes the whole contiguous range synchronously, then saves once.
            const task=this.trackedWrite(s,archive,'hide',()=>this.host.hide(group[0].index,group.at(-1).index,false),new Map(group.map(x=>[x.source.id,true])));
            try{await bounded(task.run,this.policy().saveTimeout,()=>task.timedOut=true);}catch(error){this.setOperation({state:'waiting',stage:'sources',outcome:'unknown'});throw tagError(error,{code:'MEM-008',stage:'sources'});}
            const done=new Set(group.map(x=>x.source.id));remaining=remaining.filter(x=>!done.has(x.id));
        }
        this.assert(s);
        await this.persist(s,archive,disk=>{const check=inspectSources(disk.messages,entry.sources);return !check.issues.length&&check.matches.every(x=>x.message.is_system===true)&&(!this.activeReceipt||sourceOutcome(this.activeReceipt,disk.messages));});
        archive.pending=null;entry.restored=false;await this.persist(s,archive,disk=>!this.activeReceipt||sourceOutcome(this.activeReceipt,disk.messages));
        return {issues:[]};
    }
    async restoreInternal(s,entry) {
        const archive=this.archive(s);
        const {matches,issues}=inspectSources(s.chat,entry.sources);
        let remaining=[];
        for(const {message:m,source} of matches) {
            const owned=m.extra?.[KEY]?.exclusion;
            if(!owned?.owners?.includes(entry.id))continue;
            if(owned.owners.length>1)owned.owners=owned.owners.filter(id=>id!==entry.id);
            else remaining.push(source);
        }
        while(remaining.length) {
            this.assert(s);
            const current=inspectSources(s.chat,remaining);issues.push(...current.issues);
            const candidates=current.matches.filter(x=>x.message.extra?.[KEY]?.exclusion?.owners.includes(entry.id)).sort((a,b)=>a.index-b.index);
            if(!candidates.length)break;
            const group=[candidates[0]],previousHidden=candidates[0].message.extra[KEY].exclusion.previousHidden;
            for(const next of candidates.slice(1)){if(next.index!==group.at(-1).index+1||next.message.extra[KEY].exclusion.previousHidden!==previousHidden)break;group.push(next);}
            // Markers stay present during the native save: a crash can safely retry restoration.
            if(group.some(x=>!!x.message.is_system!==previousHidden)){
                const task=this.trackedWrite(s,archive,'unhide',()=>this.host.hide(group[0].index,group.at(-1).index,!previousHidden),new Map(group.map(x=>[x.source.id,previousHidden])));
                try{await bounded(task.run,this.policy().saveTimeout,()=>task.timedOut=true);}catch(error){this.setOperation({state:'waiting',stage:'sources',outcome:'unknown'});throw tagError(error,{code:'MEM-008',stage:'sources'});}
            }
            this.assert(s);
            for(const {message:m} of group)delete m.extra[KEY].exclusion;
            const done=new Set([...group.map(x=>x.source.id),...current.issues.map(x=>x.source.id)]);
            remaining=remaining.filter(x=>!done.has(x.id));
        }
        const finalSources=inspectSources(s.chat,entry.sources),restoredMatches=finalSources.matches;
        for(const issue of finalSources.issues)if(!issues.some(x=>x.source.id===issue.source.id))issues.push(issue);
        entry.restored=issues.length===0;entry.active=false;
        if(entry.type==='arc')for(const source of archive.entries)if(entry.summaryIds.includes(source.id))source.active=true;
        if(this.activeReceipt?.previousActive&&entry.type!=='summary'){
            const children=hierarchyIndex(archive.entries).descendants(entry),previous=new Map(this.activeReceipt.previousActive.map(x=>[x.id,x]));
            for(const child of archive.entries)if(children.has(child.id)&&previous.has(child.id)&&previous.get(child.id).version===child.version)child.active=previous.get(child.id).active;
        }
        // Preserve unresolved ownership for changed sources, with an explicit issue marker.
        entry.needsReview=entry.needsReview||issues.length>0;
        archive.pending=null;
        await this.persist(s,archive,disk=>{
            const expected=new Map(restoredMatches.map(x=>[x.source.id,x.message])),check=inspectSources(disk.messages,restoredMatches.map(x=>x.source));
            return !check.issues.length&&check.matches.every(({source,message:m})=>{const current=expected.get(source.id);return !!m.is_system===!!current.is_system&&JSON.stringify(m.extra?.[KEY])===JSON.stringify(current.extra?.[KEY]);});
        });
        return {issues};
    }
    async restore(id) {
        return this.run(async()=>{
            const s=this.session(),archive=clone(this.archive(s)),entry=archive.entries.find(e=>e.id===id);
            if(!entry||entry.type!=='summary')throw Error('Выберите главу для восстановления исходников.');
            if(hasDetachedSources(entry))throw Error('Исходники восстановленной копии принадлежат другому чату или отсутствуют. Сообщения текущего чата не изменены.');
            if(archive.pending||await this.pendingReceipt(s))throw Error('Сначала восстановите незавершённую операцию.');
            archive.pending={type:'restore',entryId:id};await this.persist(s,archive);
            const result=await this.restoreInternal(s,entry);await this.refreshMemory();return result;
        });
    }
    async resumeReceipt(s,note,checked,restore=false){
        if(checked.status==='unknown')throw checked.error??this.receiptError();
        if(checked.status==='conflict'){
            const check=this.sourceCheck(note,this.archive(s),s.chat);
            throw this.receiptProblem(note,check.issues.length?'source-changed':'state-changed',check);
        }
        if(this.isRecordRevision(note)){
            if(checked.status==='saved')return this.finishReceipt(s,note,checked.disk);
            await this.settledReceipt(s,note,checked.disk);
            if(archiveStamp(checked.disk.metadata?.[KEY]??emptyArchive(s.key))!==note.base)throw this.receiptError('state-changed');
            if(restore){await this.clearReceipt(s,note);this.host.diagnostics?.markGeneration?.(null,'canceled',note.entryId);this.setOperation({state:'canceled',outcome:null});return {status:'canceled'};}
            return this.persistRevision(s,note);
        }
        await this.settledReceipt(s,note,checked.disk);this.guardLive(s,note,checked.disk,{allowSourceConflict:restore||note.intent==='restore'});
        restore=restore||note.intent==='restore';if(!restore&&checked.status==='saved')return this.finishReceipt(s,note,checked.disk);
        const stored=checked.disk.metadata?.[KEY]??emptyArchive(s.key);
        if(checked.status==='missing'&&archiveStamp(stored)!==note.base)throw this.receiptError('state-changed');
        const archive=clone(checked.status==='missing'?note.archive:stored),entry=archive.entries.find(e=>e.id===note.entryId);
        if(!restore)this.updateBoundPositions(s,note,archive);
        if(restore){note.intent='restore';archive.pending={type:'restore',entryId:note.entryId,operationId:note.operationId};note.archive=clone(archive);}
        if(!restore)return {status:'saved',entry:await this.commitRecord(s,note,archive)};
        await this.keepReceipt(s,note);await this.persist(s,archive);
        const result=await this.restoreInternal(s,entry);
        await this.clearReceipt(s,note);const saved=this.archive(s).entries.find(e=>e.id===note.entryId);await this.refreshAfterSave(s,saved);return {status:'saved',entry:saved,issues:result.issues??[]};
    }
    async persistRevision(s,note,draft=null){
        this.assert(s);
        const previous=this.archive(s),hadArchive=Object.hasOwn(s.metadata,KEY);
        await this.keepReceipt(s,note);
        const archive=clone(note.archive),target=archive.entries.find(entry=>entry.id===note.entryId);
        if(draft){draft.commitId=target.id;draft.commitVersion=target.version;}
        let disk;
        try{disk=await trace({code:'DATA-005',stage:'read'},()=>bounded(()=>this.host.read(),this.policy().readTimeout));}
        catch(error){this.setOperation({state:'waiting',stage:'confirm',outcome:'unknown'});throw error;}
        this.assert(s);
        if(archiveStamp(previous)!==note.base||archiveStamp(this.archive(s))!==note.base
            ||archiveStamp(disk.metadata?.[KEY]??emptyArchive(s.key))!==note.base)throw this.receiptProblem(note,'state-changed');
        this.guardLive(s,note,disk);
        this.updateBoundPositions(s,note,archive);
        archive.pending=null;
        this.setOperation({type:target.type,title:target.title,entryId:target.id});
        this.editWrite={metadata:s.metadata,archive:previous};
        try{
            await this.persist(s,archive,stored=>{
                if(note.intent==='activation')return !this.sourceCheck(note,archive,s.chat).issues.length&&
                    !this.sourceCheck(note,stored.metadata[KEY],stored.messages).issues.length;
                return this.isPlainEdit(note)||hasDetachedSources(target)||sourceOutcome(note,stored.messages);
            });
        }catch(error){
            if(s.metadata[KEY]===archive){if(hadArchive)s.metadata[KEY]=previous;else delete s.metadata[KEY];}
            throw error;
        }finally{this.editWrite=null;}
        await this.clearReceipt(s,note);
        return {status:'saved',entry:await this.refreshAfterSave(s,target)};
    }
    async recover(mode) {
        return this.run(async()=>{
            const s=this.session();let note=await this.pendingReceipt(s),archive=this.archive(s);
            if(note?.intent==='delete')return this.resumeChapterDeletion(s,note,mode==='restore'?'cancel':'complete');
            if(!note&&['hide','commit'].includes(archive.pending?.type)){const copy=clone(archive),operationId=copy.pending.operationId??this.host.uuid();copy.pending.operationId=operationId;note=await this.keepReceipt(s,this.makeReceipt(s,copy,operationId,'legacy'));}
            if(note){this.checkReceiptOwner(archive,note);const checked=await this.inspectReceipt(s,note);return this.resumeReceipt(s,note,checked,mode==='restore');}
            if(mode==='restore'&&archive.pending?.type==='backup'){await this.saveBackupGlobals(s,archive.pending.previousGlobals);archive.entries.forEach(e=>e.active=false);archive.pending=null;await this.persist(s,archive);await this.refreshMemory();return {issues:[]};}
            if(mode==='restore'&&archive.pending){archive.pending.type='restore';await this.persist(s,archive);}
            if(!archive.pending)return {status:'idle',issues:[]};
            const result=await this.completePending(s);await this.refreshMemory();return result;
        });
    }
    async retryRecord(operationId){
        return this.run(async()=>{
            const s=this.session(),note=(await this.recoveryItems(s)).find(item=>item.operationId===operationId);
            if(!note)throw Error('Операция уже завершена или относится к другому чату.');
            if(note.review){
                const check=this.sourceCheck(note,this.archive(s),s.chat);
                if(note.review==='version'||check.issues.length)throw this.receiptProblem(note,note.review==='version'?'state-changed':'source-changed',check);
                return this.applyRebinding(s,note,null,{});
            }
            if(note.intent==='delete')return this.resumeChapterDeletion(s,note,'complete');
            this.checkReceiptOwner(this.archive(s),note);
            return this.resumeReceipt(s,note,await this.inspectReceipt(s,note));
        });
    }
    async rebindRecord(operationId,binding,patch,{session}={}){
        return this.run(async()=>{
            const s=this.session();if(session)this.assert(session);
            const note=(await this.recoveryItems(s)).find(item=>item.operationId===operationId);
            if(!note||note.intent==='delete'||note.intent==='activation'||this.isPlainEdit(note))throw Error('Этот результат не ожидает новой привязки.');
            return this.applyRebinding(s,note,binding,patch);
        });
    }
    async applyRebinding(s,note,binding,patch){
        const local=this.archive(s),entry=clone(receiptEntry(note));
        const primary=await this.pendingReceipt(s),owned=primary?.operationId===note.operationId;
        if(primary&&!owned||local.pending&&!owned)throw Error('Другая операция текущего чата ещё ожидает проверки.');
        if(note.review==='version')throw this.receiptProblem(note,'state-changed');
        if(owned){
            const checked=await this.inspectReceipt(s,note);
            if(!checked.disk||checked.status==='unknown')throw checked.error??this.receiptError();
            const stored=checked.disk.metadata?.[KEY]??emptyArchive(s.key);
            const previous=archiveStamp(stored)===note.base;
            const staged=stored.pending?.entryId===note.entryId&&(!stored.pending.operationId||stored.pending.operationId===note.operationId)&&sameSavedValue(entryIn(stored,note.entryId),entry);
            if(!previous&&!staged)throw this.receiptProblem(note,'state-changed');
            await this.settledReceipt(s,note,checked.disk);
            this.guardLive(s,note,checked.disk,{allowSourceConflict:true});
            const previousOwners=new Set(note.sourceState.filter(source=>source.exclusion?.owners.includes(entry.id)).map(source=>source.id));
            if(entry.type==='summary'&&s.chat.some(message=>{
                const source=message.extra?.[KEY];
                return source?.exclusion?.owners.includes(entry.id)&&!previousOwners.has(source.id);
            }))
                throw Error('Видимость строк исходного диапазона изменилась. Сначала проверьте возврат исходников этой операции.');
        }
        const current=entryIn(local,entry.id);
        const isStaged=owned&&local.pending?.entryId===entry.id&&sameSavedValue(current,entry);
        if(!isStaged&&!sameSavedValue(current??null,note.previousEntry??null))throw this.receiptProblem(note,'state-changed');
        if(!current&&entry.type==='summary'&&local.entries.some(other=>other.type==='summary'&&entryNumber(other,local.entries)===entryNumber(entry,note.archive.entries)))
            throw this.receiptProblem(note,'state-changed');
        const archive=clone(local);
        const previousActive=local.entries.filter(other=>other.id!==entry.id).map(other=>({id:other.id,active:other.active,version:other.version}));
        if(isStaged&&note.base!=='legacy'){
            const flags=new Map(note.previousActive.map(item=>[item.id,item]));
            for(const other of archive.entries){
                const before=flags.get(other.id);
                if(before?.version===other.version)other.active=before.active;
            }
        }
        if(entry.type==='summary'&&binding?.range){
            this.checkRange(s,binding.range);
            entry.sources=this.bindDraftRange(s,binding.range);entry.order=entry.sources[0].index;
            if(hasDetachedSources(entry)||entry.sourceChat)entry.sourceChat=s.key;
            entry.detachedSources=false;
        }else if(entry.type!=='summary'&&binding?.ids){
            const ids=binding.ids;
            if(ids.length<2||new Set(ids).size!==ids.length||ids.some(id=>entryIn(archive,id)?.type!==LEVELS[entry.type].sourceType))
                throw Error('Выберите не менее двух доступных записей нужного уровня.');
            if(entry.type==='volume')entry.chapterIds=[...ids];else entry.summaryIds=[...ids];
            entry.order=Math.min(...ids.map(id=>entryIn(archive,id).order));
        }
        if(patch.title!==undefined){
            if(!patch.title.trim()||!patch.text?.trim())throw Error('Введите название и непустой текст.');
            if(entry.text!==patch.text)delete entry.compression;
            entry.title=patch.title;entry.text=patch.text;
            const translation=translationForSave(entry.text,patch.translation??entry.translation);
            if(translation)entry.translation=translation;else delete entry.translation;
        }
        const at=archive.entries.findIndex(other=>other.id===entry.id);
        if(at>=0)archive.entries[at]=entry;else archive.entries.push(entry);
        if(entry.type!=='summary'&&entry.active){
            const covered=hierarchyIndex(archive.entries).descendants(entry);
            for(const other of archive.entries)if(covered.has(other.id))other.active=false;
        }
        const oldConflicts=new Set(memoryConflicts(local.entries,s.key).map(pair=>pair.slice().sort().join('|')));
        if(memoryConflicts(archive.entries,s.key).some(pair=>!oldConflicts.has(pair.slice().sort().join('|'))))
            throw Error('Новые исходники пересекаются с другой активной записью. Выберите независимые исходники.');
        archive.pending={type:note.archive.pending.type,entryId:entry.id,operationId:note.operationId};
        const next=this.makeReceipt(s,archive,note.operationId,archiveStamp(local),isStaged&&note.base!=='legacy'?note.previousActive:previousActive);
        next.previousEntry=note.previousEntry??null;
        next.dependencies=childrenIds(entry).map(id=>dependency(entryIn(archive,id)));
        if(note.intent)next.intent=note.intent;
        const check=this.sourceCheck(next,archive,s.chat);
        if(check.issues.length)throw this.receiptProblem(next,'source-changed',check);
        this.saveGuard=null;
        await this.keepReceipt(s,next);
        await bounded(()=>this.recovery.removeReview(s.key,note.operationId,this.journalKey(s,note)),this.policy().saveTimeout);
        return {status:'saved',entry:await this.commitRecord(s,next,archive)};
    }
    async change(fn) {
        return this.run(async()=>{
            const s=this.session(),archive=clone(this.archive(s)),before=archiveStamp(this.archive(s));
            if(archive.pending||await this.pendingReceipt(s))throw Error('Сначала завершите незавершённую операцию.');
            await fn(archive,s);this.assert(s);if(before!==archiveStamp(this.archive(s)))throw Error('Архив изменился во время операции. Повторите действие.');await this.persist(s,archive);await this.refreshMemory();return archive;
        });
    }
    compressionOptions(){return {host:this.host,bounded,timeout:this.policy().tokensTimeout,hash:text=>fingerprint({name:'compression-result',mes:text})};}
    edit(id,patch,{session,version}={}) {
        return this.run(async()=>{
            const s=this.session();if(session)this.assert(session);
            const current=this.archive(s),pending=await this.pendingReceipt(s);
            if(pending){
                const wanted=receiptEntry(pending),translation=translationForSave(patch.text,Object.hasOwn(patch,'translation')?patch.translation:wanted?.translation);
                if(!this.isPlainEdit(pending)||pending.entryId!==id||version!==undefined&&pending.entryVersion!==version+1||
                    wanted.title!==patch.title||wanted.text!==patch.text||!sameSavedValue(wanted.translation,translation))
                    throw Error('Для этой записи или чата есть незавершённая операция. Откройте «Восстановление».');
                const checked=await this.inspectReceipt(s,pending);await this.resumeReceipt(s,pending,checked);return this.archive(s);
            }
            if(current.pending)throw Error('Сначала завершите незавершённую операцию.');
            const saved=entryIn(current,id);
            if(!saved||version!==undefined&&saved.version!==version)throw Error('Запись изменилась или удалена. Откройте её заново.');
            const baseline=archiveStamp(current),archive=clone(current);
            const compression=saved.compression?await editCompression(saved.compression,patch.text,this.compressionOptions()):null;
            this.assert(s);
            if(baseline!==archiveStamp(this.archive(s)))throw Error('Архив изменился во время операции. Повторите действие.');
            const entry=reviseEntry(archive.entries,id,patch);if(compression)entry.compression=compression;
            const operationId=this.host.uuid();
            archive.pending={type:'commit',entryId:id,operationId};
            const note=this.makeReceipt(s,archive,operationId,baseline);
            note.intent='record-edit';note.previousEntry=clone(saved);
            await this.persistRevision(s,note);
            return this.archive(s);
        });
    }
    activationSources(entry,archive,chat){
        const index=hierarchyIndex(archive.entries);
        const chapters=[entry,...[...index.descendants(entry)].map(id=>index.byId.get(id))].filter(item=>item?.type==='summary'&&!hasDetachedSources(item));
        const result={expected:0,found:0,issues:[]};
        for(const chapter of chapters){
            const check=inspectSourceRange(chat,chapter.sources);
            result.expected+=chapter.sources.length;result.found+=check.matches.length;
            result.issues.push(...check.issues);
        }
        return result;
    }
    activationPlan(id,active,s=this.session()){
        const before=this.archive(s),archive=clone(before),entry=entryIn(archive,id);
        if(!entry)throw Error('Запись не найдена.');
        if(entry.active===active)return {archive,entry,changed:false,missingContext:0};
        const index=hierarchyIndex(before.entries),original=entryIn(before,id);
        entry.active=active;
        if(active){
            const overlap=[...index.ancestors(original),...[...index.descendants(original)].map(other=>index.byId.get(other))].find(other=>other?.active);
            const pair=memoryConflicts(archive.entries,s.key).find(pair=>pair.includes(id));
            const conflict=overlap??(pair&&index.byId.get(pair.find(other=>other!==id)));
            if(conflict)throw Error(`Источники пересекаются с активной записью «${displayTitle(conflict,before.entries)}». Сначала измените её статус или выберите независимую запись.`);
            const check=this.activationSources(entry,archive,s.chat);
            if(check.issues.length)throw Error(`Не удалось проверить исходники записи. Найдено ${check.found} из ${check.expected}. Откройте запись и проверьте её диапазон.`);
            const included=memorySources(archive.entries,s.chat,s.key).episodes,descendants=index.descendants(original);
            if(importedSourceConflicts(archive.entries,s.chat).some(item=>!included.has(item.entryId)&&(item.entryId===id||descendants.has(item.entryId))))
                throw Error('Исходники сохранённой копии повторяют видимые сообщения этого чата. Проверьте их видимость перед активацией.');
        }
        const beforeSources=active?null:memorySources(before.entries,s.chat,s.key);
        const afterSources=active?null:memorySources(archive.entries,s.chat,s.key);
        const missingContext=active?0:s.chat.filter(message=>{
            const sourceId=message.extra?.[KEY]?.id;
            return message.is_system&&beforeSources.ids.has(sourceId)&&!afterSources.ids.has(sourceId);
        }).length;
        return {archive,entry,changed:true,missingContext,unlinked:!active&&!beforeSources.ids.size};
    }
    toggle(id,active,{session,version}={}) {
        return this.run(async()=>{
            const s=this.session();if(session)this.assert(session);
            const before=this.archive(s),pending=await this.pendingReceipt(s);
            if(pending?.intent==='activation'&&pending.entryId===id&&receiptEntry(pending).active===active&&
                (version===undefined||version===pending.entryVersion)){
                await this.resumeReceipt(s,pending,await this.inspectReceipt(s,pending));
                return this.archive(s);
            }
            if(pending||before.pending)throw Error('Сначала проверьте незавершённую запись в разделе «Восстановление».');
            if(version!==undefined&&entryIn(before,id)?.version!==version)throw Error('Запись изменилась. Откройте её заново.');
            const {archive,changed}=this.activationPlan(id,active,s);
            if(!changed)return before;
            const operationId=this.host.uuid();
            archive.pending={type:'commit',entryId:id,operationId};
            const note=this.makeReceipt(s,archive,operationId,archiveStamp(before));
            note.intent='activation';note.previousEntry=clone(entryIn(before,id));
            await this.persistRevision(s,note);
            return this.archive(s);
        });
    }
    disableAll() {return this.change(a=>a.entries.forEach(e=>e.active=false));}

    unlinkChapter(partId,chapterId){
        return this.change(archive=>{
            const index=hierarchyIndex(archive.entries),part=index.byId.get(partId);
            if(part?.type!=='arc'||!part.summaryIds.includes(chapterId))throw Error('Связь главы с частью уже изменилась.');
            if(part.summaryIds.length<=2)throw Error('В части должны остаться хотя бы две главы.');
            part.summaryIds=part.summaryIds.filter(id=>id!==chapterId);
            part.needsReview=true;
            for(const ancestor of index.ancestors(part))ancestor.needsReview=true;
        });
    }
    chapterDeletionPlan(s,id){
        const existing=this.archive(s),entry=existing.entries.find(item=>item.id===id&&item.type==='summary');
        if(!entry)return null;
        if(hierarchyIndex(existing.entries).parents.has(id))throw Error('Сначала исключите главу из связанных частей.');
        const archive=clone(existing);
        // Legacy user titles without a number used their index. Pin the visible numbers before removing any entry.
        for(const chapter of archive.entries.filter(item=>item.type==='summary')){
            const number=Number(entryNumber(chapter,existing.entries));
            if(Number.isSafeInteger(number)&&number>0)chapter.chapterNumber=number;
        }
        const number=Number(entryNumber(entry,existing.entries)),rangeKey=hasDetachedSources(entry)?null:chapterRangeKey(entry.sources);
        archive.entries=archive.entries.filter(item=>item.id!==id);
        const occupied=archive.entries.some(item=>item.type==='summary'&&item.chapterNumber===number);
        if(rangeKey&&Number.isSafeInteger(number)&&number>0&&!occupied){
            archive.chapterSlots=(archive.chapterSlots??[]).filter(slot=>slot.number!==number);
            archive.chapterSlots.push({number,rangeKey,sourceKey:chapterSourceKey(entry.sources)});
        }
        const operationId=this.host.uuid();
        archive.owner=s.key;
        archive.pending={type:'delete',entryId:id,operationId}; // Only the local journal holds this marker.
        const sourceState=[],counts=new Map();
        for(const message of s.chat){
            const sourceId=message.extra?.[KEY]?.id;
            if(sourceId)counts.set(sourceId,(counts.get(sourceId)??0)+1);
        }
        for(const message of s.chat){
            const data=message.extra?.[KEY];
            if(!data?.exclusion?.owners?.includes(id))continue;
            if(counts.get(data.id)!==1)throw Error('Не удалось однозначно проверить метки исходного сообщения.');
            sourceState.push({id:data.id,hidden:!!message.is_system,exclusion:exclusionAfterDeletion(data.exclusion,id)});
        }
        return {version:1,owner:s.key,operationId,entryId:id,entryVersion:entry.version,base:archiveStamp(existing),archive,
            createdAt:new Date().toISOString(),intent:'delete',deleteChat:deletionChatStamp(s.chat,id),sourceState,previousActive:[]};
    }
    async deleteChapter(id,{session=null,version=null}={}){
        return this.run(async()=>{
            const s=session??this.session(),note=await this.pendingReceipt(s);
            if(note?.intent==='delete'&&note.entryId===id)return this.resumeChapterDeletion(s,note,'complete');
            if(note||this.archive(s).pending)throw Error('Сначала завершите незавершённую операцию в настройках.');
            const plan=this.chapterDeletionPlan(s,id);
            if(!plan)return {status:'absent'};
            if(version!=null&&plan.entryVersion!==version)throw Error('Глава изменилась. Откройте её и подтвердите удаление заново.');
            return this.resumeChapterDeletion(s,plan,'begin');
        });
    }
    hasChapterOwner(chat,id){
        return chat.some(message=>message.extra?.[KEY]?.exclusion?.owners?.includes(id));
    }
    deletionSourceProof(chat,note){
        return !this.hasChapterOwner(chat,note.entryId)&&matchesSourceProof(chat,note.sourceState);
    }
    async resumeChapterDeletion(s,note,mode){
        this.assert(s);
        const candidate=clone(note.archive);
        candidate.pending=null;
        const confirmed={...candidate,revision:(candidate.revision||0)+1};
        const matches=disk=>sameSavedValue(disk.metadata?.[KEY],confirmed)
            &&!this.hasChapterOwner(disk.messages,note.entryId);
        this.setOperation({state:'recovering',stage:'confirm',owner:s.key,scope:this.recovery.key(s.key),title:'Удаление главы'});
        let disk;
        if(mode==='begin'){
            disk=await bounded(()=>this.host.read(),this.policy().readTimeout);
        }else{
            try{
                await verifyWrite({write:async()=>{},read:()=>this.host.read(),
                    check:value=>{disk=value;return matches(value);},assert:()=>this.assert(s),policy:this.policy()});
            }catch(error){
                if(!errorMeta(error).readAccepted)throw this.receiptError();
            }
        }
        this.assert(s);
        await this.settledReceipt(s,note,disk);
        const saved=matches(disk),old=this.archive(s),baseline=archiveStamp(disk.metadata?.[KEY]??emptyArchive(s.key))===note.base;
        if(!baseline&&!saved||archiveStamp(old)!==note.base&&!sameSavedValue(old,confirmed))throw this.receiptError('state-changed');
        if(!saved&&mode==='cancel'){
            await this.clearReceipt(s,note);
            return {status:'canceled'};
        }
        if(!saved&&mode==='check'){
            this.setOperation({state:'waiting',outcome:'unknown'});
            return {status:'waiting'};
        }
        if(!saved&&(deletionChatStamp(s.chat,note.entryId)!==note.deleteChat
            ||deletionChatStamp(disk.messages,note.entryId)!==note.deleteChat
            &&deletionChatStamp(this.host.normaliseSavedChat?.(disk.messages)??disk.messages,note.entryId)!==note.deleteChat))throw this.receiptError('source-changed');
        if(!saved)await this.keepReceipt(s,note);
        this.assert(s);
        if(this.archive(s)!==old||!saved&&deletionChatStamp(s.chat,note.entryId)!==note.deleteChat)throw this.receiptError('state-changed');
        const touched=[],knownSources=new Set(note.sourceState.map(source=>source.id));
        this.restoring=true;
        try{
            for(const message of s.chat){
                const data=message.extra?.[KEY];
                if(!data?.exclusion?.owners?.includes(note.entryId))continue;
                if(!knownSources.has(data.id))throw this.receiptError('source-changed');
                const clean={...data},exclusion=exclusionAfterDeletion(data.exclusion,note.entryId);
                if(exclusion)clean.exclusion=exclusion;else delete clean.exclusion;
                touched.push({message,data,clean});
                message.extra[KEY]=clean;
            }
            if(saved)s.metadata[KEY]=confirmed;
            else {
                if(!this.deletionSourceProof(s.chat,note))throw this.receiptError('source-changed');
                await this.persist(s,candidate,disk=>matches(disk)&&deletionChatStamp(disk.messages,note.entryId)===note.deleteChat&&this.deletionSourceProof(disk.messages,note));
            }
        }catch(error){
            if(s.metadata[KEY]===candidate)s.metadata[KEY]=old;
            for(const {message,data,clean} of touched)if(message.extra?.[KEY]===clean)message.extra[KEY]=data;
            throw error;
        }finally{this.restoring=false;}
        await this.clearReceipt(s,note);
        this.setOperation({state:'saved',stage:'saved',outcome:'saved',recordConfirmed:true,title:'Глава удалена'});
        bounded(()=>this.refreshMemory(),this.policy().tokensTimeout).catch(error=>this.host.report?.(error,{severity:'warning'}));
        return {status:'saved'};
    }
    deleteEntry(id,restoreSummaries=false,{unlink=false}={}) {
        if(this.archive().entries.some(entry=>entry.id===id&&entry.type==='summary'))return this.deleteChapter(id);
        return this.change((a,s)=>{
            const e=a.entries.find(e=>e.id===id);if(!e)throw Error('Запись не найдена.');
            const index=hierarchyIndex(a.entries),parents=index.parents.get(id)??[];
            if(parents.length&&(!unlink||parents.some(p=>childrenIds(p).length<3)))throw Error('Запись входит в связанную часть или том. У каждого родителя после удаления должны остаться минимум две исходные записи; требуется явное подтверждение отвязывания.');
            if(e.type!=='summary'&&(e.active||index.ancestors(e).some(p=>p.active))){const covered=index.descendants(e);for(const source of a.entries)if(covered.has(source.id))source.active=false;}
            for(const parent of index.ancestors(e))parent.needsReview=true;
            for(const parent of parents){const key=parent.type==='volume'?'chapterIds':'summaryIds';parent[key]=parent[key].filter(sourceId=>sourceId!==id);}
            if(e.type!=='summary'&&restoreSummaries)for(const source of a.entries)if(childrenIds(e).includes(source.id))source.active=true;
            a.entries=a.entries.filter(x=>x.id!==id);
        });
    }
    importArchive(incoming,mode) {
        return this.change((a,s)=>{
            if(mode==='replace'&&s.chat.some(m=>m.extra?.[KEY]?.exclusion?.owners.length))throw Error('Перед заменой архива восстановите все исходники. Объединение доступно без этого.');
            const result=mode==='replace'?clone(incoming):mergeArchives(a,incoming,()=>this.host.uuid());
            if(mode==='replace')resolveImportedChapterNumbers([],result.entries,a.chapterSlots);
            a.entries=result.entries;a.pending=null;
        });
    }
    async saveBackupGlobals(s,patch) {
        if(!patch||!Object.keys(patch).length)return;
        this.assert(s);const validated={};
        if(patch.settings)Object.assign(validated,validateBackupSettings(patch.settings));
        if(patch.prompts)validated.prompts=validatePromptGroups(patch.prompts);
        if(typeof this.host.saveSettings!=='function')throw Error('Не удалось проверить сохранение общих настроек. Обновите SillyTavern и повторите восстановление.');
        Object.assign(this.settings(),clone(validated));await bounded(()=>this.host.saveSettings(validated),this.policy().saveTimeout);this.assert(s);
    }
    backupBlocked(reason,error=null){
        const state=this.backupRecoveryStatus??={kind:'none',operationId:null,stage:'confirm',checked:false,outcome:'unknown'};
        state.reason=reason;state.action=reason==='unsettled'?'wait':reason==='conflict'?'inspect':'retry';
        this.setOperation({state:'waiting',stage:'confirm',outcome:state.outcome==='missing'?'missing':'unknown'});
        return tagError(Error('Восстановление копии приостановлено безопасно. Повторите проверку; незавершённые данные и файл копии сохранены.',error?{cause:error}:undefined),{code:'DATA-009',stage:'restore',operation:'backup-restore',reason:'pending',backupRecovery:clone(state)});
    }
    async prepareBackupRestore(s){
        const pending=this.archive(s).pending;
        let recoveryArchive=null;
        this.backupRecoveryStatus={kind:pending?.type??'none',operationId:pending?.operationId??pending?.entryId??null,stage:pending?.type==='hide'?'sources':'confirm',checked:false,outcome:'unknown',reason:'unknown',action:'retry'};
        try{
            let note=await this.pendingReceipt(s);
            if(note?.intent==='delete')throw this.backupBlocked('unsettled');
            if(note||['hide','commit'].includes(pending?.type)){
                if(!note){const copy=clone(this.archive(s)),operationId=copy.pending.operationId??this.host.uuid();copy.pending.operationId=operationId;note=await this.keepReceipt(s,this.makeReceipt(s,copy,operationId,'legacy'));}
                Object.assign(this.backupRecoveryStatus,{kind:note.intent==='restore'?'restore':note.archive.pending.type,operationId:note.operationId});
                this.checkReceiptOwner(this.archive(s),note);const checked=await this.inspectReceipt(s,note);
                Object.assign(this.backupRecoveryStatus,{checked:!!checked.disk&&errorMeta(checked.error).readAccepted!==false,outcome:checked.status});
                if(!['saved','missing'].includes(checked.status))throw this.backupBlocked(checked.status==='conflict'?'conflict':'unknown',checked.error);
                // An explicit backup restore may preserve a missing paid result as an inactive archive entry.
                await this.resumeReceipt(s,note,checked,checked.status==='missing'||note.intent==='restore');
                if(await this.pendingReceipt(s))throw this.backupBlocked('unsettled');
                this.activeReceipt=null;this.saveGuard=null;
                if(checked.status==='missing')this.host.notify?.('info',this.isChapterEditReceipt(note)?'Неподтверждённое изменение главы отменено. Продолжаю восстановление копии.':'Незавершённый результат сохранён в архив без активности. Продолжаю восстановление копии.');
            }else if(pending){
                const disk=await bounded(()=>trace({code:'DATA-005',stage:'read'},()=>this.host.read()),this.policy().readTimeout);this.assert(s);this.backupRecoveryStatus.checked=true;
                if(this.nativeWrites.has(this.recovery.key(s.key)))throw this.backupBlocked('unsettled');
                const stored=disk.metadata?.[KEY];
                if(!['backup','restore'].includes(pending.type)||!sameSavedValue(archiveBody(stored),archiveBody(this.archive(s)))||!sameSavedValue(disk.messages,s.chat)||stored?.pending&&!sameSavedValue(stored.pending,pending))throw this.backupBlocked('conflict');
                this.backupRecoveryStatus.outcome='saved';
                if(pending.type==='backup'&&stored.pending){
                    const desired={...pending.globals?.settings,...(pending.globals?.prompts?{prompts:pending.globals.prompts}:{})},previous={...pending.previousGlobals?.settings,...(pending.previousGlobals?.prompts?{prompts:pending.previousGlobals.prompts}:{})},settings=this.settings();
                    if(Object.keys(desired).some(key=>!sameSavedValue(settings[key],desired[key])&&!sameSavedValue(settings[key],previous[key])))throw this.backupBlocked('conflict');
                }
                s.metadata[KEY]=clone(stored);recoveryArchive=s.metadata[KEY];
                if(pending.type==='restore'){
                    const entry=this.archive(s).entries.find(e=>e.id===pending.entryId);if(!entry)throw this.backupBlocked('conflict');
                    await this.restoreInternal(s,entry);
                }else if(stored.pending)await this.completePending(s);
            }
            if(this.nativeWrites.has(this.recovery.key(s.key)))throw this.backupBlocked('unsettled');
            if(this.archive(s).pending)throw this.backupBlocked('unknown');
        }catch(error){
            this.assert(s);
            if(recoveryArchive&&s.metadata[KEY]===recoveryArchive&&!recoveryArchive.pending)recoveryArchive.pending=clone(pending);
            if(errorMeta(error).backupRecovery)throw error;
            throw this.backupBlocked(this.nativeWrites.has(this.recovery.key(s.key))?'unsettled':'unknown',error);
        }
    }
    async backupBaseline(s){
        let disk;try{disk=await bounded(()=>trace({code:'DATA-005',stage:'read'},()=>this.host.read()),this.policy().readTimeout);this.assert(s);}catch(error){throw this.backupBlocked('unknown',error);}
        this.backupRecoveryStatus.checked=true;
        if(!sameSavedValue(disk.metadata?.[KEY]??null,s.metadata[KEY]??null)||!sameSavedValue(disk.messages,s.chat))throw this.backupBlocked('conflict');
        return clone(disk);
    }
    async restoreBackup(backup,options={},session=null) {
        if(this.promptWrite)throw Error('Дождитесь сохранения пресета перед восстановлением копии.');
        return this.run(async()=>{
            const s=session??this.session();this.assert(s);
            const file=backup?.legacy?parseBackup(JSON.stringify({format:'pensieve',version:1,archive:backup.archive})):parseBackup(JSON.stringify(backup));
            if(backup?.source?.hadPendingOperation)file.source.hadPendingOperation=true;
            const mode=options.mode??'merge';if(!['merge','replace'].includes(mode))throw Error('Неизвестный способ восстановления.');
            if(options.restorePrompts&&!file.prompts||options.restoreSettings&&!file.settings)throw Error('В этой прежней копии нет выбранных промптов или настроек.');
            await this.prepareBackupRestore(s);
            const current=this.archive(s),settings=this.settings();
            if(mode==='replace'&&s.chat.some(m=>m.extra?.[KEY]?.exclusion?.owners.length))throw Error('Перед заменой архива восстановите собственные исключения сообщений. Объединение доступно без этого.');
            this.activeReceipt=null;this.saveGuard=null;this.setOperation({state:'recovering',stage:'confirm',type:null,title:null,entryId:null,recordConfirmed:false});
            const restoredPrompts=options.restorePrompts?mergePromptGroups(settings.prompts,validatePromptGroups(file.prompts)):clone(settings.prompts);
            const candidateSettings={...clone(settings),...(options.restoreSettings?validateBackupSettings(file.settings):{}),prompts:restoredPrompts};
            const baseline=await this.backupBaseline(s),stamp=JSON.stringify([s.metadata[KEY]??null,settings]),previousArchive=clone(s.metadata[KEY]),hadArchive=Object.hasOwn(s.metadata,KEY);
            const plan=planRestore(current,file,{targetKey:s.key,mode,activate:options.activate===true,uuid:()=>this.host.uuid(),chat:s.chat});
            if(options.activate){
                const ordered=narrativeOrder(memoryEntries(plan.archive.entries),plan.archive.entries,s.chat),text=memoryText(plan.archive.entries,candidateSettings,ordered.entries),tokens=await this.countMemoryText(automaticMemory(text,candidateSettings)||text);this.assert(s);
                const limits=this.host.limits();if(memoryConflicts(plan.archive.entries,s.key).length)throw Error('Восстановление активности создаёт пересечения памяти. Восстановите записи без активности.');
                if(importedSourceConflicts(plan.archive.entries,s.chat).length)throw Error('В текущем чате уже есть исходные сообщения копии. Восстановите без активности или сначала вручную исключите эти сообщения штатными средствами SillyTavern.');
                if(!Number.isFinite(tokens)||tokens>candidateSettings.tokenLimit||text&&(!Number.isFinite(limits.context)||tokens>=limits.context))throw Error('Активная копия превышает лимит токенов или контекст модели. Восстановите без активности либо измените лимит.');
            }
            this.assert(s);if(stamp!==JSON.stringify([s.metadata[KEY]??null,settings]))throw Error('Память или настройки изменились во время проверки. Повторите восстановление.');
            // A durable marker blocks all injection until both complete-archive writes verify.
            const globals={...(options.restoreSettings?{settings:clone(file.settings)}:{}),...(options.restorePrompts?{prompts:clone(restoredPrompts)}:{})},previousGlobals={...(options.restoreSettings?{settings:validateBackupSettings(settings)}:{}),...(options.restorePrompts?{prompts:clone(settings.prompts)}:{})};
            const operationId=this.host.uuid();plan.archive.pending={type:'backup',operationId,globals,previousGlobals};
            const candidateBody=clone(archiveBody(plan.archive));this.backupRecoveryStatus={kind:'backup',operationId,stage:'write',checked:true,outcome:'unknown',reason:'unknown',action:'retry'};
            let globalsApplied=false;this.restoring=true;
            try{
                this.host.inject('');await this.persist(s,plan.archive);
                if(Object.keys(globals).length){globalsApplied=true;await this.saveBackupGlobals(s,globals);}
                plan.archive.pending=null;await this.persist(s,plan.archive);this.assert(s);
                this.restoring=false;this.setOperation({state:'saved',stage:'saved',outcome:'saved'});bounded(()=>this.refreshMemory(),this.policy().tokensTimeout).catch(error=>this.host.report?.(error,{code:'MEM-005',stage:'tokens',severity:'warning'}));return plan;
            }catch(error){
                // Never start a rollback over a still-running native writer or a newer chat/archive.
                let rollbackAllowed=false;
                if(!this.nativeWrites.has(this.recovery.key(s.key)))try{
                    const disk=await bounded(()=>this.host.read(),this.policy().readTimeout);this.assert(s);
                    rollbackAllowed=sameSavedValue(s.chat,baseline.messages)&&sameSavedValue(disk.messages,baseline.messages)&&sameSavedValue(archiveBody(s.metadata[KEY]),candidateBody)&&(sameSavedValue(archiveBody(disk.metadata?.[KEY]),candidateBody)||sameSavedValue(disk.metadata?.[KEY]??null,previousArchive??null));
                }catch{}
                if(!rollbackAllowed){if(s.metadata[KEY]===plan.archive&&sameSavedValue(archiveBody(plan.archive),candidateBody))plan.archive.pending={type:'backup',operationId,globals,previousGlobals};this.restoring=false;throw this.backupBlocked(this.nativeWrites.has(this.recovery.key(s.key))?'unsettled':'conflict',error);}
                if(hadArchive)s.metadata[KEY]=clone(previousArchive);else delete s.metadata[KEY];
                let globalsRollback=!globalsApplied;
                if(globalsApplied){
                    const desired={...globals.settings,...(globals.prompts?{prompts:globals.prompts}:{})},previous={...previousGlobals.settings,...(previousGlobals.prompts?{prompts:previousGlobals.prompts}:{})};
                    // Preserve any newer user edit instead of overwriting it during a late rollback.
                    if(Object.keys(desired).every(key=>JSON.stringify(settings[key])===JSON.stringify(desired[key]))){Object.assign(settings,clone(previous));try{await this.saveBackupGlobals(s,previousGlobals);globalsRollback=true;}catch{}}
                }
                let rollback=false;try{this.assert(s);const task=this.trackedWrite(s,previousArchive??emptyArchive(s.key),'save',()=>trace({stage:'save'},()=>this.host.save()));await verifyWrite({write:task.run,onWriteTimeout:()=>task.timedOut=true,read:()=>this.host.read(),assert:()=>this.assert(s),policy:this.policy(),check:disk=>sameSavedValue(disk.metadata?.[KEY]??null,previousArchive??null)&&sameSavedValue(disk.messages,baseline.messages)});rollback=task.settled;}catch{}
                this.restoring=false;bounded(()=>this.refreshMemory(),this.policy().tokensTimeout).catch(()=>{});
                Object.assign(this.backupRecoveryStatus,{stage:'rollback',checked:rollback,outcome:rollback&&globalsRollback?'missing':'unknown',reason:rollback&&globalsRollback?'rolled-back':'unknown',action:'retry'});
                throw tagError(Error(rollback&&globalsRollback?'Восстановление копии не завершено. Предыдущее состояние подтверждено; можно повторить попытку.':'Откат не подтверждён. Повторите проверку перед восстановлением; файл копии сохранён.',{cause:error}),{code:'DATA-009',stage:'restore',operation:'backup-restore',reason:'pending',backupRecovery:clone(this.backupRecoveryStatus)});
            }
        },{allowOutstanding:true});
    }
    confirmedPendingArchive(s,archive,note){
        if(!['hide','commit'].includes(archive.pending?.type))return null;
        if(!note||note.base==='legacy'||note.operationId!==archive.pending.operationId)return null;
        const target=receiptEntry(note);
        if(!target||!sameSavedValue(entryIn(archive,note.entryId),target)||
            target.version>1&&!note.previousEntry||!matchesSourceProof(s.chat,note.sourceState))return null;
        const prior=new Map(note.previousActive.map(item=>[item.id,item]));
        const entries=archive.entries.filter(entry=>entry.id!==note.entryId).map(entry=>{
            const state=prior.get(entry.id);
            return state?.version===entry.version?{...entry,active:state.active}:entry;
        });
        if(note.previousEntry)entries.push(note.previousEntry);
        const active=memoryEntries(entries),index=hierarchyIndex(entries),covered=new Set(active.flatMap(entry=>[entry.id,...index.descendants(entry)]));
        const proven=memorySources(entries,s.chat,s.key,active).episodes;
        if(entries.some(entry=>entry.type==='summary'&&covered.has(entry.id)&&!hasDetachedSources(entry)&&entry.sources.length&&!proven.has(entry.id)))return null;
        return {...archive,entries,pending:null};
    }
    async memory() {
        const s=trace({code:'MEM-001',stage:'chat'},()=>this.session()),settings=this.settings();
        const note=await this.pendingReceipt(s).catch(()=>null);
        this.assert(s);
        const live=this.memoryArchive(s);
        const unconfirmedRevision=!live.pending&&this.isRecordRevision(note)&&sameSavedValue(archiveBody(live),archiveBody(note.archive));
        const pending=unconfirmedRevision?{...live,pending:note.archive.pending}:live;
        const fallback=this.confirmedPendingArchive(s,pending,note),archive=fallback??pending,entries=archive.entries;
        const active=trace({code:'MEM-003',stage:'hierarchy'},()=>memoryEntries(entries));
        const ordered=trace({code:'MEM-003',stage:'hierarchy'},()=>narrativeOrder(active,entries,s.chat));
        const text=trace({code:'MEM-004',stage:'content'},()=>memoryText(entries,settings,ordered.entries));
        const previewText=automaticMemory(text,settings)||text;
        const tokens=await trace({code:'MEM-005',stage:'tokens'},()=>this.countMemoryText(previewText));
        this.assert(s);
        const sources=trace({code:'MEM-008',stage:'sources'},()=>memorySources(entries,s.chat,s.key,ordered.entries));
        const conflicts=trace({code:'MEM-003',stage:'hierarchy'},()=>memoryConflicts(entries,s.key)),sourceConflicts=trace({code:'MEM-008',stage:'sources'},()=>importedSourceConflicts(entries,s.chat).filter(c=>!sources.episodes.has(c.entryId))),enabled=settings.enabled&&settings.inject;
        const limits=trace({code:'MEM-005',stage:'tokens'},()=>this.host.limits()),modelOverflow=!!text&&(!Number.isFinite(limits.context)||tokens>=limits.context);
        const blocked=enabled&&(!!this.restoring||!!archive.pending||sourceConflicts.length>0||tokens>settings.tokenLimit||conflicts.length>0||modelOverflow);
        const diagnostic=this.restoring||archive.pending?{code:'MEM-002',stage:'active',reason:'pending'}:sourceConflicts.length?{code:'MEM-010',stage:'sources',reason:'source-duplicate'}:conflicts.length?{code:'MEM-010',stage:'hierarchy',reason:'memory-overlap'}:!Number.isFinite(limits.context)?{code:'MEM-005',stage:'tokens',reason:'limits-unavailable'}:modelOverflow?{code:'MEM-005',stage:'tokens',reason:'context-local'}:{code:'MEM-005',stage:'tokens',reason:'memory-limit'};
        return {text,previewText,tokens,conflicts,sourceConflicts,sourceIds:sources.ids,sourceEpisodes:sources.episodes,coverageEntries:fallback||this.editWrite?entries:undefined,blocked,enabled,diagnostic,placement:Number(settings.position),limitExceeded:tokens>settings.tokenLimit||modelOverflow,entries:ordered.entries,orderWarnings:ordered.warnings,reason:this.restoring?'Восстановление памяти ожидает подтверждения сохранения.':archive.pending?'Есть незавершённая операция памяти. Исходники или активность могли измениться. Откройте «Восстановление» в настройках.':sourceConflicts.length?'Восстановленная память повторяет исходные сообщения текущего чата. Отключите её или вручную исключите эти сообщения штатными средствами SillyTavern.':conflicts.length?'Активные воспоминания пересекаются. Отключите дублирующую запись.':modelOverflow?'Активная память с резервом ответа не помещается в контекст текущей модели. Отключите часть записей либо увеличьте лимит.':`Память занимает ≈${tokens} токенов при лимите ${settings.tokenLimit}. Отключите часть записей или увеличьте лимит.`};
    }
    async prepareContext(request,type='normal',{deferDelivery=false}={}) {
        const s=this.optionalSession();if(!s)return this.refreshMemory();
        if(!Array.isArray(request)||request===s.chat)throw tagError(Error('Для формирования контекста требуется отдельная копия сообщений.'),{code:'MEM-008',stage:'sources',reason:'separate-copy'});
        const memory=await this.refreshMemory();this.assert(s);
        if(memory.enabled&&!memory.blocked&&memory.placement!==-1&&!deferDelivery){
            const ids=memory.sourceIds??new Set();
            // ST derives Continue's writeback prefix from the terminal request item.
            // Removing a covered terminal source would overwrite it with another message.
            if(type==='continue'&&ids.has(s.chat.at(-1)?.extra?.[KEY]?.id))throw tagError(Error('Дописывание этого сообщения остановлено: оно уже входит в активную память. Для новой реплики используйте обычную отправку в чат. Исходный текст сохранён.'),{code:'MEM-010',stage:'sources',reason:'continue-covered'});
            trace({code:'MEM-008',stage:'sources'},()=>stripMemorySources(request,s.chat,ids));
        }
        return memory;
    }
    refreshMemory() {
        const epoch=++this.memoryEpoch;
        this.host.inject('');
        this.memoryTask=(async()=>{
            const s=this.optionalSession();if(!s)return {text:'',tokens:0,enabled:false,blocked:false,entries:[]};
            const stamp=()=>this.memoryStamp(s);
            let memory,before;
            do {before=stamp();memory=await this.memory();this.assert(s);if(epoch!==this.memoryEpoch)return this.memoryTask;}while(before!==stamp());
            this.memorySnapshot={memory,session:s,stamp:stamp()};
            this.host.inject(memory.enabled&&!memory.blocked&&memory.placement!==-1?memory.text:'');return memory;
        })();
        return this.memoryTask;
    }
    peekMemory() {
        const cached=this.memorySnapshot;if(!cached)return null;
        try{this.assert(cached.session);if(cached.stamp!==this.memoryStamp(cached.session))return null;}catch{return null;}
        return cached.memory;
    }
    orderEntries(entries=null) {const s=this.session(),all=this.archive(s).entries;return narrativeOrder(entries??chronological(all),all,s.chat);}
    entries() {return this.orderEntries().entries;}
}

const operationMeta={generateSummary:{operation:'generate-summary',stage:'handler'},regenerateChapter:{operation:'generate-summary',stage:'handler'},generateArc:{operation:'generate-arc',stage:'handler'},generateVolume:{operation:'generate-volume',stage:'handler'},memory:{code:'MEM-002',stage:'active',operation:'context'},prepareContext:{code:'MEM-009',stage:'handoff',operation:'context'},refreshMemory:{code:'MEM-007',stage:'injection',operation:'context'},restoreBackup:{code:'DATA-009',stage:'restore',operation:'backup-restore'},importArchive:{code:'DATA-007',stage:'import',operation:'backup-import'},recover:{code:'DATA-009',stage:'restore',operation:'backup-restore'},change:{code:'DATA-010',stage:'save',operation:'archive-edit'},deleteChapter:{code:'DATA-010',stage:'save',operation:'archive-edit'}};
for(const [name,meta]of Object.entries(operationMeta)){const method=Engine.prototype[name];Engine.prototype[name]=function(...args){return trace(meta,()=>method.apply(this,args));};}
const saveDraft=Engine.prototype.saveDraft;
Engine.prototype.saveDraft=async function(draft,...args){
    const code={episode:'DATA-001',summary:'DATA-002',arc:'DATA-003',volume:'DATA-004'}[draft?.type]??'DATA-010';
    try{
        const entry=await trace({code,stage:'save',operation:'save-'+draft?.type},()=>saveDraft.call(this,draft,...args));
        if(draft?.generationId){
            this.host.diagnostics?.markGeneration?.(draft.generationId,'saved',entry.id);
            if(draft.coverage&&entry.text.replace(/\r\n?/g,'\n')!==draft.text.replace(/\r\n?/g,'\n'))this.host.diagnostics?.markCoverage?.(draft.generationId,'edited');
        }
        return entry;
    }catch(error){
        if(draft?.generationId)this.host.diagnostics?.markGeneration?.(draft.generationId,draft.commitId&&this.operation.state==='waiting'?'waiting':'error',draft.commitId);
        throw error;
    }
};
