/** Browser regression. node tests/memory-bookmarks.mjs <playwright/index.mjs> [chromium|webkit] */
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

const {devices,...playwright}=await import(pathToFileURL(resolve(process.argv[2])).href);
const engine=process.argv[3]??'chromium';
const browser=await playwright[engine].launch(engine==='chromium'?{channel:'msedge'}:{});
try {
    const page=await browser.newPage(devices['iPhone 13']);
    page.setDefaultTimeout(5000);
    const errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    page.on('console',message=>{if(message.type()==='error')errors.push(message.text());});
    await page.route('http://pensieve.test/**',route=>{
        const pathname=new URL(route.request().url()).pathname;
        if(pathname==='/')return route.fulfill({contentType:'text/html',body:'<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><div id="extensions_settings"></div>'});
        if(pathname==='/scripts/utils.js')return route.fulfill({contentType:'text/javascript',body:'export function toggleDrawer() {}'});
        return route.fulfill({path:fileURLToPath(new URL('..'+pathname,import.meta.url)),...(pathname.endsWith('.js')?{contentType:'text/javascript'}:{})});
    });
    await page.goto('http://pensieve.test/');
    await page.evaluate(async()=>{
        const {UI}=await import('/src/ui.js');
        const {captureRange,sourceRecord}=await import('/src/core.js');
        const {narrativeOrder}=await import('/src/order.js');
        const chat=Array.from({length:72},(_,i)=>({mes:'Событие '+i,name:'Тест',is_user:false,is_system:false,extra:{pensieve:{id:'message-'+i}}}));
        const chapters=Array.from({length:36},(_,i)=>({
            id:'chapter-'+i,type:'summary',title:'Глава №'+(i+1)+' — Воспоминание',text:'Запись '+i,
            order:i,version:1,active:false,history:[],createdAt:'2026-11-15',updatedAt:'2026-11-15',
            sources:captureRange(chat,i*2,i*2+1).map(sourceRecord),
        }));
        const part={...chapters[0],id:'part',type:'arc',title:'Часть №1',sources:[],summaryIds:['chapter-34','chapter-35']};
        const volume={...chapters[0],id:'volume',type:'volume',title:'Том №1',sources:[],chapterIds:['part']};
        const entries=[...chapters,part,volume],archive={entries},settings={theme:'dark',position:0,ui:{}};
        const events=new Map(),hostContext={chatId:'qa',chat,eventTypes:{CHAT_CHANGED:'chat'},eventSource:{on:(name,fn)=>events.set(name,fn)}};
        const memory={entries:[],enabled:false,text:'',tokens:0};
        const session={key:'qa',chat};
        const ui=new UI({
            settings:()=>settings,session:()=>session,key:()=>session.key,assert:()=>{},archive:()=>archive,
            policy:()=>({tokensTimeout:500}),refreshMemory:async()=>memory,orderEntries:list=>narrativeOrder(list,entries,chat),
            estimateMemoryText:async()=>15,
            host:{context:()=>hostContext,count:async()=>15,inject:()=>{},report:error=>{console.error(error.stack??error);}},
        });
        await ui.mount(await (await fetch('/panel.html')).text());
        window.pensieveFixture={ui,settings,change:events.get('chat')};
        ui.open('archive');
    });
    const panel=page.locator('#pensieve-panel');
    const main=panel.locator('.pv-content');
    const card=id=>panel.locator('article[data-entry-id="'+id+'"]');
    const ready=async()=>{
        await panel.locator('.pv-content[data-ready="true"]').waitFor({timeout:5000}).catch(error=>{
            throw new Error([error.message,...errors].join('\n'));
        });
    };
    const scrollToCard=(locator,fraction)=>locator.evaluate((node,fraction)=>{
        const list=node.closest('.pv-content');
        list.scrollTop+=node.getBoundingClientRect().top-list.getBoundingClientRect().top-list.clientHeight*fraction;
    },fraction);
    const position=locator=>locator.evaluate(node=>({
        top:node.getBoundingClientRect().top,
        height:node.getBoundingClientRect().height,
        scroller:node.closest('.pv-content').getBoundingClientRect().height,
    }));
    const near=(actual,expected,message)=>assert.ok(Math.abs(actual-expected)<=1,`${message}: ${expected} → ${actual}`);

    await ready();
    const chapter=card('chapter-17');
    await scrollToCard(chapter,1/3);
    const archiveTop=(await position(chapter)).top;
    await chapter.getByRole('checkbox').tap();
    await ready();
    near((await position(chapter)).top,archiveTop,'archive checkbox should keep the visible card in place');
    await chapter.getByRole('checkbox').tap();
    near((await position(chapter)).top,archiveTop,'removing the last archive selection should keep the card in place');

    assert.deepEqual(await panel.locator('nav button').evaluateAll(buttons=>buttons.map(button=>button.dataset.tab)),['home','memory','archive','prompts','settings']);
    await panel.locator('[data-tab="memory"]').tap();
    await ready();
    assert.equal(await panel.getByRole('checkbox').count(),0);
    await panel.getByRole('button',{name:'Выбрать записи',exact:true}).tap();
    const bookmark=locator=>locator.getByRole('checkbox');
    await scrollToCard(chapter,0.005);
    const second=card('chapter-18');
    const baseline=await position(chapter);
    await chapter.evaluate(node=>window.visibleChapter=node);
    const scrollTop=await main.evaluate(node=>node.scrollTop);
    const expectStable=async()=>{
        assert.equal(await chapter.evaluate(node=>node===window.visibleChapter),true,'selection preserves the mounted card');
        near(await main.evaluate(node=>node.scrollTop),scrollTop,'selection preserves scrollTop');
        const current=await position(chapter);
        near(current.top,baseline.top,'selection preserves the visible card position');
        assert.equal(current.height,baseline.height,'selection preserves card height');
        assert.equal(current.scroller,baseline.scroller,'selection preserves scroller height');
    };

    const control=bookmark(chapter);
    assert.equal(await control.getAttribute('aria-checked'),'false');
    assert.ok((await control.boundingBox()).width>=44);
    assert.equal(await control.locator('svg').count(),1);
    await control.tap();
    assert.equal(await control.getAttribute('aria-checked'),'true');
    await expectStable();
    await chapter.locator('h4').tap();
    assert.equal(await control.getAttribute('aria-checked'),'false');
    await expectStable();
    await control.press('Space');
    assert.equal(await control.evaluate(node=>document.activeElement===node),true);
    await second.locator('h4').tap();
    assert.equal(await bookmark(second).getAttribute('aria-checked'),'true');
    assert.equal(await control.getAttribute('aria-checked'),'true');
    await expectStable();
    await chapter.locator('.pv-entry-more > summary').tap();
    assert.equal(await control.getAttribute('aria-checked'),'true','independent disclosure does not toggle selection');
    await chapter.locator('.pv-entry-more > summary').tap();

    const selected=panel.getByRole('button',{name:'Выбрано: 2',exact:true});
    await selected.tap();
    const dialog=page.getByRole('dialog',{name:'Выбранные записи'});
    await dialog.getByRole('button',{name:'Создать часть',exact:true}).waitFor();
    assert.equal(await dialog.getByRole('button',{name:'Создать часть',exact:true}).isEnabled(),true);
    await dialog.getByRole('button',{name:'Закрыть окно'}).tap();

    for(const theme of ['ice','light','dark']){
        await page.evaluate(theme=>{const {ui,settings}=pensieveFixture;settings.theme=theme;ui.applyTheme();},theme);
        assert.equal(await control.locator('svg').evaluate(node=>getComputedStyle(node).fill),await control.evaluate(node=>getComputedStyle(node).color),`${theme} fills the selected bookmark with its theme accent`);
        const strip=await chapter.evaluate(node=>getComputedStyle(node).borderInlineStartColor);
        assert.equal(strip,await control.evaluate(node=>getComputedStyle(node).color));
    }
    await bookmark(card('volume')).tap();
    assert.equal(await bookmark(card('volume')).getAttribute('aria-checked'),'true');
    await card('volume').locator(':scope > .pv-entry-more > summary').tap();
    await card('volume').getByText('Входящие части:',{exact:false}).tap();
    await bookmark(card('part')).tap();
    assert.equal(await bookmark(card('part')).getAttribute('aria-checked'),'true');
    await panel.getByRole('button',{name:'Выбрано: 4',exact:true}).tap();
    assert.equal(await dialog.getByRole('button',{name:'Создать том',exact:true}).isDisabled(),true);
    await dialog.getByRole('button',{name:'Снять весь выбор',exact:true}).tap();
    assert.equal(await bookmark(card('part')).getAttribute('aria-checked'),'false');

    await bookmark(card('part')).tap();
    await page.evaluate(()=>pensieveFixture.change());
    await ready();
    assert.equal(await panel.getByRole('button',{name:'Выбрать записи',exact:true}).getAttribute('aria-pressed'),'false');
    assert.deepEqual(errors,[]);
    console.log(`PASS ${engine}: stable archive selection, memory navigation, touch and keyboard bookmarks, themes, hierarchy and reset`);
} finally {
    await browser.close();
}
