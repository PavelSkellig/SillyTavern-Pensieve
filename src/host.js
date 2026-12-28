import {Diagnostics,trace,tagError,diagnosticSnapshot} from './diagnostics.js';
import {PROMPT_KEY,fingerprint} from './core.js';
import {automaticMemory} from './placement.js';
import {TOKENIZER_NAMES,validateCounter} from './compression.js';
import {responseFinish} from './generation.js';
import {connectionRequestError,createGenerationConnections,estimateConnectionTokens,withConnectionDeadline} from './generation-connection.js';
import {bounded,sameSavedValue} from './save-recovery.js';

export const LITERAL_PROMPT=Symbol.for('pensieve-literal-prompt');

export function createHost(context,core,chats,fetcher=globalThis.fetch,diagnostics=null) {
    let ownGeneration=false,deliveryFormatter=null,cancelCurrent=null,attachedEngine=null;
    const connections=createGenerationConnections(context,()=>host.limits());
    diagnostics??=new Diagnostics({logger:globalThis.console});
    diagnostics.getSnapshot=()=>diagnosticSnapshot(context,attachedEngine,core);diagnostics.stVersion=()=>core.CLIENT_VERSION;
    const release=()=>{ownGeneration=false;let failure;try{core.setSendButtonState(false);}catch(error){failure=error;}try{context().activateSendButtons();}catch(error){failure??=error;}if(failure)throw tagError(failure,{code:'INT-004',stage:'unlock',reason:'release'});};
    const host={
        diagnostics,setEngine(engine){attachedEngine=engine;},report:(error,meta={})=>diagnostics.report(error,meta),emergencyUnlock:release,
        context,connections,uuid:()=>context().uuidv4(),count:text=>context().getTokenCountAsync(text),
        generationIdentity(connection){
            try{
                const c=context(),{mode,profileId}=connections.selection();
                if(mode==='profile'){
                    const profile=connection?.profile??c.extensionSettings.connectionManager?.profiles?.find(item=>item.id===profileId);
                    return {mode,profileId,profile:profile?.name,model:profile?.model};
                }
                return {mode,model:core.getGeneratingModel?.()??(c.mainApi==='openai'?c.getChatCompletionModel?.():undefined)};
            }catch{return {};}
        },
        prepareGeneration:()=>connections.prepare(),
        countGeneration:(text,connection)=>connection?estimateConnectionTokens(text):host.count(text),
        async macroPresence(){
            const c=context();if(c.mainApi!=='openai')return {status:'unknown'};
            const {promptManager}=await import('/scripts/openai.js');if(!promptManager?.activeCharacter)return {status:'unknown'};
            const order=promptManager.getPromptOrderForCharacter(promptManager.activeCharacter);if(!Array.isArray(order)||!order.length)return {status:'unknown'};
            const enabled=order.filter(entry=>entry.enabled).map(entry=>promptManager.getPromptById(entry.identifier)).filter(prompt=>prompt&&promptManager.shouldTrigger(prompt,'normal'));
            // Inspect raw enabled preset fields only; preparing them could execute unrelated macros.
            const present=enabled.some(prompt=>typeof prompt.content==='string'&&/{{\s*memory_echo\s*}}/i.test(prompt.content));
            return {status:present?'present':'missing',scope:'enabled-preset'};
        },
        async statisticsCounter(){
            const [native,{power_user}]=await Promise.all([import('/scripts/tokenizers.js'),import('/scripts/power-user.js')]),c=context(),t=native.tokenizers;
            let type=c.mainApi==='openai'?t.OPENAI:power_user.tokenizer;if(type===t.BEST_MATCH)type=native.getTokenizerBestMatch(c.mainApi);
            if(type===t.API_CURRENT)type=c.mainApi==='textgenerationwebui'?t.API_TEXTGENERATIONWEBUI:['kobold','koboldhorde'].includes(c.mainApi)?t.API_KOBOLD:t.NONE;
            const names={GPT2:'gpt2',OPENAI:'openai',LLAMA:'llama',NERD:'nerdstash',NERD2:'nerdstash_v2',MISTRAL:'mistral',YI:'yi',CLAUDE:'claude',LLAMA3:'llama3',GEMMA:'gemma',JAMBA:'jamba',QWEN2:'qwen2',COMMAND_R:'command-r',NEMO:'nemo',DEEPSEEK:'deepseek',COMMAND_A:'command-a'},name=Object.keys(names).find(key=>t[key]===type);
            if(name)return {kind:'server',tokenizer:names[name],...(type===t.OPENAI?{model:String(native.getTokenizerModel()).slice(0,256)}:{})};
            if(type===t.API_TEXTGENERATIONWEBUI){const api=await import('/scripts/textgen-settings.js');return {kind:'current',tokenizer:'remote-textgen',signature:fingerprint({name:'tokenizer',mes:JSON.stringify([c.mainApi,api.textgenerationwebui_settings.type,api.getTextGenServer(),api.getTextGenModel()])})};}
            if(type===t.API_KOBOLD){const {kai_settings}=await import('/scripts/kai-settings.js');return {kind:'current',tokenizer:'remote-kobold',signature:fingerprint({name:'tokenizer',mes:JSON.stringify([c.mainApi,kai_settings.api_server,core.online_status??''])})};}
            return {kind:'estimate'};
        },
        async countStatistic(text,recipe,signal){
            recipe=validateCounter(recipe);if(!text)return 0;
            if(recipe.kind==='current'){
                if(JSON.stringify(await host.statisticsCounter())!==JSON.stringify(recipe))throw Error('Токенизатор изменился.');
                let body,endpoint;if(recipe.tokenizer==='remote-textgen'){const api=await import('/scripts/textgen-settings.js');endpoint='/api/tokenizers/remote/textgenerationwebui/encode';body={text,api_type:api.textgenerationwebui_settings.type,url:api.getTextGenServer(),model:api.getTextGenModel()};}else{const {kai_settings}=await import('/scripts/kai-settings.js');endpoint='/api/tokenizers/remote/kobold/count';body={text,url:kai_settings.api_server};}
                const response=await fetcher(endpoint,{method:'POST',headers:context().getRequestHeaders(),body:JSON.stringify(body),signal});if(!response.ok)throw Error('Удалённый токенизатор не ответил.');const data=await response.json();
                const count=Array.isArray(data.ids)&&data.ids.length?data.ids.length:data.count;
                if(!Number.isSafeInteger(count)||count<=0||JSON.stringify(await host.statisticsCounter())!==JSON.stringify(recipe))throw Error('Токенизатор изменился или недоступен.');
                return count;
            }
            if(recipe.kind!=='server'||!TOKENIZER_NAMES.has(recipe.tokenizer))throw Error('Точный токенизатор недоступен.');
            const endpoint=`/api/tokenizers/${recipe.tokenizer}/encode`+(recipe.tokenizer==='openai'?`?model=${encodeURIComponent(recipe.model??'')}`:'');
            const response=await fetcher(endpoint,{method:'POST',headers:context().getRequestHeaders(),body:JSON.stringify({text}),signal});if(!response.ok)throw Error('Токенизатор не ответил.');
            const data=await response.json();if(!Array.isArray(data.ids)||!data.ids.length)throw Error('Токенизатор вернул некорректный результат.');return data.ids.length;
        },
        configuration() {
            if(connections.selection().mode!=='current')return connections.signature();
            const c=context();return JSON.stringify([c.mainApi,c.maxContext,c.chatCompletionSettings,c.textCompletionSettings,core.amount_gen]);
        },
        limits(connection) {
            if(connection)return connection.limits;
            const c=context(),cc=c.mainApi==='openai';
            return {context:Number(core.getMaxContextTokens?.()??(cc?c.chatCompletionSettings.openai_max_context:c.maxContext)),output:Number(core.getMaxResponseTokens?.()??(cc?c.chatCompletionSettings.openai_max_tokens:core.amount_gen))};
        },
        async cleanReasoning(text) {
            let native;
            try {native=await import('/scripts/reasoning.js');}catch{}
            let body=text;
            // Only a leading, closed reasoning envelope is a candidate for automatic cleanup.
            const opening=/^\s*<(think|thought)>/i.exec(body);
            if(opening){
                const tag=opening[1].toLowerCase();
                const closed=new RegExp('^\\s*<'+tag+'>([\\s\\S]*?)</'+tag+'>','i').exec(body);
                if(!closed||/<\/?(?:think|thought)>/i.test(closed[1]))return {text:body,ambiguous:true};
                const remainder=body.slice(closed[0].length);
                if(remainder&&!/^\s*\r?\n/.test(remainder))return {text:body,ambiguous:true};
                const prefix=opening[0].trim(),suffix=closed[0].match(/<\/(?:think|thought)>$/i)[0];
                const parsed=native?.parseReasoningFromString?.(body,{strict:true},{prefix,suffix});
                body=parsed?.content!==undefined&&parsed.content!==body?parsed.content:remainder.trimStart();
            }else if(typeof native?.removeReasoningFromString==='function'){
                body=native.removeReasoningFromString(body)??body;
            }
            return {text:body,ambiguous:/<\/?(?:think|thought)>/i.test(body)};
        },
        lock(connection) {
            if(connection)return;
            if(core.isGenerating())throw tagError(Error('SillyTavern уже генерирует ответ. Дождитесь завершения.'),{code:'INT-003',stage:'api',reason:'busy'});
            ownGeneration=true;
            try{core.setSendButtonState(true);context().deactivateSendButtons();}catch(error){try{release();}catch(failure){diagnostics.report(failure,{notify:false});}throw tagError(error,{code:'INT-003',stage:'handler'});}
            return release;
        },
        cancel(reason='cancel-user') {
            cancelCurrent?.(reason);
            if(!ownGeneration)return;
            try{context().stopGeneration();}catch(error){diagnostics.report(tagError(error,{code:'INT-004',stage:'unlock',reason:'release'}));try{context().eventSource.emit(context().eventTypes.GENERATION_STOPPED);}catch{}}
        },
        async generate(prompt,source,{responseLength,onRequest=()=>{},connection}={}) {
            if(connection){
                const controller=new AbortController(),stream='non-streaming';
                cancelCurrent=reason=>controller.abort(tagError(Object.assign(Error('Генерация отменена.'),{name:'AbortError'}),{code:'GEN-006',stage:'api',reason}));
                try{
                    onRequest({stream,actualOutput:responseLength});
                    const data=await withConnectionDeadline(signal=>connections.request(connection,prompt,source,responseLength,signal),130000,controller);
                    const finish=responseFinish(data),interrupted=['interrupted','stop-sequence'].includes(finish);
                    const received=data?.usage?.completion_tokens??data?.usage?.output_tokens;
                    const reportedInput=data?.usage?.prompt_tokens??data?.usage?.input_tokens;
                    onRequest({stream,actualOutput:responseLength,finish,received,reportedInput});
                    if(finish==='filtered')throw tagError(Error('Модель остановила ответ фильтром. Исходники не изменены.'),{code:'GEN-008',stage:'response',reason:'refused'});
                    const text=core.extractMessageFromData(data,connection.api);
                    return {text,finish,truncated:finish==='length'||interrupted,interrupted,received,reportedInput,stream};
                }finally{cancelCurrent=null;}
            }
            const c=context(),api=c.mainApi;
            if(!['openai','textgenerationwebui','kobold','koboldhorde','novel'].includes(api))throw tagError(Error('Это подключение не поддерживает проверенную отдельную генерацию. Используйте Chat Completion или Text Completion.'),{code:'GEN-001',stage:'api',reason:'unsupported-api'});
            // ST createRawPrompt substitutes macros, even in structured messages. A nonce-bearing
            // raw request lets us restore the user's exact prompt and source after that formatting.
            const nonce=`PENSIEVE_LITERAL_${c.uuidv4()}`;
            const event=api==='openai'?c.eventTypes.CHAT_COMPLETION_PROMPT_READY:c.eventTypes.GENERATE_AFTER_COMBINE_PROMPTS;
            const settingsEvent=api==='openai'?c.eventTypes.CHAT_COMPLETION_SETTINGS_READY:c.eventTypes.TEXT_COMPLETION_SETTINGS_READY;
            let applied=false,request={stream:'non-streaming'};
            const nativeCancel=()=>cancelCurrent?.('cancel-unknown');
            const observe=payload=>{
                const ours=api==='openai'?payload.messages?.some(m=>m[LITERAL_PROMPT]===true)
                    :payload.prompt===prompt+'\n\n'+source;
                if(!applied||!ours)return;
                const stops=payload.stop??payload.stopping_strings??payload.stop_sequence;
                request={actualOutput:payload.max_completion_tokens??payload.max_new_tokens??payload.max_tokens??payload.max_length,
                    stopCount:Array.isArray(stops)?stops.length:typeof stops==='string'&&stops.length?1:0,
                    stream:payload.stream===true?'unexpected-stream':'non-streaming'};
                onRequest(request);
            };
            const literal=payload=>{
                if(api==='openai') {
                    if(!payload.chat?.some(m=>typeof m.content==='string'&&m.content.includes(nonce)))return;
                    payload.chat=[{role:'system',content:prompt,[LITERAL_PROMPT]:true},{role:'user',content:source,[LITERAL_PROMPT]:true}];
                } else {
                    if(!payload.prompt?.includes(nonce))return;
                    payload.prompt=`${prompt}\n\n${source}`;
                }
                applied=true;
            };
            c.eventSource.on(event,literal);
            if(settingsEvent)c.eventSource.on(settingsEvent,observe);
            try {
                onRequest(request);
                let cancel;const stopped=new Promise((_,reject)=>cancel=(reason='cancel-user')=>reject(tagError(Object.assign(Error('Генерация отменена.'),{name:'AbortError'}),{code:'GEN-006',stage:'api',reason:['chat-changed','cancel-unknown'].includes(reason)?reason:'cancel-user',snapshot:{macroUsed:false,generation:'canceled'}})));cancelCurrent=cancel;
                c.eventSource.on(c.eventTypes.GENERATION_STOPPED,nativeCancel);
                const data=await trace({code:'GEN-001',stage:'api',snapshot:{macroUsed:false,generation:'running'}},()=>{
                    const native=c.generateRawData({api,prompt:[{role:'user',content:nonce}],systemPrompt:'',instructOverride:true,quietToLoud:true,responseLength});
                    return Promise.race([native.catch(error=>{
                        if(c.onlineStatus==='no_connection'&&connectionRequestError(error).connectionFailure==='network')
                            throw connectionRequestError(Error('No connection'));
                        throw error;
                    }),stopped]);
                });
                if(!applied)throw tagError(Error('SillyTavern не применил буквальный пользовательский промпт. Генерация не сохранена.'),{code:'GEN-005',stage:'response',reason:'literal-hook'});
                const finish=responseFinish(data);
                const interrupted=['interrupted','stop-sequence'].includes(finish);
                const truncated=finish==='length'||interrupted;
                const usage=data?.usage??data?.usageMetadata;
                const received=usage?.completion_tokens??usage?.output_tokens??usage?.candidatesTokenCount??data?.tokens_predicted;
                const reportedInput=usage?.prompt_tokens??usage?.input_tokens??usage?.promptTokenCount;
                onRequest({...request,finish,received,reportedInput});
                if(finish==='filtered')throw tagError(Error('Модель остановила ответ фильтром. Исходники не изменены.'),{code:'GEN-008',stage:'response',reason:'refused'});
                const emptyTruncation=()=>tagError(Error('Ответ модели был обрезан до появления текста.'),{code:'GEN-007',stage:'response',reason:'truncated'});
                let text;
                try{text=trace({code:'GEN-005',stage:'response'},()=>core.extractMessageFromData(data,api));}
                catch(error){if(truncated)throw emptyTruncation();throw error;}
                if(truncated&&(typeof text!=='string'||!text.trim()))throw emptyTruncation();
                return {text,truncated,interrupted,finish,received,reportedInput,stream:request.stream};
            } finally {
                cancelCurrent=null;c.eventSource.removeListener(c.eventTypes.GENERATION_STOPPED,nativeCancel);c.eventSource.removeListener(event,literal);
                if(settingsEvent)c.eventSource.removeListener(settingsEvent,observe);
            }
        },
        async testGenerationConnection(controller=new AbortController()) {
            const mode=connections.selection().mode;
            const probe=['Ответь одним словом.','Напиши OK.'];
            let text;
            if(mode!=='current'){
                const {data,connection}=await connections.testSeparate(controller);
                text=core.extractMessageFromData(data,connection.api);
            }else{
                if(controller.signal.aborted)throw controller.signal.reason;
                const unlock=host.lock();
                let timer;
                let timedOut=false;
                const stop=()=>host.cancel('cancel-user');
                try{
                    controller.signal.addEventListener('abort',stop,{once:true});
                    timer=setTimeout(()=>{timedOut=true;host.cancel('cancel-unknown');},25000);
                    text=(await host.generate(...probe,{responseLength:24})).text;
                }catch(error){
                    if(error.name==='AbortError'){
                        if(timedOut)throw Object.assign(Error('API не ответил вовремя. Проверьте доступность сервера.'),{name:'TimeoutError'});
                        throw error;
                    }
                    throw connectionRequestError(error);
                }finally{controller.signal.removeEventListener('abort',stop);clearTimeout(timer);unlock?.();}
            }
            if(typeof text!=='string'||!text.trim())throw tagError(Error('API вернул некорректный или пустой ответ.'),{code:'GEN-005',stage:'response',reason:'empty'});
        },
        reviewCoverage(prompt,source,options){return host.generate(prompt,source,options);},
        save:()=>trace({stage:'save'},()=>context().saveMetadata()),
        async saveSettings(expected,{staged=false}={}) {
            if(typeof core.saveSettings!=='function')throw Error('SillyTavern не поддерживает проверяемое сохранение настроек.');
            const matches=(stored,values)=>!!stored&&Object.keys(values).every(key=>sameSavedValue(stored[key],values[key]));
            const read=async()=>{
                const response=await fetcher('/api/settings/get',{method:'POST',headers:context().getRequestHeaders(),cache:'no-store',body:'{}'});
                if(!response.ok)throw Error('Не удалось проверить сохранение настроек на сервере.');
                const data=await response.json();
                return JSON.parse(data.settings).extension_settings?.pensieve;
            };
            const unconfirmed=()=>tagError(Error('Сервер не подтвердил сохранение промптов или настроек. Повторите попытку.'),{stage:'save',reason:'save-unconfirmed'});
            if(!staged){
                await core.saveSettings();
                if(!matches(await read(),expected))throw unconfirmed();
                return;
            }
            const {cancelDebounce}=await import('/scripts/utils.js');
            cancelDebounce(core.saveSettingsDebounced);
            const live=context().extensionSettings.pensieve;
            const previous=Object.fromEntries(Object.keys(expected).map(key=>[key,live[key]]));
            let saving;
            // ST serializes the settings snapshot before its first await.
            // Leave the live selection intact while the server write is pending.
            try{Object.assign(live,expected);saving=core.saveSettings();}
            finally{Object.assign(live,previous);}
            try{await saving;}catch{/* A lost response can still be a committed write. */}
            let readable=false;
            for(let attempt=0;attempt<3;attempt++){
                if(attempt)await new Promise(resolve=>setTimeout(resolve,200*attempt));
                try{
                    const stored=await bounded(read,5000);
                    readable=true;
                    if(matches(stored,expected))return;
                    if(!matches(stored,previous))break;
                }catch{/* Retry only the confirmation read. */}
            }
            if(!readable){
                try{await core.saveSettings();}catch{/* Keep the confirmed settings in this session. */}
            }
            throw unconfirmed();
        },
        async read() {
            const c=context(),group=c.groupId!=null,character=c.characters[c.characterId];
            const body=group?{id:c.chatId}:{ch_name:character?.name,file_name:c.chatId,avatar_url:character?.avatar};
            const response=await fetcher(group?'/api/chats/group/get':'/api/chats/get',{method:'POST',headers:c.getRequestHeaders(),cache:'no-store',body:JSON.stringify(body)});
            if(!response.ok)throw Error('Не удалось проверить сохранение чата на сервере.');
            const file=await response.json();
            if(!Array.isArray(file)||!file[0]?.chat_metadata)throw tagError(Error('Сервер вернул неожиданный формат чата. Сообщения не исключены.'),{code:'DATA-006',stage:'read',reason:'invalid-data'});
            return {metadata:file[0].chat_metadata,messages:file.slice(1)};
        },
        normaliseSavedChat(messages){
            const copy=structuredClone(messages);
            for(const message of copy){
                core.ensureMessageMediaIsArray?.(message);
                if(!core.ensureSwipes?.(message))continue;
                // Rendering initializes the selected swipe and copies the message metadata into it.
                const index=message.swipe_id,swipe=message.swipe_info?.[index];
                if(!swipe||typeof message.swipes?.[index]!=='string')continue;
                if(copy.length>1||context().chatMetadata?.tainted)message.swipes[index]=message.mes;
                Object.assign(swipe,{send_date:message.send_date,gen_started:message.gen_started,gen_finished:message.gen_finished,extra:structuredClone(message.extra)});
            }
            return copy;
        },
        hide:(start,end,unhide)=>chats.hideChatMessageRange(start,end,unhide),
        setDeliveryFormatter(formatter){deliveryFormatter=formatter;},
        inject(text) {
            const c=context(),settings=c.extensionSettings.pensieve;
            const custom=deliveryFormatter?.(text),position=Number(settings?.position??1);
            c.setExtensionPrompt(PROMPT_KEY,typeof custom==='string'?custom:automaticMemory(text,settings),position,Number(settings?.depth??4),false,position===1?Number(settings?.role??0):0);
        },
        refresh() {context().swipe?.refresh();},
        notify(type,message) {if(type==='error')return diagnostics.report(typeof message==='string'?Error(message):message,{operation:'ui'});globalThis.toastr?.[type]?.(message,'Омут памяти');},
    };
    for(const [method,meta]of Object.entries({read:{code:'DATA-005',stage:'read'},saveSettings:{stage:'save'},hide:{code:'MEM-008',stage:'sources'},inject:{code:'MEM-007',stage:'injection'},generate:{code:'GEN-001',stage:'api'}})){const original=host[method];host[method]=(...args)=>trace(meta,()=>original(...args));}
    return host;
}

export function verifyHost(c,core,chats) {
    for(const name of ['generateRawData','getTokenCountAsync','saveMetadata','saveSettingsDebounced','setExtensionPrompt','uuidv4','stopGeneration'])if(typeof c[name]!=='function')throw Error(`Требуется SillyTavern 1.19.0 или новее: отсутствует ${name}.`);
    if(typeof chats.hideChatMessageRange!=='function'||typeof core.setSendButtonState!=='function'||typeof core.isGenerating!=='function')throw Error('Обновите SillyTavern до 1.19.0 или новее.');
}
