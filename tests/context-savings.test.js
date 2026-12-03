import test from 'node:test';
import assert from 'node:assert/strict';
import {ContextSavings,countRoleTexts} from '../src/context-savings.js';
import {fingerprint,memoryEntries} from '../src/core.js';
import {memorySources} from '../src/source-links.js';
import {UI} from '../src/ui.js';

function fixture() {
    const message=(id,mes,extra={},is_system=false)=>({mes,is_system,extra:{pensieve:{id,...extra}}});
    const chat=[
        message('a','Old text'),
        message('b','Second text',{exclusion:{previousHidden:false,owners:['chapter']}},true),
        message('c','Native hidden text',{},true),
        message('d','Archive-only text'),
        message('e','Live tail'),
    ];
    const chapter=(id,messages)=>({
        id,type:'summary',active:false,sources:messages.map(item=>({
            id:item.extra.pensieve.id,hash:fingerprint(item),index:chat.indexOf(item),previousHidden:item.is_system,
        })),
    });
    const entries=[
        chapter('chapter',[chat[0],chat[1],chat[2]]),
        chapter('overlap',[chat[0]]),
        chapter('archived',[chat[3]]),
        {id:'p1',type:'arc',active:false,summaryIds:['chapter']},
        {id:'p2',type:'arc',active:false,summaryIds:['overlap']},
        {id:'v1',type:'volume',active:true,chapterIds:['p1','p2']},
    ];
    const active=memoryEntries(entries),sources=memorySources(entries,chat,'chat',active);
    const snapshot={text:'Active English',entries:active,sourceIds:sources.ids,sourceEpisodes:sources.episodes,placement:-1,enabled:true};
    return {memory:snapshot,entries,session:{chat,key:'chat'},settings:{template:'Template {{memory_echo}}'}};
}

test('compares prepared memory with unique eligible sources under its active roots',async()=>{
    const requested=[];
    const savings=new ContextSavings({
        statisticsCounter:async()=>({kind:'server',tokenizer:'gpt2'}),
        countStatistic:async text=>{requested.push(text);return text.length;},
        macroPresence:async()=>({status:'missing'}),
    });
    const result=await savings.measure(fixture());
    assert.deepEqual(requested,['Old text\n\nSecond text','Active English']);
    assert.deepEqual(result,{
        state:'estimate',delivery:'macro-missing',before:21,after:14,saved:7,percent:100/3,ratio:14/21,fallback:false,
    });
});

test('counts the automatic template when applicable and clamps an increase to a full bar',async()=>{
    const savings=new ContextSavings({
        statisticsCounter:async()=>({kind:'server',tokenizer:'gpt2'}),
        countStatistic:async text=>text.length,
        macroPresence:async()=>({status:'missing'}),
    });
    const input=fixture();input.memory.placement=0;
    const result=await savings.measure(input);
    assert.equal(result.delivery,'automatic');
    assert.equal(result.after,23);
    assert.equal(result.saved,-2);
    assert.ok(result.percent<0);
    assert.equal(result.ratio,1);
});

test('empty or incompletely linked memory has no compression percentage',async()=>{
    const savings=new ContextSavings({});
    const input=fixture();
    assert.deepEqual(await savings.measure({...input,memory:{...input.memory,text:''}}),{state:'empty'});
    input.memory.sourceEpisodes.delete('overlap');
    assert.deepEqual(await savings.measure(input),{state:'unavailable'});
    input.memory.sourceEpisodes.add('overlap');
    input.session.chat.forEach(message=>{message.is_system=true;});
    delete input.session.chat[1].extra.pensieve.exclusion;
    assert.deepEqual(await savings.measure(input),{state:'unavailable'});
});

test('shares repeated token counts and changes the count when the role tokenizer or active text changes',async()=>{
    let counter='gpt2',requests=0;
    const savings=new ContextSavings({
        statisticsCounter:async()=>({kind:'server',tokenizer:counter}),
        countStatistic:async (text,recipe)=>{requests++;return recipe.tokenizer==='gpt2'?text.length:2*text.length;},
        macroPresence:async()=>({status:'present'}),
    });
    const input=fixture();
    const [first,second]=await Promise.all([savings.measure(input),savings.measure(input)]);
    assert.deepEqual(second,first);
    assert.equal(requests,2);
    counter='llama3';
    assert.equal((await savings.measure(input)).after,28);
    input.memory.text='Original';
    assert.equal((await savings.measure(input)).after,16);
    assert.equal(requests,6);
});

test('a tokenizer failure falls back symmetrically for the original and translation',async()=>{
    const result=await countRoleTexts({
        statisticsCounter:async()=>({kind:'server',tokenizer:'gpt2'}),
        countStatistic:async text=>{if(text==='Русский текст')return 99;throw Error('Unavailable');},
    },['Русский текст','English']);
    assert.deepEqual(result,{counts:[4,2],fallback:true});
});

test('zero source tokens produce no percentage or share',async()=>{
    const savings=new ContextSavings({
        statisticsCounter:async()=>({kind:'server',tokenizer:'gpt2'}),
        countStatistic:async text=>text==='Active English'?14:0,
    });
    const result=await savings.measure(fixture());
    assert.equal(result.before,0);
    assert.equal(result.after,14);
    assert.equal(result.percent,null);
    assert.equal(result.ratio,null);
});

test('an estimate completed after switching chats does not paint a connected home block',async()=>{
    const input=fixture(),archive={entries:input.entries,revision:0};
    let session=input.session,finish,start;
    const counting=new Promise(resolve=>{start=resolve;});
    const counts=new Promise(resolve=>{finish=resolve;});
    const ui=new UI({
        host:{
            statisticsCounter:async()=>({kind:'server',tokenizer:'gpt2'}),
            countStatistic:()=>{start();return counts;},
        },
        settings:()=>input.settings,
        assert:value=>assert.equal(value,session),
        archive:()=>archive,
    });
    ui.tab='home';
    const section={dataset:{},isConnected:true};
    const update=ui.updateContextSavings(section,archive,input.session,input.memory);
    await counting;
    session={key:'other',chat:[]};
    finish(1);
    await update;
    assert.deepEqual(section.dataset,{});
});
