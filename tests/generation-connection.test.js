import test from 'node:test';
import assert from 'node:assert/strict';
import {connectionRequestError,createGenerationConnections} from '../src/generation-connection.js';
import {authorizeEndpoint, requestCompletion} from '../server-plugin/pensieve-connection/index.mjs';
import http from 'node:http';

test('profile requests use the stable ID and preserve native chat state', async () => {
    const profile = {id:'alternate-id', name:'Alternate', api:'custom', model:'summary-model','api-url':'https://example.test/v1'};
    const state = {mainApi:'openai', chatCompletionSettings:{model:'roleplay'}, extensionSettings:{
        disabledExtensions:[], pensieve:{generationConnection:{mode:'profile', profileId:profile.id}},
        connectionManager:{selectedProfile:'roleplay-id', profiles:[profile]},
    }};
    let request;
    state.ConnectionManagerRequestService = {
        getSupportedProfiles:()=>[...state.extensionSettings.connectionManager.profiles],
        validateProfile:()=>({selected:'openai'}),
        sendRequest:async (...args)=>{request=args;return {choices:[{message:{content:'chapter'},finish_reason:'length'}]};},
    };
    const connections=createGenerationConnections(()=>state);
    const before=JSON.stringify(state), connection=await connections.prepare();
    const payload=await connections.request(connection,'{{char}}','history',123,new AbortController().signal);
    assert.equal(payload.choices[0].finish_reason,'length');
    assert.deepEqual(request.slice(0,3),[profile.id,[{role:'system',content:'{{char}}'},{role:'user',content:'history'}],123]);
    assert.equal(request[3].extractData,false);
    assert.equal(JSON.stringify(state),before);
    state.extensionSettings.connectionManager.profiles=[];
    await assert.rejects(connections.prepare(),/выберите другой/i);
    state.extensionSettings.disabledExtensions=['connection-manager'];
    assert.throws(connections.profiles,/отключён/i);
});

test('manual dispatch pins the server configuration and sends no credentials', async () => {
    const received=[];
    const state={extensionSettings:{pensieve:{generationConnection:{mode:'manual'}}}, getRequestHeaders:()=>({})};
    const connections=createGenerationConnections(()=>state,async (url,options)=>{
        const body=options.body&&JSON.parse(options.body);
        received.push({url,body});
        return new Response(JSON.stringify(options.method==='GET'?{revision:'r1', model:'test'}:{choices:[]}));
    });
    const target=await connections.prepare();
    await connections.request(target,'prompt','source',20,new AbortController().signal);
    assert.deepEqual(received[1].body,{revision:'r1',prompt:'prompt',source:'source',maxTokens:20});
    assert.match(received[1].url,/\/generate$/);
});

test('a new custom connection resolves only a native custom profile and reads its preset limits', async () => {
    const native={id:'native',name:'Custom',api:'custom',model:'model',preset:'Long','api-url':'https://example.test/v1','secret-id':'saved-key-id'};
    const state={extensionSettings:{pensieve:{generationConnection:{mode:'manual',profileId:'other',customProfileId:'native'}},
        connectionManager:{selectedProfile:'roleplay',profiles:[{id:'other',name:'Other',api:'openai'},native]}},
        getPresetManager:()=>({getCompletionPresetByName:()=>({openai_max_context:64000,openai_max_tokens:4096})})};
    const calls=[];
    state.ConnectionManagerRequestService={isProfileSupported:()=>true,validateProfile:()=>({selected:'openai',source:'custom'}),
        sendRequest:async (...args)=>{calls.push(args);return {choices:[]};}};
    const connections=createGenerationConnections(()=>state,()=>assert.fail('the legacy server route must not be used'));
    assert.deepEqual(connections.profiles('manual').map(p=>p.id),['native']);
    const connection=await connections.prepare();
    assert.deepEqual(connection.limits,{context:64000,output:4096});
    await connections.request(connection,'prompt','source',128,new AbortController().signal);
    assert.equal(calls[0][0],'native');
    assert.equal(calls[0][4],undefined,'the native service owns the selected key ID');
    state.extensionSettings.connectionManager.profiles.pop();
    await assert.rejects(connections.prepare(),/выберите другой/i);
    state.extensionSettings.pensieve.generationConnection={mode:'manual',customProfileId:'',legacyManual:false};
    await assert.rejects(connections.prepare(),/профиль/i);
});

test('provider context errors are reported without returning private error details', () => {
    const error=connectionRequestError(new Error('API request failed',{cause:Error('context_length_exceeded: private provider contents')}));
    assert.match(error.message,/контекст/i);
    assert.doesNotMatch(error.message,/private/);
});

test('manual route rejects unsafe resolutions and does not follow redirects', async t => {
    const resolve=addresses=>async ()=>addresses;
    const mixed=resolve([{address:'8.8.8.8',family:4},{address:'127.0.0.1',family:4}]);
    await assert.rejects(authorizeEndpoint('https://example.test/v1',new Set(),mixed),{code:'address'});
    await assert.rejects(authorizeEndpoint('http://127.0.0.1:1234/v1'),{code:'address'});
    await assert.rejects(authorizeEndpoint('https://example.test/v1?key=unused'),{code:'url'});
    let request;
    const upstream=http.createServer((req,res)=>{
        request={url:req.url, auth:req.headers.authorization};
        res.writeHead(302,{location:'/should-not-run'}).end();
    });
    await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));
    t.after(()=>upstream.close());
    const base='http://127.0.0.1:'+upstream.address().port+'/v1';
    const endpoint=await authorizeEndpoint(base,new Set([base]));
    await assert.rejects(requestCompletion(endpoint,{model:'demo',key:'only-test'},'prompt','source',10,new AbortController().signal),{code:'redirect'});
    assert.deepEqual(request,{url:'/v1/chat/completions',auth:'Bearer only-test'});
});
