/** Run against a disposable SillyTavern with the extension installed. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import {openWorkspace} from './ui-navigation.mjs';

const [modulePath,url,baselinePath,mode]=process.argv.slice(2);
const {webkit,devices}=await import(pathToFileURL(path.resolve(modulePath)).href);
const browser=await webkit.launch();
const snapshotDate='2026-12-29T12:00:00.000Z';
try{
    const context=await browser.newContext(devices['iPhone 13']),page=await context.newPage();
    const errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    page.setDefaultTimeout(15000);
    await page.route('**/api/settings/get',async route=>{
        const response=await route.fetch(),data=await response.json(),settings=JSON.parse(data.settings);
        settings.firstRun=false;
        settings.extension_settings.disabledExtensions=[...new Set([...(settings.extension_settings.disabledExtensions??[]),'tts',
            ...(process.env.PENSIEVE_QA_LOCAL_ALIAS?['third-party/SillyTavern-Pensieve']:[])])];
        data.settings=JSON.stringify(settings);
        await route.fulfill({response,json:data});
    });
    await page.goto(url);
    await page.waitForFunction(()=>document.querySelector('#pensieve-settings-home'));
    await page.evaluate(()=>new Promise(resolve=>{
        const {eventSource,eventTypes}=SillyTavern.getContext();
        eventSource.once(eventTypes.APP_READY,resolve);
    }));
    const extensionName=process.env.PENSIEVE_QA_LOCAL_ALIAS?'pensieve':'SillyTavern-Pensieve';
    await page.evaluate(async ({date,extensionName})=>{
        const st=await import('/script.js');
        const {engine,ui,echo}=await globalThis[Symbol.for('sillytavern.pensieve.runtime')].promise;
        const {captureRange,sourceRecord,fingerprint,translationSourceHash}=await import(`/scripts/extensions/third-party/${extensionName}/src/core.js`);
        let c=SillyTavern.getContext();
        const response=await fetch('/api/characters/create',{method:'POST',headers:c.getRequestHeaders(),body:JSON.stringify({
            ch_name:'Compact Memory QA '+Date.now(),first_mes:'Synthetic memory test',
        })});
        if(!response.ok)throw Error('The fixture character could not be created');
        const avatar=await response.text();
        await c.getCharacters();c=SillyTavern.getContext();
        await c.selectCharacterById(String(c.characters.findIndex(item=>item.avatar===avatar)));
        c=SillyTavern.getContext();
        for(const dialog of document.querySelectorAll('dialog.popup[open]:has(.external_import_button)'))dialog.close();
        c.chat.splice(0,c.chat.length,...Array.from({length:32},(_,i)=>({name:i%2?'Игрок':'Архивариус',mes:'Фикстура '+i,
            is_user:!!(i%2),is_system:false,send_date:date,extra:{pensieve:{id:'compact-message-'+i}}})));
        const record=(id,type,title,text,order)=>({id,type,title,text,order,active:false,version:1,history:[],
            createdAt:date,updatedAt:date,sources:[],summaryIds:[],needsReview:false});
        const chapters=Array.from({length:12},(_,i)=>({...record('chapter-'+i,'summary','Глава №'+(i+1),'Глава и события '+i,2*i),
            chapterNumber:i+1,sources:captureRange(c.chat,2*i,2*i+1).map(sourceRecord)}));
        const parts=[0,1].map(i=>({...record('part-'+i,'arc','Часть №'+(i+1),'События части '+i,4*i),
            summaryIds:chapters.slice(2*i,2*i+2).map(entry=>entry.id)}));
        const en='She returned to the archive. The lantern revealed the second clue.';
        const volume={...record('volume-0','volume','Том №1','Она вернулась в архив и увидела свет.',0),
            active:true,chapterIds:parts.map(entry=>entry.id)};
        volume.translation={language:'en',text:en,sourceHash:translationSourceHash(volume.text)};
        volume.compression={version:1,sourceTokens:10982,resultTokens:10004,sourceEstimate:10982,resultEstimate:10004,
            counter:{kind:'estimate'},approximate:true,updatedAt:date,resultHash:fingerprint({name:'compression-result',mes:volume.text})};
        const archive={...engine.archive(),revision:1,entries:[...chapters,...parts,volume]};
        c.chatMetadata.pensieve=archive;
        const settings=engine.settings();
        Object.assign(settings,{enabled:true,inject:true,position:-1,tokenLimit:15000,theme:'dark',pastNoteEnabled:false});
        st.changeMainAPI('openai');
        Object.assign(c.chatCompletionSettings,{openai_max_context:32000,openai_max_tokens:2000});
        engine.host.count=async text=>text===en?8932:text.includes(en)?8992:Math.ceil(text.length/4);
        engine.host.macroPresence=async()=>({status:'present'});
        await st.redisplayChat({startIndex:0,fade:false});
        await c.saveChat();
        engine.setOperation({state:'saved',type:'volume',title:volume.title,lastCheck:Date.parse(date)});
        globalThis.compactQa={engine,ui,echo,chapters,archive};
    },{date:snapshotDate,extensionName});

    const panel=page.locator('#pensieve-panel'),content=panel.locator('.pv-content'),hero=panel.locator('.pv-hero');
    const report=panel.locator('.pv-memory-report'),current=panel.locator('[data-memory-section="current"]');
    const usage=panel.locator('.pv-memory-overview'),meter=usage.locator('.pv-memory-meter');
    const card=current.locator('[data-entry-id="volume-0"]'),actions=card.locator('.pv-entry-actions');
    const help=panel.getByRole('button',{name:'Подробнее',exact:true});
    const ready=tab=>page.waitForFunction(tab=>{
        const view=document.querySelector('#pensieve-panel .pv-content')?.dataset;
        return view?.ready==='true'&&(!tab||view.view===tab);
    },tab);
    const setLimit=limit=>page.evaluate(async limit=>{const {engine,ui}=compactQa;engine.settings().tokenLimit=limit;await ui.refresh(true);},limit);
    const compression=card.locator('.pv-compression > summary');
    const scroll=()=>content.evaluate(node=>node.scrollTop);
    const scrollTo=y=>content.evaluate((node,y)=>{node.scrollTop=y;},y);
    const snapshot=async()=>({
        amount:(await usage.locator('.pv-memory-amount').textContent()).replace(/\s/gu,' '),
        usage:(await usage.locator('.pv-memory-usage-footer').textContent()).replace(/\s/gu,' '),
        compression:(await compression.textContent()).replace(/\s/gu,' '),
        preview:await report.locator('.pv-memory-preview-text').textContent(),
        block:await page.evaluate(async()=>{
            const {engine}=compactQa,memory=await engine.memory();
            return {tokens:memory.tokens,text:memory.text,preview:memory.previewText,ids:memory.entries.map(entry=>entry.id)};
        }),
        height:await hero.evaluate(node=>node.getBoundingClientRect().height),
    });
    await openWorkspace(page,'memory');
    await compression.filter({hasText:'→'}).waitFor();
    const cleanState=await page.evaluate(()=>JSON.stringify(compactQa.engine.archive()));
    const actual=await snapshot();
    if(mode==='baseline'){
        await fs.writeFile(baselinePath,JSON.stringify(actual,null,2));
        console.log(`Baseline 1.17.0 captured at ${actual.height}px`);
    }else{
        const {height:previousHeight,...previous}=JSON.parse(await fs.readFile(baselinePath,'utf8'));
        const {height,...values}=actual;
        assert.deepEqual(values,previous);
        assert.ok(height<previousHeight*.57,`header ${previousHeight}px → ${height}px`);
        assert.match(actual.amount,/≈ 8 992 \/ 15 000 токенов/);
        assert.match(actual.usage,/59,9% лимита.*Осталось: 6 008/);
        assert.match(actual.compression,/10 982 → 8 932/);
        assert.equal(await meter.getAttribute('aria-valuenow'),'59.946666666666665');
        assert.ok(await meter.isVisible());
        assert.equal(await help.getAttribute('aria-expanded'),'false');
        assert.equal(await report.evaluate(node=>node.open),false);
        assert.equal(await current.locator('h3').textContent(),'Активная память');
        assert.equal(await actions.getByRole('button').count(),3);
        const geometry=await panel.evaluate(node=>{
            const rect=selector=>node.querySelector(selector).getBoundingClientRect();
            return [rect('.pv-memory-card').bottom,rect('.pv-content').bottom,rect('.pv-footer').top];
        });
        assert.ok(geometry[0]<=geometry[1]&&geometry[1]<=geometry[2],JSON.stringify(geometry));
        await fs.mkdir('work/screenshots',{recursive:true});
        await page.screenshot({path:'work/screenshots/memory-compact-v1171.png'});
        await help.tap();
        assert.equal(await help.getAttribute('aria-expanded'),'true');
        assert.match(await panel.locator('#pv-memory-help').innerText(),/Вложенные части и главы/);
        assert.match(await panel.locator('#pv-memory-help').innerText(),/имеет приоритет/);
        assert.equal(await scroll(),0);
        await help.tap();
        await report.locator('summary').first().scrollIntoViewIfNeeded();
        const beforeReport=await scroll();
        await report.locator('summary').first().tap();
        assert.equal(await report.evaluate(node=>node.open),true);
        assert.equal(await scroll(),beforeReport);
        await report.locator('summary').first().tap();
        await scrollTo(200);
        const scrolled=await scroll();
        assert.ok(scrolled>0);
        const select=panel.getByRole('button',{name:'Выбрать записи',exact:true});
        await select.tap();
        assert.equal(await select.getAttribute('aria-pressed'),'true');
        assert.equal(await scroll(),scrolled);
        await select.tap();
        assert.equal(await scroll(),scrolled);
        await scrollTo(0);
        await card.getByRole('button',{name:'Открыть',exact:true}).tap();
        await page.locator('.pv-editor[open]').last().getByRole('button',{name:'Закрыть окно'}).tap();
        await card.getByRole('button',{name:'Изменить',exact:true}).tap();
        await page.locator('.pv-editor[open]').last().getByRole('button',{name:'Закрыть окно'}).tap();
        await card.locator('.pv-entry-more > summary').tap();
        await card.getByRole('button',{name:'Перегенерировать',exact:true}).waitFor();
        await card.locator('.pv-memory-children > summary').tap();
        const part=card.locator('[data-entry-id="part-0"]');
        await part.waitFor();
        await select.tap();
        await part.locator('h4').tap();
        assert.equal(await part.locator('.pv-memory-bookmark').getAttribute('aria-checked'),'true');
        assert.equal(await card.locator(':scope > .pv-record-top .pv-memory-bookmark').getAttribute('aria-checked'),'false');
        await part.locator('h4').tap();
        await select.tap();
        await card.locator(':scope > .pv-entry-more > summary').tap();
        await panel.locator('[data-action="minimize"]').tap();
        await panel.waitFor({state:'hidden'});
        await page.getByRole('button',{name:'Восстановить Омут памяти',exact:true}).tap();
        await ready();
        await panel.locator('[data-action="close"]').tap();
        await panel.waitFor({state:'hidden'});
        await openWorkspace(page,'memory');
        assert.equal(await page.evaluate(()=>JSON.stringify(compactQa.engine.archive())),cleanState);

        await setLimit(8000);
        assert.match(await usage.innerText(),/Превышение: 992/);
        assert.ok(await usage.locator('.pv-warning').isVisible());
        assert.equal(await meter.getAttribute('aria-valuenow'),'100');
        assert.equal(await meter.locator('span').evaluate(node=>node.style.width),'100%');
        assert.ok(await current.getByText('В передаваемом блоке нет активных записей.').isVisible());
        await setLimit(null);
        assert.equal(await meter.count(),0);
        assert.equal(await usage.locator('.pv-memory-usage-footer').count(),0);
        await setLimit(15000);
        await page.evaluate(async()=>{
            const {engine,ui,archive,chapters}=compactQa;
            chapters[4].active=true;archive.revision++;
            await ui.refresh(true);
        });
        assert.equal(await current.locator(':scope > .pv-memory-node > .pv-memory-card').count(),2);
        assert.equal(await report.count(),1);
        assert.ok(await report.evaluate(node=>node.previousElementSibling?.dataset.memorySection==='current'&&node.nextElementSibling?.dataset.memorySection==='archive'));
        await report.locator('summary').first().tap();
        await panel.locator('[data-tab="archive"]').tap();
        await panel.locator('[data-tab="memory"]').tap();await ready();
        assert.equal(await report.evaluate(node=>node.open),false);
        assert.equal(await help.getAttribute('aria-expanded'),'false');
        assert.equal(await scroll(),0);

        for(const [theme,file]of [['dark','header_night.jpg'],['ice','header_ice.jpg'],['light','header_light.jpg']]){
            await page.evaluate(theme=>{compactQa.engine.settings().theme=theme;compactQa.ui.applyTheme();},theme);
            for(const tab of ['home','memory','archive','prompts','settings']){
                await panel.locator(`[data-tab="${tab}"]`).tap();await ready(tab);
                assert.match(await hero.evaluate(node=>getComputedStyle(node,'::before').backgroundImage),new RegExp(file));
                assert.equal(await hero.locator('h2').textContent(),'Омут памяти');
                assert.ok(await hero.evaluate(node=>{
                    const title=node.querySelector('h2'),text=document.createRange();
                    text.selectNodeContents(title);
                    const rect=text.getBoundingClientRect(),bounds=node.getBoundingClientRect(),controls=node.querySelector('.pv-header-controls').getBoundingClientRect();
                    return rect.right<=controls.left&&rect.top>=bounds.top&&rect.bottom<=bounds.bottom;
                }));
            }
        }
        await page.setViewportSize({width:707,height:844});
        assert.ok(await hero.evaluate(node=>{const box=node.getBoundingClientRect();return box.width>=685&&box.height>=163&&box.height<=165;}));
        await page.setViewportSize({width:320,height:620});
        await page.evaluate(()=>document.documentElement.style.fontSize='23px');
        await panel.locator('[data-tab="memory"]').tap();await ready();
        assert.ok(await panel.evaluate(node=>[node,node.querySelector('.pv-content'),node.querySelector('.pv-tabs')].every(el=>el.scrollWidth<=el.clientWidth+1)));
        assert.ok(await hero.evaluate(node=>node.querySelector('h2').scrollHeight<=node.querySelector('h2').clientHeight+1));
        await scrollTo(9000);
        assert.ok(await content.evaluate(node=>node.getBoundingClientRect().bottom<=node.nextElementSibling.getBoundingClientRect().top));
        await page.evaluate(async()=>{
            const {engine,ui,archive}=compactQa;archive.entries=[];archive.revision++;
            await ui.refresh(true);
        });
        assert.ok(await current.getByText('В передаваемом блоке нет активных записей.').isVisible());
        assert.equal(await select.isVisible(),false);
        assert.deepEqual(errors,[]);
        console.log(`PASS WebKit: header ${previousHeight}px → ${height}px, same Memory Echo and counts, visible first card, scrolling, three themes and five tabs`);
    }
}finally{
    await browser.close();
}
