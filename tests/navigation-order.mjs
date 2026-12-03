/** Tab order, icons, and navigation in both Pensieve surfaces in disposable SillyTavern. */
import assert from 'node:assert/strict';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const {chromium,devices}=await import(pathToFileURL(path.resolve(process.argv[2])).href);
const url=process.argv[3]??'http://127.0.0.1:18291';
const tabs=[
    ['home','home','Главная','home'],
    ['memory','memory','Память','brain'],
    ['archive','archive','Архив','archive'],
    ['prompts','prompts','Промпты','prompts'],
    ['settings','options','Настройки','settings'],
];
const browser=await chromium.launch({channel:'msedge',headless:true});
try {
    const context=await browser.newContext(devices['iPhone 13']);
    const page=await context.newPage();
    page.setDefaultTimeout(15000);
    const panel=page.locator('#pensieve-panel');
    const drawer=page.locator('#pensieve-settings');
    const drawerButton=key=>drawer.locator('#pensieve-settings-'+key);
    const panelTab=key=>panel.locator('nav [data-tab="'+key+'"]');
    const drawerToggle=drawer.locator('#pensieve-settings-toggle');
    const hostDrawer=page.locator('#extensions-settings-button .drawer-content');

    async function ready() {
        await drawerToggle.waitFor({state:'attached'});
        await page.waitForFunction(async()=> (await import('/script.js')).settingsReady);
        await page.evaluate(()=>{
            for(const popup of document.querySelectorAll('dialog.popup[open]:has(.external_import_button)')) popup.close();
        });
    }
    async function openDrawer() {
        if(await panel.isVisible()) await panel.locator('[data-action="close"]').tap();
        await panel.waitFor({state:'hidden'});
        if(!await hostDrawer.evaluate(node=>node.classList.contains('openDrawer'))) {
            await page.locator('#extensions-settings-button .drawer-toggle').evaluate(button=>button.click());
        }
        await hostDrawer.waitFor({state:'visible'});
        await drawerToggle.scrollIntoViewIfNeeded();
        if(await drawerToggle.getAttribute('aria-expanded')!=='true') await drawerToggle.tap();
        await drawerButton('home').waitFor({state:'visible'});
    }
    async function expectOrder(surfaces,label) {
        const rendered=await surfaces.evaluateAll(nodes=>nodes.map(node=>[
            node.textContent.trim(),node.querySelector('use')?.getAttribute('href')?.split('#').at(-1),
        ]));
        assert.deepEqual(rendered,tabs.map(([, ,text,icon])=>[text,'ico-'+icon]),label);
    }
    async function expectView(key) {
        await page.waitForFunction(tab=>document.querySelector('#pensieve-panel .pv-content')?.dataset.view===tab, key);
        assert.equal(await panelTab(key).getAttribute('aria-current'),'page');
    }

    await page.goto(url);
    for(const phase of ['first load','after reload']) {
        if(phase==='after reload') await page.reload();
        await ready();
        await openDrawer();
        await expectOrder(drawer.locator('.pv-settings-action'),'Extensions drawer order on '+phase);
        await drawerButton('options').tap();
        await expectView('settings');

        for(const theme of ['dark','ice','light']) {
            await panel.locator('[data-theme-choice="'+theme+'"]').tap();
            await page.waitForFunction(value=>document.querySelector('#pensieve-panel')?.dataset.theme===value, theme);
            await expectOrder(panel.locator('nav [data-tab]'),theme+' panel '+phase);
            await openDrawer();
            assert.equal(await drawer.getAttribute('data-theme'),theme);
            await expectOrder(drawer.locator('.pv-settings-action'),theme+' extensions drawer '+phase);
            await drawerButton('options').tap();
            await expectView('settings');
            console.log('PASS '+theme+': order and icons in both surfaces '+phase);
        }
    }
    for(const [key,drawerKey] of tabs) {
        await drawerButton(drawerKey).evaluate(button=>button.click());
        await expectView(key);
        if(key!=='home') await panelTab('home').tap();
        await panelTab(key).tap();
        await expectView(key);
    }
    console.log('PASS: all five navigation buttons open their views in both surfaces');
} finally {
    await browser.close();
}
