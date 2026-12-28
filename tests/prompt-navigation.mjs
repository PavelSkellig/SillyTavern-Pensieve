/** UI-only unsaved prompt navigation; disposable ST and synthetic presets. */
import assert from 'node:assert/strict';import {pathToFileURL} from 'node:url';import path from 'node:path';
const pw=await import(pathToFileURL(path.resolve(process.argv[2])).href),engine=process.argv[3]??'chromium',browser=await pw[engine].launch({headless:true,...(engine==='chromium'?{channel:'msedge'}:{})});
try{
 const context=await browser.newContext(pw.devices['iPhone 13']),page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));if(engine==='webkit')await page.route('**/api/settings/get',async route=>{const response=await route.fetch(),data=await response.json(),s=JSON.parse(data.settings);s.extension_settings.disabledExtensions=[...new Set([...(s.extension_settings.disabledExtensions??[]),'tts'])];data.settings=JSON.stringify(s);await route.fulfill({response,json:data});});
 await page.goto(process.argv[4]??'http://127.0.0.1:18276');await page.waitForFunction(()=>window.SillyTavern&&document.querySelector('#pensieve-settings-home'));await page.evaluate(()=>{const c=SillyTavern.getContext();for(const type of ['summary','arc','volume'])c.extensionSettings.pensieve.prompts[type]={selected:'nav-a',presets:[{id:'nav-a',name:'First',text:type+'_BASE {{char}}',history:[]},{id:'nav-b',name:'Second',text:type+'_OTHER',history:[]}]};document.querySelector('#pensieve-settings-home').click();});
 const panel=page.locator('#pensieve-panel'),ready=()=>page.waitForFunction(()=>document.querySelector('#pensieve-panel .pv-content')?.dataset.ready==='true'),go=async tab=>{await panel.locator('[data-tab="'+tab+'"]').evaluate(n=>n.click());await ready();};await ready();const archive=await page.evaluate(()=>JSON.stringify(SillyTavern.getContext().chatMetadata.pensieve??null));
 await go('prompts');
 const fields={summary:'Промпт главы',arc:'Промпт части',volume:'Промпт тома'};
 const level=async type=>{await panel.locator('.pv-prompt-tabs').getByRole('button',{name:fields[type],exact:true}).tap();await ready();return panel.getByLabel(fields[type],{exact:true});};
 for(const type of Object.keys(fields))await (await level(type)).fill(type+'_UNSAVED {{user}}');
 const text=await level('summary');assert.equal(await text.inputValue(),'summary_UNSAVED {{user}}');
 await text.evaluate(n=>window.qaPromptNode=n);
 await page.locator('#pensieve-settings-prompts').evaluate(n=>{n.click();n.click();});
 assert.equal(await text.evaluate(n=>n===window.qaPromptNode),true);
 const select=panel.getByLabel('Пресет промпта',{exact:true}),confirm=page.getByRole('dialog',{name:'Есть несохранённые изменения',exact:true});
 await select.selectOption('nav-b');await confirm.getByRole('button',{name:'Остаться',exact:true}).tap();
 assert.equal(await select.inputValue(),'nav-a');
 assert.equal(await text.inputValue(),'summary_UNSAVED {{user}}');
 await select.selectOption('nav-b');await confirm.getByRole('button',{name:'Отменить изменения',exact:true}).tap();await ready();
 assert.equal(await panel.locator('.pv-preset-active').textContent(),'Активный пресет — First');
 await select.selectOption('nav-a');await ready();
 for(const type of Object.keys(fields))assert.equal(await (await level(type)).inputValue(),type+'_BASE {{char}}');
 await (await level('summary')).fill('SAVED RULE');
 await panel.getByRole('button',{name:'Сохранить и применить',exact:true}).tap();
 await panel.locator('.pv-notice').filter({hasText:'применён.'}).waitFor();
 await panel.getByRole('button',{name:'Предыдущая версия',exact:true}).tap();
 await page.locator('.pv-editor[open]').last().getByRole('button',{name:'Подтвердить',exact:true}).tap();
 assert.equal(await text.inputValue(),'summary_BASE {{char}}');
 assert.equal(await page.evaluate(()=>SillyTavern.getContext().extensionSettings.pensieve.prompts.summary.presets.find(p=>p.id==='nav-a').text),'SAVED RULE');
 assert.equal(await page.evaluate(()=>JSON.stringify(SillyTavern.getContext().chatMetadata.pensieve??null)),archive);
 assert.deepEqual(errors,[]);
 console.log('PASS '+engine+': prompt drafts, same-tab DOM, discard and staged version history');await context.close();
}finally{await browser.close();}
