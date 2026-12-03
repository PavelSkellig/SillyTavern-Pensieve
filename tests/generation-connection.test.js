import test from 'node:test';
import assert from 'node:assert/strict';
import {connectionRequestError,createGenerationConnections,migrateGenerationConnection} from '../src/generation-connection.js';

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

test('a retired manual connection requires an explicit profile choice', async () => {
    const state={extensionSettings:{pensieve:{generationConnection:{mode:'manual', profileId:'previous-choice'}}}};
    const connections=createGenerationConnections(()=>state);
    assert.deepEqual(connections.selection(),{mode:'profile',profileId:''});
    await assert.rejects(connections.prepare(),/выберите другой профиль/i);
    const settings=state.extensionSettings.pensieve;
    assert.equal(migrateGenerationConnection(settings),true);
    assert.deepEqual(settings.generationConnection,{mode:'profile',profileId:''});
    assert.equal(migrateGenerationConnection(settings),false);
});

test('a native Custom profile from the retired mode keeps its ID and preset limits', async () => {
    const native={id:'native',name:'Custom',api:'custom',model:'model',preset:'Long','api-url':'https://example.test/v1','secret-id':'saved-key-id'};
    const state={extensionSettings:{pensieve:{generationConnection:{mode:'manual',profileId:'other',customProfileId:'native'}},
        connectionManager:{selectedProfile:'roleplay',profiles:[{id:'other',name:'Other',api:'openai'},native]}},
        getPresetManager:()=>({getCompletionPresetByName:()=>({openai_max_context:64000,openai_max_tokens:4096})})};
    const calls=[];
    state.ConnectionManagerRequestService={isProfileSupported:()=>true,validateProfile:()=>({selected:'openai',source:'custom'}),
        sendRequest:async (...args)=>{calls.push(args);return {choices:[]};}};
    const connections=createGenerationConnections(()=>state);
    assert.deepEqual(connections.selection(),{mode:'profile',profileId:'native'});
    assert.deepEqual(connections.profiles().map(p=>p.id),['other','native']);
    const connection=await connections.prepare();
    assert.deepEqual(connection.limits,{context:64000,output:4096});
    await connections.request(connection,'prompt','source',128,new AbortController().signal);
    assert.equal(calls[0][0],'native');
    assert.equal(calls[0][4],undefined,'the native service owns the selected key ID');
    state.extensionSettings.connectionManager.profiles.pop();
    await assert.rejects(connections.prepare(),/выберите другой/i);
});

test('provider context errors are reported without returning private error details', () => {
    const error=connectionRequestError(new Error('API request failed',{cause:Error('context_length_exceeded: private provider contents')}));
    assert.match(error.message,/контекст/i);
    assert.doesNotMatch(error.message,/private/);
});

test('an unsupported profile service never falls back to the current connection', async () => {
    const settings={generationConnection:{mode:'profile',profileId:'saved-profile'}};
    const connections=createGenerationConnections(()=>({extensionSettings:{pensieve:settings}}));
    await assert.rejects(connections.prepare(),{connectionFailure:'incompatible'});
    assert.equal(connections.selection().profileId,'saved-profile');
});
