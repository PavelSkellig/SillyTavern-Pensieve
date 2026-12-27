import assert from 'node:assert/strict';
import test from 'node:test';
import {translationSourceHash,memoryVersion,validateTranslation} from '../src/core.js';
import {inspectMemoryRequest} from '../src/memory-request.js';

const chapter=(id,text,en,language)=>({id,type:'summary',chapterNumber:Number(id),title:`Глава №${id}`,text,
    translation:{text:en,sourceHash:translationSourceHash(text),language}});
const first=chapter('1','Она увидела фонарь и после вернулась.','She saw the moonstone lantern.','en');
const second=chapter('2','Они встретились после полуночи.','They met after midnight.','original');
const entries=[first,second];

test('request evidence matches complete versions in actual order and contains only memories',()=>{
    const result=inspectMemoryRequest({messages:[
        {content:`Частные инструкции\n${first.translation.text}`},
        {content:[{type:'text',text:`[Глава №2]\n${second.text}`},{type:'image_url',image_url:'private link'}]},
    ]},entries,entries,true);
    assert.equal(result.status,'found');
    assert.deepEqual(result.rows.map(row=>row.counts),[{EN:1},{RU:1}]);
    assert.equal(result.fragment,`${first.translation.text}\n\n${second.text}`);
    const duplicates=inspectMemoryRequest({prompt:`${first.text}\n${first.translation.text}\n${first.translation.text}`},[first],entries,true);
    assert.deepEqual(duplicates.rows[0].counts,{RU:1,EN:2});
    const differentLanguage=inspectMemoryRequest({prompt:first.text},[first],entries,true);
    assert.deepEqual(differentLanguage.rows[0].counts,{RU:1});
});

test('presence, absence and ambiguous evidence are represented independently from assembly',()=>{
    assert.deepEqual(inspectMemoryRequest({prompt:'Неполный текст главы'},entries,entries,false),{status:'absent'});
    assert.deepEqual(inspectMemoryRequest({prompt:first.translation.text},entries,entries,true),{status:'unavailable'});
    assert.deepEqual(inspectMemoryRequest({unknown:first.translation.text},entries,entries,false),{status:'unavailable'});
    const duplicate={...first,id:'3'};
    assert.deepEqual(inspectMemoryRequest({prompt:first.translation.text},[first,duplicate],entries,true),{status:'unavailable'});
    assert.equal(memoryVersion({...first,translation:validateTranslation({...first.translation,language:undefined})}).language,'RU');
    assert.equal(memoryVersion({...first,text:'Исходник был изменён.'}).language,'RU');
});
