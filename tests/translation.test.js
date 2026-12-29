import assert from 'node:assert/strict';
import test from 'node:test';
import {clone,selectedMemoryText,translationSourceHash} from '../src/core.js';
import {createBackup,parseBackup} from '../src/backup.js';
import {saveFixture} from './save-fixture.js';
import {Diagnostics} from '../src/diagnostics.js';
import {connectionRequestError} from '../src/generation-connection.js';

const original='Она оставила письмо на столе.';
const english='She left the letter on the table.';
const translation={text:english,sourceHash:'',language:'en'};

test('translation uses edited summary only, stays pending until saved, and round-trips in a backup',async()=>{
    const {e,host}=saveFixture(),session=e.session();
    const draft=await e.generateSummary(0,1);
    let source;
    const connection={limits:host.limits()};
    host.prepareGeneration=async()=>connection;
    host.generate=async(_prompt,text,options)=>{
        assert.equal(options.connection,connection);source=text;
        return {text:english,finish:'stop'};
    };
    const result=await e.translateSummary(original,{session,type:'summary'});
    assert.equal(source,original);
    assert.equal(e.archive().entries.length,0);
    assert.equal(result.text,english);
    const entry=await e.saveDraft(draft,{title:draft.title,text:original,translation:{...result,language:'en'}});
    assert.equal(selectedMemoryText(entry),english);
    assert.ok((await e.memory()).text.includes(english));
    assert.ok(!(await e.memory()).text.includes(original));
    const backup=parseBackup(JSON.stringify(createBackup(e.archive(),e.settings(),{key:e.key()})));
    assert.equal(backup.archive.entries[0].text,original);
    assert.deepEqual(backup.archive.entries[0].translation,entry.translation);
    await e.edit(entry.id,{title:entry.title,text:original+' Потом она вышла.'},{session,version:entry.version});
    const updated=e.archive().entries[0];
    assert.equal(updated.translation.text,english);
    assert.equal(selectedMemoryText(updated),updated.text);
    assert.equal(updated.history.at(-1).translation.language,'en');
});

test('an unconfirmed language edit retains the previous memory and checks the server before writing again',async()=>{
    for(const committed of [false,true]){
        const f=saveFixture(),{e,c}=f,draft=await e.generateSummary(0,1);
        const en={...translation,sourceHash:translationSourceHash(original)};
        const entry=await e.saveDraft(draft,{title:draft.title,text:original,translation:{...en,language:'original'}});
        const patch={title:entry.title,text:entry.text,translation:en},options={session:e.session(),version:entry.version};
        f.write=()=>{
            if(committed)f.disk=clone({metadata:c.chatMetadata,messages:c.chat});
            throw Error('Lost save response');
        };
        const before=f.writes;
        f.read=()=>{if(f.writes>before)throw Error('Offline');return clone(f.disk);};
        await assert.rejects(()=>e.edit(entry.id,patch,options));
        assert.equal(selectedMemoryText(e.archive().entries[0]),original);
        assert.ok((await e.memory()).text.includes(original));
        const attempted=f.writes;
        await assert.rejects(()=>e.edit(entry.id,patch,options));
        assert.equal(f.writes,attempted);
        f.write=null;f.read=null;
        await e.edit(entry.id,patch,options);
        assert.equal(f.writes,attempted+(committed?0:1));
        assert.equal(e.archive().entries[0].version,entry.version+1);
        assert.ok((await e.memory()).text.includes(english));
        assert.equal(e.archive().entries[0].id,entry.id);
    }
});

test('incomplete translations and replacements leave both saved languages intact',async()=>{
    const {e,host,c}=saveFixture(),draft=await e.generateSummary(0,1);
    const entry=await e.saveDraft(draft,{title:draft.title,text:original,translation:{...translation,sourceHash:translationSourceHash(original)}});
    const before=clone([e.archive(),c.chat]);
    host.generate=async()=>({text:'Partial.',truncated:true,finish:'length'});
    await assert.rejects(e.translateSummary(original,{session:e.session(),entryId:entry.id,version:entry.version,type:'summary'}),/перевод.*не завершён/i);
    const replacement=await e.regenerateChapter(entry.id);
    assert.equal(replacement.original.translation.text,english);
    await assert.rejects(e.saveDraft(replacement,{title:entry.title,text:'Частичный текст'}),/неполную сводку/i);
    assert.deepEqual([e.archive(),c.chat],before);
    host.generate=async()=>({text:'Новая сводка.',finish:'stop'});
    await e.regenerate(replacement);
    const updated=await e.saveDraft(replacement,{title:entry.title,text:replacement.text});
    assert.equal(updated.id,entry.id);
    assert.equal(updated.active,entry.active);
    assert.equal(updated.translation,undefined);
    assert.equal(updated.history.at(-1).translation.text,english);
});

test('collections send one selected language per source, and translations cannot follow a chat switch',async()=>{
    const {e,host,c}=saveFixture(),session=e.session();
    const first=await e.generateSummary(0,1);
    const one=await e.saveDraft(first,{title:first.title,text:original,translation:{...translation,sourceHash:translationSourceHash(original)}});
    const second=await e.generateSummary(2,3),two=await e.saveDraft(second,{title:second.title,text:'Герой дождался встречи.'});
    const sent=[];
    host.generate=async(_prompt,source)=>{sent.push(source);return {text:'Встреча состоялась.',finish:'stop'};};
    await e.generateArc([one.id,two.id]);
    assert.ok(sent[0].includes(english)&&sent[0].includes(two.text)&&!sent[0].includes(original));
    let reply,started;
    const request=new Promise(resolve=>{started=resolve;});
    host.generate=()=>new Promise(resolve=>{reply=resolve;started();});
    const translating=e.translateSummary(original,{session,entryId:one.id,version:one.version,type:'summary'});
    await request;
    c.chatId='other-chat';c.chat=[];c.chatMetadata={};
    reply({text:english,finish:'stop'});
    await assert.rejects(translating);
    assert.equal(e.archive().entries.length,0);
});

test('a bilingual chapter and part are replaced by one selected volume in memory',async()=>{
    const {e,host}=saveFixture(),chapters=[];
    for(const index of [0,2,4,6]){
        const draft=await e.generateSummary(index,index+1),text=`Глава RU ${index}`,en=`Chapter EN ${index}`;
        chapters.push(await e.saveDraft(draft,{title:draft.title,text,translation:{text:en,language:'en',sourceHash:translationSourceHash(text)}}));
    }
    const inputs=[];
    host.generate=async(_prompt,text)=>{inputs.push(text);return {text:'Новая сводка.',finish:'stop'};};
    const parts=[];
    for(const [index,children]of [chapters.slice(0,2),chapters.slice(2)].entries()){
        const draft=await e.generateArc(children.map(entry=>entry.id)),text=`Часть RU ${index}`,en=`Part EN ${index}`;
        parts.push(await e.saveDraft(draft,{title:draft.title,text,translation:{text:en,language:'en',sourceHash:translationSourceHash(text)}}));
    }
    const draft=await e.generateVolume(parts.map(entry=>entry.id)),text='Том RU',en='Volume EN';
    const volume=await e.saveDraft(draft,{title:draft.title,text,translation:{text:en,language:'en',sourceHash:translationSourceHash(text)}});
    assert.ok(inputs.some(input=>input.includes('Chapter EN 0')&&input.includes('Chapter EN 2')&&!input.includes('Глава RU')));
    assert.ok(inputs.some(input=>input.includes('Part EN 0')&&input.includes('Part EN 1')&&!input.includes('Часть RU')));
    const memory=await e.memory();
    assert.deepEqual(memory.entries.map(entry=>entry.id),[volume.id]);
    assert.ok(memory.text.includes(en)&&!memory.text.includes(text)&&!memory.text.includes('Part EN')&&!memory.text.includes('Chapter EN'));
    assert.equal(e.archive().entries.length,7);
});

test('a provider without a finish reason can confirm a complete translation in its response',async()=>{
    const {e,host}=saveFixture();
    host.generate=async(prompt)=>{
        const marker=prompt.match(/PENSIEVE_TRANSLATION_DONE/)?.[0];
        return {text:[english,marker].filter(Boolean).join('\n'),finish:'unknown'};
    };
    const translated=await e.translateSummary(original,{session:e.session(),type:'summary',number:1});
    assert.equal(translated.text,english);
});

test('translation errors are recorded under the summary, connection and response stage',async()=>{
    const {e,host}=saveFixture();
    const diagnostics=new Diagnostics({logger:null});
    host.report=(error,meta)=>diagnostics.report(error,meta);
    host.generationIdentity=()=>({mode:'profile',model:'anthropic/claude-sonnet',profile:'Перевод'});
    host.generate=async()=>({text:'Partial.',finish:'length',truncated:true});
    await assert.rejects(e.translateSummary(original,{session:e.session(),type:'arc',number:7}));
    const [entry]=diagnostics.entries;
    assert.equal(entry.operation,'translate');
    assert.equal(entry.stage,'response');
    assert.equal(entry.code,'GEN-007');
    assert.deepEqual(entry.translation,{level:'arc',number:7,mode:'profile',model:'anthropic/claude-sonnet',profile:'Перевод'});
});

test('long translations use bounded fragments and never return a partial translation',async()=>{
    const {e,host}=saveFixture();
    const text=Array.from({length:8},(_,i)=>`Она нашла древнее письмо №${i} и долго рассказывала им о том, что увидела накануне.`).join('\n\n');
    host.limits=()=>({context:4096,output:70});
    const sent=[];
    host.generate=async(_prompt,source,options)=>{
        assert.ok(options.responseLength<=70);
        sent.push(source);
        return {text:english,finish:'stop'};
    };
    const result=await e.translateSummary(text,{session:e.session(),type:'volume',number:4});
    assert.ok(sent.length>1);
    assert.equal(sent.join('\n\n'),text);
    assert.equal(result.text,Array(sent.length).fill(english).join('\n\n'));
    let attempts=0;
    host.generate=async()=>++attempts===1?{text:english,finish:'stop'}:{text:'Partial.',finish:'length',truncated:true};
    await assert.rejects(e.translateSummary(text,{session:e.session(),type:'volume',number:4}),/перевод.*не завершён/i);
    assert.equal(attempts,2);
    assert.equal(e.archive().entries.length,0);
});

test('distinct failures stay in the common journal without provider secrets or text',async()=>{
    const {e,host}=saveFixture(),diagnostics=new Diagnostics({logger:null});
    host.report=(error,meta)=>diagnostics.report(error,meta);
    host.generationIdentity=()=>({mode:'profile',model:'sk-private-credential',profile:'Bearer sk-private-credential'});
    host.generate=async()=>{
        const provider=Object.assign(Error('Invalid API key; private dialogue'),{status:401,code:'invalid_api_key'});
        throw connectionRequestError(new Error('Request failed',{cause:provider}));
    };
    for(let attempt=0;attempt<2;attempt++)await assert.rejects(e.translateSummary(original,{session:e.session(),type:'volume',number:6}));
    assert.equal(diagnostics.entries.length,2);
    const entry=diagnostics.entries.at(-1);
    assert.equal(entry.apiCode,'invalid_api_key');
    assert.equal(entry.http,401);
    assert.equal(entry.translation.model,null);
    assert.equal(entry.translation.profile,null);
    const exported=diagnostics.reportText();
    assert.match(exported,/Том №6/);
    assert.match(exported,/Сообщение API.*Invalid API key/);
    assert.doesNotMatch(exported+JSON.stringify(diagnostics.entries),/sk-private-credential|private dialogue|оставила/);
});
