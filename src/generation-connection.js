import {providerErrorDetails,tagError} from './diagnostics.js';

export const CONNECTION_MODES = {
    current:'Текущее подключение SillyTavern',
    profile:'Выбрать другой профиль',
};

const probe = ['Ответь одним словом.', 'Напиши OK.'];
// ST 1.19 distinguishes a missing ID (use the active key) from an explicit unmatched ID (no key).
const noSecretId = '00000000-0000-0000-0000-000000000000';
const messages = {
    disabled:'Менеджер профилей SillyTavern отключён. Включите его в расширениях.',
    incompatible:'Эта версия SillyTavern не позволяет отправлять запросы по ID профиля. Обновите SillyTavern.',
    profile:'Выбранный профиль недоступен. Выберите другой профиль в настройках.',
    unconfigured:'Текущее подключение не настроено. Проверьте раздел API Connections в SillyTavern.',
    context:'Модель отклонила запрос из-за лимита контекста. Уменьшите диапазон или проверьте лимиты пресета профиля.',
    model:'Не удалось найти модель. Проверьте ID модели у провайдера.',
    auth:'API отклонил авторизацию. Проверьте ключ и доступ к модели.',
    rate:'API ограничил частоту запросов или исчерпал квоту. Повторите позже.',
    timeout:'API не ответил вовремя. Проверьте доступность сервера.',
    format:'API вернул некорректный или пустой ответ.',
    network:'Не удалось связаться с API. Проверьте выбранное подключение.',
};

function failure(code, status, apiCode, providerText) {
    const info = Object.hasOwn(messages, code) ? code : 'network';
    const error = Object.assign(Error(messages[info]), {connectionFailure:info, status, code:apiCode, providerText});
    if(info==='timeout')error.name='TimeoutError';
    const reasons={profile:'connection-profile',disabled:'connection-disabled',incompatible:'connection-incompatible',
        unconfigured:'connection-unconfigured',model:'connection-model',auth:'api-auth',rate:'api-rate',network:'network',context:'api-context'};
    return tagError(error,{code:info==='format'?'GEN-005':info==='context'?'GEN-002':'GEN-001',stage:info==='format'?'response':'api',reason:reasons[info]});
}

export function connectionRequestError(error, signal) {
    if(signal?.aborted)return signal.reason;
    if(error?.connectionFailure)return error;
    const source = error?.cause ?? error;
    const {apiCode,http,apiText}=providerErrorDetails(error);
    const detail=String(source?.error?.message??source?.message??'').slice(0,1000)+' '+(apiCode??'');
    const failed=kind=>failure(kind,http,apiCode,apiText);
    if(/no connection|not connected|not configured|no endpoint/i.test(detail))return failed('unconfigured');
    if(/context_length_exceeded|max_tokens_exceeded|token_limit_exceeded|maximum context length|context window|context size.*exceed/i.test(detail))return failed('context');
    if(source?.name==='TimeoutError'||[408,504].includes(http)||/timed? ?out|timeout/i.test(detail))return failed('timeout');
    if([401,403].includes(http)||/incorrect api key|unauthori[sz]ed|forbidden|authentication|permission[_ ]denied|invalid[_ ]api[_ ]key|(?:no|missing)[_ ]api[_ ]key/i.test(detail))return failed('auth');
    if(http===429||/rate[_ ]limit|quota|too many requests/i.test(detail))return failed('rate');
    if(http===404||/model[_ ]not[_ ]found|model.{0,100}(?:not found|does not exist)/i.test(detail))return failed('model');
    if(source?.name==='SyntaxError')return failed('format');
    return failed('network');
}

export async function withConnectionDeadline(send, timeout, controller=new AbortController()) {
    if(controller.signal.aborted)throw controller.signal.reason;
    const timer=setTimeout(()=>controller.abort(failure('timeout',504)),timeout);
    try{return await send(controller.signal);}
    finally{clearTimeout(timer);}
}

function positive(value, fallback) {
    const number = Number(value);
    return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

export const estimateConnectionTokens = text => Math.ceil(new TextEncoder().encode(text).length / 3);

function normalizedSelection(saved) {
    // A retired manual connection must never send chat history to another API without an explicit choice.
    const previousManual=saved?.mode==='manual';
    const profileId=previousManual?saved.customProfileId:saved?.profileId;
    return {
        mode:previousManual||saved?.mode==='profile'?'profile':'current',
        profileId:typeof profileId==='string'?profileId:'',
    };
}

export function migrateGenerationConnection(settings) {
    if(!Object.hasOwn(settings,'generationConnection'))return false;
    const saved=settings.generationConnection, selection=normalizedSelection(saved);
    if(saved?.mode===selection.mode&&saved.profileId===selection.profileId&&Object.keys(saved).length===2)return false;
    settings.generationConnection=selection;
    return true;
}

export function createGenerationConnections(context,nativeBudget=()=>({})) {
    const selection=()=>normalizedSelection(context().extensionSettings?.pensieve?.generationConnection);

    function profiles() {
        const current = context(), service = current.ConnectionManagerRequestService;
        if(current.extensionSettings?.disabledExtensions?.includes('connection-manager'))throw failure('disabled');
        if(typeof service?.sendRequest!=='function'||typeof service.validateProfile!=='function')throw failure('incompatible');
        if(!Array.isArray(current.extensionSettings?.connectionManager?.profiles))return [];
        // Unsupported native profile types should neither reach the active roleplay API nor hide valid siblings.
        return current.extensionSettings.connectionManager.profiles.filter(profile=>{
            if(typeof profile?.id!=='string'||!profile.id||typeof profile.name!=='string')return false;
            try{return service.isProfileSupported?.(profile)??service.getSupportedProfiles().some(item=>item.id===profile.id);}
            catch{return false;}
        });
    }

    function selectedProfile(saved) {
        const current = context();
        if(!saved.profileId)throw failure('profile');
        const profile = profiles().find(item=>item.id===saved.profileId);
        if(!profile)throw failure('profile');
        const service = current.ConnectionManagerRequestService, {selected:api,source}=service.validateProfile(profile);
        // TextCompletionService otherwise fills a missing URL from the current roleplay connection.
        if((api==='textgenerationwebui'||source==='custom'||profile.api==='custom')&&!profile['api-url'])throw failure('profile');
        const preset = profile.preset && current.getPresetManager?.(api)?.getCompletionPresetByName(profile.preset);
        const contextLimit = positive(api==='openai'?preset?.openai_max_context:preset?.max_length??preset?.truncation_length);
        const output = positive(api==='openai'?preset?.openai_max_tokens:preset?.genamt??preset?.max_new_tokens);
        const fallback = contextLimit&&output?null:nativeBudget();
        return {api,profile,preset,limits:{context:contextLimit??fallback?.context,output:output??fallback?.output}};
    }

    return {
        selection, profiles,
        signature(){
            const saved=selection();
            if(saved.mode==='current')return JSON.stringify(saved.mode);
            try{
                const {profile,preset,limits}=selectedProfile(saved);
                return JSON.stringify([saved.mode,profile,preset,limits]);
            }catch{return JSON.stringify([saved.mode,saved.profileId]);}
        },
        async prepare(){
            const saved=selection();
            if(saved.mode==='current')return null;
            return selectedProfile(saved);
        },
        async testSeparate(controller){
            const connection=await this.prepare();
            const data=await withConnectionDeadline(signal=>this.request(connection,...probe,Math.min(connection.limits.output||24,24),signal),30000,controller);
            return {data,connection};
        },
        async request(connection,prompt,source,maxTokens,signal){
            const client=context().ConnectionManagerRequestService, {profile}=connection;
            try{
                const messages=[{role:'system',content:prompt},{role:'user',content:source}];
                const override=!profile['secret-id']&&profile.api==='custom'?{secret_id:noSecretId}:undefined;
                return await client.sendRequest(profile.id,messages,maxTokens,{signal,stream:false,extractData:false},override);
            }catch(error){throw connectionRequestError(error,signal);}
        },
    };
}
