import assert from 'node:assert/strict';
import test from 'node:test';
import {clone,selectedMemoryText,translationSourceHash} from '../src/core.js';
import {createBackup,parseBackup} from '../src/backup.js';
import {saveFixture} from './save-fixture.js';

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
