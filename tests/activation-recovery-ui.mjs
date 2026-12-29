/** Run against a disposable SillyTavern profile with Pensieve installed. */
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import {openWorkspace} from './ui-navigation.mjs';

const [modulePath,url,extensionName='pensieve']=process.argv.slice(2);
const {webkit,devices}=await import(pathToFileURL(path.resolve(modulePath)).href);
const browser=await webkit.launch();
try{
    const page=await browser.newPage(devices['iPhone 13']);
    const errors=[],requests=[];
    page.on('pageerror',error=>errors.push(error.message));
    page.setDefaultTimeout(15000);
    await page.route('**/api/settings/get',async route=>{
        const response=await route.fetch(),data=await response.json(),settings=JSON.parse(data.settings);
        settings.firstRun=false;
        settings.extension_settings.disabledExtensions=[...new Set([
            ...(settings.extension_settings.disabledExtensions??[]),'tts','third-party/SillyTavern-Pensieve',
        ])];
        await route.fulfill({response,json:{...data,settings:JSON.stringify(settings)}});
    });
    let interrupted=false,failReads=false,writes=0;
    await page.route('**/api/chats/save',async route=>{
        writes++;
        const response=await route.fetch();
        if(interrupted){interrupted=false;failReads=true;}
        await route.fulfill({response});
    });
    await page.route('**/api/chats/get',route=>failReads
        ?route.fulfill({status:503,json:{error:'Synthetic read outage'}})
        :route.continue());
    await page.route('**/api/backends/chat-completions/generate',async route=>{
        requests.push(route.request().postDataJSON());
        await route.fulfill({json:{choices:[{message:{role:'assistant',content:'Synthetic reply'},finish_reason:'stop'}]}});
    });
    await page.goto(url);
    await page.waitForFunction(()=>document.querySelector('#pensieve-settings-home'));
    await page.evaluate(()=>new Promise(resolve=>{
        const {eventSource,eventTypes}=SillyTavern.getContext();
        eventSource.once(eventTypes.APP_READY,resolve);
    }));
    const avatar=await page.evaluate(async extensionName=>{
        const st=await import('/script.js');
        const {captureRange,sourceRecord}=await import('/scripts/extensions/third-party/'+extensionName+'/src/core.js');
        const {engine}=await globalThis[Symbol.for('sillytavern.pensieve.runtime')].promise;
        let c=SillyTavern.getContext();
        const response=await fetch('/api/characters/create',{method:'POST',headers:c.getRequestHeaders(),
            body:JSON.stringify({ch_name:'Activation QA '+Date.now(),first_mes:'Synthetic activation test'})});
        if(!response.ok)throw Error('Could not create fixture');
        const avatar=await response.text();
        await c.getCharacters();
        await c.selectCharacterById(String(c.characters.findIndex(item=>item.avatar===avatar)));
        c=SillyTavern.getContext();
        const date='2026-12-29T12:00:00.000Z';
        c.chat.splice(0,c.chat.length,...Array.from({length:12},(_,i)=>({name:'Тест',mes:'Raw message '+i,
            is_user:true,is_system:false,send_date:date,extra:{pensieve:{id:'message-'+i}}})));
        const record=(id,type,title,text,order)=>({id,type,title,text,order,active:false,version:1,history:[],
            createdAt:date,updatedAt:date,sources:[],summaryIds:[],needsReview:false});
        const chapters=Array.from({length:6},(_,i)=>({...record('chapter-'+i,'summary','Глава №'+(i+1),'Chapter memory '+i,2*i),
            chapterNumber:i+1,sources:captureRange(c.chat,2*i,2*i+1).map(sourceRecord)}));
        const parts=[0,1].map(i=>({...record('part-'+i,'arc','Часть №'+(i+1),'Part memory '+i,4*i),
            summaryIds:chapters.slice(2*i,2*i+2).map(entry=>entry.id)}));
        const volume={...record('volume','volume','Том №1','Volume memory',0),active:true,chapterIds:parts.map(entry=>entry.id)};
        c.chatMetadata.pensieve={...engine.archive(),revision:1,entries:[...chapters,...parts,volume]};
        Object.assign(engine.settings(),{enabled:true,inject:true,position:-1,tokenLimit:15000,theme:'dark',pastNoteEnabled:false});
        st.changeMainAPI('openai');
        Object.assign(c.chatCompletionSettings,{chat_completion_source:'custom',custom_url:'http://127.0.0.1:1/v1',
            custom_model:'activation-qa',openai_max_context:32000,openai_max_tokens:2000,stream_openai:false});
        c.chatCompletionSettings.prompts.find(prompt=>prompt.identifier==='main').content='{{memory_echo}} {{memory_echo}}';
        engine.host.count=async text=>Math.ceil(text.length/4);
        await st.redisplayChat({startIndex:0,fade:false});
        await c.saveChat();
        for(const dialog of document.querySelectorAll('dialog.popup[open]:has(.external_import_button)'))dialog.close();
        return avatar;
    },extensionName);

    const panel=page.locator('#pensieve-panel'),menu=panel.locator('.pv-status-menu');
    const inSection=(section,id)=>panel.locator('[data-memory-section="'+section+'"] [data-entry-id="'+id+'"] .pv-memory-status-button');
    const anchor=id=>panel.locator('[data-entry-id="'+id+'"] .pv-memory-status-button');
    const ready=()=>page.waitForFunction(()=>document.querySelector('#pensieve-panel .pv-content')?.dataset.ready==='true');
    await openWorkspace(page,'memory');
    await inSection('current','volume').waitFor();
    await anchor('volume').locator('svg').tap();
    assert.match((await menu.getByRole('button',{pressed:true}).innerText()).trim(),/Активен/);
    const before=writes;
    await menu.getByRole('button',{pressed:true}).tap();
    await menu.waitFor({state:'hidden'});
    assert.equal(writes,before);
    for(const theme of ['dark','ice','light']){
        await page.evaluate(async theme=>{
            const {ui,engine}=await globalThis[Symbol.for('sillytavern.pensieve.runtime')].promise;
            engine.settings().theme=theme;await ui.refresh(true);
        },theme);
        await anchor('volume').tap();
        const bounds=await menu.boundingBox();
        assert.ok(bounds&&bounds.x>=0&&bounds.x+bounds.width<=page.viewportSize().width+1,JSON.stringify(bounds));
        await anchor('volume').tap();
        await menu.waitFor({state:'hidden'});
    }
    await anchor('volume').tap();
    await menu.getByRole('button',{name:/В архиве/}).tap();
    await inSection('archive','volume').waitFor();
    assert.equal(await panel.locator('[data-memory-section="current"] .pv-memory-card').count(),0);

    await panel.locator('[data-entry-id="volume"] .pv-entry-more > summary').tap();
    await panel.locator('[data-parent-entry="volume"] > summary').tap();
    await anchor('part-0').tap();
    await menu.getByRole('button',{name:/Активна/}).tap();
    await inSection('current','part-0').waitFor();
    await anchor('chapter-4').tap();
    await menu.getByRole('button',{name:/Активна/}).tap();
    await inSection('current','chapter-4').waitFor();
    const outgoing=await page.evaluate(async()=>{
        const {engine}=await globalThis[Symbol.for('sillytavern.pensieve.runtime')].promise;
        const memory=await engine.memory();
        return {ids:memory.entries.map(entry=>entry.id),text:memory.text,hidden:engine.session().chat.some(message=>message.is_system)};
    });
    assert.deepEqual(outgoing.ids,['part-0','chapter-4']);
    assert.match(outgoing.text,/Part memory 0/);
    assert.match(outgoing.text,/Chapter memory 4/);
    assert.doesNotMatch(outgoing.text,/Volume memory|Chapter memory [01]/);
    assert.equal(outgoing.hidden,false);
    await page.evaluate(async()=>{
        const st=await import('/script.js');
        const {ui}=await globalThis[Symbol.for('sillytavern.pensieve.runtime')].promise;
        ui.close();
        st.setOnlineStatus('Valid');
        await st.Generate('normal');
    });
    assert.equal(requests.length,1);
    const payload=JSON.stringify(requests[0].messages);
    assert.equal(payload.split('Part memory 0').length-1,1);
    assert.equal(payload.split('Chapter memory 4').length-1,1);
    assert.doesNotMatch(payload,/Volume memory|Chapter memory [01]|Raw message [0-3]\b|Raw message [89]\b|\{\{memory_echo\}\}/);
    assert.match(payload,/Raw message 11/);

    await openWorkspace(page,'memory');
    await anchor('chapter-4').tap();
    interrupted=true;
    await menu.getByRole('button',{name:/В архиве/}).tap();
    await panel.getByText('Сохранение не подтверждено.',{exact:true}).waitFor();
    failReads=false;
    await page.reload();
    await page.waitForFunction(()=>document.querySelector('#pensieve-settings-home'));
    await page.evaluate(()=>new Promise(resolve=>{
        const {eventSource,eventTypes}=SillyTavern.getContext();
        eventSource.once(eventTypes.APP_READY,resolve);
    }));
    await page.evaluate(async avatar=>{
        const c=SillyTavern.getContext();
        await c.selectCharacterById(String(c.characters.findIndex(item=>item.avatar===avatar)));
        const {engine}=await globalThis[Symbol.for('sillytavern.pensieve.runtime')].promise;
        await engine.reconcilePending();
    },avatar);
    await openWorkspace(page,'memory');
    await inSection('archive','chapter-4').waitFor();
    await ready();
    assert.equal(await panel.locator('.pv-recovery-card').count(),0);
    assert.equal(await inSection('current','part-0').count(),1);
    assert.deepEqual(errors,[]);
    console.log('iPhone WebKit: status menus at every level, theme bounds, confirmed changes, outage and restart verified.');
}finally{await browser.close();}
