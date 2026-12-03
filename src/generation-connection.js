import {tagError} from './diagnostics.js';

export const CONNECTION_MODES = {
    current:'Текущее подключение SillyTavern',
    profile:'Выбрать профиль SillyTavern',
    manual:'Добавить своё подключение',
};

const endpoint = '/api/plugins/pensieve-connection';
const probe = ['Ответь одним словом.', 'Напиши OK.'];
// ST 1.19 distinguishes a missing ID (use the active key) from an explicit unmatched ID (no key).
const noSecretId = '00000000-0000-0000-0000-000000000000';
const messages = {
    plugin:'Прежнее подключение v1.14.0 недоступно. Настройте Custom API в SillyTavern и выберите сохранённый профиль.',
    disabled:'Менеджер профилей SillyTavern отключён. Включите его в расширениях.',
    profile:'Профиль SillyTavern недоступен. Выберите другой профиль в настройках.',
    missing:'Прежнее подключение v1.14.0 отсутствует. Настройте Custom API и выберите профиль SillyTavern.',
    custom:'Настройте Custom API в SillyTavern и выберите сохранённый профиль.',
    context:'Модель отклонила запрос из-за лимита контекста. Уменьшите диапазон или проверьте лимиты пресета профиля.',
    changed:'Подключение изменилось. Повторите запрос с текущей конфигурацией.',
    url:'Укажите корректный Base URL без логина, пароля, параметров и фрагмента.',
    address:'Сервер SillyTavern запретил этот адрес. Для локального API обратитесь к администратору.',
    model:'Укажите ID модели. Если ID уже указан, проверьте его у провайдера.',
    key:'Проверьте API-ключ. Ключ можно сохранить только для указанного адреса.',
    auth:'API отклонил авторизацию. Проверьте ключ и доступ к модели.',
    rate:'API ограничил частоту запросов или исчерпал квоту. Повторите позже.',
    timeout:'API не ответил вовремя. Проверьте доступность сервера.',
    format:'API вернул некорректный или пустой ответ.',
    redirect:'API перенаправляет запрос. Укажите конечный Base URL.',
    storage:'Сервер не смог сохранить или прочитать настройки подключения.',
    request:'API отклонил запрос. Проверьте адрес, формат API и модель.',
    network:'Не удалось связаться с API. Проверьте выбранное подключение.',
};

function failure(code, status) {
    const info = Object.hasOwn(messages, code) ? code : 'network';
    const error = Object.assign(Error(messages[info]), {connectionFailure:info, status});
    if(info==='timeout')error.name='TimeoutError';
    const reasons={profile:'connection-profile',disabled:'connection-disabled',plugin:'connection-plugin',missing:'connection-missing',
        changed:'connection-changed',address:'connection-address',model:'connection-model',redirect:'connection-redirect',
        auth:'api-auth',rate:'api-rate',network:'network',context:'api-context',custom:'connection-custom'};
    return tagError(error,{code:info==='format'?'GEN-005':info==='context'?'GEN-002':'GEN-001',stage:info==='format'?'response':'api',reason:reasons[info]});
}

export function connectionRequestError(error, signal) {
    if(signal?.aborted)return signal.reason;
    if(error?.connectionFailure)return error;
    const source = error?.cause ?? error;
    const detail = String(source?.message ?? '').slice(0, 1000);
    if(/context_length_exceeded|max_tokens_exceeded|token_limit_exceeded|maximum context length|context window|context size.*exceed/i.test(detail))return failure('context',400);
    if(source?.name==='TimeoutError'||/timed? ?out|timeout|\b504\b/i.test(detail))return failure('timeout',504);
    if(/\b(?:401|403)\b|incorrect api key|unauthori[sz]ed|forbidden|authentication|invalid[_ ]api[_ ]key|(?:no|missing)[_ ]api[_ ]key/i.test(detail))return failure('auth',401);
    if(/\b429\b|rate[_ ]limit|quota/i.test(detail))return failure('rate',429);
    if(/model[_ ]not[_ ]found|model.{0,100}(?:not found|does not exist)|\b404\b/i.test(detail))return failure('model',404);
    if(source?.name==='SyntaxError')return failure('format',502);
    return failure('network');
}

export async function withConnectionDeadline(send, timeout, controller=new AbortController()) {
    const timer=setTimeout(()=>controller.abort(failure('timeout',504)),timeout);
    try{return await send(controller.signal);}
    finally{clearTimeout(timer);}
}

function positive(value, fallback) {
    const number = Number(value);
    return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

export const estimateConnectionTokens = text => Math.ceil(new TextEncoder().encode(text).length / 3);

export function createGenerationConnections(context, fetcher=globalThis.fetch, nativeBudget=()=>({})) {
    function selection() {
        const saved = context().extensionSettings?.pensieve?.generationConnection;
        return {
            mode:Object.hasOwn(CONNECTION_MODES,saved?.mode) ? saved.mode : 'current',
            profileId:typeof saved?.profileId==='string' ? saved.profileId : '',
            customProfileId:typeof saved?.customProfileId==='string' ? saved.customProfileId : '',
            legacyManual:saved?.legacyManual===true || saved?.mode==='manual' && !Object.hasOwn(saved,'customProfileId') && !Object.hasOwn(saved,'legacyManual'),
        };
    }

    function profiles(mode='profile') {
        const current = context(), service = current.ConnectionManagerRequestService;
        if(current.extensionSettings?.disabledExtensions?.includes('connection-manager') || typeof service?.sendRequest !== 'function')throw failure('disabled');
        if(!Array.isArray(current.extensionSettings?.connectionManager?.profiles))return [];
        // Unsupported native profile types should neither reach the active roleplay API nor hide valid siblings.
        return current.extensionSettings.connectionManager.profiles.filter(profile=>{
            if(typeof profile?.id!=='string'||!profile.id||typeof profile.name!=='string'||mode==='manual'&&profile.api!=='custom')return false;
            try{return service.isProfileSupported?.(profile)??service.getSupportedProfiles().some(item=>item.id===profile.id);}
            catch{return false;}
        });
    }

    function selectedProfile(saved) {
        const current = context();
        const id=saved.mode==='manual'?saved.customProfileId:saved.profileId;
        if(saved.mode==='manual'&&!id)throw failure('custom');
        const profile = profiles(saved.mode).find(item=>item.id===id);
        if(!profile)throw failure('profile');
        const service = current.ConnectionManagerRequestService, {selected:api,source}=service.validateProfile(profile);
        // TextCompletionService otherwise fills a missing URL from the current roleplay connection.
        if((api==='textgenerationwebui'||source==='custom'||profile.api==='custom')&&!profile['api-url'])throw failure('profile');
        const preset = profile.preset && current.getPresetManager?.(api)?.getCompletionPresetByName(profile.preset);
        const contextLimit = positive(api==='openai'?preset?.openai_max_context:preset?.max_length??preset?.truncation_length);
        const output = positive(api==='openai'?preset?.openai_max_tokens:preset?.genamt??preset?.max_new_tokens);
        const fallback = contextLimit&&output?null:nativeBudget();
        return {mode:'profile',api,profile,preset,limits:{context:contextLimit??fallback?.context,output:output??fallback?.output},model:profile.model};
    }

    async function manual(action, body, signal) {
        if(!signal)return withConnectionDeadline(timed=>manual(action,body,timed),15000);
        let response;
        try {
            response=await fetcher(endpoint+'/'+action,{
                method:body===undefined?'GET':'POST',headers:context().getRequestHeaders(),cache:'no-store',
                signal,
                ...(body===undefined?{}:{body:JSON.stringify(body)}),
            });
        }catch(error){throw connectionRequestError(error,signal);}
        if(response.status===404 && !response.headers.get('content-type')?.includes('application/json'))throw failure('plugin',404);
        let data;
        try{data=await response.json();}catch{throw failure(response.status===404?'plugin':'format',response.status);}
        if(!response.ok||data?.error)throw failure(data?.error,response.status);
        return data;
    }

    return {
        selection, profiles,
        signature(){
            const saved=selection();
            if(saved.mode==='current'||saved.mode==='manual'&&saved.legacyManual&&!saved.customProfileId)return JSON.stringify(saved.mode);
            try{
                const {profile,preset,limits}=selectedProfile(saved);
                return JSON.stringify([saved.mode,profile,preset,limits]);
            }catch{return JSON.stringify([saved.mode,saved.profileId,saved.customProfileId]);}
        },
        async prepare(){
            const saved=selection();
            if(saved.mode==='current')return null;
            if(saved.mode==='profile'||saved.customProfileId||!saved.legacyManual)return selectedProfile(saved);
            const config=await manual('config');
            if(!config?.revision)throw failure('missing');
            return {mode:'legacy-manual',api:'openai',revision:config.revision,model:config.model,limits:{context:8192,output:2048}};
        },
        async testSeparate(){
            const connection=await this.prepare();
            const data=await withConnectionDeadline(signal=>this.request(connection,...probe,Math.min(connection.limits.output||24,24),signal),30000);
            return {data,connection};
        },
        async request(connection,prompt,source,maxTokens,signal){
            if(connection.mode==='legacy-manual')return manual('generate',{revision:connection.revision,prompt,source,maxTokens},signal);
            const client=context().ConnectionManagerRequestService, {profile}=connection;
            try{
                const messages=[{role:'system',content:prompt},{role:'user',content:source}];
                const override=!profile['secret-id']&&profile.api==='custom'?{secret_id:noSecretId}:undefined;
                return await client.sendRequest(profile.id,messages,maxTokens,{signal,stream:false,extractData:false},override);
            }catch(error){throw connectionRequestError(error,signal);}
        },
    };
}
