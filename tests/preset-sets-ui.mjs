/** Disposable SillyTavern with native settings and mocked model responses. */
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import fs from 'node:fs/promises';
import {gunzipSync} from 'node:zlib';
import {openWorkspace} from './ui-navigation.mjs';

const pw=await import(pathToFileURL(path.resolve(process.argv[2])).href),browserName=process.argv[3]??'chromium';
const browser=await pw[browserName].launch({headless:true,...(browserName==='chromium'?{channel:'msedge'}:{})});
const root=process.argv[4]??'http://127.0.0.1:18290';
const presetName='Живая память',texts={chapter:'CHAPTER EXACT\n\n**Markdown** {{char}}\r\n🪶',part:'PART EXACT\n{{user}}\tправила',volume:'VOLUME EXACT\n{{memory_echo}}'};
const file={format:'pensieve-prompt-preset',version:1,name:presetName,prompts:texts};
let page,gate;
try{
    const context=await browser.newContext(pw.devices['iPhone 13']);page=await context.newPage();
    const requests=[],errors=[];let rejectSave=false;
    page.setDefaultTimeout(15000);
    page.on('pageerror',error=>errors.push(error.message));
    page.on('console',message=>{
        if(/Settings not ready|scheduling another save|Error saving settings/.test(message.text()))console.error('SillyTavern:',message.text());
    });
    await page.route('**/api/settings/get',async route=>{
        const response=await route.fetch(),data=await response.json(),settings=JSON.parse(data.settings);
        settings.firstRun=false;
        settings.extension_settings.disabledExtensions=[...new Set([...(settings.extension_settings.disabledExtensions??[]),'tts','third-party/SillyTavern-Pensieve'])];
        data.settings=JSON.stringify(settings);await route.fulfill({response,json:data});
    });
    await page.route('**/api/settings/save',async route=>{
        if(gate){
            const buffer=route.request().postDataBuffer();
            const payload=JSON.parse(buffer?.[0]===31&&buffer[1]===139?gunzipSync(buffer):buffer);
            if(payload.extension_settings?.pensieve?.prompts?.summary?.selected===gate.id){
                const current=gate;current.count++;
                await current.release;
            }
        }
        if(rejectSave)await route.fulfill({status:503,body:'Fixture: settings unavailable'});
        else await route.continue();
    });
    await page.route('**/api/backends/chat-completions/generate',async route=>{
        const data=route.request().postDataJSON(),system=data.messages[0].content;
        requests.push(system);
        const content=system.includes('{"missing"')?'{"missing":[]}':'События обсуждены и записаны.';
        await route.fulfill({json:{choices:[{message:{role:'assistant',content},finish_reason:'stop'}]}});
    });
    await page.goto(root);await page.waitForFunction(()=>document.querySelector('#pensieve-settings-home'));
    const appReady=()=>page.evaluate(()=>new Promise(resolve=>{
        const {eventSource,eventTypes}=SillyTavern.getContext();
        eventSource.once(eventTypes.APP_READY,resolve);
    }));
    await appReady();
    const session=await page.evaluate(async()=>{
        const st=await import('/script.js'),{engine}=await globalThis[Symbol.for('sillytavern.pensieve.runtime')].promise;
        let c=SillyTavern.getContext();
        const res=await fetch('/api/characters/create',{method:'POST',headers:c.getRequestHeaders(),body:JSON.stringify({ch_name:'Preset QA '+Date.now(),first_mes:'Synthetic'})});
        const avatar=await res.text();
        await c.getCharacters();c=SillyTavern.getContext();
        await c.selectCharacterById(String(c.characters.findIndex(item=>item.avatar===avatar)));
        c=SillyTavern.getContext();
        for(const dialog of document.querySelectorAll('dialog.popup[open]:has(.external_import_button)'))dialog.close();
        const now=new Date().toISOString();
        c.chat.splice(0,c.chat.length,...Array.from({length:10},(_,i)=>({name:i%2?'Игрок':'Архивариус',mes:'QA message '+i,is_user:!!(i%2),is_system:false,extra:{},send_date:now})));
        st.changeMainAPI('openai');
        Object.assign(c.chatCompletionSettings,{chat_completion_source:'custom',custom_url:'http://127.0.0.1:1/v1',custom_model:'qa',openai_max_context:32000,openai_max_tokens:2000,stream_openai:false});
        st.setOnlineStatus('Valid');
        delete c.extensionSettings.pensieve;
        Object.assign(engine.settings(),{exclude:false,enabled:true,generationConnection:{mode:'current',profileId:''}});
        await st.redisplayChat({startIndex:0,fade:false});await c.saveChat();
        return {avatar,chatId:c.chatId};
    });
    const panel=page.locator('#pensieve-panel'),ready=()=>page.waitForFunction(()=>document.querySelector('#pensieve-panel .pv-content')?.dataset.ready==='true');
    const select=panel.getByLabel('Пресет промпта',{exact:true}),toolbar=panel.locator('.pv-preset-toolbar');
    const apply=toolbar.getByRole('button',{name:'Сохранить и применить',exact:true});
    const status=toolbar.locator('.pv-preset-active'),notice=panel.locator('.pv-notice');
    const current=()=>page.evaluate(async()=>{const {engine}=await globalThis[Symbol.for('sillytavern.pensieve.runtime')].promise;
        return {id:engine.settings().prompts.summary.selected,texts:{chapter:engine.prompt('summary').text,part:engine.prompt('arc').text,volume:engine.prompt('volume').text}};
    });
    async function openLevel(level){
        const label='Промпт '+level;
        await panel.locator('.pv-prompt-tabs').getByRole('button',{name:label,exact:true}).tap();await ready();
        return panel.getByRole('textbox',{name:label,exact:true});
    }
    async function importFile(value){
        const picker=page.waitForEvent('filechooser');
        await toolbar.getByRole('button',{name:'Импорт пресета',exact:true}).tap();
        await(await picker).setFiles({name:'presets.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(value))});
    }
    const modal=page.getByRole('dialog',{name:'Есть несохранённые изменения',exact:true});
    await openWorkspace(page,'prompts');
    const initial=await current(),roleBefore=await page.evaluate(()=>JSON.stringify(SillyTavern.getContext().chatCompletionSettings.prompts));
    assert.equal(initial.id,'default');assert.equal(await apply.isDisabled(),true);
    await importFile(file);
    await notice.filter({hasText:'Импортирован набор'}).waitFor();
    const viewed=await select.inputValue();
    assert.notEqual(viewed,initial.id);
    assert.deepEqual(await current(),initial);
    assert.equal(await status.textContent(),'Активный пресет — Основной');
    assert.equal(await apply.isEnabled(),true);
    for(const [level,key]of [['главы','chapter'],['части','part'],['тома','volume']])assert.equal(await (await openLevel(level)).inputValue(),texts[key].replace(/\r\n?/g,'\n'));
    const downloaded=page.waitForEvent('download');
    await toolbar.getByRole('button',{name:'Экспорт пресета',exact:true}).tap();
    const exported=JSON.parse(await fs.readFile(await(await downloaded).path(),'utf8'));
    assert.deepEqual(exported,file);
    const beforeCount=requests.length;
    await page.evaluate(async()=>{
        const {engine}=await globalThis[Symbol.for('sillytavern.pensieve.runtime')].promise;
        await engine.generateSummary(0,1);
    });
    assert.equal(requests[beforeCount],initial.texts.chapter);

    let release;
    gate={id:viewed,count:0,release:new Promise(resolve=>{release=resolve;})};
    gate.resume=release;
    await apply.tap();
    const saving=toolbar.getByRole('button',{name:'Сохранение…',exact:true});
    await saving.waitFor();
    assert.equal(await saving.isDisabled(),true);
    assert.deepEqual(await current(),initial);
    await saving.evaluate(node=>node.click());
    release();
    await notice.filter({hasText:`Пресет «${presetName}» применён.`}).waitFor();
    assert.equal(gate.count,1);gate=null;
    assert.deepEqual(await current(),{id:viewed,texts});
    assert.equal(await apply.isDisabled(),true);

    let part=await openLevel('части');
    await part.fill('PART DRAFT');
    await openLevel('главы');part=await openLevel('части');
    assert.equal(await part.inputValue(),'PART DRAFT');
    await select.selectOption('default');
    await modal.getByRole('button',{name:'Остаться',exact:true}).tap();
    assert.equal(await select.inputValue(),viewed);
    assert.equal(await part.inputValue(),'PART DRAFT');
    await panel.locator('[data-action="close"]').tap();
    await modal.getByRole('button',{name:'Остаться',exact:true}).tap();
    assert.equal(await part.inputValue(),'PART DRAFT');
    await select.selectOption('default');
    await modal.getByRole('button',{name:'Отменить изменения',exact:true}).tap();
    await page.waitForFunction(()=>document.querySelector('.pv-preset-picker select')?.value==='default');
    assert.deepEqual(await current(),{id:viewed,texts});
    await select.selectOption(viewed);
    await page.waitForFunction(id=>document.querySelector('.pv-preset-picker select')?.value===id,viewed);
    part=await openLevel('части');
    assert.equal(await part.inputValue(),texts.part);
    await part.fill('TEMPORARY PART');
    assert.equal(await apply.isEnabled(),true);
    await part.fill(texts.part);
    assert.equal(await apply.isDisabled(),true);
    const editedPart='UPDATED PART\n{{user}}';
    await part.fill(editedPart);
    rejectSave=true;
    await apply.tap();
    await notice.filter({hasText:'Не удалось подтвердить сохранение'}).waitFor();
    assert.deepEqual(await current(),{id:viewed,texts});
    assert.equal(await part.inputValue(),editedPart);
    assert.equal(await apply.isEnabled(),true);
    rejectSave=false;
    await apply.tap();
    await notice.filter({hasText:`Пресет «${presetName}» применён.`}).waitFor();
    const applied={...texts,part:editedPart};
    assert.deepEqual(await current(),{id:viewed,texts:applied});

    const longName=presetName+' '+('Длинное название '.repeat(16));
    await importFile({...file,name:longName});
    await notice.filter({hasText:'Импортирован набор'}).waitFor();
    assert.deepEqual(await current(),{id:viewed,texts:applied});
    await apply.tap();
    await notice.filter({hasText:'применён.'}).waitFor();
    for(const theme of ['dark','ice','light']){
        await page.evaluate(async theme=>{
            const {engine,ui}=await globalThis[Symbol.for('sillytavern.pensieve.runtime')].promise;
            engine.settings().theme=theme;ui.applyTheme();
        },theme);
        for(const width of [320,390]){
            await page.setViewportSize({width,height:844});
            assert.ok(await toolbar.evaluate(node=>node.scrollWidth<=node.clientWidth+1));
            assert.ok(await toolbar.locator('.pv-preset-name').evaluate(node=>node.clientHeight>25&&node.scrollWidth<=node.clientWidth+1));
            assert.ok(await status.evaluate(node=>node.clientHeight>20&&node.scrollWidth<=node.clientWidth+1));
            assert.ok(await apply.evaluate(node=>node.getBoundingClientRect().height>=44&&node.getBoundingClientRect().bottom<=node.parentElement.querySelector('.pv-preset-active').getBoundingClientRect().top));
            if(theme==='dark'&&width===390){
                await fs.mkdir('work/screenshots',{recursive:true});
                await page.evaluate(()=>document.querySelectorAll('.toast-error').forEach(node=>node.remove()));
                await panel.locator('.pv-content').evaluate(node=>node.scrollTop=0);
                await page.screenshot({path:'work/screenshots/presets-v1170-'+browserName+'.png'});
            }
        }
    }
    await select.selectOption(viewed);
    await ready();await apply.tap();
    await notice.filter({hasText:`Пресет «${presetName}» применён.`}).waitFor();
    assert.equal(await page.evaluate(()=>JSON.stringify(SillyTavern.getContext().chatCompletionSettings.prompts)),roleBefore);

    await page.reload();await page.waitForFunction(()=>document.querySelector('#pensieve-settings-home'));await appReady();
    await page.evaluate(async fixture=>{
        let c=SillyTavern.getContext();
        await c.selectCharacterById(String(c.characters.findIndex(item=>item.avatar===fixture.avatar)));
        c=SillyTavern.getContext();
        if(c.chatId!==fixture.chatId)await c.openCharacterChat(fixture.chatId);
        (await import('/script.js')).setOnlineStatus('Valid');
    },session);
    await openWorkspace(page,'prompts');
    assert.deepEqual(await current(),{id:viewed,texts:applied});
    assert.equal(await select.inputValue(),viewed);

    const observed=await page.evaluate(async()=>{
        const {engine}=await globalThis[Symbol.for('sillytavern.pensieve.runtime')].promise;
        const list=[];
        const save=async draft=>{
            const entry=await engine.saveDraft(draft,{title:draft.title,text:draft.text});
            list.push([draft.type,'create',draft.preset]);return entry.id;
        };
        const chapters=[];
        for(const index of [0,2,4,6])chapters.push(await save(await engine.generateSummary(index,index+1)));
        const parts=[];
        for(const ids of [chapters.slice(0,2),chapters.slice(2)])parts.push(await save(await engine.generateArc(ids)));
        const volume=await save(await engine.generateVolume(parts));
        for(const [id,type]of [[chapters[0],'summary'],[parts[0],'arc'],[volume,'volume']]){
            const entry=engine.archive().entries.find(item=>item.id===id);
            const draft=type==='summary'?await engine.regenerateChapter(id):await engine.generateCollection(type,type==='arc'?entry.summaryIds:entry.chapterIds,{replaceId:id,replaceVersion:entry.version});
            list.push([type,'regenerate',draft.preset]);
        }
        return list;
    });
    assert.equal(observed.length,10);
    assert.ok(observed.every(([, ,preset])=>preset===presetName));
    for(const text of Object.values(applied))assert.ok(requests.filter(system=>system===text).length>=2);
    assert.deepEqual(errors,[]);
    console.log(`PASS ${browserName}: import preview, atomic apply, failure/retry, drafts, all three themes, reload, generation and regeneration of chapters, parts and volumes`);
}catch(error){
    if(page)console.error('Preset fixture state',await page.evaluate(()=>({
        notice:document.querySelector('#pensieve-panel .pv-notice')?.textContent,
        view:document.querySelector('#pensieve-panel .pv-content')?.dataset.view,
        active:document.querySelector('#pensieve-panel .pv-preset-active')?.textContent,
        promptDiagnostics:globalThis[Symbol.for('sillytavern.pensieve.runtime')]?.diagnostics?.entries?.map(({code,stage,reason})=>({code,stage,reason})),
    })).catch(()=>null));
    throw error;
}finally{
    gate?.resume();
    await browser.close();
}
