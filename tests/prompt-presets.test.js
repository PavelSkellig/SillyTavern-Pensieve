import {validatePromptGroups} from '../src/backup.js';
import test from 'node:test';import assert from 'node:assert/strict';
import {defaults,clone,VOLUME_PROMPT} from '../src/core.js';
import {normalisePromptPresets,presetList,selectPreset,createPreset,renamePreset,deletePreset,restoreBuiltin,exportPreset,importPreset,mergePromptGroups,preparePresetApplication} from '../src/prompt-presets.js';
import {Engine} from '../src/engine.js';
const types=['summary','arc','volume'];
const texts={chapter:'Глава\n\n**Markdown** {{char}}\r\n🪶',part:'Часть\n{{user}}\tбез изменений',volume:'Том\n{{memory_echo}}'};
const record=(id,name,text)=>({id,name,text,history:['Прежний\n'+text]});
const file=(name='Основной')=>JSON.stringify({format:'pensieve-prompt-preset',version:1,name,prompts:texts});

test('viewed presets keep their source texts and the confirmed selection until the complete set is saved',async()=>{
    const settings=defaults();
    settings.promptSetsVersion=1;
    const imported=importPreset(settings,file('Живая память'),()=> 'live',{activate:false});
    const draft={arc:{base:texts.part,text:'Updated part'}};
    const next=preparePresetApplication(settings,imported.id,draft,()=> 'copy');
    assert.equal(settings.prompts.summary.selected,'default');
    assert.deepEqual(types.map(t=>next.prompts[t].selected),['live','live','live']);
    assert.deepEqual(exportPreset({prompts:next.prompts,promptSetsVersion:1},imported.id).prompts,{...texts,part:draft.arc.text});

    let complete,fail=true;
    const engine=new Engine({
        context:()=>({extensionSettings:{pensieve:settings}}),
        saveSettings:(_values,options)=>{
            assert.equal(options.staged,true);
            return fail?Promise.reject(Error('Offline')):new Promise(resolve=>{complete=resolve;});
        },
    });
    const original=engine.prompt('arc').text;
    await assert.rejects(engine.savePromptPresets(next.prompts),/Offline/);
    assert.equal(engine.prompt('arc').text,original);
    fail=false;
    const pending=engine.savePromptPresets(next.prompts);
    await assert.rejects(engine.savePromptPresets(next.prompts),/текущей операции/);
    assert.equal(engine.prompt('arc').text,original);
    complete();
    await pending;
    assert.deepEqual(types.map(type=>engine.prompt(type).text),[texts.chapter,draft.arc.text,texts.volume]);
});

test('editing the builtin creates a copy and an invalid member prevents applying the whole preset',()=>{
    const settings=defaults(),base=exportPreset(settings,'default').prompts,original=clone(settings.prompts);
    const valid={arc:{base:base.part,text:'User part'}};
    assert.throws(()=>preparePresetApplication(settings,'default',{...valid,volume:{base:base.volume,text:' \n\t'}},()=> 'custom'));
    assert.throws(()=>preparePresetApplication(settings,'default',{arc:{base:'old',text:'User part'}},()=> 'custom'));
    assert.deepEqual(settings.prompts,original);
    const next=preparePresetApplication(settings,'default',valid,()=> 'custom');
    assert.equal(next.preset.id,'custom');
    assert.deepEqual(types.map(type=>next.prompts[type].presets[0]),types.map(type=>original[type].presets[0]));
    assert.equal(next.prompts.arc.presets.find(p=>p.id==='custom').text,'User part');
});

test('one imported preset selects all three exact texts, resolves name collision and retains builtin',()=>{const s=defaults(),before=clone(s.prompts),p=importPreset(s,file(),()=> 'imported');assert.equal(p.id,'imported');assert.notEqual(p.name,'Основной');for(const [type,key]of [['summary','chapter'],['arc','part'],['volume','volume']]){assert.equal(s.prompts[type].selected,'imported');assert.equal(s.prompts[type].presets.find(p=>p.id==='imported').text,texts[key]);assert.deepEqual(s.prompts[type].presets.find(p=>p.id==='default'),before[type].presets[0]);}selectPreset(s,'default');assert.ok(types.every(t=>s.prompts[t].selected==='default'));});
test('preset export/import preserves every character in three prompts without touching other settings',()=>{const s=defaults();importPreset(s,file('Мой пресет'),()=> 'custom');const exported=exportPreset(s),target=defaults(),before=JSON.stringify({inject:target.inject,template:target.template});assert.deepEqual(exported,{format:'pensieve-prompt-preset',version:1,name:'Мой пресет',prompts:texts});importPreset(target,JSON.stringify(exported),()=> 'new');assert.deepEqual(exportPreset(target),exported);assert.equal(JSON.stringify({inject:target.inject,template:target.template}),before);});
test('invalid preset JSON is atomic even when the first two levels are valid',()=>{for(const bad of ['{',JSON.stringify({format:'pensieve-prompt-preset',version:1,name:'X',prompts:{chapter:'A',part:'B'}}),JSON.stringify({format:'other',version:1,name:'X',prompts:texts}),file().replace('"version":1','"version":2')]){const s=defaults(),before=JSON.stringify(s);assert.throws(()=>importPreset(s,bad,()=> 'x'));assert.equal(JSON.stringify(s),before);}});
test('create, rename and delete operate on the whole shared preset; builtin is protected and recoverable',()=>{const s=defaults(),before=clone(s.prompts);createPreset(s,'Новый',()=> 'one');for(const t of types){const p=s.prompts[t].presets.find(p=>p.id==='one');assert.equal(p.text,before[t].presets[0].text);p.text='CUSTOM '+t;p.history.push('OLD');}renamePreset(s,'one','Вариант');assert.ok(types.every(t=>s.prompts[t].presets.find(p=>p.id==='one').name==='Вариант'));assert.throws(()=>deletePreset(s,'default'));assert.throws(()=>renamePreset(s,'default','Потерян'));for(const t of types)s.prompts[t].presets[0].text='EDIT '+t;restoreBuiltin(s);for(const t of types){assert.equal(s.prompts[t].presets[0].text,before[t].presets[0].text);assert.ok(s.prompts[t].presets[0].history.includes('EDIT '+t));}assert.ok(types.every(t=>s.prompts[t].presets.find(p=>p.id==='one').text==='CUSTOM '+t));deletePreset(s,'one');assert.ok(types.every(t=>s.prompts[t].selected==='default'&&s.prompts[t].presets.length===1));});
test('legacy independent selections and unmatched records migrate without losing text/history; migration is idempotent',()=>{const s=defaults();delete s.promptSetsVersion;s.prompts={summary:{selected:'s',presets:[record('default','Основной','CHANGED_DEFAULT'),record('s','Подробный','SUM'),record('unused','Отложенный','UNUSED')]},arc:{selected:'a',presets:[record('default','Основной','PART_DEFAULT'),record('a','Сжатый','PART')]},volume:{selected:'v',presets:[record('default','Основной','VOLUME_DEFAULT'),record('v','Том','VOL')]}};const old=clone(s.prompts);assert.equal(normalisePromptPresets(s),true);const id=s.prompts.summary.selected;assert.ok(types.every(t=>s.prompts[t].selected===id));assert.deepEqual(types.map(t=>s.prompts[t].presets.find(p=>p.id===id).text),['SUM','PART','VOL']);const ids=s.prompts.summary.presets.map(p=>p.id);assert.ok(types.every(t=>JSON.stringify(s.prompts[t].presets.map(p=>p.id))===JSON.stringify(ids)));for(const t of types)for(const p of old[t].presets)assert.ok(s.prompts[t].presets.some(n=>n.text===p.text&&JSON.stringify(n.history)===JSON.stringify(p.history)));const after=JSON.stringify(s);assert.equal(normalisePromptPresets(s),false);assert.equal(JSON.stringify(s),after);});
test('untouched legacy defaults can adopt the complete builtin but modified defaults remain recoverable',()=>{const s=defaults();delete s.promptSetsVersion;s.prompts.summary.presets[0].text='';s.prompts.arc.presets[0].text='';s.prompts.volume.presets[0].text=VOLUME_PROMPT;normalisePromptPresets(s);assert.deepEqual(exportPreset(s),exportPreset(defaults()));const modified=defaults();delete modified.promptSetsVersion;modified.prompts.summary.presets[0].text='USER EDIT';normalisePromptPresets(modified);assert.equal(modified.prompts.summary.presets[0].text,'USER EDIT');});
test('backup preset merge retains local builtin and customs, restores selected bundle, and is idempotent with conflicting IDs',()=>{const current=defaults();importPreset(current,file('Local'),()=> 'same');const incoming=defaults();const changed=JSON.parse(file('Incoming'));changed.prompts.chapter='BACKUP DIFFERENT';importPreset(incoming,JSON.stringify(changed),()=> 'same');incoming.prompts.summary.presets[0].text='BACKUP BUILTIN EDIT';const merged=mergePromptGroups(current.prompts,incoming.prompts);assert.equal(current.prompts.summary.presets[0].text,defaults().prompts.summary.presets[0].text);const once=JSON.stringify(merged);assert.equal(JSON.stringify(mergePromptGroups(merged,incoming.prompts)),once);assert.ok(merged.summary.presets.some(p=>p.text===texts.chapter));assert.equal(merged.summary.presets.find(p=>p.id===merged.summary.selected).text,'BACKUP DIFFERENT');assert.ok(merged.summary.presets.some(p=>p.text==='BACKUP BUILTIN EDIT'));assert.ok(merged.summary.presets.some(p=>p.id==='default'));});

test('collision suffixes keep long valid names compatible with full backups',()=>{const s=defaults(),name='Я'.repeat(2000);importPreset(s,file(name),()=> 'one');importPreset(s,file(name),()=> 'two');assert.doesNotThrow(()=>validatePromptGroups(s.prompts));assert.equal(s.prompts.summary.presets.find(p=>p.id==='two').name.length,2000);});

test('exported blank or whitespace prompt fields remain valid lossless presets',()=>{const s=defaults();normalisePromptPresets(s);s.prompts.summary.presets[0].text='';s.prompts.arc.presets[0].text=' \n\t';const target=defaults();importPreset(target,JSON.stringify(exportPreset(s)),()=> 'empty');assert.equal(target.prompts.summary.presets.find(p=>p.id==='empty').text,'');assert.equal(target.prompts.arc.presets.find(p=>p.id==='empty').text,' \n\t');});
test('repeated backup restore finds an existing collision suffix after the earlier restored copy was edited',()=>{const a=defaults(),b=defaults();b.prompts.summary.presets[0].text='BACKUP';const first=mergePromptGroups(a.prompts,b.prompts),id=first.summary.selected;first.summary.presets.find(p=>p.id===id).text='EDITED RESTORED';const second=mergePromptGroups(first,b.prompts),third=mergePromptGroups(second,b.prompts);assert.equal(JSON.stringify(third),JSON.stringify(second));assert.ok(second.summary.presets.some(p=>p.text==='EDITED RESTORED'));});

test('legacy default text matching the old factory values still retains nonempty editing history',()=>{const s=defaults();s.prompts.summary.presets[0].text='';s.prompts.arc.presets[0].text='';s.prompts.volume.presets[0].text=VOLUME_PROMPT;s.prompts.summary.presets[0].history=['USER EARLIER VERSION'];normalisePromptPresets(s);assert.deepEqual(s.prompts.summary.presets[0].history,['USER EARLIER VERSION']);});

test('full backup reuses an identical named triplet imported independently on another installation',()=>{const desktop=defaults(),phone=defaults();importPreset(desktop,file('Fantasy'),()=> 'desktop');importPreset(phone,file('Fantasy'),()=> 'phone');const merged=mergePromptGroups(desktop.prompts,phone.prompts);assert.equal(merged.summary.presets.length,2);assert.equal(merged.summary.selected,'desktop');for(const t of ['summary','arc','volume'])phone.prompts[t].presets.find(p=>p.id==='phone').name='Other name';const distinct=mergePromptGroups(desktop.prompts,phone.prompts);assert.equal(distinct.summary.presets.length,3);phone.prompts.summary.presets.find(p=>p.id==='phone').name='Fantasy';phone.prompts.arc.presets.find(p=>p.id==='phone').name='Fantasy';phone.prompts.volume.presets.find(p=>p.id==='phone').name='Fantasy';phone.prompts.summary.presets.find(p=>p.id==='phone').history=['OLDER'];assert.equal(mergePromptGroups(desktop.prompts,phone.prompts).summary.presets.length,3);});
