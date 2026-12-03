import {lookup} from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import {BlockList, isIP} from 'node:net';
import {mkdir, readFile, rename, unlink, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {createHash, randomUUID} from 'node:crypto';

export const info={id:'pensieve-connection',name:'Pensieve Generation Connection',description:'Per-user OpenAI-compatible generation for Pensieve'};

const fail=(code,status=400)=>Object.assign(Error(code),{code,status});
const ipv4Reserved=new BlockList(), ipv6Global=new BlockList(), ipv6Reserved=new BlockList();
for(const [ip,prefix] of [
    ['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],
    ['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.88.99.0',24],['192.168.0.0',16],
    ['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',3],
])ipv4Reserved.addSubnet(ip,prefix);
ipv6Global.addSubnet('2000::',3,'ipv6');
for(const [ip,prefix] of [['2001::',23],['2001:db8::',32],['2002::',16],['3fff::',20]])ipv6Reserved.addSubnet(ip,prefix,'ipv6');
const localNetworks=new BlockList();
for(const [ip,prefix] of [['10.0.0.0',8],['127.0.0.0',8],['172.16.0.0',12],['192.168.0.0',16]])localNetworks.addSubnet(ip,prefix);
localNetworks.addAddress('::1','ipv6');
localNetworks.addSubnet('fc00::',7,'ipv6');

const publicAddress=({address,family})=>family===4 ? !ipv4Reserved.check(address) :
    family===6 && ipv6Global.check(address,'ipv6') && !ipv6Reserved.check(address,'ipv6');
const localAddress=({address,family})=>localNetworks.check(address,family===4?'ipv4':'ipv6');

function parseUrl(input) {
    if(typeof input!=='string'||input.length>2048||!input.trim()||/[?#\\\s]/u.test(input.trim()))throw fail('url');
    let url;
    try{url=new URL(input.trim());}catch{throw fail('url');}
    if(!['https:','http:'].includes(url.protocol)||url.username||url.password||!url.hostname)throw fail('url');
    const pathname=url.pathname.replace(/\/+$/,'');
    if(pathname.endsWith('/chat/completions'))throw fail('url');
    return {url,baseUrl:url.origin+pathname};
}

export async function authorizeEndpoint(input, allowLocal=new Set(), resolve=lookup, signal) {
    const {url,baseUrl}=parseUrl(input), hostname=url.hostname.replace(/^\[|\]$/g,'');
    const approved=allowLocal.has(baseUrl);
    if(url.protocol!=='https:'&&!approved)throw fail('address');
    const family=isIP(hostname);
    let addresses;
    try {addresses=family?[{address:hostname,family}]:await resolve(hostname,{all:true,verbatim:true});}
    catch{throw fail('network',502);}
    signal?.throwIfAborted();
    if(!addresses.length||addresses.some(item=>isIP(item.address)!==item.family||
        !(url.protocol==='https:'&&publicAddress(item)||approved&&localAddress(item))))throw fail('address');
    return {url:new URL(baseUrl+'/chat/completions'), address:addresses[0]};
}

async function requestEndpoint(baseUrl, allowLocal, signal) {
    // DNS itself is not abortable. Race it against the same deadline as the HTTP request.
    if(signal.aborted)throw signal.reason;
    let stop;
    const aborted=new Promise((_,reject)=>{stop=()=>reject(signal.reason);signal.addEventListener('abort',stop,{once:true});});
    try{return await Promise.race([authorizeEndpoint(baseUrl,allowLocal,lookup,signal),aborted]);}
    finally{signal.removeEventListener('abort',stop);}
}

function upstreamError(status) {
    if(status===401||status===403)return 'auth';
    if(status===404)return 'model';
    if(status===429)return 'rate';
    if(status===408||status===504)return 'timeout';
    if(status>=300&&status<400)return 'redirect';
    return status>=500?'network':'request';
}

export function requestCompletion(endpoint,config,prompt,source,maxTokens,signal) {
    const {url,address}=endpoint;
    const client=url.protocol==='https:'?https:http;
    const body=JSON.stringify({model:config.model,stream:false,max_tokens:maxTokens,messages:[
        {role:'system',content:prompt},{role:'user',content:source},
    ]});
    return new Promise((resolve,reject)=>{
        const req=client.request(url,{
            method:'POST',agent:false,signal,
            // Use the validated address for the actual connection, retaining the original Host and TLS name.
            lookup:(_host,options,done)=>options.all?done(null,[address]):done(null,address.address,address.family),
            headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body),...(config.key?{Authorization:'Bearer '+config.key}:{})},
        },response=>{
            if(response.statusCode<200||response.statusCode>=300){
                response.destroy();
                reject(fail(upstreamError(response.statusCode),502));
                return;
            }
            const parts=[];
            let size=0;
            response.on('error',reject);
            response.on('data',chunk=>{
                size+=chunk.length;
                if(size>2*1024*1024){response.destroy(fail('format',502));return;}
                parts.push(chunk);
            });
            response.on('end',()=>{
                try {
                    const data=JSON.parse(Buffer.concat(parts).toString('utf8')), choice=data.choices?.[0];
                    if(data.error?.code==='model_not_found')throw fail('model',502);
                    if(typeof choice?.message?.content!=='string' && !['length','content_filter'].includes(choice?.finish_reason))throw fail('format',502);
                    const tokens=value=>Number.isSafeInteger(value)&&value>=0?value:undefined;
                    resolve({choices:[{message:{content:typeof choice?.message?.content==='string'?choice.message.content:''},
                        finish_reason:typeof choice?.finish_reason==='string'?choice.finish_reason.slice(0,50):undefined}],
                        usage:{prompt_tokens:tokens(data.usage?.prompt_tokens),completion_tokens:tokens(data.usage?.completion_tokens)}});
                }catch(error){reject(error.status?error:fail('format',502));}
            });
        });
        req.on('error',reject);
        req.end(body);
    });
}

function storage(req) {
    const root=req.user?.directories?.root, handle=req.user?.profile?.handle;
    if(!root||typeof handle!=='string'||!handle)throw fail('auth',401);
    // This sibling of the user directory is outside the static tree and per-user account exports.
    const dir=path.join(path.dirname(root),'_pensieve-connections');
    const file=path.join(dir,createHash('sha256').update(handle).digest('hex')+'.json');
    return {
        async read(){
            try{return JSON.parse(await readFile(file,'utf8'));}
            catch(error){if(error.code==='ENOENT')return null;throw fail('storage',500);}
        },
        async save(config){
            const tmp=file+'.'+randomUUID();
            try{
                await mkdir(dir,{recursive:true,mode:0o700});
                await writeFile(tmp,JSON.stringify(config),{mode:0o600,flag:'wx'});
                await rename(tmp,file);
            }catch{throw fail('storage',500);}
            finally{await unlink(tmp).catch(()=>{});}
        },
    };
}

function manualInput(body,previous) {
    const {baseUrl}=parseUrl(body?.baseUrl);
    const model=typeof body.model==='string'?body.model.trim():'';
    if(!model||model.length>256||/[\u0000-\u001f\u007f]/u.test(model))throw fail('model');
    if(body.apiKey!==undefined&&(typeof body.apiKey!=='string'||body.apiKey.length>4096||/[^!-~]/u.test(body.apiKey)))throw fail('key');
    if(body.revision!==(previous?.revision??null))throw fail('changed',409);
    const key=body.apiKey!==undefined?body.apiKey:previous?.baseUrl===baseUrl?previous.key:'';
    return {baseUrl,model,key,revision:randomUUID()};
}

const publicConfig=config=>config?{baseUrl:config.baseUrl,model:config.model,hasKey:!!config.key,revision:config.revision}:null;
const safeCodes=new Set(['address','auth','changed','format','key','missing','model','network','rate','redirect','request','storage','timeout','url']);

export function init(router) {
    const allowLocal=new Set((process.env.PENSIEVE_LOCAL_API_URLS??'').split(',').filter(value=>value.trim()).map(value=>parseUrl(value).baseUrl));
    const writes=new Map();
    const route=(handler,{timeout=15000}={})=>async (req,res)=>{
        res.set('Cache-Control','no-store');
        const aborted=new AbortController(), deadline=AbortSignal.timeout(timeout), signal=AbortSignal.any([aborted.signal,deadline]);
        const cancel=()=>aborted.abort();
        res.once('close',cancel);
        try{
            const result=await handler(req,storage(req),signal);
            if(!aborted.signal.aborted)res.json(result);
        }catch(error){
            if(aborted.signal.aborted)return;
            const known=safeCodes.has(error.code);
            res.status(deadline.aborted?504:known?error.status:502).json({error:deadline.aborted?'timeout':known?error.code:'network'});
        }finally{res.off('close',cancel);}
    };
    router.get('/config',route(async (_req,store)=>publicConfig(await store.read())));
    router.post('/config',route(async (req,store,signal)=>{
        // Read, check revision and replace under a per-user queue so concurrent saves cannot keep an old key.
        const id=req.user.profile.handle;
        const next=(writes.get(id)??Promise.resolve()).catch(()=>{}).then(async ()=>{
            signal.throwIfAborted();
            const config=manualInput(req.body,await store.read());
            await requestEndpoint(config.baseUrl,allowLocal,signal);
            await store.save(config);
            return publicConfig(config);
        });
        writes.set(id,next);
        try{return await next;}finally{if(writes.get(id)===next)writes.delete(id);}
    }));
    router.post('/test',route(async (req,store,signal)=>{
        const config=manualInput(req.body,await store.read());
        const endpoint=await requestEndpoint(config.baseUrl,allowLocal,signal);
        const data=await requestCompletion(endpoint,config,'Ответь одним словом.','Напиши OK.',24,signal);
        if(!data.choices[0].message.content.trim())throw fail('format',502);
        return {ok:true};
    },{timeout:25000}));
    router.post('/generate',route(async (req,store,signal)=>{
        const config=await store.read(), {revision,prompt,source,maxTokens}=req.body??{};
        if(!config)throw fail('missing',409);
        if(revision!==config.revision)throw fail('changed',409);
        if(typeof prompt!=='string'||typeof source!=='string'||prompt.length+source.length>1024*1024||
            !Number.isSafeInteger(maxTokens)||maxTokens<1||maxTokens>2048)throw fail('request');
        const endpoint=await requestEndpoint(config.baseUrl,allowLocal,signal);
        return requestCompletion(endpoint,config,prompt,source,maxTokens,signal);
    },{timeout:120000}));
}
