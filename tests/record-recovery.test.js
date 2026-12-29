import assert from 'node:assert/strict';
import test from 'node:test';
import {Engine} from '../src/engine.js';
import {KEY,captureRange,clone,translationSourceHash} from '../src/core.js';
import {errorMeta,Diagnostics} from '../src/diagnostics.js';
import {saveFixture} from './save-fixture.js';

const save=(f,draft,text=draft.text)=>f.e.saveDraft(draft,{title:draft.title,text});
const chapter=async(f,first)=>save(f,await f.e.generateSummary(first,first+1),`Глава и события ${first}`);
const reopen=(f,{fromDisk=false}={})=>{
    if(fromDisk){f.c.chatMetadata=clone(f.disk.metadata);f.c.chat=clone(f.disk.messages);}
    f.e=new Engine(f.host);
};

test('regeneration accepts a shifted range and a new message outside it',async()=>{
    const f=saveFixture(),original=await chapter(f,2),draft=await f.e.regenerateChapter(original.id);
    f.c.chat.shift();
    f.c.chat.push({mes:'Следующее событие',name:'User',extra:{},is_user:true});
    // ST finishes its normal chat save while the generated result is open.
    await f.host.save();
    const saved=await save(f,draft,'Уточнённая глава');
    assert.equal(saved.id,original.id);
    assert.equal(saved.chapterNumber,original.chapterNumber);
    assert.equal(saved.version,2);
    assert.deepEqual(saved.sources.map(item=>item.index),[1,2]);
    assert.equal(f.c.chat.at(-1).is_system,undefined);
});

test('source conflict keeps a draft across restart and permits an independent chapter before rebinding',async()=>{
    const f=saveFixture(),draft=await f.e.generateSummary(0,1),different='Изменённое первое сообщение';
    f.c.chat[0].mes=different;
    await assert.rejects(()=>save(f,draft,'Готовый черновик'),error=>errorMeta(error).reason==='source-changed');
    assert.equal(f.writes,0);
    assert.equal(f.c.chat[0].is_system,false);
    reopen(f);
    const [note]=await f.e.recoveryItems();
    assert.equal(note.entryId,draft.commitId);
    assert.equal(note.archive.entries.find(entry=>entry.id===draft.commitId).text,'Готовый черновик');
    const independent=await chapter(f,4);
    assert.notEqual(independent.chapterNumber,draft.chapterNumber);
    const output=await f.e.rebindRecord(note.operationId,{range:captureRange(f.c.chat,0,1)},{title:draft.title,text:'Ручная правка после сверки'});
    assert.equal(output.entry.id,draft.commitId);
    assert.equal(output.entry.version,1);
    assert.equal(output.entry.text,'Ручная правка после сверки');
    assert.deepEqual((await f.e.memory()).entries.map(entry=>entry.id),[draft.commitId,independent.id]);
    assert.equal((await f.e.recoveryItems()).length,0);
});

for(const type of ['arc','volume']){
    test(`changed source version parks a ${type} and rebinding preserves its text and independent memory`,async()=>{
        const f=saveFixture(),chapters=[];
        for(const first of [0,2,4,6])chapters.push(await chapter(f,first));
        const sources=type==='arc'?chapters.slice(0,2):[
            await save(f,await f.e.generateArc(chapters.slice(0,2).map(e=>e.id)),'Первая часть'),
            await save(f,await f.e.generateArc(chapters.slice(2).map(e=>e.id)),'Вторая часть'),
        ];
        const ids=sources.map(entry=>entry.id),draft=await f.e.generateCollection(type,ids);
        const current=sources[0];
        await f.e.edit(current.id,{title:current.title,text:'Уточнённый источник'},{version:current.version});
        await assert.rejects(()=>save(f,draft,'Результат объединения'),error=>errorMeta(error).reason==='source-changed');
        assert.ok((await f.e.memory()).entries.some(entry=>entry.id===current.id));
        reopen(f,{fromDisk:true});
        const [note]=await f.e.recoveryItems();
        const {entry}=await f.e.rebindRecord(note.operationId,{ids},{title:draft.title,text:'Результат объединения'});
        assert.equal(entry.id,draft.commitId);
        assert.ok((await f.e.memory()).entries.every(item=>!ids.includes(item.id)));
        assert.equal((await f.e.recoveryItems()).length,0);
    });
}

test('part stays inactive while uncertain and reuses the last confirmed roots without duplicates',async()=>{
    const f=saveFixture(),a=await chapter(f,0),b=await chapter(f,2),draft=await f.e.generateArc([a.id,b.id]);
    const originalWrite=f.writes;
    f.read=()=>{if(f.writes>originalWrite)throw Error('Read offline');return clone(f.disk);};
    await assert.rejects(()=>save(f,draft,'Новая часть'));
    assert.deepEqual((await f.e.memory()).entries.map(entry=>entry.id),[a.id,b.id]);
    assert.equal((await f.e.recoveryItems())[0].checkpoint,undefined);
    f.read=null;reopen(f,{fromDisk:true});
    assert.deepEqual((await f.e.memory()).entries.map(entry=>entry.id),[a.id,b.id]);
    const note=(await f.e.recoveryItems())[0];
    const [one,two]=await Promise.allSettled([f.e.retryRecord(note.operationId),f.e.retryRecord(note.operationId)]);
    assert.equal(one.status,'fulfilled');assert.equal(two.status,'rejected');
    assert.deepEqual((await f.e.memory()).entries.map(entry=>entry.id),[draft.commitId]);
});

test('stored record can require source checks without claiming unconfirmed activity',async()=>{
    const f=saveFixture(),draft=await f.e.generateSummary(0,1);
    const persist=f.e.persist.bind(f.e);
    f.e.persist=async(...args)=>{
        await persist(...args);
        if(f.writes===1){f.c.chat[0].mes='Исправленный исходник';await f.host.save();}
    };
    await assert.rejects(()=>save(f,draft,'Текст уже на сервере'),error=>errorMeta(error).reason==='source-changed');
    assert.equal((await f.e.recoveryItems())[0].checkpoint,'record');
    f.e.persist=persist;
    const {entry}=await f.e.rebindRecord(draft.operationId,{range:captureRange(f.c.chat,0,1)},{title:draft.title,text:'Текст после сверки'});
    assert.equal(entry.id,draft.commitId);
    assert.equal(entry.text,'Текст после сверки');
});

test('manual status is verified and idempotent, refuses overlap, and keeps visibility and language',async()=>{
    const f=saveFixture(),a=await chapter(f,0),b=await chapter(f,2);
    f.c.chat[4].is_system=true;
    const parent=await save(f,await f.e.generateArc([a.id,b.id]),'События первой части');
    const version=parent.version,visibility=f.c.chat.map(message=>!!message.is_system);
    await assert.rejects(()=>f.e.toggle(a.id,true),/пересекаются.*активной/);
    assert.ok(f.e.activationPlan(parent.id,false).missingContext>0);
    await f.e.toggle(parent.id,false);
    assert.equal((await f.e.memory()).text,'');
    assert.deepEqual(f.c.chat.map(message=>!!message.is_system),visibility);
    assert.equal(f.e.archive().entries.find(entry=>entry.id===parent.id).version,version);
    await f.e.toggle(a.id,true);
    await assert.rejects(()=>f.e.toggle(parent.id,true),/пересекаются.*активной/);
    await f.e.toggle(a.id,false);await f.e.toggle(parent.id,true);
    const writes=f.writes;await f.e.toggle(parent.id,true);assert.equal(f.writes,writes);
    reopen(f,{fromDisk:true});
    assert.deepEqual((await f.e.memory()).entries.map(entry=>entry.id),[parent.id]);
});

test('a language edit is durable across browser restart and diagnostics contain only recovery metadata',async()=>{
    const f=saveFixture(),original=await chapter(f,0),en='They returned to the archive after midnight.';
    const patch={title:original.title,text:original.text,translation:{language:'en',text:en,sourceHash:translationSourceHash(original.text)}};
    const before=f.writes;
    f.read=()=>{if(f.writes>before)throw Error('Read unavailable');return clone(f.disk);};
    await assert.rejects(()=>f.e.edit(original.id,patch,{version:1}));
    assert.ok(!(await f.e.memory()).text.includes(en));
    f.read=null;reopen(f,{fromDisk:true});
    assert.ok(!(await f.e.memory()).text.includes(en));
    const [note]=await f.e.recoveryItems();
    assert.equal(note.intent,'record-edit');
    await f.e.retryRecord(note.operationId);
    assert.equal((await f.e.memory()).text.split(en).length-1,1);
    const diagnostics=new Diagnostics({logger:null});
    const check={expected:3,found:2};
    diagnostics.report(f.e.receiptProblem(note,'source-changed',check),{notify:false});
    const report=diagnostics.reportText();
    assert.match(report,/Источников: 2 из 3/);
    assert.ok(!report.includes(en)&&!report.includes(original.title));
});
