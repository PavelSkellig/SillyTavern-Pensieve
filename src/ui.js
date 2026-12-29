import {guardAction,setErrorSink} from './diagnostics-view.js';
import {describeError,tagError,trace,errorMeta} from './diagnostics.js';
import {VERSION as UI_VERSION} from './version.js';
import {presetList,createPreset,renamePreset,deletePreset,exportPreset,importPreset,mergePromptGroups,preparePresetApplication,builtinPromptTexts} from './prompt-presets.js';
import {KEY,defaults,clone,bytes,WARN_ARCHIVE_BYTES,exportArchive,chronological,captureRange,findOverlaps,inspectSources,fingerprint,matchesSourceFingerprint,hasDetachedSources,currentTranslation,memoryVersion,selectedMemoryText} from './core.js';
import {memoryViewState,filterArchive,entryDisplayTitle} from './view-state.js';
import {LEVELS,childrenIds,hierarchyIndex,entryNumber,relationLabel} from './hierarchy.js';
import {createBackup,parseBackup,planRestore} from './backup.js';
import {bounded} from './save-recovery.js';
import {GenerationView,operationLabel} from './generation-view.js';
import {validateCompression,compressionValues} from './compression.js';
import {ContextSavings} from './context-savings.js';
import {contentsRanges,contentsTree,messageLabels} from './source-links.js';
import {OMISSION_KINDS} from './coverage.js';
import {PANEL_THEMES,panelTheme} from './themes.js';
import {CONNECTION_MODES} from './generation-connection.js';
import {originalLanguage} from './summary-language.js';

export {UI_VERSION};

const editorDisplay=text=>text.replace(/\r\n?/g,'\n');
const el=(tag,attrs={},text='')=>{const node=document.createElement(tag);for(const [k,v]of Object.entries(attrs))if(k==='class')node.className=v;else if(k==='checked')node.checked=v;else node.setAttribute(k,String(v));if(text)node.textContent=text;return node;};
const button=(text,fn,primary=false)=>{const b=el('button',{type:'button',class:primary?'pv-primary':''},text);b.addEventListener('click',guardAction(fn,{stage:'handler',operation:'ui',severity:'warning'}));return b;};
const iconButton=(text,fn,glyph,primary=false)=>{const b=button('',fn,primary);b.append(el('i',{class:'fa-solid '+glyph,'aria-hidden':'true'}),el('span',{},text));return b;};
const NAV_TABS=[
    {key:'home',label:'Главная',icon:'home'},
    {key:'memory',label:'Память',icon:'brain'},
    {key:'archive',label:'Архив',icon:'archive'},
    {key:'prompts',label:'Промпты',icon:'prompts'},
    {key:'settings',label:'Настройки',icon:'settings',drawerKey:'options'},
];
const LEVEL_ICONS={summary:'book',arc:'layers',volume:'volume'};
const SELECTION_KEYS={summary:'chosen',arc:'chaptersChosen',volume:'volumesChosen'};
const sprite=new URL('../assets/icons_outline_sprite.svg',import.meta.url);
function outlineIcon(name,extraClass=''){
    const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg'),use=document.createElementNS(ns,'use');
    svg.setAttribute('class',`pv-outline ${extraClass}`.trim());
    svg.setAttribute('viewBox','0 0 24 24');
    svg.setAttribute('aria-hidden','true');
    svg.setAttribute('focusable','false');
    use.setAttribute('href',sprite.href+'#ico-'+name);
    svg.append(use);
    return svg;
}
const row=(...nodes)=>{const r=el('div',{class:'pv-row'});r.append(...nodes);return r;};
const field=(title,node)=>{const l=el('label',{},title);l.append(node);return l;};
const download=(name,text,type='application/json')=>{const url=URL.createObjectURL(new Blob([text],{type}));const a=el('a',{href:url,download:name});a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);};
const readFile=accept=>new Promise((resolve,reject)=>{const input=el('input',{type:'file',accept});input.onchange=async()=>{try{resolve(input.files?.[0]?{name:input.files[0].name,text:await input.files[0].text()}:null);}catch(error){reject(error);}};input.oncancel=()=>resolve(null);input.click();});
const fileTrace=(operation,fn)=>trace({code:operation.endsWith('export')?'DATA-008':'DATA-007',stage:operation.endsWith('export')?'export':'import',operation},fn);
async function copy(text){try{await navigator.clipboard.writeText(text);}catch{const t=el('textarea',{},text);document.body.append(t);t.select();const success=document.execCommand('copy');t.remove();if(!success)throw Error('Браузер запретил копирование. Выделите текст и скопируйте вручную.');}}

export class UI {
    constructor(engine) {this.e=engine;this.tab='memory';this.archiveTab='summary';this.archiveFilter='all';this.archiveSearch='';this.arcOrderManual=false;this.volumeOrderManual=false;this.promptTab='summary';this.start=null;this.end=null;this.rangeEdges={start:null,end:null};this.rangeChatKey=null;this.rangeCache=new Map();this.chosen=[];this.chaptersChosen=[];this.volumesChosen=[];this.memorySelecting=false;this.editor=null;this.timer=null;this.renderId=0;this.windowState='closed';this.resumeDirty=false;setErrorSink((error,meta)=>this.issue(error,meta));}
    async mount(html) {
        const template=el('template');template.innerHTML=html;document.body.append(template.content);
        this.panel=document.querySelector('#pensieve-panel');this.content=this.panel.querySelector('.pv-content');
        this.memorySelectionTools=el('div',{class:'pv-memory-selection-tools',hidden:true});
        this.memorySelectionToggle=button('Выбрать записи',()=>{
            this.memorySelecting=!this.memorySelecting;
            this.updateMemorySelection();
        });
        this.memorySelectionCount=button('',()=>this.showMemorySelection());
        this.memorySelectionCount.setAttribute('aria-live','polite');
        this.memorySelectionTools.append(this.memorySelectionToggle,this.memorySelectionCount);
        this.panel.querySelector('.pv-footer').prepend(this.memorySelectionTools);
        const head=this.panel.querySelector('.pv-header');
        head.classList.add('pv-hero');
        const overlay=head.querySelector('.pv-hero-overlay')??el('div',{class:'pv-hero-overlay'});
        const controls=head.querySelector('.pv-header-controls')??el('div',{class:'pv-header-controls'});
        const mark=head.querySelector('.pv-brand-mark')??el('div',{class:'pv-brand-mark','aria-hidden':'true'});
        const title=head.querySelector('#pensieve-title');
        const brand=head.querySelector('.pv-brand')??el('div',{class:'pv-brand'});
        // Keep only the title from cached templates with an old caption or inline icon.
        title.querySelector('i')?.remove();
        brand.replaceChildren(title);
        mark.replaceChildren(outlineIcon('book'));
        const nav=this.panel.querySelector('.pv-tabs');
        nav.replaceChildren(...NAV_TABS.map(({key,label,icon})=>{
            const control=el('button',{type:'button','data-tab':key,'aria-label':label});
            control.append(outlineIcon(icon,'pv-tab-icon'),el('span',{class:'pv-tab-full'},label));
            control.onclick=()=>this.go(key);
            return control;
        }));
        // Also upgrade a cached older panel template without requiring a hard reload.
        let minimize=this.panel.querySelector('[data-action="minimize"]');
        if(!minimize)minimize=el('button',{type:'button',class:'pv-icon','data-action':'minimize','aria-label':'Свернуть окно'});
        minimize.onclick=()=>this.minimize();
        minimize.replaceChildren(outlineIcon('minimize'));
        const close=this.panel.querySelector('[data-action="close"]');
        close.onclick=()=>this.close();close.replaceChildren(outlineIcon('close'));
        controls.replaceChildren(minimize,close);
        overlay.replaceChildren(mark,brand);
        head.replaceChildren(overlay,controls);
        this.restoreDock=el('div',{id:'pensieve-restore-dock',hidden:'true'});
        const restore=iconButton('Омут памяти',()=>this.restore(),'fa-book-open');restore.setAttribute('aria-label','Восстановить Омут памяти');this.restoreDock.append(restore);
        this.restoreButton=restore;this.operationBanner=el('div',{class:'pv-operation-banner',role:'status',hidden:'true'});this.panel.querySelector('.pv-notice').before(this.operationBanner);
        this.operationSnapshot={...this.e.operation};this.operationUnsubscribe=this.e.subscribeOperation?.(snapshot=>{this.operationSnapshot=snapshot;this.syncOperationDock();if(snapshot.state==='saved'&&!this.e.busy&&this.panel.open&&this.tab==='home'&&this.isCurrentSession()&&snapshot.scope===this.e.recovery.key(this.renderSession.key))this.schedule(true);});
        const composer=document.getElementById('send_form');
        if(composer)composer.before(this.restoreDock);else this.panel.before(this.restoreDock);
        if(composer&&typeof ResizeObserver==='function'){
            const updateComposer=()=>this.panel.style.setProperty('--pv-composer-height',Math.ceil(composer.getBoundingClientRect().height)+'px');
            this.composerObserver=new ResizeObserver(updateComposer);this.composerObserver.observe(composer);updateComposer();
        }
        // Keep ST's document-wide drawer handlers out of this window's click path.
        this.watchKeyboard();
        this.panel.addEventListener('click',event=>event.stopPropagation());
        this.panel.addEventListener('keydown',event=>{if(event.key==='Escape'){event.preventDefault();this.close();}});
        this.panel.addEventListener('close',()=>{
            // close is queued by the browser; a rapid restore may already have reopened it.
            if(this.panel.open)return;
            if(this.windowState!=='minimized'){this.windowState='closed';this.restoreDock.hidden=true;}
            const target=this.returnFocus;
            if(target?.isConnected&&target.getClientRects().length)target.focus({preventScroll:true});
            else document.querySelector('#send_textarea')?.focus({preventScroll:true});
        });
        await this.mountSettingsDrawer();
        // ST creates the wand menu after loading third-party extensions.
        const mountMenu=()=>{const menu=document.querySelector('#extensionsMenu');if(!menu||document.getElementById('pensieve-menu-open'))return;const b=button('',event=>{this.returnFocus=event.currentTarget;this.open();});b.id='pensieve-menu-open';b.classList.add('list-group-item');const label=el('span',{class:'pv-lower-label'});label.append(el('span',{},'Омут памяти'),el('small',{class:'pv-lower-caption'},'Архив воспоминаний'));b.append(el('i',{class:'fa-solid fa-book-open','aria-hidden':'true'}),label);menu.append(b);};mountMenu();
        document.addEventListener('click',event=>{
            const action=event.target.closest('[data-pensieve-edge]');if(!action)return;
            const id=Number(action.closest('.mes')?.getAttribute('mesid'));if(!Number.isInteger(id))return;
            const edge=action.dataset.pensieveEdge;
            this.rangeWarning=null;
            this.resolveRange();
            const cleared=this.rangeChatKey===this.e.key()&&this[edge]===id;
            this.setRangeEdge(edge,cleared?null:id);this.decorateMessages();
            this.e.host.notify('success',cleared?'Отметка снята.':`${edge==='start'?'Начало':'Конец'} главы: сообщение №${id+1}.`);
            if(this.start!==null&&this.end!==null&&this.end<this.start)this.e.host.notify('warning','Конец главы выбран раньше начала. Измените одну из границ.');
            else if(this.start!==null&&this.end!==null){
                const session=this.e.session(),range=captureRange(session.chat,this.start,this.end);
                if(findOverlaps(this.e.archive(session).entries,range).length)this.e.host.notify('warning','Диапазон пересекается с сохранённой главой. При создании можно выбрать отдельную версию или доступную замену.');
            }
            if(this.panel.open&&this.tab==='home')this.render();
        });
        const c=this.e.host.context();
        for(const name of ['CONNECTION_PROFILE_CREATED','CONNECTION_PROFILE_UPDATED','CONNECTION_PROFILE_DELETED']){
            if(c.eventTypes[name])c.eventSource.on(c.eventTypes[name],()=>this.refreshGenerationProfiles?.());
        }
        if(c.eventTypes.APP_READY)c.eventSource.on(c.eventTypes.APP_READY,guardAction(mountMenu,{code:'UI-001',stage:'ui',operation:'ui',severity:'warning'}));
        for(const name of ['MAIN_API_CHANGED','CHATCOMPLETION_SOURCE_CHANGED','CHATCOMPLETION_MODEL_CHANGED','OAI_PRESET_CHANGED_AFTER','PRESET_CHANGED','SETTINGS_UPDATED','ONLINE_STATUS_CHANGED']){
            if(c.eventTypes[name])c.eventSource.on(c.eventTypes[name],()=>{if(this.panel.open&&this.tab==='home')this.schedule();});
        }
        c.eventSource.on(c.eventTypes.CHAT_CHANGED,guardAction(()=>{
            try{if(this.e.busy)this.e.cancel('chat-changed');}catch(error){this.issue(error,{code:'INT-004',stage:'unlock'});}finally{this.generationView?.clear();}
            try{this.e.host.inject('');}catch(error){this.issue(error,{code:'UI-001',stage:'ui',severity:'warning'});}
            this.loadRange();this.chosen=[];this.chaptersChosen=[];this.volumesChosen=[];this.memorySelecting=false;this.arcOrderManual=false;this.volumeOrderManual=false;this.archiveSearch='';
            this.updateMemorySelection();
            this.resumeDirty=true;
            this.panel.querySelector('.pv-chat-name').textContent=this.e.host.context().chatId?`Чат: ${this.e.host.context().chatId}`:'Общие настройки · чат не открыт';
            if(this.editor){this.editor.close();this.editor.remove();this.editor=null;}
            for(const dialog of document.querySelectorAll('.pv-editor[data-chat-scoped]')){dialog.close();dialog.remove();}
            // Prompts are global: a chat event must never replace their unsaved DOM.
            if(this.tab!=='prompts'&&this.panel.open){this.rememberView();this.content.dataset.ready='false';this.content.replaceChildren(el('p',{class:'pv-muted'},'Загрузка архива…'));}
            this.schedule(this.tab!=='prompts');
        },{code:'UI-001',stage:'ui',operation:'ui',severity:'warning'}));
        for(const name of ['MESSAGE_EDITED','MESSAGE_UPDATED','MESSAGE_SWIPED','MESSAGE_DELETED','MESSAGE_SENT','MESSAGE_RECEIVED','MORE_MESSAGES_LOADED','USER_MESSAGE_RENDERED','CHARACTER_MESSAGE_RENDERED'])if(c.eventTypes[name])c.eventSource.on(c.eventTypes[name],()=>this.schedule());
        const chat=document.querySelector('#chat');if(chat)new MutationObserver(records=>{if(records.some(r=>[...r.addedNodes].some(n=>n.nodeType===1&&(n.matches?.('.mes')||n.querySelector?.('.mes')))))this.schedule();}).observe(chat,{childList:true,subtree:true});
        this.loadRange();this.syncOperationDock();await this.refresh().catch(error=>this.issue(error,{code:'UI-001',stage:'ui',severity:'warning'}));
    }
    rangeStorageKey() {return `pensieve_range_v1:${this.rangeChatKey}`;}
    loadRange() {
        this.start=null;this.end=null;this.rangeEdges={start:null,end:null};this.rangeChatKey=null;this.rangeWarning=null;
        try{this.e.session();this.rangeChatKey=this.e.key();}catch{return;}
        let saved=this.rangeCache.get(this.rangeChatKey);
        if(!saved)try{saved=JSON.parse(sessionStorage.getItem(this.rangeStorageKey())??'null');}catch{}
        if(saved&&typeof saved==='object')this.rangeEdges={start:saved.start??null,end:saved.end??null};
        this.resolveRange();
    }
    watchKeyboard(){
        const viewport=window.visualViewport;if(!viewport)return;
        const update=()=>{
            const dialog=document.activeElement?.closest?.('dialog.pensieve');
            const focused=document.activeElement?.matches?.('textarea,input:not([type=checkbox]):not([type=radio]),[contenteditable=true]');
            const keyboard=focused&&viewport.scale===1&&Math.max(window.innerHeight,document.documentElement.clientHeight)-viewport.height>100;
            if(this.keyboardDialog&&(!keyboard||this.keyboardDialog!==dialog)){
                this.keyboardDialog.classList.remove('pv-keyboard-open');this.keyboardDialog=null;
            }
            if(!dialog||!keyboard)return;
            this.keyboardDialog=dialog;dialog.classList.add('pv-keyboard-open');
            dialog.style.setProperty('--pv-visible-height',Math.round(viewport.height)+'px');
            dialog.style.setProperty('--pv-visible-top',Math.round(viewport.offsetTop)+'px');
        };
        viewport.addEventListener('resize',update);
        viewport.addEventListener('scroll',update);
        document.addEventListener('focusin',update);
        document.addEventListener('focusout',()=>requestAnimationFrame(update));
    }
    persistRange() {
        if(!this.rangeChatKey)return;
        this.rangeCache.set(this.rangeChatKey,this.rangeEdges);
        const record=edge=>edge?{id:edge.id,index:edge.index,hash:edge.hash}:null;
        try{sessionStorage.setItem(this.rangeStorageKey(),JSON.stringify({start:record(this.rangeEdges.start),end:record(this.rangeEdges.end)}));}catch{}
    }
    setRangeEdge(edge,index) {
        if(!['start','end'].includes(edge))return;
        if(this.rangeChatKey!==this.e.key())this.loadRange();
        const m=Number.isInteger(index)?this.e.host.context().chat[index]:null;
        this.rangeEdges[edge]=m?{id:m.extra?.[KEY]?.id??null,index,hash:fingerprint(m),ref:m}:null;
        this[edge]=m?index:null;this.persistRange();
    }
    resolveRange() {
        if(!this.rangeChatKey)return;
        const chat=this.e.host.context().chat;
        for(const edge of ['start','end']) {
            const saved=this.rangeEdges[edge];if(!saved){this[edge]=null;continue;}
            let found=[];
            if(saved.id)found=chat.map((m,i)=>m.extra?.[KEY]?.id===saved.id?i:-1).filter(i=>i>=0);
            else if(saved.ref)found=chat.includes(saved.ref)?[chat.indexOf(saved.ref)]:[];
            else found=chat.map((m,i)=>matchesSourceFingerprint(m,saved.hash)?i:-1).filter(i=>i>=0);
            const index=found.length===1?found[0]:null;
            if(index===null){this.rangeEdges[edge]=null;this[edge]=null;this.rangeWarning='Выбранная граница удалена или неоднозначна. Укажите её заново.';}
            else{saved.index=index;saved.ref=chat[index];saved.hash=fingerprint(chat[index]);this[edge]=index;}
        }
        this.persistRange();
    }
    clearRange() {this.rangeEdges={start:null,end:null};this.start=null;this.end=null;this.rangeWarning=null;this.persistRange();}
    async createEpisodeFromChat() {
        if(this.episodeTask||this.e.busy)return;this.episodeTask=true;
        let progress;
        try{return await this.act(async()=>{
            const session=this.e.session();if(this.rangeChatKey!==session.key)throw Error('Выберите диапазон в текущем чате.');this.resolveRange();
            if(!Number.isInteger(this.start)||!Number.isInteger(this.end)||this.start>this.end){this.e.host.notify('warning','Отметьте начало и конец главы в правильном порядке.');return;}
            const archive=this.e.archive(session),range=captureRange(session.chat,this.start,this.end),overlaps=findOverlaps(archive.entries,range);
            const slots=this.e.chapterSlotsForRange(archive,range,session.chat);
            const options=overlaps.length||slots.some(slot=>slot.ambiguous)?await this.chooseChapterRange(range,archive,overlaps,slots):{};
            if(!options)return;this.e.assert(session);
            const end=this.end,node=[...document.querySelectorAll('#chat .mes[mesid]')].find(n=>Number(n.getAttribute('mesid'))===end);
            progress=el('div',{class:'pv-chat-progress',role:'status'},'Создаётся глава…');(node?.querySelector('.mes_block')??node)?.append(progress);this.decorateMessages();
            return this.generating(()=>this.generateCapturedRange(session,range,options),{inline:!options.replaceId,episode:!options.replaceId,waitForPreview:true,type:'summary'});
        });}finally{progress?.remove();this.episodeTask=false;this.decorateMessages();}
    }
    chooseChapterRange(range,archive,overlaps,slots){
        return new Promise(resolve=>{
            const {dialog,body}=this.makeDialog(overlaps.length?'Диапазон пересекается с главой':'Прежнее место главы',true);
            let choice=null;
            const decide=value=>{choice=value;dialog.close();};
            if(overlaps.length)body.append(el('p',{},'Выбранные сообщения уже входят в главы: '+overlaps.map(entry=>entryDisplayTitle(entry,archive.entries)).join(', ')+'.'));
            if(slots.length)body.append(el('p',{},'Для выбранного диапазона найден прежний номер. Его можно использовать для воссоздания главы.'));
            if(slots.some(slot=>slot.ambiguous))body.append(el('p',{class:'pv-warning'},'По соседним главам не удалось однозначно подтвердить хронологический номер. Проверьте его перед сохранением.'));
            const actions=row();
            for(const {number} of slots)actions.append(button(`Воссоздать главу №${number}`,()=>decide({allowOverlap:!!overlaps.length,restoreNumber:number}),true));
            if(!slots.some(slot=>!slot.ambiguous))actions.append(button(overlaps.length?'Создать отдельную версию':'Создать с новым номером',()=>decide({allowOverlap:!!overlaps.length,newChapterNumber:true}),!slots.length));
            for(const entry of overlaps){
                if(hasDetachedSources(entry)||entry.sources.length!==range.length||!entry.sources.every((source,i)=>source.id===range[i].id&&matchesSourceFingerprint(range[i].ref,source.hash)))continue;
                actions.append(button('Заменить '+entryDisplayTitle(entry,archive.entries),()=>decide({allowOverlap:true,replaceId:entry.id,replaceVersion:entry.version})));
            }
            actions.append(button('Снять отметки',()=>{this.clearRange();this.decorateMessages();decide(null);}),button('Отмена',()=>decide(null)));
            body.append(actions);dialog.onclose=()=>{dialog.remove();resolve(choice);};dialog.showModal();
        });
    }
    async episodeSaved(draft) {
        try{if(draft.type==='summary'&&this.rangeChatKey===draft.session.key&&this.rangeEdges.start?.ref===draft.range[0]?.ref&&this.rangeEdges.end?.ref===draft.range.at(-1)?.ref)this.clearRange();this.decorateMessages();}catch(error){this.issue(error,{code:'UI-001',stage:'ui',severity:'warning'});}
        try{this.e.host.notify('success',({summary:'Глава сохранена',arc:'Часть сохранена',volume:'Том сохранён'})[draft.type]+' в памяти текущего чата.');}catch(error){this.issue(error,{code:'UI-001',stage:'ui',severity:'warning'});}
    }
    async mountSettingsDrawer() {
        const {toggleDrawer}=await import('/scripts/utils.js');
        if(document.getElementById('pensieve-settings'))return;
        const container=document.getElementById('extensions_settings2')??document.getElementById('extensions_settings');
        if(!container)throw Error('Не удалось найти панель настроек расширений SillyTavern.');
        // A dedicated outer wrapper keeps this drawer a full-width sibling of other extensions.
        const root=el('div',{id:'pensieve-settings',class:'pensieve-settings'});
        const drawer=el('div',{class:'inline-drawer'});
        const header=el('button',{
            id:'pensieve-settings-toggle',class:'inline-drawer-toggle inline-drawer-header pv-settings-header',
            type:'button','aria-expanded':'false','aria-controls':'pensieve-settings-content',
        });
        const title=el('b',{class:'pv-settings-title'});
        title.append(outlineIcon('book'),el('span',{},'Омут памяти'));
        const icon=el('div',{class:'inline-drawer-icon fa-solid fa-circle-chevron-down down','aria-hidden':'true'});
        header.append(title,icon);
        const content=el('div',{id:'pensieve-settings-content',class:'inline-drawer-content pv-settings-content'});
        const actions=el('div',{class:'pv-settings-actions'});
        for(const {key,label,icon,drawerKey=key} of NAV_TABS) {
            const control=button('',event=>{
                event.stopPropagation();this.returnFocus=event.currentTarget;this.open(key);
                const settingsDrawer=document.querySelector('#extensions-settings-button .drawer-content');
                if(settingsDrawer?.classList.contains('openDrawer'))document.querySelector('#extensions-settings-button .drawer-toggle')?.click();
            });control.id='pensieve-settings-'+drawerKey;control.className='pv-settings-action';
            control.append(outlineIcon(icon),el('span',{},label));
            actions.append(control);
        }
        content.append(actions);drawer.append(header,content);root.append(drawer);container.append(root);
        let restoring=true;
        drawer.addEventListener('inline-drawer-toggle',()=>{
            const expanded=icon.classList.contains('up');
            header.setAttribute('aria-expanded',String(expanded));content.hidden=!expanded;
            if(restoring)return;
            const settings=this.e.settings();settings.ui??={};
            if(settings.ui.drawerExpanded!==expanded){
                settings.ui.drawerExpanded=expanded;this.e.host.context().saveSettingsDebounced();
            }
        });
        // One semantic click (mouse, touch or keyboard) uses ST's native drawer API.
        // Stop the document delegate so the same click cannot toggle this drawer twice.
        header.addEventListener('click',event=>{
            event.preventDefault();event.stopPropagation();
            toggleDrawer(drawer,header.getAttribute('aria-expanded')!=='true');
        });
        toggleDrawer(drawer,this.e.settings().ui?.drawerExpanded===true);restoring=false;
    }
    schedule(render=false) {const tab=this.tab,update=render||(this.panel?.open&&['archive','memory'].includes(tab));clearTimeout(this.timer);this.timer=setTimeout(()=>this.refresh(update&&this.tab===tab).catch(error=>this.issue(error,{code:'UI-001',stage:'ui',severity:'warning'})),100);}
    issue(error,meta={}) {const record=this.e.host.report?.(error,{code:['TypeError','ReferenceError','RangeError','SyntaxError'].includes(error?.name)?'INT-001':'INT-002',stage:'handler',operation:'ui',severity:'error',...meta});const text=record?describeError(record).brief:error?.message??'Не удалось определить причину сбоя.';if(record&&meta.notify!==false&&!this.diagnosticsView?.visible)this.diagnosticsView?.show(record);return text;}
    collapseErrorViews(entry){
        if(entry.severity!=='error'&&entry.status!=='blocked'&&this.generationView?.job?.status!=='error')return null;
        this.diagnosticOperationDismissed=true;this.lastMinimizedOperation=false;this.showNotice('');
        const job=this.generationView?.job;
        if(job){job.noticeCovered=true;this.generationView.minimize(job);const reopen=()=>this.generationView.restore(job);reopen.target=job;return reopen;}
        return this.backupDialog?.isConnected?this.backupDialog.pensieveMinimizeForError?.():null;
    }
    showNotice(text) {const n=this.panel?.querySelector('.pv-notice');if(!n)return;n.hidden=!text;n.textContent=text;}
    async act(fn,meta={}) {
        try {const result=await trace(meta,fn);await this.refresh(true);return result;}
        catch(error){this.issue(error);await this.refresh(false).catch(()=>{});return null;}
    }
    open(tab=this.tab) {
        const reopening=this.windowState==='closed';
        const force=reopening||this.windowState==='minimized'&&tab!=='prompts';
        this.windowState='open';this.lastMinimizedOperation=false;this.restoreDock.hidden=true;
        if(!this.panel.open)this.panel.show();
        // ST replaces chat metadata before emitting CHAT_CHANGED. Check the live
        // session synchronously, including during a pending chat network request.
        this.go(tab,force,{resetMemory:tab==='memory'&&(reopening||this.tab!==tab)});
        this.syncOperationDock();
        this.resumeDirty=false;
    }
    minimize() {if(!this.panel.open)return;this.dismissStatusMenu?.();this.windowState='minimized';this.panel.close();this.syncOperationDock();}
    restore() {this.open();}
    async close() {
        if(this.tab==='prompts'&&!await this.leavePromptDraft())return;
        this.dismissStatusMenu?.();
        this.windowState='closed';this.restoreDock.hidden=true;this.panel.close();
    }
    syncOperationDock(){
        if(!this.restoreDock)return;let op=this.operationSnapshot;
        try{if(op?.scope&&op.scope!==this.e.recovery.key(this.e.key()))op=null;}catch{op=null;}
        const visible=op&&op.state!=='idle',label=visible?operationLabel(op):'Омут памяти';
        const failed=visible&&['waiting','error'].includes(op.state);if(visible&&!failed)this.diagnosticOperationDismissed=false;
        if(visible&&!this.panel.open&&!this.generationView?.job&&!this.diagnosticOperationDismissed&&['saving','confirming','recovering','waiting','error'].includes(op.state))this.lastMinimizedOperation=true;
        this.operationBanner.hidden=!visible;this.operationBanner.textContent=visible?label+(op.lastCheck?` · Последняя проверка: ${new Date(op.lastCheck).toLocaleTimeString()}`:''):'';
        this.restoreButton.querySelector('span').textContent=`Омут памяти · ${label==='Омут памяти'?'':label+' · '}Развернуть`;
        this.restoreDock.hidden=this.diagnosticsNoticeActive||failed&&this.diagnosticOperationDismissed||!!this.generationView?.isMinimized||!(this.windowState==='minimized'||this.lastMinimizedOperation&&visible);
        this.restoreDock.setAttribute('aria-busy',String(!!this.e.busy));
    }
    isCurrentSession() {try{if(!this.renderSession)return false;this.e.assert(this.renderSession);return true;}catch{return false;}}
    canReuseView(tab) {
        if(this.content.dataset.view!==tab||this.content.dataset.ready!=='true')return false;
        if(tab==='prompts')return true;
        if(tab==='settings'&&!this.renderSession){try{this.e.session();return false;}catch{return true;}}
        return this.isCurrentSession()&&!this.resumeDirty;
    }
    rememberView() {
        if(this.content.dataset.ready!=='true')return;
        this.workspaceViews??=new Map();
        this.workspaceViews.set(JSON.stringify([this.renderSession?.key??null,this.content.dataset.view]),{
            scroll:this.content.scrollTop,overlap:this.content.querySelector('[aria-label="Повторная обработка"]')?.value,
            preview:!!this.content.querySelector('.pv-preview-details[open]'),help:!!this.content.querySelector('.pv-archive-help[open]'),
            memoryReport:!!this.content.querySelector('.pv-memory-report[open]'),
            memoryHelp:this.content.querySelector('.pv-memory-help-toggle')?.getAttribute('aria-expanded')==='true',
            openEntries:[...this.content.querySelectorAll('[data-entry-id] .pv-entry-more[open]')].map(n=>n.closest('[data-entry-id]').dataset.entryId),
            openTree:[...this.content.querySelectorAll('[data-parent-entry][open]')].map(n=>n.dataset.parentEntry),maintenance:!!this.content.querySelector('.pv-maintenance[open]'),
            openContents:[...this.content.querySelectorAll('[data-contents-branch][aria-expanded="true"]')].map(node=>node.dataset.contentsBranch),
        });
    }
    restoreView({resetMemory=false}={}) {
        this.content.dataset.ready='true';
        this.resumeDirty=false;
        const saved=this.workspaceViews?.get(JSON.stringify([this.renderSession?.key??null,this.tab]));if(!saved)return;
        const overlap=this.content.querySelector('[aria-label="Повторная обработка"]');if(overlap&&[...overlap.options].some(o=>o.value===saved.overlap))overlap.value=saved.overlap;
        const preview=this.content.querySelector('.pv-preview-details');if(preview)preview.open=saved.preview;
        const report=this.content.querySelector('.pv-memory-report');if(report)report.open=!resetMemory&&saved.memoryReport;
        const help=this.content.querySelector('.pv-archive-help');if(help)help.open=saved.help;
        for(const details of this.content.querySelectorAll('[data-entry-id] .pv-entry-more'))details.open=saved.openEntries.includes(details.closest('[data-entry-id]').dataset.entryId);
        const maintenance=this.content.querySelector('.pv-maintenance');if(maintenance)maintenance.open=!!saved.maintenance;
        this.content.scrollTop=resetMemory?0:saved.scroll;
    }
    async go(tab,force=false,{resetMemory=tab==='memory'&&this.tab!==tab}={}) {
        if(this.tab==='prompts'&&tab!=='prompts'&&!await this.leavePromptDraft())return;
        if(!force&&this.canReuseView(tab))return;
        this.tab=tab;this.showNotice('');
        return this.render(null,{resetMemory}).catch(error=>this.issue(error,{code:'UI-001',stage:'ui',severity:'warning'}));
    }
    memorySnapshot(){return trace({code:'MEM-005',stage:'tokens'},()=>bounded(()=>this.e.refreshMemory(),this.e.policy().tokensTimeout));}
    postSaveRefresh(){this.refresh(true,this.e.peekMemory?.()).catch(error=>this.issue(error,{code:'UI-001',stage:'ui',severity:'warning'}));}
    applyTheme(){
        const theme=panelTheme(this.e.settings().theme);
        document.querySelectorAll('dialog.pensieve, #pensieve-settings, #pensieve-restore-dock').forEach(node=>{if(node.dataset.theme!==theme)node.dataset.theme=theme;});
    }
    async refresh(render=false,snapshot=null) {
        if(render)clearTimeout(this.timer);
        if(this.windowState!=='open')this.resumeDirty=true;
        const tab=this.tab,session=this.renderSession;
        this.applyTheme();
        const memory=snapshot??await this.memorySnapshot();this.lastMemory=memory;try{this.decorateMessages();}catch(error){this.issue(error,{code:'UI-001',stage:'ui',severity:'warning'});}
        if(memory.blocked&&tab!=='memory'&&!this.diagnosticsView?.visible&&!this.diagnosticOperationDismissed){this.memoryNotice=memory.reason;this.showNotice(memory.reason);}
        else if(this.panel.querySelector('.pv-notice').textContent===this.memoryNotice){this.showNotice('');this.memoryNotice=null;}
        if(render&&this.panel.open&&this.tab===tab)await this.render(memory);
        else if(this.panel.open&&tab==='home'&&this.tab===tab&&session===this.renderSession&&this.isCurrentSession()){
            const section=this.content.querySelector('.pv-context-savings-values');
            if(section)this.updateContextSavings(section,this.e.archive(session),session,memory);
        }
    }
    async render(snapshot=null,{resetMemory=false}={}) {
        this.dismissStatusMenu?.();
        const stamp=++this.renderId;this.applyTheme();
        this.rememberView();this.content.dataset.ready='false';
        this.content.dataset.view=this.tab;
        if(this.tab!=='memory')this.memorySelectionTools.hidden=true;
        this.content.scrollTop=0;
        this.panel.querySelectorAll('[data-tab]').forEach(b=>b.setAttribute('aria-current',b.dataset.tab===this.tab?'page':'false'));
        this.content.replaceChildren(el('p',{class:'pv-muted'},'Загрузка архива…'));
        let session;try{session=this.e.session();}catch(error){
            this.memorySelectionTools.hidden=true;
            if(errorMeta(error).reason!=='no-chat')this.issue(error,{code:'MEM-001',stage:'chat'});
            this.renderSession=null;
            this.lastMemory=null;this.viewState=null;this.sourceRanges=null;
            this.panel.querySelector('.pv-chat-name').textContent='Общие настройки · чат не открыт';this.content.replaceChildren();
            if(this.tab==='prompts')this.promptsView();
            else if(this.tab==='settings')this.settingsView(null);
            else this.content.append(el('p',{class:'pv-empty'},'Откройте сохранённый чат, чтобы работать с его памятью.'),row(button('Промпты',()=>this.go('prompts')),button('Общие настройки',()=>this.go('settings'))));
            this.restoreView();return;
        }
        this.renderSession=session;
        if(this.tab==='settings'||this.tab==='prompts'){
            this.panel.querySelector('.pv-chat-name').textContent=`Чат: ${this.e.host.context().chatId}`;
            if(this.tab==='prompts'){
                this.content.replaceChildren();this.promptsView();this.restoreView();return;
            }
            this.content.replaceChildren();let archive=null;try{archive=this.e.archive(session);}catch(error){this.issue(error,{code:'MEM-002',stage:'active'});}
            try{this.settingsView(archive);}catch(error){this.issue(error,{code:'UI-001',stage:'ui',severity:'warning'});if(!this.content.querySelector('.pv-diagnostics'))this.diagnosticsView?.settings(this.content);}
            this.restoreView();return;
        }
        const memory=snapshot??await this.memorySnapshot();if(stamp!==this.renderId)return;this.e.assert(session);
        const archive=this.e.archive(session);this.lastMemory=memory;this.recordTokenCounts=new Map();this.viewState=memoryViewState(archive.entries,memory,[...this.chosen,...this.chaptersChosen]);this.sourceRanges=this.e.orderEntries(archive.entries).ranges;
        if(this.rangeChatKey!==this.e.key())this.loadRange();else this.resolveRange();
        this.content.replaceChildren();
        this.panel.querySelector('.pv-chat-name').textContent=`Чат: ${this.e.host.context().chatId}`;
        if(archive.pending)this.content.append(el('div',{class:'pv-warning'},'Есть незавершённая операция. В настройках можно завершить её или вернуть исходники в контекст.'));
        if(bytes(archive)>WARN_ARCHIVE_BYTES)this.content.append(el('div',{class:'pv-warning'},'Архив больше 5 MiB. Сохраните резервную копию JSON.'));
        if(this.tab==='home')this.home(archive,session);
        if(this.tab==='archive')this.archiveView(archive);
        if(this.tab==='memory')await this.memoryView(archive,stamp,{resetMemory});
        if(stamp!==this.renderId)return;
        this.restoreView({resetMemory});
    }
    async macroNote(node,pill,position,usage){
        let configuration,owner,info;try{configuration=this.e.host.configuration?.();owner=this.e.key();info=await bounded(()=>this.e.host.macroPresence(),2000);}catch{info={status:'unknown'};}
        if(!node.isConnected)return;try{if(owner&&owner!==this.e.key()||configuration!==undefined&&configuration!==this.e.host.configuration?.()){node.textContent='Настройки промпта изменились. Обновите просмотр памяти.';return;}}catch{return;}
        if(info?.status==='present'){pill.textContent='Через макрос';node.className='pv-muted pv-macro-status';node.textContent='{{memory_echo}} найден во включённом тексте пресета и имеет приоритет над автоматической вставкой. Окончательная подстановка определяется при сборке запроса.';}
        else if(position!==-1){node.className='pv-muted pv-macro-status';node.textContent='Выбрана автоматическая подстановка. Если {{memory_echo}} появится в полном запросе, он получит приоритет.';}
        else{
            pill.textContent='Проверьте макрос';
            if(info?.status==='missing'){
                node.className='pv-warning pv-macro-status';
                node.textContent='Во включённых текстах пресета {{memory_echo}} не найден. Добавьте его в используемый промпт SillyTavern. Динамические вставки проверяются при отправке.';
                usage.append(node);
            }else node.textContent='Наличие {{memory_echo}} ещё не подтверждено. Проверьте используемый пресет SillyTavern; в текст ролевого чата макрос вставлять не нужно.';
        }
    }
    memoryUsage(memory,help) {
        const settings=this.e.settings(),section=el('section',{class:'pv-memory-overview','aria-label':'Использование Memory Echo'}),tokens=Number.isFinite(memory?.tokens)?memory.tokens:null,limit=Number(settings.tokenLimit),hasLimit=Number.isFinite(limit)&&limit>0,enabled=!!memory?.enabled,position=Number(settings.position),mode=({'-1':'Через макрос','0':'После промпта','1':'Внутри чата','2':'Перед промптом'})[position]??'Не определён';
        const title=el('div',{class:'pv-memory-overview-head'}),amount=el('div',{class:'pv-memory-total'}),pill=el('span',{class:'pv-delivery-mode',title:'Выбранный режим: '+mode},enabled?mode:'Передача выключена');amount.append(el('i',{class:'fa-solid fa-database','aria-hidden':'true'}),el('p',{class:'pv-memory-amount'},tokens===null?'Статистика недоступна':`≈ ${tokens.toLocaleString('ru-RU')}${hasLimit?' / '+limit.toLocaleString('ru-RU'):''} токенов`));title.append(amount,pill);section.append(title);
        if(hasLimit&&tokens!==null){
            const ratio=100*tokens/limit,fillRatio=Math.min(100,Math.max(0,ratio)),remaining=limit-tokens;
            const footer=el('div',{class:'pv-memory-usage-footer'});
            footer.append(el('span',{},`${ratio.toLocaleString('ru-RU',{maximumFractionDigits:1})}% лимита`),
                el('span',{class:remaining<0?'pv-memory-over-limit':''},`${remaining<0?'Превышение: ':'Осталось: '}${Math.abs(remaining).toLocaleString('ru-RU')}`));
            const meter=el('div',{class:'pv-memory-meter',role:'progressbar','aria-label':'Использование лимита Memory Echo','aria-valuemin':'0','aria-valuemax':'100','aria-valuenow':String(fillRatio)}),fill=el('span');
            fill.style.width=`${fillRatio}%`;meter.append(fill);section.append(footer,meter);
        }
        help.append(el('p',{class:'pv-memory-caption'},'Токены фактически сформированного блока Memory Echo.'));
        if(!enabled)section.append(el('p',{class:'pv-warning'},'Передача памяти выключена. Этот блок сейчас не отправляется.'));
        else if(memory.blocked)section.append(el('p',{class:'pv-warning'},memory.reason));
        if(enabled){
            const note=el('p',{class:'pv-muted pv-macro-status'},'Проверка макроса в используемом пресете…');
            help.append(note);this.macroNote(note,pill,position,section);
        }
        return section;
    }
    contextSavingsView(archive,session){
        const section=el('section',{class:'pv-context-savings','aria-label':'Оценка сжатия памяти'});
        const values=el('div',{class:'pv-context-savings-values','aria-live':'polite'});
        values.append(el('p',{class:'pv-muted'},'Подсчёт токенов…'));
        section.append(el('h4',{},'Оценка сжатия памяти'),values);
        this.updateContextSavings(values,archive,session,this.lastMemory);
        return section;
    }
    async updateContextSavings(section,archive,session,memory){
        const request=this.contextSavingsRequest=(this.contextSavingsRequest??0)+1,revision=archive.revision;
        this.contextSavings??=new ContextSavings(this.e.host);
        let result;
        try{
            const {position,template}=this.e.settings();
            result=await this.contextSavings.measure({session,memory,entries:archive.entries,settings:{position,template}});
        }catch{result={state:'unavailable'};}
        if(request!==this.contextSavingsRequest||!section.isConnected||this.tab!=='home')return;
        try{this.e.assert(session);if(this.e.archive(session).revision!==revision)return;}catch{return;}
        const stamp=JSON.stringify(result);
        if(section.dataset.result===stamp)return;
        section.dataset.result=stamp;
        if(result.state!=='estimate'){
            section.replaceChildren(el('p',{class:'pv-muted'},result.state==='empty'?'Активная память пуста.':'Нет сопоставимого текста исходных сообщений в этом чате.'));
            return;
        }
        const tokens=n=>`≈ ${n.toLocaleString('ru-RU')} токенов`;
        const pair=(label,value)=>{const line=el('div',{class:'pv-context-savings-pair'});line.append(el('span',{},label),el('strong',{},value));return line;};
        const nodes=[pair('Исходная история',tokens(result.before)),pair('Активная память',tokens(result.after))];
        if(result.ratio!==null){
            const percent=Math.abs(result.percent).toLocaleString('ru-RU',{maximumFractionDigits:1});
            const meter=el('div',{class:'pv-context-savings-bar',role:'meter','aria-label':'Доля активной памяти','aria-valuemin':'0','aria-valuemax':'100','aria-valuenow':String(Math.round(result.ratio*100))});
            const fill=el('span');fill.style.width=`${result.ratio*100}%`;meter.append(fill);
            const label=result.saved>0?'Сжатие':result.saved<0?'Увеличение объёма':'Изменение объёма';
            const change=result.saved===0?'0%':`≈ ${percent}% · ${Math.abs(result.saved).toLocaleString('ru-RU')} токенов`;
            nodes.push(meter,pair(label,change));
        }
        const delivery=({
            disabled:'Передача памяти выключена.',
            blocked:'Передача памяти заблокирована.',
            'macro-missing':'Во включённых текстах пресета {{memory_echo}} не найден.',
            'macro-unknown':'Наличие {{memory_echo}} в запросе пока неизвестно.',
            automatic:'В оценке учтён шаблон автоматической вставки.',
        })[result.delivery];
        const method=result.fallback?'Токены оценены по длине текста. ':'';
        nodes.push(el('p',{class:'pv-muted'},method+(delivery?delivery+' ':'')+'Фактический состав запроса определяется при отправке.'));
        section.replaceChildren(...nodes);
    }
    home(archive,session) {
        const home=el('div',{class:'pv-home'}),state=el('section',{class:'pv-home-state'}),counts=el('div',{class:'pv-home-counts'});
        const quick=el('section',{class:'pv-home-quick'}),actions=el('div',{class:'pv-home-actions'});
        const contents=el('section',{class:'pv-home-contents'});
        const entries=archive.entries.filter(entry=>entry.id!==archive.pending?.entryId);
        for(const [type,level] of Object.entries(LEVELS)){
            const count=entries.filter(entry=>entry.type===type).length,card=el('div',{class:'pv-count-card','data-count':type});
            card.append(outlineIcon(LEVEL_ICONS[type]),el('span',{},level.plural),el('strong',{},count.toLocaleString('ru-RU')));
            counts.append(card);
        }
        for(const [type,title,icon] of [['summary','Создать часть','document'],['arc','Создать том','volume']]){
            const tile=button('',()=>{this.archiveTab=type;this.archiveFilter='all';this.archiveSearch='';this.go('archive',true);});
            tile.classList.add('pv-creation-card');tile.append(outlineIcon(icon),el('span',{},title));actions.append(tile);
        }
        state.append(el('h3',{},'Состояние памяти'),counts,this.contextSavingsView(archive,session));quick.append(el('h3',{},'Быстрые действия'),actions);
        contents.append(el('h3',{},'Содержание'),this.contentsList(entries,archive.entries,session));
        home.append(state,quick,contents);this.content.append(home);
    }
    contentsList(entries,allEntries,session){
        const list=el('div',{class:'pv-contents-list'}),ranges=contentsRanges(entries,session.chat,session.key);
        const opened=new Set(this.workspaceViews?.get(JSON.stringify([session.key,'home']))?.openContents);
        let nextRegion=0;
        const render=({entry,children},ancestors)=>{
            const node=el('div',{class:'pv-contents-node'}),header=el('div',{class:'pv-contents-header'});
            const range=ranges.get(entry.id),title=entryDisplayTitle(entry,allEntries);
            const location=range?(range.start===range.end?`сообщение ${range.start}`:`сообщения ${range.start}–${range.end}`):'диапазон недоступен';
            const item=button('',()=>this.editEntry(entry,false)),label=el('span',{class:'pv-contents-label'});
            item.classList.add('pv-contents-row');item.dataset.contentsEntry=entry.id;
            label.append(el('strong',{},title),el('span',{},' — '+location));
            item.append(outlineIcon(LEVEL_ICONS[entry.type]),label);
            header.append(item);node.append(header);
            if(!children.length){
                item.append(outlineIcon('chevron','pv-contents-chevron'));
                return node;
            }
            const path=[...ancestors,entry.id],key=JSON.stringify(path),id=`pensieve-contents-children-${++nextRegion}`;
            const group=el('div',{class:'pv-contents-children',id}),toggle=button('',()=>setExpanded(group.hidden));
            const setExpanded=open=>{
                group.hidden=!open;
                toggle.setAttribute('aria-expanded',String(open));
                toggle.setAttribute('aria-label',`${open?'Свернуть':'Развернуть'} ${title}`);
            };
            toggle.classList.add('pv-contents-toggle');toggle.dataset.contentsBranch=key;
            toggle.setAttribute('aria-controls',id);toggle.append(outlineIcon('chevron'));
            setExpanded(opened.has(key));
            for(const child of children)group.append(render(child,path));
            header.append(toggle);node.append(group);
            return node;
        };
        for(const node of contentsTree(entries,ranges))list.append(render(node,[]));
        if(!list.childElementCount)list.append(el('p',{class:'pv-muted'},'Сохранённых глав, частей и томов пока нет.'));
        return list;
    }
    archiveView(archive) {
        this.content.append(el('h3',{class:'pv-view-heading'},'Архив воспоминаний'));
        const segments=row(...Object.entries(LEVELS).map(([type,level])=>button(level.plural,()=>{this.archiveTab=type;this.render();},this.archiveTab===type)));segments.classList.add('pv-level-tabs');this.content.append(segments);
        const tools=el('div',{class:'pv-archive-tools'}),search=el('input',{type:'search',value:this.archiveSearch,'aria-label':'Поиск воспоминаний',placeholder:'Название или текст…'});
        const filter=el('select',{'aria-label':'Фильтр архива'});for(const [value,title]of [['all','Все'],['active','Активные'],['inactive','Неактивные']])filter.append(el('option',{value},title));filter.value=this.archiveFilter;
        const results=el('div',{class:'pv-archive-results','aria-live':'polite'});
        const type=this.archiveTab,selection=el('div');
        const paintSelection=(preservePosition=false)=>{
            if(type==='volume')return;
            const before=results.getBoundingClientRect().top;
            selection.replaceChildren(this.assemblySelection(archive,type,()=>this.render())??el('p',{class:'pv-muted pv-archive-hint'},type==='summary'?'Отметьте главы флажками, чтобы создать часть.':'Отметьте части флажками, чтобы создать том.'));
            // Keep the results stationary when the archive assembly controls grow or shrink.
            if(preservePosition)this.content.scrollTop+=results.getBoundingClientRect().top-before;
        };
        const update=()=>{if(results.isConnected)this.archiveResults(archive,results,()=>paintSelection(true));};
        search.oninput=()=>{this.archiveSearch=search.value;clearTimeout(this.searchTimer);this.searchTimer=setTimeout(update,150);};
        filter.onchange=()=>{this.archiveFilter=filter.value;update();};
        tools.append(field('Поиск',search),field('Показывать записи',filter));
        const help=el('details',{class:'pv-archive-help'});help.append(el('summary',{},'Об активности записей'),el('p',{class:'pv-muted'},'Активные — записи в фактически сформированном блоке памяти. Сохранение в архиве само по себе не включает внедрение.'));
        this.content.append(tools,help,selection,results);
        paintSelection();update();
    }
    assemblySelection(archive,type,onChange,{count=true,beforeGenerate}={}) {
        const target=type==='summary'?'arc':'volume',key=SELECTION_KEYS[type],manual=type==='summary'?'arcOrderManual':'volumeOrderManual';
        const byId=new Map(archive.entries.filter(entry=>entry.type===type).map(entry=>[entry.id,entry]));
        this[key]=this[key].filter(id=>byId.has(id));
        if(!this[key].length){
            this[manual]=false;
            return null;
        }
        const ordered=this.e.orderEntries(this[key].map(id=>byId.get(id)));
        if(!this[manual])this[key]=ordered.entries.map(entry=>entry.id);
        const session=this.renderSession;
        const chosen=el('div',{class:'pv-arc-selection','data-target-level':target});
        const title=count?`${type==='summary'?'Глав':'Частей'} выбрано: ${this[key].length}`:LEVELS[type].plural;
        chosen.append(el('strong',{},title),el('small',{},this[manual]?'Ручной порядок. Модель получит записи в показанной последовательности.':'Порядок по исходным сообщениям. Стрелками можно изменить его вручную.'));
        this[key].forEach((id,i)=>{
            const move=step=>{
                this[manual]=true;
                [this[key][i+step],this[key][i]]=[id,this[key][i+step]];
                onChange();
            };
            const up=button('↑',()=>move(-1));up.setAttribute('aria-label','Поднять');up.disabled=i===0;
            const down=button('↓',()=>move(1));down.setAttribute('aria-label','Опустить');down.disabled=i===this[key].length-1;
            const range=this.sourceRanges.get(id),location=range?` · Сообщения ${range.start+1}–${range.end+1}`:'';
            const line=row(el('span',{},`${i+1}. ${entryDisplayTitle(byId.get(id),archive.entries)}${location}`),up,down);line.dataset.selectedId=id;chosen.append(line);
        });
        const total=el('small',{class:'pv-selection-tokens'},'Подсчёт токенов выбранных записей…');chosen.append(total);this.e.host.count(this[key].map(id=>selectedMemoryText(byId.get(id))).join('\n\n')).then(n=>total.textContent=`Выбрано ≈${n} токенов`).catch(()=>total.textContent='Не удалось посчитать токены');
        for(const warning of ordered.warnings)chosen.append(el('p',{class:'pv-warning'},warning));
        const linked=archive.entries.filter(e=>e.type===target&&childrenIds(e).some(id=>this[key].includes(id)));
        if(linked.length)chosen.append(el('p',{class:'pv-warning'},`Уже входят в ${target==='arc'?'части':'тома'}: ${linked.map(e=>entryDisplayTitle(e,archive.entries)).join('; ')}. Проверьте состав перед объединением.`));
        const generate=button(`Создать ${target==='arc'?'часть':'том'}`,()=>this.act(()=>{
            this.e.assert(session);
            const ids=[...this[key]];
            beforeGenerate?.();
            return this.generating(()=>{this.e.assert(session);return target==='arc'?this.e.generateArc(ids):this.e.generateVolume(ids);},{type:target});
        }),true);
        generate.disabled=this[key].length<2;
        chosen.append(row(generate,button('По исходным сообщениям',()=>{this[manual]=false;onChange();}),button('Снять выбор',()=>{this[key]=[];this[manual]=false;onChange();})));
        return chosen;
    }
    setEntrySelected(entry,selected) {
        const key=SELECTION_KEYS[entry.type];
        if(selected&&!this[key].includes(entry.id))this[key].push(entry.id);
        if(!selected){
            this[key]=this[key].filter(id=>id!==entry.id);
            if(!this[key].length){
                if(entry.type==='summary')this.arcOrderManual=false;
                if(entry.type==='arc')this.volumeOrderManual=false;
            }
        }
    }
    archiveResults(archive,results,onSelect) {
        const ordered=this.e.orderEntries(chronological(archive.entries.filter(e=>e.type===this.archiveTab)));
        const entries=filterArchive(ordered.entries,this.viewState,this.archiveFilter,this.archiveSearch,archive.entries);
        results.replaceChildren(el('small',{},`Найдено: ${entries.length}`));
        for(const warning of ordered.warnings)results.append(el('p',{class:'pv-warning'},warning));
        if(!entries.length)results.append(el('p',{class:'pv-empty'},archive.entries.length?'Нет записей, подходящих под поиск и фильтр.':'Здесь появятся подтверждённые воспоминания.'));
        for(const e of entries)results.append(this.entryCard(e,archive,false,onSelect));
    }
    entryCard(e,archive,activeView=false,onSelect) {
        const session=this.e.session();
        const state=this.viewState.byId.get(e.id),card=el('article',{class:'pv-record pv-entry-card '+(activeView?'pv-memory-card':'pv-archive-row'),'data-entry-id':e.id,'data-memory-state':state.kind}),main=el('div',{class:'pv-entry-main'}),top=el('div',{class:'pv-record-top'});
        const heading=el('div',{class:'pv-entry-title'}),display=entryDisplayTitle(e,archive.entries);
        const initialSelection=this[SELECTION_KEYS[e.type]].includes(e.id);
        let selectionStatus;
        if(!activeView&&e.type!=='volume') {
            const target=e.type==='summary'?'части':'тома';
            selectionStatus=el('span',{class:'pv-selection-status'},e.type==='summary'?'Выбрана для части':'Выбрана для тома');
            selectionStatus.hidden=!initialSelection;
            const check=el('input',{type:'checkbox',checked:initialSelection,'aria-label':`Выбрать для ${target}: ${display}`});
            check.onchange=()=>{
                this.setEntrySelected(e,check.checked);
                onSelect();
                selectionStatus.hidden=!check.checked;
            };
            const hit=el('label',{class:'pv-record-select'});hit.append(check);top.append(hit);
        }
        const number=display.match(/^(?:Глава|Часть|Том)\s*№\s*\d+/i)?.[0]??display,subtitle=display.slice(number.length).replace(/^\s*[—–\-:·]?\s*/,'');
        const mark=el('div',{class:'pv-record-mark','aria-hidden':'true'});mark.append(el('i',{class:'fa-solid '+LEVELS[e.type].icon}));
        // Membership is independent of activation; the engine's covering list
        // still exclusively controls suppression and activation availability.
        const parents=state.parents;
        const statusLabel=e.type==='volume'&&state.effective?'Активен':state.label;
        const badge=activeView?button(statusLabel,()=>this.showStatusMenu(badge,e,session,state)):el('span',{},statusLabel);
        badge.className=`pv-memory-status pv-memory-${state.kind}`;
        if(activeView){
            badge.classList.add('pv-memory-status-button');
            badge.setAttribute('aria-expanded','false');
            badge.setAttribute('aria-label',`Статус ${display}: ${statusLabel}`);
            badge.append(outlineIcon('chevron'));
        }
        const glyph=el('i',{class:'fa-solid '+(state.kind==='active'?'fa-circle':'fa-circle-dot'),'aria-hidden':'true'});badge.prepend(glyph);
        const language=memoryVersion(e).language;
        heading.append(el('h4',{},number),el('span',{class:'pv-memory-language',title:'Выбранный язык памяти'},language),badge);main.append(heading);if(subtitle)main.append(el('p',{class:'pv-record-subtitle'},subtitle));top.append(mark,main);card.append(top);
        if(parents.length){const links=el('div',{class:'pv-entry-links'});for(const parent of parents){const link=iconButton(relationLabel(parent,archive.entries),()=>this.editEntry(parent,false),'fa-link');link.className='pv-memory-status pv-memory-arc';links.append(link);}main.append(links);}
        if(selectionStatus)heading.append(selectionStatus);
        if(activeView){
            const toggleBookmark=()=>{
                this.e.assert(session);
                const selected=!this[SELECTION_KEYS[e.type]].includes(e.id);
                this.setEntrySelected(e,selected);
                bookmark.setAttribute('aria-checked',String(selected));
                this.updateMemorySelection();
            };
            const bookmark=button('',toggleBookmark);
            bookmark.className='pv-memory-bookmark';
            bookmark.setAttribute('role','checkbox');
            bookmark.setAttribute('aria-label',display);
            bookmark.setAttribute('aria-checked',String(initialSelection));
            bookmark.append(outlineIcon('bookmark'));
            top.append(bookmark);
            card.addEventListener('click',guardAction(event=>{
                if(this.memorySelecting&&event.target.closest('.pv-memory-card')===card&&!event.target.closest('button,a,input,label,select,textarea,summary'))toggleBookmark();
            },{stage:'handler',operation:'ui',severity:'warning'}));
        }
        const range=this.sourceRanges?.get(e.id),location=range?`${range.historical?'Исторические сообщения':'Сообщения'} ${range.start+1}–${range.end+1}`:'Порядок источников требует проверки';
        const status=e.type==='summary'?`${location} · ${e.sources.length} шт.`:`${location} · ${e.type==='arc'?'Глав':'Частей'}: ${childrenIds(e).length}`;
        const metadataLabel=`${status} · Версия ${e.version}`,metadata=el('small',{class:'pv-entry-meta'},metadataLabel);main.append(metadata);
        if(!activeView||!this.recordCompression(e)?.values)this.recordTokenCount(e).then(tokens=>{metadata.textContent=`${metadataLabel} · ≈ ${tokens.toLocaleString('ru-RU')} токенов`;});
        if(state.gate==='blocked')heading.append(el('span',{class:'pv-gate-status'},this.lastMemory.limitExceeded?'Не помещается в лимит':'Не внедряется: блокировка'));
        const details=el('details',{class:'pv-entry-more'}),more=el('summary',{'aria-label':`Дополнительные действия: ${display}`},'⋯');details.append(more);
        if(state.note)details.append(el('p',{class:'pv-status-note'},state.note));
        const compression=this.compressionDetails(e);if(activeView)card.append(compression);else details.append(compression);
        if(hasDetachedSources(e))details.append(el('p',{class:'pv-muted'},e.type==='summary'?'Источники относятся к сохранённой копии: они не привязаны к сообщениям этого чата. Доступны текст и редактирование; восстановление или перегенерация по чужим исходникам невозможны.':'Диапазон относится к сохранённой копии. Перегенерация использует тексты дочерних записей из архива.'));
        if(e.type==='summary'&&!hasDetachedSources(e)) {
            const inspected=inspectSources(this.e.host.context().chat,e.sources);
            if(inspected.issues.length){heading.append(el('small',{class:'pv-gate-status'},`Требуют проверки источники: ${inspected.issues.length}`));details.append(el('p',{class:'pv-warning'},`Источники изменены, удалены или недоступны: ${inspected.issues.length}. Память требует проверки.`));}
            else if(inspected.matches.some(x=>x.moved))details.append(el('p',{class:'pv-muted'},'Номера сообщений изменились; источники найдены по постоянным ID.'));
        }
        if(e.needsReview){heading.append(el('span',{class:'pv-gate-status'},'Требует проверки'));details.append(el('p',{class:'pv-status-note'},'Требует проверки: исходная запись или сообщение изменились.'));}
        for(const ancestor of state.ancestors.filter(a=>!parents.includes(a)))details.append(button(relationLabel(ancestor,archive.entries),()=>this.editEntry(ancestor,false)));
        if(e.type!=='summary')details.append(button('Показать содержимое',()=>this.showContents(e)));
        const toggle=iconButton(e.active?'Убрать из памяти':'Добавить в память',()=>this.setRecordActivation(e,!e.active,session),e.active?'fa-trash-can':'fa-plus');
        const actions=row(iconButton('Открыть',()=>this.editEntry(e,false),'fa-book-open'),iconButton('Изменить',()=>this.editEntry(e,true),'fa-pen'),toggle);actions.classList.add('pv-entry-actions');if(activeView)card.append(actions);else details.append(actions);
        details.append(row(button('Скопировать',()=>this.act(()=>copy(e.text))),button('Экспорт .txt',()=>download(`${e.type}-${e.id}.txt`,`${e.title}\n\n${e.text}`,'text/plain')),button('Перегенерировать',()=>this.act(()=>this.regenerateEntry(e))),button(e.type==='summary'?'Удалить главу':'Удалить',()=>this.act(async()=>{
            if(e.type==='summary')return this.deleteChapterFromArchive(session,e.id);
            if(parents.some(p=>childrenIds(p).length<3)){this.textDialog('Связанные записи',`Эта запись входит в: ${parents.map(p=>entryDisplayTitle(p,archive.entries)).join('; ')}. После удаления у каждого родителя должны оставаться минимум две исходные записи. Сохранённые родительские тексты не изменены; сначала пересоберите или удалите родителя.`);return;}
            const warning=parents.length?` Связи с ${parents.map(p=>entryDisplayTitle(p,archive.entries)).join('; ')} будут убраны. Их тексты сохранятся и получат отметку «Требует проверки».`:'';
            if(!await this.confirm('Удаление записи',`Удалить «${entryDisplayTitle(e,archive.entries)}»? Дочерние записи и история чата останутся.${warning}`,session))return;
            const restore=e.type==='arc'?await this.confirm('Связанные главы','Вернуть исходные главы части в активную память?',session):false;
            this.e.assert(session);
            await this.e.deleteEntry(e.id,restore,{unlink:parents.length>0});
        }))));
        if(e.type==='summary')details.append(button('Восстановить исходные сообщения',()=>this.act(async()=>{
            if(!await this.confirm('Восстановление','Вернуть в контекст исходники, исключённые этой главой, и деактивировать главу? Ранее скрытые сообщения останутся скрытыми.'))return;
            this.e.assert(session);
            const r=await this.e.restore(e.id);if(r.issues.length)this.showNotice(`Восстановление выполнено частично: ${r.issues.length} источников изменены или недоступны. Их состояние сохранено.`);
        })));
        card.append(details);return card;
    }
    async setRecordActivation(entry,active,session){
        if(this.statusTask)return;
        this.statusTask=true;
        try{
            this.e.assert(session);
            const plan=this.e.activationPlan(entry.id,active,session);
            if(!plan.changed)return;
            if(!active&&(plan.missingContext||plan.unlinked)){
                const warning=plan.missingContext
                    ?`Из контекста могут выпасть события: ${plan.missingContext} исходных сообщений скрыты. Вложенные записи останутся в архиве.`
                    :'События из этой записи могут выпасть из контекста. Вложенные записи останутся в архиве.';
                if(!await this.confirm('Перевести запись в архив?',warning,session,'В архив'))return;
            }
            try{await this.e.toggle(entry.id,active,{session,version:entry.version});}
            catch(error){this.showNotice(this.issue(error,{operation:'record-recovery',notify:false}));}
            if(this.isCurrentSession())await this.refresh(true);
        }catch(error){this.showNotice(error.message);}
        finally{this.statusTask=false;}
    }
    showStatusMenu(anchor,entry,session,state){
        const expanded=anchor.getAttribute('aria-expanded')==='true';
        this.dismissStatusMenu?.();
        if(expanded||this.statusTask)return;
        const label=entry.type==='volume'?'Активен':'Активна';
        const menu=el('div',{id:'pv-status-menu',class:'pv-status-menu',role:'group','aria-label':`Статус ${LEVELS[entry.type].genitive}`});
        menu.append(el('strong',{},`Статус ${LEVELS[entry.type].genitive}`));
        const controller=new AbortController(),options={signal:controller.signal};
        const close=(focus=false)=>{
            controller.abort();anchor.setAttribute('aria-expanded','false');anchor.removeAttribute('aria-controls');
            menu.remove();this.dismissStatusMenu=null;
            if(focus&&anchor.isConnected)anchor.focus({preventScroll:true});
        };
        this.dismissStatusMenu=close;
        for(const [active,text]of [[true,label],[false,'В архиве']]){
            const option=button('',()=>{
                close(true);
                if(active!==entry.active)return this.setRecordActivation(entry,active,session);
            });
            option.setAttribute('aria-pressed',String(entry.active===active));
            option.append(el('span',{},`${entry.active===active?'✓  ':''}${text}`),
                el('small',{},active?(state.gate?'Передача зависит от состояния памяти':'Включить в контекст'):'Исключить из контекста'));
            menu.append(option);
        }
        this.panel.append(menu);
        anchor.setAttribute('aria-expanded','true');anchor.setAttribute('aria-controls',menu.id);
        const panel=this.panel.getBoundingClientRect(),target=anchor.getBoundingClientRect(),box=menu.getBoundingClientRect();
        const top=target.bottom+box.height<panel.bottom-8?target.bottom+5:target.top-box.height-5;
        menu.style.left=`${Math.max(8,Math.min(panel.width-box.width-8,target.right-panel.left-box.width))}px`;
        menu.style.top=`${Math.max(8,Math.min(panel.height-box.height-8,top-panel.top))}px`;
        document.addEventListener('pointerdown',event=>{if(!menu.contains(event.target)&&!anchor.contains(event.target))close();},{...options,capture:true});
        document.addEventListener('keydown',event=>{
            if(event.key==='Escape'){event.preventDefault();event.stopPropagation();close(true);}
        },{...options,capture:true});
        this.content.addEventListener('scroll',()=>close(),options);
        window.addEventListener('resize',()=>close(),options);
        menu.querySelector('[aria-pressed="true"]')?.focus({preventScroll:true});
    }
    async deleteChapterFromArchive(session,id){
        this.e.assert(session);
        const archive=this.e.archive(session),index=hierarchyIndex(archive.entries),chapter=index.byId.get(id);
        if(chapter?.type!=='summary')return;
        const parents=index.parents.get(id)??[];
        if(parents.length){
            const {dialog,body}=this.makeDialog('Глава входит в части',true);
            body.append(el('p',{},'Сначала исключите главу из связанных частей. Текст части и тома обновляется отдельно при перегенерации.'));
            for(const part of parents){
                const title=entryDisplayTitle(part,archive.entries);
                body.append(el('p',{},title));
                if(part.summaryIds.length<=2){
                    body.append(el('p',{class:'pv-muted'},'В части останется только одна глава. Сначала пересоберите эту часть с другим составом или удалите её вручную.'));
                    continue;
                }
                body.append(button('Исключить из '+title,async()=>{
                    if(!await this.confirm('Исключить главу из части?',`Связь с «${title}» будет устранена. Часть и связанные тома получат отметку «Требует проверки».`,session,'Исключить',this.chapterBackupButton(session)))return;
                    this.e.assert(session);
                    await this.e.unlinkChapter(part.id,id);
                    dialog.close();await this.refresh(true);
                }));
            }
            body.append(button('Закрыть',()=>dialog.close()));dialog.onclose=()=>dialog.remove();dialog.showModal();return;
        }
        const number=entryNumber(chapter,archive.entries),version=chapter.version;
        if(!await this.confirm(`Удалить главу №${number}?`,'Сохранённая сводка будет удалена. Исходные сообщения останутся в чате. Если они скрыты, ты сможешь раскрыть их вручную.',session,'Удалить',this.chapterBackupButton(session)))return;
        this.e.assert(session);
        if((await this.e.deleteChapter(id,{session,version})).status==='saved')this.e.host.notify('success',`Глава №${number} удалена.`);
    }
    async regenerateEntry(e) {
        const session=this.e.session();
        const options={replaceId:e.id,replaceVersion:e.version};
        if(e.type==='volume'){const ids=[...e.chapterIds];return this.generating(()=>{this.e.assert(session);return this.e.generateVolume(ids,options);},{type:'volume'});}
        if(e.type==='arc'){const ids=[...e.summaryIds];return this.generating(()=>{this.e.assert(session);return this.e.generateArc(ids,options);},{type:'arc'});}
        const {id,version}=e;
        return this.generating(()=>this.e.regenerateChapter(id,{session,version}),{type:'summary'});
    }
    setMemoryEnabled(enabled) {
        return this.act(()=>{const settings=this.e.settings();settings.inject=enabled;if(enabled)settings.enabled=true;this.e.host.context().saveSettingsDebounced();});
    }
    recordCompression(entry){
        this.statisticsCache??=new WeakMap();const previous=this.statisticsCache.get(entry),signature=JSON.stringify(entry.compression??null);if(previous?.text===entry.text&&previous.signature===signature)return previous.value;
        let value=null;try{if(entry.compression){const stats=validateCompression(entry.compression),current=stats.resultHash===fingerprint({name:'compression-result',mes:entry.text});value={stats,current,values:current?compressionValues(stats):null};}}catch{}
        this.statisticsCache.set(entry,{text:entry.text,signature,value});return value;
    }
    recordTokenCount(entry,cache=this.recordTokenCounts??=new Map()){
        if(!cache.has(entry.id))cache.set(entry.id,this.e.estimateMemoryText(selectedMemoryText(entry)));
        return cache.get(entry.id);
    }
    compressionDetails(entry){
        const details=el('details',{class:'pv-compression','data-statistics-entry':entry.id}),record=this.recordCompression(entry),values=record?.values;
        const summary=el('summary',{},values?'Сжатие':'Статистика недоступна');details.append(summary);
        if(!values){details.append(el('p',{class:'pv-muted'},record&&!record.current?'Текст изменён вне редактора. Сохранённая статистика относится к прежнему тексту.':'Исходный объём для этой записи не сохранялся. Пересчёт старой переписки автоматически не выполняется.'));return details;}
        this.recordTokenCount(entry).then(tokens=>{summary.textContent=`${tokens>values.before?'Увеличение объёма':'Сжатие'} ≈ ${values.before.toLocaleString('ru-RU')} → ${tokens.toLocaleString('ru-RU')} токенов`;});
        details.append(el('p',{class:'pv-muted'},'В заголовке указан текущий объём выбранной версии. Ниже сохранённая статистика создания оригинала.'));
        const table=el('table'),body=el('tbody'),prefix=values.approximate?'≈ ':'';
        for(const [title,value]of [['До сжатия',prefix+values.before.toLocaleString('ru-RU')],['После сжатия',prefix+values.after.toLocaleString('ru-RU')],[values.saved<0?'Увеличение объёма':'Сэкономлено',prefix+Math.abs(values.saved).toLocaleString('ru-RU')],[values.saved<0?'Рост':'Сокращение',values.percent===null?'Статистика недоступна':prefix+Math.abs(values.percent).toLocaleString('ru-RU',{maximumFractionDigits:1})+'%']]){const tr=el('tr');tr.append(el('th',{scope:'row'},title),el('td',{},value));body.append(tr);}table.append(body);details.append(table);
        const counter=record.stats.counter;details.append(el('p',{class:'pv-muted'},counter.kind==='estimate'?'Оценка: один токен на четыре символа, одинаковый метод для источника и результата.':`Токенизатор: ${counter.kind==='server'?counter.tokenizer+(counter.model?' · '+counter.model:''):'SillyTavern, выбранная модель'}. Значения обозначены как приблизительные.`));
        if(values.fallback)details.append(el('p',{class:'pv-muted'},`Исходный токенизатор недоступен. Показана одинаковая оценка источника и результата по длине текста. Первоначальный подсчёт источника сохранён: ≈ ${record.stats.sourceTokens.toLocaleString('ru-RU')} токенов.`));
        return details;
    }
    memoryReport(session,memory,archive){
        const report=el('details',{class:'pv-memory-report'}),preview=el('section'),inspection=el('section',{class:'pv-memory-inspection'});
        preview.append(el('h4',{},'Предпросмотр Memory Echo'));
        const facts=el('div',{class:'pv-memory-preview-facts'}),block=el('pre',{class:'pv-memory-preview-text'});
        let text='',version=0;
        const render=async(snapshot,entries,cache,refreshing=false)=>{
            const current=++version,available=snapshot.enabled&&!snapshot.blocked;
            const prepared=available?snapshot.previewText??snapshot.text:'';
            const active=prepared?snapshot.entries:[];
            const tokenTask=Promise.all(active.map(entry=>this.recordTokenCount(entry,cache)));
            if(refreshing)await tokenTask;
            if(current!==version)return;
            try{this.e.assert(session);}catch{return;}
            text=prepared;block.hidden=!text;block.textContent=text;copyText.disabled=!text;
            const mode=({'-1':'Только макрос','0':'После основного промпта','1':'Внутри чата','2':'Перед основным промптом'})[snapshot.placement];
            facts.replaceChildren(el('p',{},`${mode??'Режим не определён'} · Записей: ${active.length}`));
            if(!text){facts.append(el('p',{class:'pv-muted'},!snapshot.enabled?'Передача памяти выключена.':snapshot.blocked?snapshot.reason:'Блок памяти пуст.'));return;}
            const list=el('ul'),sum=el('p',{class:'pv-muted'});
            facts.append(list,sum,el('p',{class:'pv-muted'},`Весь блок с оформлением · ≈ ${snapshot.tokens.toLocaleString('ru-RU')} токенов`));
            const counts=await tokenTask;
            if(current!==version||!facts.isConnected)return;
            active.forEach((entry,index)=>list.append(el('li',{},`${entryDisplayTitle(entry,entries)} · ${memoryVersion(entry).language} · ≈ ${counts[index].toLocaleString('ru-RU')} токенов`)));
            sum.textContent=`Тексты сводок · ≈ ${counts.reduce((total,count)=>total+count,0).toLocaleString('ru-RU')} токенов`;
        };
        const copyText=button('Скопировать текст памяти',()=>copy(text));
        const refresh=button('Обновить',async()=>{
            refresh.disabled=true;
            try{this.e.assert(session);const snapshot=await this.e.memory();this.e.assert(session);await render(snapshot,this.e.memoryArchive(session).entries,new Map(),true);}
            catch(error){this.issue(error,{code:'MEM-005',stage:'tokens',severity:'warning'});}
            finally{refresh.disabled=false;}
        });
        preview.append(facts,row(refresh,copyText),block);
        const summary=el('summary',{},'Что получает модель');
        summary.append(outlineIcon('chevron'));report.append(summary,preview,inspection);
        this.paintMemoryInspection(inspection,session);
        render(memory,archive.entries,this.recordTokenCounts);
        return report;
    }
    paintMemoryInspection(section,session){
        const check=this.memoryInspection?.(session),fragmentOpen=!!section.querySelector('details[open]');
        section.replaceChildren(el('h4',{},'Последний запрос ролевого чата'));
        if(!check||check.status==='unavailable'){
            section.append(el('p',{class:'pv-muted'},'Проверка недоступна. Показан только предпросмотр.'));
            if(!check)return;
        }
        section.append(el('p',{class:'pv-muted'},new Date(check.time).toLocaleString('ru-RU')));
        if(check.stale)section.append(el('p',{class:'pv-warning'},'Память или её настройки изменились. Проверка устарела до следующего ролевого запроса.'));
        if(check.status==='absent')section.append(el('p',{},'Память не обнаружена в последнем запросе.'));
        if(check.status!=='found')return;
        const list=el('ul');
        for(const {title,counts}of check.rows){
            const versions=Object.entries(counts).map(([language,count])=>`${language} · ${count} ${count%10>=2&&count%10<=4&&!(count%100>=12&&count%100<=14)?'раза':'раз'}`);
            const total=Object.values(counts).reduce((sum,n)=>sum+n,0);
            list.append(el('li',{},`${title} · ${versions.join(' · ')}${total>1?' · Повтор':''}`));
        }
        const fragment=el('details');fragment.append(el('summary',{},'Обнаруженный фрагмент памяти'),el('pre',{},check.fragment));fragment.open=fragmentOpen;
        section.append(list,fragment);
    }
    updateMemoryInspection(){
        const section=this.content?.querySelector('.pv-memory-inspection');
        if(section)this.paintMemoryInspection(section,this.isCurrentSession()?this.renderSession:null);
    }
    async memoryView(archive,stamp,{resetMemory=false}={}) {
        const session=this.renderSession;
        const pending=await this.e.recoveryItems?.(session).catch(error=>{
            this.issue(error,{code:'DATA-005',stage:'read',notify:false});return [];
        })??[];
        const memory=this.lastMemory,state=this.viewState;if(stamp!==this.renderId)return;
        const entryIds=new Set(archive.entries.map(entry=>entry.id));
        for(const key of Object.values(SELECTION_KEYS))this[key]=this[key].filter(id=>entryIds.has(id));
        this.memorySelectionTools.hidden=!entryIds.size;
        this.updateMemorySelection();
        const help=el('div',{id:'pv-memory-help',class:'pv-memory-help',hidden:true});
        this.content.append(this.memoryUsage(memory,help));
        for(const warning of memory.orderWarnings??[])this.content.append(el('p',{class:'pv-warning'},warning));
        const pendingIds=new Set(pending.filter(note=>note.intent!=='delete').map(note=>note.entryId));
        const index=hierarchyIndex(archive.entries),covered=new Set(state.current.flatMap(e=>[e.id,...index.descendants(e)])),archived=archive.entries.filter(e=>!covered.has(e.id)&&!pendingIds.has(e.id)),eligible=new Set(archived.map(e=>e.id)),roots=archived.filter(e=>!(index.parents.get(e.id)??[]).some(parent=>eligible.has(parent.id))),displayed=new Set();
        const saved=this.workspaceViews?.get(JSON.stringify([this.renderSession?.key??null,'memory'])),openTree=new Set(saved?.openTree??[]);
        const nodeFor=entry=>{
            if(displayed.has(entry.id)){const reference=iconButton(entryDisplayTitle(entry,archive.entries)+' · связанная запись',()=>this.editEntry(entry,false),'fa-link');reference.classList.add('pv-tree-reference');return reference;}
            displayed.add(entry.id);
            const node=el('div',{class:'pv-memory-node','data-level':entry.type}),card=this.entryCard(entry,archive,true);
            node.append(card);
            const children=childrenIds(entry).map(id=>index.byId.get(id)).filter(Boolean);
            if(children.length){const branch=el('details',{class:'pv-memory-children','data-parent-entry':entry.id}),label=entry.type==='volume'?'Входящие части':'Входящие главы',content=el('div',{class:'pv-memory-branches'});branch.append(el('summary',{},`${label}: ${children.length}`),content);let populated=false;branch.addEventListener('toggle',()=>{if(branch.open&&!populated){populated=true;for(const child of children)content.append(nodeFor(child));}});branch.open=openTree.has(entry.id);card.querySelector('.pv-entry-more > summary').after(branch);}
            return node;
        };
        for(const [name,title,entries]of [['current','Активная память',state.current],['archive','Только в архиве',this.e.orderEntries(chronological(roots)).entries]]){
            const section=el('section',{class:'pv-memory-section','data-memory-section':name}),heading=el('h3',{},title);
            if(name==='current'){
                const toggle=button('Подробнее',()=>setExpanded(help.hidden));
                toggle.classList.add('pv-memory-help-toggle');
                toggle.setAttribute('aria-controls',help.id);
                toggle.append(outlineIcon('chevron'));
                const setExpanded=expanded=>{help.hidden=!expanded;toggle.setAttribute('aria-expanded',String(expanded));};
                setExpanded(!resetMemory&&!!saved?.memoryHelp);
                help.append(el('p',{class:'pv-memory-description'},'В блок входят только активные верхние записи. Вложенные части и главы доступны для просмотра и отдельно повторно не подставляются.'));
                const header=el('div',{class:'pv-memory-section-heading'});
                header.append(heading,toggle);section.append(header,help);
            }else section.append(heading,el('p',{class:'pv-memory-description'},'Сохранённые записи, которые сейчас не участвуют в передаче модели. Статистика каждого уровня хранится отдельно.'));
            if(!entries.length)section.append(el('p',{class:'pv-muted'},name==='current'?'В передаваемом блоке нет активных записей.':'Отдельных архивных записей нет.'));
            for(const entry of entries)section.append(nodeFor(entry));this.content.append(section);
            if(name==='current'){
                const waiting=pending.filter(note=>note.intent!=='delete');
                if(waiting.length){
                    const recovery=el('section',{class:'pv-memory-section pv-memory-waiting'});
                    recovery.append(el('h3',{},'Ожидает активации'));
                    for(const note of waiting)recovery.append(this.recoveryCard(note,session));
                    this.content.append(recovery);
                }
                this.content.append(this.memoryReport(this.renderSession,memory,archive));
            }
        }
    }
    canRebind(note){return note.review!=='version'&&!['delete','activation','restore'].includes(note.intent)&&!this.e.isPlainEdit(note);}
    recoveryCard(note,session){
        const entry=note.archive.entries.find(item=>item.id===note.entryId);
        const card=el('article',{class:'pv-recovery-card','data-recovery-id':note.operationId});
        const heading=el('div',{class:'pv-recovery-card-heading'});
        heading.append(el('h4',{},entryDisplayTitle(entry,note.archive.entries)),el('span',{class:'pv-gate-status'},'Требуется проверка'));
        const sourceLabel=entry.type==='summary'&&entry.sources.length
            ?`Сообщения ${entry.sources[0].index+1}–${entry.sources.at(-1).index+1}`
            :`Входящих записей: ${childrenIds(entry).length}`;
        const check=this.e.sourceCheck(note,this.e.archive(session),session.chat);
        card.append(heading,el('p',{class:'pv-muted'},`${memoryVersion(entry).language} · ${sourceLabel} · Версия ${entry.version}`),
            el('strong',{},note.checkpoint?'Текст сохранён. Изменение статуса ещё не подтверждено.':'Сохранение не подтверждено.'),
            el('p',{class:'pv-muted'},note.review==='version'?'Сохранённая версия изменилась. Сверьте её с черновиком.':
                check.issues.length?`Источники изменились. Найдено ${check.found} из ${check.expected}.`:'Готовый текст доступен для просмотра и копирования.'));
        const retry=button(note.checkpoint?'Повторить активацию':'Повторить сохранение / завершить',async()=>{
            if(retry.disabled)return;
            retry.disabled=true;
            try{this.e.assert(session);await this.act(()=>this.e.retryRecord(note.operationId));}
            finally{retry.disabled=false;}
        },true);
        card.append(retry);
        if(this.canRebind(note))card.append(button(entry.type==='summary'?'Выбрать диапазон заново':'Выбрать записи заново',()=>this.openRecoveryEditor(note,session,true)));
        card.append(button('Посмотреть незавершённый результат',()=>this.openRecoveryEditor(note,session)));
        return card;
    }
    async openRecoveryFor(operationId=null,entryId=null){
        const session=this.e.session(),notes=await this.e.recoveryItems(session);
        const note=notes.find(item=>operationId?item.operationId===operationId:entryId?item.entryId===entryId:item.intent!=='delete');
        if(note&&note.intent!=='delete')this.openRecoveryEditor(note,session);
        else this.showNotice('Незавершённого результата для просмотра нет.');
    }
    openRecoveryEditor(note,session,rebind=false){
        this.e.assert(session);
        const entry=note.archive.entries.find(item=>item.id===note.entryId),archive=this.e.archive(session);
        const {dialog,body}=this.makeDialog(rebind?'Новая привязка источников':'Незавершённый результат',true);
        const title=el('input',{value:entry.title,'aria-label':'Название черновика'}),text=el('textarea',{'aria-label':'Русский оригинал'},entry.text);
        title.readOnly=text.readOnly=!rebind;
        const english=entry.translation?el('textarea',{readonly:'true','aria-label':'Английский перевод'},entry.translation.text):null;
        const status=el('p',{class:'pv-warning',role:'status',hidden:true});
        const originalCheck=this.e.sourceCheck(note,archive,session.chat);
        body.append(el('p',{class:'pv-muted'},`Версия ${entry.version} · ${memoryVersion(entry).language} · Источники: ${originalCheck.found} из ${originalCheck.expected}`));
        if(originalCheck.issues.length){
            const names={missing:'не найден',changed:'изменён',ambiguous:'неоднозначен',range:'состав или порядок диапазона изменился'};
            const list=el('ul');
            for(const issue of originalCheck.issues){
                const child=archive.entries.find(item=>item.id===issue.id)??note.archive.entries.find(item=>item.id===issue.id);
                const label=issue.source?`Сообщение ${issue.source.index+1}`:child?entryDisplayTitle(child,archive.entries):'Входящая запись';
                list.append(el('li',{},`${label} · ${names[issue.reason]??'требует проверки'}`));
            }
            body.append(list);
        }
        const forms=el('div');
        body.append(forms,field('Название',title),field('Оригинал',text));
        if(english)body.append(field('English',english));
        const both=()=>[title.value,text.value,english?.value].filter(Boolean).join('\n\n');
        const actions=row(button('Скопировать',()=>copy(both())),button('Экспорт .txt',()=>download('pensieve-recovery.txt',both(),'text/plain')));
        body.append(status,actions);
        let binding;
        if(rebind&&entry.type==='summary'){
            const first=el('input',{type:'number',min:1,max:session.chat.length,value:entry.sources.length?entry.sources[0].index+1:''});
            const last=el('input',{type:'number',min:1,max:session.chat.length,value:entry.sources.length?entry.sources.at(-1).index+1:''});
            const difference=el('p',{class:'pv-muted'});
            const summarize=()=>{
                try{
                    const range=captureRange(session.chat,Number(first.value)-1,Number(last.value)-1);
                    const oldIds=new Set(entry.sources.map(source=>source.id));
                    difference.textContent=`Новый диапазон: ${range.length} сообщений. Совпадает по ID: ${range.filter(source=>oldIds.has(source.id)).length} из ${entry.sources.length}.`;
                }catch{difference.textContent='Выберите корректный диапазон сообщений.';}
            };
            first.oninput=last.oninput=summarize;summarize();
            const range=el('div',{class:'pv-range'});range.append(field('Первое сообщение',first),field('Последнее сообщение',last));
            forms.append(range,difference);
            binding=()=>({range:captureRange(session.chat,Number(first.value)-1,Number(last.value)-1)});
        }else if(rebind){
            const original=childrenIds(entry),available=archive.entries.filter(item=>item.type===LEVELS[entry.type].sourceType);
            const choices=original.filter(id=>available.some(item=>item.id===id)),difference=el('p',{class:'pv-muted'});
            const summarize=()=>{
                const titleFor=id=>{const item=available.find(candidate=>candidate.id===id);return item?entryDisplayTitle(item,archive.entries):'отсутствующая запись';};
                difference.textContent=`Было: ${original.map(titleFor).join(', ')}. Новый порядок: ${choices.map(titleFor).join(', ')||'не выбрано'}.`;
            };
            for(const item of available){
                const check=el('input',{type:'checkbox',checked:choices.includes(item.id)});
                check.onchange=()=>{if(check.checked)choices.push(item.id);else choices.splice(choices.indexOf(item.id),1);summarize();};
                forms.append(field(entryDisplayTitle(item,archive.entries),check));
            }
            forms.prepend(difference);summarize();
            binding=()=>({ids:[...choices]});
        }
        const execute=async(action,control)=>{
            if(control.disabled)return;
            control.disabled=true;status.hidden=true;
            try{this.e.assert(session);await action();dialog.close();await this.refresh(true);}
            catch(error){status.textContent=error.message;status.hidden=false;this.issue(error,{operation:'record-recovery',notify:false});}
            finally{control.disabled=false;}
        };
        const apply=button(rebind?'Подтвердить новую привязку':note.checkpoint?'Повторить активацию':'Повторить сохранение / завершить',()=>execute(()=>{
            if(!rebind)return this.e.retryRecord(note.operationId);
            const value=text.value===editorDisplay(entry.text)?entry.text:text.value;
            return this.e.rebindRecord(note.operationId,binding(),{title:title.value,text:value,translation:entry.translation},{session});
        },apply),true);
        actions.prepend(apply);
        if(!rebind&&this.canRebind(note))actions.append(button(entry.type==='summary'?'Выбрать диапазон заново':'Выбрать записи заново',()=>{
            dialog.close();this.openRecoveryEditor(note,session,true);
        }));
        actions.append(button('Закрыть',()=>dialog.close()));
        dialog.onclose=()=>dialog.remove();
        dialog.showModal();
    }
    updateMemorySelection() {
        const selected=this.chosen.length+this.chaptersChosen.length+this.volumesChosen.length;
        this.content.dataset.selecting=String(this.memorySelecting);
        this.memorySelectionToggle.setAttribute('aria-pressed',String(this.memorySelecting));
        this.memorySelectionCount.hidden=!this.memorySelecting;
        this.memorySelectionCount.disabled=!selected;
        this.memorySelectionCount.textContent=`Выбрано: ${selected}`;
    }
    showMemorySelection() {
        const session=this.renderSession;
        this.e.assert(session);
        const archive=this.e.archive(session),{dialog,body}=this.makeDialog('Выбранные записи',true);
        const close=()=>dialog.close();
        const update=()=>{
            body.replaceChildren();
            for(const type of ['summary','arc']){
                const section=this.assemblySelection(archive,type,update,{count:false,beforeGenerate:close});
                if(section)body.append(section);
            }
            if(this.volumesChosen.length){
                const list=el('ul');
                for(const entry of archive.entries.filter(entry=>this.volumesChosen.includes(entry.id)))list.append(el('li',{},entryDisplayTitle(entry,archive.entries)));
                body.append(el('strong',{},'Тома'),list);
            }
            const ids=new Set([...this.chosen,...this.chaptersChosen,...this.volumesChosen]);
            for(const bookmark of this.content.querySelectorAll('.pv-memory-bookmark')){
                bookmark.setAttribute('aria-checked',String(ids.has(bookmark.closest('[data-entry-id]').dataset.entryId)));
            }
            this.updateMemorySelection();
            if(!ids.size){close();return;}
            body.append(button('Снять весь выбор',()=>{
                this.chosen=[];this.chaptersChosen=[];this.volumesChosen=[];this.arcOrderManual=false;this.volumeOrderManual=false;
                update();
            }));
        };
        dialog.onclose=()=>dialog.remove();
        dialog.showModal();
        update();
    }
    promptChanges(id=this.previewPresetId){
        return Object.fromEntries(Object.keys(LEVELS).flatMap(type=>{
            const draft=this.promptDrafts?.get(JSON.stringify([type,id]));
            return draft?[[type,draft]]:[];
        }));
    }
    setPromptDraft(id,type,base,text){
        this.promptDrafts??=new Map();
        const key=JSON.stringify([type,id]);
        if(editorDisplay(base)===editorDisplay(text))this.promptDrafts.delete(key);
        else this.promptDrafts.set(key,{base:this.promptDrafts.get(key)?.base??base,text});
    }
    clearPromptDrafts(id){
        for(const type of Object.keys(LEVELS))this.promptDrafts?.delete(JSON.stringify([type,id]));
    }
    async leavePromptDraft(){
        if(this.promptSaving||this.promptDecision)return false;
        const id=this.previewPresetId;
        if(!Object.keys(this.promptChanges(id)).length)return true;
        this.promptDecision=true;
        try{
            const choice=await new Promise(resolve=>{
                const {dialog,body}=this.makeDialog('Есть несохранённые изменения');
                let result='stay';
                const choose=value=>{result=value;dialog.close();};
                body.append(el('p',{},'Что сделать с правками этого комплекта?'),
                    row(button('Сохранить и применить',()=>choose('apply'),true),button('Отменить изменения',()=>choose('discard')),button('Остаться',()=>choose('stay'))));
                dialog.onclose=()=>{dialog.remove();resolve(result);};dialog.showModal();
            });
            if(choice==='apply')return await this.applyViewedPreset(id);
            if(choice==='discard'){
                this.clearPromptDrafts(id);
                this.promptEditor?.reset();
                return true;
            }
            return false;
        }finally{this.promptDecision=false;}
    }
    async writePromptPresets(prompts){
        if(this.promptSaving)return false;
        this.promptSaving=true;
        const controls=[...this.content.querySelectorAll('button:enabled,select:enabled,textarea:enabled')];
        controls.forEach(control=>control.disabled=true);
        this.content.setAttribute('aria-busy','true');
        this.promptEditor?.update();
        try{
            await this.e.savePromptPresets(prompts);
            return true;
        }catch(error){
            this.issue(error,{code:'DATA-010',stage:'save',operation:'prompt-save',notify:false});
            this.showNotice('Не удалось подтвердить сохранение пресетов. Повторите попытку.');
            return false;
        }finally{
            this.promptSaving=false;
            controls.forEach(control=>control.disabled=false);
            this.content.removeAttribute('aria-busy');
            this.promptEditor?.update();
        }
    }
    async applyViewedPreset(id){
        if(this.promptSaving)return false;
        const settings=this.e.settings(),drafts=this.promptChanges(id);
        if(id===settings.prompts.summary.selected&&!Object.keys(drafts).length)return true;
        let candidate;
        try{candidate=preparePresetApplication(settings,id,drafts,()=>this.e.host.uuid());}
        catch(error){this.showNotice(error.message);return false;}
        if(!await this.writePromptPresets(candidate.prompts))return false;
        this.clearPromptDrafts(id);
        this.previewPresetId=candidate.preset.id;
        await this.render();
        this.showNotice(`Пресет «${candidate.preset.name}» применён.`);
        return true;
    }
    async updatePresetLibrary(edit,success){
        const settings=this.e.settings(),candidate={prompts:clone(settings.prompts),promptSetsVersion:settings.promptSetsVersion};
        let preset;
        try{preset=edit(candidate);}
        catch(error){this.showNotice(error.message);return;}
        if(!await this.writePromptPresets(candidate.prompts))return;
        if(preset)this.previewPresetId=preset.id;
        await this.render();
        if(success)this.showNotice(success);
    }
    promptsView() {
        const settings=this.e.settings(),type=this.promptTab,activeId=settings.prompts.summary.selected,presets=presetList(settings);
        const active=presets.find(p=>p.id===activeId);
        const viewed=presets.find(p=>p.id===this.previewPresetId)??active,id=viewed.id;
        this.previewPresetId=id;
        const preset=settings.prompts[type].presets.find(p=>p.id===id),draft=this.promptChanges(id)[type];
        const select=el('select',{'aria-label':'Пресет промпта'});
        presets.forEach(p=>select.append(el('option',{value:p.id},p.name)));select.value=id;
        select.onchange=async()=>{
            const next=select.value;select.value=id;
            if(next===id||!await this.leavePromptDraft())return;
            this.previewPresetId=next;this.showNotice('');await this.render();
        };
        const text=el('textarea',{'aria-label':`Промпт ${LEVELS[type].genitive}`,spellcheck:'false',class:'pv-prompt-text'},draft?.text??preset.text);
        const indicator=el('small',{class:'pv-draft-indicator',role:'status'},'Есть несохранённые изменения');
        const apply=iconButton('Сохранить и применить',()=>this.applyViewedPreset(id),'fa-floppy-disk',true);
        apply.classList.add('pv-preset-apply');
        const update=()=>{
            const changed=Object.keys(this.promptChanges(id)).length>0;
            indicator.hidden=!changed;
            apply.disabled=!!this.promptSaving||!changed&&id===activeId;
            apply.querySelector('span').textContent=this.promptSaving?'Сохранение…':'Сохранить и применить';
        };
        const changeText=value=>{text.value=value;this.setPromptDraft(id,type,preset.text,value);update();};
        text.addEventListener('input',()=>{this.setPromptDraft(id,type,preset.text,text.value);update();});
        this.promptEditor={update,reset:()=>{text.value=preset.text;update();}};
        update();
        const activeStatus=el('p',{class:'pv-preset-active',role:'status'});
        activeStatus.append(el('span',{class:'pv-preset-dot','aria-hidden':'true'}),el('span',{},'Активный пресет — '+active.name));
        const controls=row(
            iconButton('Создать пресет',async()=>{
                const name=await this.askText('Название нового пресета','');
                if(!name||!await this.leavePromptDraft())return;
                await this.updatePresetLibrary(s=>createPreset(s,name,()=>this.e.host.uuid(),{activate:false,source:this.previewPresetId}));
            },'fa-plus'),
            iconButton('Импорт пресета',async()=>{
                try{
                    const file=await readFile('.json,application/json');
                    if(!file||!await this.leavePromptDraft())return;
                    await this.updatePresetLibrary(s=>importPreset(s,file.text,()=>this.e.host.uuid(),{activate:false}),'Импортирован набор из трёх промптов.');
                }catch(error){this.issue(error,{code:'DATA-007',stage:'import',operation:'prompt-import'});}
            },'fa-file-import'),
            iconButton('Экспорт пресета',()=>fileTrace('prompt-export',()=>download('pensieve-prompt-preset.json',JSON.stringify(exportPreset(settings,id,this.promptChanges(id)),null,2))),'fa-file-export'));
        controls.classList.add('pv-preset-actions');
        const toolbar=el('div',{class:'pv-preset-toolbar'});
        const picker=el('span',{class:'pv-preset-picker'});
        picker.append(el('span',{class:'pv-preset-name','aria-hidden':'true'},viewed.name),
            el('i',{class:'fa-solid fa-chevron-down','aria-hidden':'true'}),select);
        toolbar.append(field('Пресет',picker),apply,activeStatus,controls);this.content.append(toolbar);
        const segments=row(...Object.entries(LEVELS).map(([t,level])=>button(`Промпт ${level.genitive}`,()=>{this.promptTab=t;return this.render();},this.promptTab===t)));
        segments.classList.add('pv-level-tabs','pv-prompt-tabs');this.content.append(segments);
        const editorHead=el('div',{class:'pv-prompt-heading'});
        editorHead.append(el('span',{},'Ваш промпт'),iconButton('Развернуть редактор',()=>this.expandPrompt(text),'fa-expand'));
        this.content.append(editorHead,indicator,field(`Ваш промпт ${LEVELS[type].genitive}`,text),
            el('p',{class:'pv-muted'},'Один пресет содержит промпты главы, части и тома. Markdown и {{макросы}} сохраняются буквально.'));
        const previous=button('Предыдущая версия',async()=>{
            if(!preset.history.length)return;
            if(await this.confirm('Восстановление промпта','Загрузить предыдущую версию в редактор?'))changeText(preset.history.at(-1));
        });
        previous.disabled=!preset.history.length;
        this.content.append(row(previous));
        const more=el('details',{class:'pv-preset-more'});more.append(el('summary',{},'Действия с пресетом'));
        const rename=button('Переименовать',async()=>{
            const name=await this.askText('Название пресета',preset.name);
            if(name)await this.updatePresetLibrary(s=>{renamePreset(s,id,name);return {id};});
        });
        const remove=button('Удалить пресет',async()=>{
            if(!await this.leavePromptDraft()||!await this.confirm('Удаление пресета','Удалить весь набор из трёх промптов?'))return;
            if(this.e.settings().prompts.summary.selected===id)return;
            await this.updatePresetLibrary(s=>{deletePreset(s,id);return {id:s.prompts.summary.selected};});
        });
        rename.disabled=id==='default';remove.disabled=id==='default'||id===activeId;
        more.append(row(rename,remove,button('Восстановить «Основной»',async()=>{
            if(!await this.leavePromptDraft())return;
            const originals=builtinPromptTexts(),groups=this.e.settings().prompts;
            this.previewPresetId='default';
            for(const t of Object.keys(LEVELS))this.setPromptDraft('default',t,groups[t].presets.find(p=>p.id==='default').text,originals[t]);
            await this.render();
        })));
        more.append(el('p',{class:'pv-muted'},'Правки «Основного» сохраняются в пользовательской копии. Для удаления активного пресета сначала примените другой.'),row(button('Импорт из .txt',async()=>{
            try{const f=await readFile('.txt,.md,text/plain');if(f)changeText(f.text);}
            catch(error){this.issue(error,{code:'DATA-007',stage:'import',operation:'prompt-import'});}
        }),button('Экспорт .txt',()=>fileTrace('prompt-export',()=>download(`pensieve-prompt-${type}.txt`,this.promptChanges(id)[type]?.text??preset.text,'text/plain')))));
        this.content.append(more);
    }

    expandPrompt(text) {
        const {dialog,body}=this.makeDialog('Редактор промпта');dialog.classList.add('pv-prompt-expanded');
        const area=el('textarea',{'aria-label':'Полный редактор промпта',spellcheck:'false'},text.value);
        body.append(area,button('Вернуться к промпту',()=>dialog.close(),true));
        dialog.onclose=()=>{text.value=area.value;text.dispatchEvent(new Event('input'));dialog.remove();};dialog.showModal();area.focus();
    }
    saveSettings() {this.e.host.context().saveSettingsDebounced();this.schedule();}
    themeChoices(settings){
        const group=el('div',{class:'pv-themes',role:'group','aria-labelledby':'pensieve-theme-label'});
        const choices=el('div',{class:'pv-theme-choices'});
        group.append(el('h4',{id:'pensieve-theme-label'},'Тема панели'),choices);
        for(const [id,theme] of Object.entries(PANEL_THEMES)){
            const control=button('',()=>{
                settings.theme=id;
                this.applyTheme();
                for(const choice of choices.children)choice.setAttribute('aria-pressed',String(choice===control));
                this.saveSettings();
            });
            control.className='pv-theme-choice';control.dataset.themeChoice=id;
            control.setAttribute('aria-pressed',String(panelTheme(settings.theme)===id));
            const thumbnail=el('img',{src:new URL('../assets/'+theme.image,import.meta.url).href,alt:'',width:1400,height:460});
            const label=el('span',{class:'pv-theme-label'}),words=el('span');
            words.append(el('strong',{},theme.name),el('small',{},theme.art));
            label.append(words,outlineIcon('check','pv-theme-check'));
            control.append(thumbnail,label);choices.append(control);
        }
        return group;
    }
    memoryPlacementView(section,settings) {
        section.classList.add('pv-memory-placement');
        const modes=[
            [-1,'Никуда (только макрос)'],
            [2,'Перед основным промптом'],
            [0,'После основного промпта'],
            [1,'Внутри чата'],
        ];
        const options=el('div',{class:'pv-placement-options',role:'radiogroup','aria-labelledby':'pv-placement-label'});
        const macro=el('div',{class:'pv-placement-card pv-placement-macro'});
        const automatic=el('div',{class:'pv-placement-card'});
        const inChat=el('div',{class:'pv-placement-card'});
        const automaticIcon=el('i',{'aria-hidden':'true'});
        const automaticHeading=el('h4');
        const automaticHelp=el('p',{class:'pv-muted'});
        const caption=el('div',{class:'pv-placement-caption'});
        caption.append(automaticIcon,el('span',{},'Автоматическая подстановка'));
        automatic.append(caption,automaticHeading,automaticHelp,
            el('p',{class:'pv-muted'},'Для этого режима макрос и настройка шаблона не нужны.'));

        const copyStatus=el('small',{role:'status'});
        const macroText='{{memory_echo}}';
        const copyButton=iconButton('Копировать',async()=>{
            await copy(macroText);
            if(!macro.hidden)copyStatus.textContent='Макрос скопирован.';
        },'fa-copy');
        const macroRow=el('div',{class:'pv-placement-macro-row'});
        macroRow.append(el('code',{},macroText),copyButton);
        macro.append(el('h4',{},'Макрос для пресета SillyTavern'),macroRow,
            el('p',{class:'pv-muted'},'Вставь макрос в свой пресет SillyTavern. Автоматической подстановки в этом режиме нет.'),copyStatus);

        const update=()=>{
            const position=Number(settings.position);
            macro.hidden=position!==-1;
            inChat.hidden=position!==1;
            automatic.hidden=position!==2&&position!==0;
            copyStatus.textContent='';
            if(!automatic.hidden){
                const before=position===2;
                automaticIcon.className='fa-solid '+(before?'fa-arrow-up':'fa-arrow-down');
                automaticHeading.textContent=modes.find(([value])=>value===position)[1];
                automaticHelp.textContent=before
                    ? 'Воспоминания автоматически добавляются перед основным промптом.'
                    : 'Воспоминания автоматически добавляются после основного промпта.';
            }
        };
        for(const [value,title] of modes){
            const radio=el('input',{type:'radio',name:'pensieve-memory-position',value,'aria-label':title});
            radio.checked=Number(settings.position)===value;
            radio.onchange=()=>{
                if(!radio.checked)return;
                settings.position=value;
                update();
                this.saveSettings();
            };
            const label=el('label');label.append(radio,el('span',{},title));options.append(label);
        }
        const depth=el('input',{id:'pv-placement-depth',type:'number',min:0,max:10000,step:1,value:settings.depth,'aria-describedby':'pv-placement-depth-help'});
        const depthHelp=el('p',{id:'pv-placement-depth-help',class:'pv-muted'},'Глубина 0 — после последнего сообщения, 1 — перед последним.');
        const depthStatus=el('small',{role:'status'});
        depth.onchange=()=>{
            const value=depth.valueAsNumber;
            if(!Number.isInteger(value)||value<0||value>10000){
                depth.value=settings.depth;
                depthStatus.textContent='Введите целое число от 0 до 10 000.';
                return;
            }
            depthStatus.textContent='';
            if(Number(settings.depth)===value)return;
            settings.depth=value;
            this.saveSettings();
        };
        const step=(sign,label,delta)=>{
            const control=button(sign,()=>{
                const value=Math.max(0,Math.min(10000,Number(settings.depth)+delta));
                if(!Number.isFinite(value))return;
                depth.value=String(value);
                depth.onchange();
            });
            control.setAttribute('aria-label',label);
            return control;
        };
        const depthControl=el('div',{class:'pv-placement-number'});
        depthControl.append(depth,step('−','Уменьшить глубину',-1),step('+','Увеличить глубину',1));
        const depthField=el('div');
        depthField.append(el('label',{for:'pv-placement-depth'},'Глубина'),depthControl);
        const role=el('select',{id:'pv-placement-role'});
        for(const [value,title] of [[0,'Система'],[1,'Пользователь'],[2,'Ассистент']])role.append(el('option',{value},title));
        role.value=settings.role;role.onchange=()=>{settings.role=Number(role.value);this.saveSettings();};
        const roleField=el('div');
        roleField.append(el('label',{for:'pv-placement-role'},'Роль сообщения'),role);
        const fields=el('div',{class:'pv-placement-fields'});
        fields.append(depthField,roleField);
        inChat.append(el('h4',{},'Параметры вставки в чат'),fields,depthHelp,depthStatus);
        update();
        section.append(el('p',{id:'pv-placement-label',class:'pv-placement-label'},'Куда вставлять память'),options,macro,automatic,inChat);
    }
    generationConnectionView(section,settings) {
        const engine=this.e, host=engine.host, connections=host.connections;
        if(!connections){section.hidden=true;return;}
        section.classList.add('pv-generation-connection');
        const mode=el('select',{'aria-label':'Подключение'}), profile=el('select',{'aria-label':'Профиль SillyTavern'});
        for(const [value,label] of Object.entries(CONNECTION_MODES))mode.append(el('option',{value},label));
        mode.value=connections.selection().mode;

        const current=el('p',{class:'pv-muted'},'Используется текущее подключение SillyTavern');
        const profileArea=el('div',{class:'pv-connection-fields'}), profileHint=el('p',{class:'pv-muted'});
        profileArea.append(field('Профиль SillyTavern',profile),profileHint,
            el('p',{class:'pv-muted'},'Новые профили создаются в API Connections SillyTavern.'));
        const status=el('p',{role:'status',class:'pv-connection-status'});
        let activeTest=null;
        const test=button('Проверить подключение',async()=>{
            if(activeTest){activeTest.abort();return;}
            if(engine.busy){status.textContent='Дождитесь окончания операции памяти.';return;}
            activeTest=new AbortController();
            status.textContent='';updateButtons();
            try{
                await host.testGenerationConnection(activeTest);
                if(mode.value!=='profile'||profile.value)status.textContent='Подключение работает';
            }catch(error){
                status.textContent=error.name==='AbortError'?'Проверка отменена.':
                    error.connectionFailure||error.name==='TimeoutError'?error.message:
                        'Не удалось выполнить запрос. Проверьте выбранное подключение в SillyTavern.';
            }finally{activeTest=null;updateButtons();}
        });
        section.append(el('p',{class:'pv-muted'},'Одно подключение для глав, частей, томов и перегенерации.'),
            field('Подключение',mode),current,profileArea,row(test),status);

        function updateButtons(){
            mode.disabled=!!activeTest;
            profile.disabled=!!activeTest||profile.options.length<2;
            test.disabled=!activeTest&&mode.value==='profile'&&!profile.value;
            test.textContent=activeTest?'Отменить проверку':'Проверить подключение';
        }

        function refreshProfiles(){
            if(mode.value==='profile'){
                const id=connections.selection().profileId;
                profile.replaceChildren(el('option',{value:''},'Выберите профиль'));
                profileHint.textContent='';
                try{
                    const choices=connections.profiles().slice().sort((a,b)=>a.name.localeCompare(b.name));
                    for(const {id,name} of choices)profile.append(el('option',{value:id},name));
                    if(choices.some(item=>item.id===id))profile.value=id;
                    else if(id)profileHint.textContent='Выбранный профиль недоступен. Выберите другой профиль в настройках.';
                    else if(!choices.length)profileHint.textContent='Нет сохранённых профилей.';
                }catch(error){profileHint.textContent=error.message;}
            }
            updateButtons();
        }

        const remember=(profileId=connections.selection().profileId)=>{
            settings.generationConnection={mode:mode.value,profileId};
            host.context().saveSettingsDebounced();
        };
        const update=()=>{
            current.hidden=mode.value!=='current';profileArea.hidden=!current.hidden;
            status.textContent='';
            refreshProfiles();
        };
        mode.onchange=()=>{remember();update();};
        profile.onchange=()=>{remember(profile.value);update();};
        this.refreshGenerationProfiles=()=>{if(section.isConnected)refreshProfiles();};
        update();
    }
    settingsView(archive) {
        const settings=this.e.settings();this.content.append(el('h3',{class:'pv-view-heading'},'Настройки'));
        const group=(title,target=this.content)=>{const section=el('fieldset',{class:'pv-setting-group'});section.append(el('legend',{},title));target.append(section);return section;};
        const connection=el('section',{class:'pv-setting-group',role:'group','aria-labelledby':'pv-generation-connection-title'});
        connection.append(el('h4',{id:'pv-generation-connection-title'},'Подключение для генерации'));
        this.content.append(connection);
        this.generationConnectionView(connection,settings);
        const basic=group('Основные настройки'),memory=el('div',{class:'pv-basic-options'}),messages=el('div',{class:'pv-basic-options'}),appearance=el('div',{class:'pv-basic-options'});messages.append(el('h4',{},'Создание глав'));appearance.append(el('h4',{},'Интерфейс'));basic.append(memory,messages,appearance);const placement=group('Подстановка памяти'),maintenance=el('details',{class:'pv-maintenance'});maintenance.append(el('summary',{},'Обслуживание'));this.content.append(maintenance);const archiveGroup=group('Резервные копии',maintenance);
        this.memoryPlacementView(placement,settings);
        const preview=el('input',{type:'checkbox',checked:settings.previewEpisodes,'aria-label':'Предпросмотр глав'});preview.onchange=()=>{settings.previewEpisodes=preview.checked;this.saveSettings();};const previewLabel=el('label');previewLabel.append(preview,document.createTextNode('Предпросмотр глав'));messages.append(previewLabel,el('p',{class:'pv-muted'},'Если выключено, новая глава сохраняется автоматически после генерации и проверки охвата. При предупреждении откроется черновик.'));
        for(const [key,title]of [['enabled','Включить расширение'],['inject','Внедрять активную память'],['exclude','Исключать обработанные сообщения после сохранения'],['collapse','Визуально сворачивать обработанные сообщения'],['showMessageLabels','Метки глав, частей и томов под сообщениями'],['pastNoteEnabled','Не акцентировать прошлые события без необходимости']]){
            const check=el('input',{type:'checkbox',checked:settings[key]});check.onchange=()=>{settings[key]=check.checked;this.saveSettings();this.refresh();};const l=el('label');l.append(check,document.createTextNode(title));(['enabled','inject'].includes(key)?memory:['exclude','collapse','showMessageLabels'].includes(key)?messages:appearance).append(l);
        }
        const limit=el('input',{type:'number',min:1,step:100,value:settings.tokenLimit});limit.onchange=()=>{if(Number.isFinite(Number(limit.value))&&Number(limit.value)>0){settings.tokenLimit=Math.floor(Number(limit.value));this.saveSettings();}else limit.value=settings.tokenLimit;};memory.append(field('Максимальный объём памяти, токенов',limit));
        const note=el('textarea',{class:'pv-short'},settings.pastNote);note.onchange=()=>{settings.pastNote=note.value;this.saveSettings();};appearance.append(field('Редактируемая пометка о прошлых событиях',note));
        appearance.append(this.themeChoices(settings));
        archiveGroup.append(el('p',{class:'pv-muted'},'Перед обновлением скачайте полную резервную копию памяти. Она включает архив, промпты и настройки.'));
        if(archive){const complete=el('section',{class:'pv-complete-backup'});complete.append(el('h4',{},'Резервная копия памяти'),el('p',{class:'pv-muted'},'Один JSON: все главы, части, тома, их связи, промпты и настройки. Копия восстанавливает память, а не удалённую переписку.'),row(iconButton('Экспортировать всё',()=>this.act(()=>this.exportFullBackup()),'fa-download',true),iconButton('Восстановить из копии',()=>this.readFullBackup(),'fa-upload')));archiveGroup.append(complete,el('p',{class:'pv-muted'},`Архив текущего чата: ${(bytes(archive)/1024).toFixed(1)} KiB. Резервная копия содержит личные тексты — храните её у себя.`));
        archiveGroup.append(row(button('Экспорт архива JSON',()=>fileTrace('backup-export',()=>download('pensieve-archive.json',JSON.stringify(exportArchive(this.e.archive()),null,2)))),button('Импорт архива JSON',()=>this.readFullBackup())));
        }else archiveGroup.append(el('p',{class:'pv-muted'},'Откройте сохранённый чат для экспорта, импорта и восстановления его архива. Общие настройки и промпты доступны без чата.'));
        archiveGroup.append(row(button('Экспорт промптов JSON',()=>fileTrace('prompt-export',()=>download('pensieve-prompts.json',JSON.stringify({format:'pensieve-prompts',version:1,prompts:settings.prompts},null,2)))),button('Импорт промптов JSON',()=>this.act(async()=>{
            const f=await readFile('.json');if(!f)return;const data=JSON.parse(f.text);if(data.format!=='pensieve-prompts'||data.version!==1)throw Error('Неверный формат файла промптов.');
            const result=clone(settings.prompts);
            for(const type of ['summary','arc','volume']){const g=data.prompts?.[type];if(type==='volume'&&!g)continue;if(!g||!Array.isArray(g.presets)||!g.presets.length||g.presets.length>100)throw Error('Неверный список пресетов.');const ids=new Set();result[type].presets=g.presets.map(p=>{if(typeof p.id!=='string'||!p.id||ids.has(p.id)||typeof p.name!=='string'||!p.name.trim()||typeof p.text!=='string')throw Error('Неверные поля пресета.');ids.add(p.id);return{id:p.id,name:p.name,text:p.text,history:Array.isArray(p.history)?p.history.filter(h=>typeof h==='string'):[]};});result[type].selected=ids.has(g.selected)?g.selected:result[type].presets[0].id;}
            if(await this.confirm('Импорт промптов','Добавить наборы пресетов из файла? Точные совпадения объединятся. Если в копии отсутствует промпт тома, используется текущий промпт тома.'))await this.e.savePromptPresets(mergePromptGroups(settings.prompts,result,{activate:false}));
        },{code:'DATA-007',stage:'import',operation:'prompt-import'}))));
        if(!archive){this.diagnosticsView?.settings(maintenance);return;}
        const recovery=el('details',{class:'pv-recovery'});recovery.append(el('summary',{},'Восстановление'));archiveGroup.append(recovery);
        if(archive.pending?.type==='backup')recovery.append(el('p',{class:'pv-muted'},'Завершение повторно проверит целую копию и выбранные промпты/настройки. «Оставить копию в архиве без активности» сохранит её тексты, отключит все записи и вернёт выбранные общие разделы в состояние до восстановления. Прежний архив после подтверждённой замены это действие не возвращает.'));
        recovery.append(button('Посмотреть незавершённый результат',()=>this.openRecoveryFor()));
        const retry=button('Повторить сохранение / завершить',()=>this.act(()=>this.e.recover('complete')));
        const cancel=button(archive.pending?.type==='backup'?'Оставить копию в архиве без активности':'Вернуть исходники незавершённой операции',()=>this.act(async()=>{
            if(!await this.confirm('Подтвердить восстановление?',archive.pending?.type==='backup'
                ?'Копия останется в архиве без активности. Общие настройки вернутся к состоянию до восстановления.'
                :'Будут отменены только подтверждённые изменения этой операции. Сообщения, скрытые вручную или другой записью, останутся скрыты.',this.e.session()))return;
            const result=await this.e.recover('restore');
            if(result?.status==='canceled')this.showNotice(cancel.dataset.deletion==='true'?'Удаление отменено. Глава сохранена.':'Неподтверждённое изменение главы отменено.');
            else if(cancel.dataset.deletion==='true'&&result?.status==='saved')this.showNotice('Сервер уже подтвердил удаление главы.');
            else if(cancel.dataset.chapterEdit==='true'&&result?.status==='saved')this.showNotice('Сервер уже подтвердил сохранение главы.');
        }));
        recovery.append(row(retry,cancel));
        const session=this.e.optionalSession();
        if(session)this.e.recoveryItems(session).then(items=>{
            if(!recovery.isConnected)return;
            for(const note of items.filter(item=>item.intent!=='delete'))recovery.append(this.recoveryCard(note,session));
        }).catch(()=>{});
        if(session)this.e.pendingReceipt(session).then(note=>{
            if(!recovery.isConnected)return;
            if(note?.intent==='delete'){
                retry.textContent='Проверить и завершить удаление главы';
                cancel.textContent='Проверить и отменить удаление';
                cancel.dataset.deletion='true';
            }else if(this.e.isChapterEditReceipt(note)){
                retry.textContent='Проверить и завершить сохранение главы';
                cancel.textContent='Проверить и отменить изменение главы';
                cancel.dataset.chapterEdit='true';
            }
        }).catch(()=>{});
        this.diagnosticsView?.settings(maintenance);
    }
    chapterBackupButton(session){
        return button('Скачать резервную копию',()=>this.act(()=>this.exportFullBackup({session})));
    }
    async exportFullBackup({session=this.e.session()}={}) {
        this.e.assert(session);const file=createBackup(this.e.archive(session),this.e.settings(),{key:session.key,name:String(this.e.host.context().chatId)}),date=new Date(),stamp=[date.getFullYear(),String(date.getMonth()+1).padStart(2,'0'),String(date.getDate()).padStart(2,'0')].join('-');
        download(`Omut_Pamyati_${stamp}.json`,JSON.stringify(file,null,2));
    }
    async readFullBackup() {
        return this.act(async()=>{const session=this.e.session(),file=await readFile('.json,application/json');if(!file)return;this.e.assert(session);this.restoreBackupDialog(parseBackup(file.text),session);},{code:'DATA-007',stage:'import',operation:'backup-import'});
    }
    restoreBackupDialog(file,session) {
        this.e.assert(session);const {dialog,body}=this.makeDialog('Восстановление памяти',true);dialog.classList.add('pv-backup-dialog');
        this.backupDialog=dialog;dialog.pensieveMinimizeForError=()=>{dialog.pensieveRetained=true;if(dialog.open)dialog.close();const reopen=()=>{if(dialog.isConnected&&!dialog.open)dialog.showModal();};reopen.target=dialog;return reopen;};
        const counts=Object.entries(LEVELS).map(([type,level])=>`${level.plural}: ${file.archive.entries.filter(e=>e.type===type).length}`).join(' · '),preview=el('p',{class:'pv-muted'});
        body.append(el('h3',{},'Найдено: '+counts),preview,el('p',{class:'pv-muted'},'Копия не восстанавливает исходную переписку. Чужие диапазоны останутся историческими сведениями и не будут управлять сообщениями этого чата.'));
        const mode=el('select',{'aria-label':'Способ восстановления'});mode.append(el('option',{value:'merge'},'Объединить с существующими'),el('option',{value:'replace'},'Заменить архив из резервной копии'));body.append(field('Способ восстановления',mode));
        const check=(name,disabled=false)=>{const input=el('input',{type:'checkbox','aria-label':name});input.dataset.unavailable=String(disabled);input.disabled=disabled;const label=el('label');label.append(input,document.createTextNode(name));body.append(label);return input;};
        const active=check('Восстановить активные записи',!!file.source.hadPendingOperation),prompts=check('Восстановить промпты из копии',!file.prompts),settings=check('Восстановить общие настройки из копии',!file.settings);
        body.append(el('p',{class:'pv-muted'},'По умолчанию новые записи останутся в архиве. Активность проверяется по пересечениям и лимиту. Промпты и общие настройки используются и другими чатами — они изменятся только при выбранных флажках.'));
        if(file.source.hadPendingOperation)body.append(el('p',{class:'pv-warning'},'Копия сделана при незавершённой операции. Сначала восстановите её без активности.'));
        const replacement=el('div',{class:'pv-warning',hidden:'true'}),ack=el('input',{type:'checkbox','aria-label':'Подтверждаю замену текущего архива'}),ackLabel=el('label'),exportCurrent=button('Сохранить текущую копию',()=>this.act(()=>{this.e.assert(session);return this.exportFullBackup();}));ackLabel.append(ack,document.createTextNode('Подтверждаю замену текущего архива'));replacement.append(el('p',{},'Замена удалит текущие записи из архива этого чата. Сначала можно сохранить их отдельную копию.'),exportCurrent,ackLabel);body.append(replacement);
        const status=el('p',{role:'status'}),cancel=button('Отмена',()=>{if(!applying){dialog.pensieveRetained=false;dialog.close();}}),close=dialog.querySelector('.pv-header button');body.append(status);let applying=false,planError=false;
        const save=button('Восстановить память',async()=>{
            if(applying||planError||mode.value==='replace'&&!ack.checked)return;
            const options={mode:mode.value,activate:active.checked,restorePrompts:prompts.checked,restoreSettings:settings.checked};
            applying=true;update();status.textContent='Проверка и восстановление… Дождитесь завершения; окно можно закрыть после результата.';
            try{this.e.assert(session);const result=await this.e.restoreBackup(file,options,session);dialog.pensieveRetained=false;dialog.close();this.e.host.notify('success',`Память восстановлена. Новых записей: ${result.added}; уже существовали: ${result.skipped}.`);await this.refresh(true);}
            catch(error){status.textContent=this.issue(error,{code:'DATA-009',stage:'restore',operation:'backup-restore',severity:'error'});save.textContent='Повторить проверку и восстановить';}
            finally{applying=false;update();}
        },true);
        const update=()=>{
            replacement.hidden=mode.value!=='replace';save.disabled=applying||planError||mode.value==='replace'&&!ack.checked;
            for(const control of [mode,ack,cancel,close,exportCurrent])control.disabled=applying;
            for(const control of [active,prompts,settings])control.disabled=applying||control.dataset.unavailable==='true';
        };
        const planMode=()=>{
            try{const plan=planRestore(this.e.archive(session),file,{targetKey:session.key,mode:mode.value,uuid:()=>this.e.host.uuid(),chat:this.e.host.context().chat});preview.textContent=`Новых: ${plan.added} · Уже есть: ${plan.skipped} · Отличаются от текущих: ${plan.conflicts}. При объединении существующие тексты сохраняются.`;planError=false;}
            catch(error){preview.textContent=this.issue(error,{code:'DATA-009',stage:'restore',operation:'backup-restore'});planError=true;}
            update();
        };
        mode.onchange=planMode;ack.onchange=update;body.append(row(save,cancel));dialog.oncancel=event=>{if(applying)event.preventDefault();else dialog.pensieveRetained=false;};dialog.onclose=()=>{if(!dialog.open&&!dialog.pensieveRetained){dialog.remove();this.diagnosticsView?.forgetOperation(dialog);if(this.backupDialog===dialog)this.backupDialog=null;}};planMode();dialog.showModal();
    }
    makeDialog(title,chatScoped=false) {
        const dialog=el('dialog',{class:'pensieve pv-editor','data-theme':panelTheme(this.e.settings().theme)});
        if(chatScoped)dialog.dataset.chatScoped='true';
        const head=el('header',{class:'pv-header'}),close=button('×',()=>{if(dialog.dispatchEvent(new Event('cancel',{cancelable:true})))dialog.close();});close.classList.add('pv-icon');close.setAttribute('aria-label','Закрыть окно');head.append(el('h2',{},title),close);dialog.setAttribute('aria-label',title);const body=el('div',{class:'pv-content'});dialog.append(head,body);document.body.append(dialog);return {dialog,body};
    }
    confirm(title,message,session=null,confirmLabel='Подтвердить',extraAction=null) {
        return new Promise(resolve=>{const {dialog,body}=this.makeDialog(title,!!session);body.append(el('p',{},message));if(extraAction)body.append(extraAction);body.append(row(button('Отмена',()=>dialog.close()),button(confirmLabel,()=>{dialog.returnValue='yes';dialog.close();},true)));dialog.onclose=()=>{const yes=dialog.returnValue==='yes';dialog.remove();resolve(yes);};dialog.showModal();});
    }
    askText(title,value) {
        return new Promise(resolve=>{const {dialog,body}=this.makeDialog(title),input=el('input',{value,'aria-label':title});body.append(input,row(button('Сохранить',()=>{dialog.returnValue='yes';dialog.close();},true),button('Отмена',()=>dialog.close())));dialog.onclose=()=>{const result=dialog.returnValue==='yes'?input.value.trim():null;dialog.remove();resolve(result);};dialog.showModal();input.focus();});
    }
    importMode(session=null) {
        return new Promise(resolve=>{const {dialog,body}=this.makeDialog('Импорт архива',!!session);body.append(el('p',{},'Объединить с текущим архивом или заменить его? Импорт не исключает сообщения.'),row(button('Объединить',()=>{dialog.returnValue='merge';dialog.close();},true),button('Заменить',()=>{dialog.returnValue='replace';dialog.close();}),button('Отмена',()=>dialog.close())));dialog.onclose=()=>{const mode=['merge','replace'].includes(dialog.returnValue)?dialog.returnValue:null;dialog.remove();resolve(mode);};dialog.showModal();});
    }
    textDialog(title,text) {const {dialog,body}=this.makeDialog(title);const area=el('textarea',{readonly:'true','aria-label':title},text);body.append(area,row(button('Скопировать',()=>this.act(()=>copy(text))),button('Закрыть',()=>dialog.close())));dialog.onclose=()=>dialog.remove();dialog.showModal();}
    generateCapturedRange(session,range,options={}) {
        this.e.assert(session);
        const resolve=source=>{
            const matches=session.chat.flatMap((message,index)=>(source.id?message.extra?.[KEY]?.id===source.id:message===source.ref)?[index]:[]);
            return matches.length===1?matches[0]:-1;
        };
        const first=resolve(range[0]),last=resolve(range.at(-1));
        if(first<0||last<first)throw Error('Выбранная граница удалена, изменила порядок или неоднозначна. Укажите её заново.');
        return this.e.generateSummary(first,last,options);
    }
    async generating(fn,options={}) {
        const session=this.e.session();
        this.generationView??=new GenerationView(this.e,{
            makeDialog:(...args)=>this.makeDialog(...args),preview:draft=>{const done=this.preview(draft);return {done,dialog:this.editor};},
            onSaved:async draft=>{await this.episodeSaved(draft);this.postSaveRefresh();},
            onError:record=>{if(record)this.diagnosticsView?.show(record);},
            onMinimize:(explicit=true)=>{if(explicit&&this.panel?.open)this.minimize();if(this.restoreDock&&this.windowState==='minimized')this.restoreDock.hidden=true;},
            onClear:job=>{this.diagnosticsView?.forgetOperation(job);this.lastMinimizedOperation=!!job.windowHidden;this.syncOperationDock();},
        });
        return this.generationView.generate(fn,options);
    }
    summaryEditor({text,translation:initial,session,entryId,version,type,number,editable,canTranslate=()=>true,onUpdate=()=>{}}) {
        const element=el('div',{class:'pv-summary-editor'});
        const english=el('textarea',{'aria-label':'Английский перевод'});english.readOnly=true;
        const sourceField=field(editable?'Текст — можно отредактировать':'Текст',text),englishField=field('English',english);
        const originalTab=button('Оригинал',()=>show('original')),englishTab=button('English',()=>show('en'));
        const tabs=row(originalTab,englishTab);tabs.classList.add('pv-summary-tabs');tabs.setAttribute('role','group');tabs.setAttribute('aria-label','Язык сводки');
        const note=el('p',{class:'pv-muted'}),metrics=el('p',{class:'pv-muted'}),status=el('p',{role:'status'});
        let baseline=text.value,original=text.value,translation=initial&&{...initial};
        let view=translation?.language==='en'&&currentTranslation({text:original,translation})?'en':'original';
        let locked=false,running=false,closed=false,tokenTimer,tokenEpoch=0,cancellation=false;
        const translate=button('Перевести на английский',async()=>{
            if(running){cancellation=true;this.e.cancel();return;}
            if(translate.disabled||closed)return;
            running=true;cancellation=false;status.textContent='Перевожу актуальный текст сводки…';paint();onUpdate();
            const source=sourceText();
            try{
                const result=await this.e.translateSummary(source,{session,entryId,version,type,number});
                if(closed||cancellation||!element.isConnected||source!==sourceText())return;
                if(result){translation={...result};status.textContent='Перевод готов. Выберите язык перед сохранением.';}
                else status.textContent='Текст уже на английском или перевод совпадает с оригиналом.';
            }catch(error){
                if(!closed){
                    const code=errorMeta(error).code;
                    const report=this.e.host.report?.(error,{operation:'translate',notify:false});
                    status.textContent=cancellation?'Перевод отменён.':['GEN-007','GEN-009'].includes(code)?
                        'Перевод не завершён. Исходный текст сохранён.':(report?describeError(report).brief:'Перевод не выполнен. Попробуйте ещё раз.');
                }
            }finally{
                running=false;paint();onUpdate();
                if(!closed)recount();
            }
        });
        const sourceText=()=>text.value===baseline?original:text.value;
        const fresh=()=>currentTranslation({text:sourceText(),translation});
        function show(which){view=which;paint();onUpdate();}
        function paint(){
            const source=sourceText(),language=originalLanguage(source);
            originalTab.textContent=language==='en'?'English':language==='ru'||/[А-Яа-яЁё]/u.test(source)?'Русский':'Оригинал';
            originalTab.setAttribute('aria-pressed',String(view==='original'));englishTab.setAttribute('aria-pressed',String(view==='en'));
            originalTab.disabled=englishTab.disabled=locked||running;
            tabs.hidden=!translation;
            sourceField.hidden=view==='en';englishField.hidden=view!=='en';
            if(english.value!==translation?.text)english.value=translation?.text??'';
            text.readOnly=!editable||locked||running;
            note.textContent=translation&&!fresh()?'Оригинал изменился. Обновите перевод или сохраните оригинал для памяти.':'';
            translate.hidden=!editable||language==='en'&&!running;
            translate.disabled=!running&&(locked||!sourceText().trim()||!canTranslate());
            translate.textContent=running?'Отменить перевод':translation?'Обновить английский перевод':'Перевести на английский';
        }
        const recount=()=>{
            clearTimeout(tokenTimer);
            const epoch=++tokenEpoch,source=sourceText(),other=translation?.text,valid=fresh();
            metrics.textContent='';
            if(!source.trim())return;
            tokenTimer=setTimeout(async()=>{
                try{
                    const [a,b]=await Promise.all((other?[source,other]:[source]).map(value=>this.e.estimateMemoryText(value)));
                    if(closed||epoch!==tokenEpoch||!element.isConnected)return;
                    this.e.assert(session);
                    const n=x=>x.toLocaleString('ru-RU',{maximumFractionDigits:1});
                    const first=originalTab.textContent;
                    const delta=a-b;
                    const difference=!valid||b===undefined?'':delta===0?' · Разницы нет':
                        ` · ${delta>0?'Экономия':'Увеличение'} ≈ ${n(Math.abs(delta))} токенов${a>0?` (${n(100*Math.abs(delta)/a)}%)`:''}`;
                    metrics.textContent=`${first}: ≈ ${n(a)} токенов${b===undefined?'':` · English: ≈ ${n(b)} токенов`}${difference}`;
                }catch{}
            },220);
        };
        text.addEventListener('input',()=>{paint();recount();onUpdate();});
        element.append(tabs,sourceField,englishField,note,metrics,translate,status);
        paint();recount();
        return {
            element,sourceText,currentText:()=>view==='en'?english.value:sourceText(),
            get running(){return running;},
            get canSave(){return view!=='en'||fresh();},
            get languageLabel(){return view==='en'?'English':originalTab.textContent;},
            value:()=>translation?{...translation,language:view==='en'&&fresh()?'en':'original'}:undefined,
            lock(value){locked=value;paint();},
            replace(value){text.value=value;baseline=text.value;original=value;view='original';translation=undefined;status.textContent='';paint();recount();},
            close:()=>{closed=true;tokenEpoch++;clearTimeout(tokenTimer);if(running)this.e.cancel();},
        };
    }
    preview(draft) {
        return new Promise(resolve=>{
        const replacement=!!draft.replaceId;
        const heading=replacement?`Перегенерация ${LEVELS[draft.type].genitive}${draft.type==='summary'?` №${draft.chapterNumber}`:''}`:draft.restoreNumber!=null?`Воссоздание главы №${draft.restoreNumber}`:`Предварительный просмотр ${LEVELS[draft.type].genitive}`;
        const {dialog,body}=this.makeDialog(heading,true);this.editor=dialog;
        if(replacement){
            const index=hierarchyIndex(this.e.archive(draft.session).entries),entry=index.byId.get(draft.replaceId);
            if(entry&&index.ancestors(entry).length)body.append(el('p',{class:'pv-warning'},'Связанные части и тома получат отметку «Требует проверки». Их тексты останутся прежними.'));
        }
        if(draft.ambiguousChapterSlot)body.append(el('p',{class:'pv-warning'},`Порядок относительно других глав неоднозначен. Сохранение подтвердит прежний номер ${draft.restoreNumber}.`));
        const title=el('input',{value:draft.title,'aria-label':'Название воспоминания'}),text=el('textarea',{'aria-label':'Текст воспоминания'},draft.text);
        const newer=el('div'),older=el('div'),scroll={old:0,new:0};let version='new';
        const incomplete=()=>draft.truncated||draft.interrupted||draft.synthesisFailed;
        const entries=this.e.archive(draft.session).entries, saved=draft.replaceId&&entries.find(entry=>entry.id===draft.replaceId);
        const number=Number(entryNumber(saved||draft,entries))||null;
        const editor=this.summaryEditor({text,session:draft.session,type:draft.type,number,entryId:draft.replaceId,version:draft.replaceVersion,editable:true,
            canTranslate:()=>!incomplete()&&!draft.commitId,onUpdate:()=>update()});
        newer.append(field('Название',title),editor.element);
        let originalEditor;
        if(replacement){
            const original=draft.original??this.e.archive(draft.session).entries.find(e=>e.id===draft.replaceId);
            if(original){
                originalEditor=this.summaryEditor({text:el('textarea',{'aria-label':'Текст старой сводки'},original.text),
                    translation:original.translation,session:draft.session,editable:false});
                older.append(el('p',{class:'pv-muted'},original.title),originalEditor.element);
            }
        }
        const showVersion=which=>{scroll[version]=body.scrollTop;version=which;update();body.scrollTop=scroll[version];};
        const oldTab=button('Старая сводка',()=>showVersion('old')),newTab=button('Новая сводка',()=>showVersion('new'));
        const versions=row(oldTab,newTab);versions.classList.add('pv-summary-tabs');versions.setAttribute('role','group');versions.setAttribute('aria-label','Версия сводки');versions.hidden=!originalEditor;
        body.append(versions,older,newer);
        const warning=el('p',{class:'pv-warning',role:'status'}),coverage=el('p',{role:'status'});
        const notice=el('p',{role:'status'});body.prepend(warning,coverage);body.append(notice);let saving=false,generating=false,finished=false;
        const owned=()=>this.generationView?.job?.draft===draft?this.generationView.job:null;const previewJob=owned();if(previewJob)previewJob.previewStatus=notice;
        const finish=()=>{if(finished)return;finished=true;editor.close();originalEditor?.close();dialog.remove();if(this.editor===dialog)this.editor=null;resolve(dialog.savedEntry??null);};
        const minimize=button('−',()=>{const job=owned();if(job)this.generationView.minimize(job);});minimize.className='pv-icon';minimize.setAttribute('aria-label','Свернуть окно воспоминания');dialog.querySelector('.pv-header button').before(minimize);
        const update=()=>{
            const old=version==='old',busy=saving||generating||editor.running;
            older.hidden=!old;newer.hidden=old;
            oldTab.setAttribute('aria-pressed',String(old));newTab.setAttribute('aria-pressed',String(!old));
            oldTab.disabled=newTab.disabled=busy||!!draft.commitId;
            title.readOnly=replacement||busy||!!draft.commitId;
            editor.lock(saving||generating||!!draft.commitId);
            const reason={length:'Модель достигла выходного лимита.',timeout:'Сервер не ответил вовремя.',error:'Запрос не завершился.',interrupted:'Модель или подключение прервали ответ.','stop-sequence':'Модель остановилась на стоп-последовательности.','no-progress':'Продолжение повторило уже полученный текст.'}[draft.finish];
            warning.textContent=[draft.truncated?['Генерация завершилась не полностью. Проверьте результат перед сохранением.',reason,'Полученный текст доступен в черновике.'].filter(Boolean).join(' '):'',
                draft.synthesisFailed?'Автоматическое объединение не завершилось. Черновик содержит промежуточные сводки в порядке событий.':'',
                draft.reasoningAmbiguous?'Проверьте разметку рассуждений в ответе.':''].filter(Boolean).join(' ');
            warning.hidden=old||!warning.textContent;
            const findings=draft.coverage?.missing??[],status=draft.coverage?.status,edited=editorDisplay(draft.text)!==text.value;
            const positions=findings.slice(0,4).map(item=>`№${item.position} (${OMISSION_KINDS[item.kind]})`).join(', ');
            const coverageText=status==='possible-omission'?`Сводка могла пропустить часть исходных событий. Рекомендуется проверить её полноту. ${draft.type==='summary'?'Сообщения':'Исходные записи'} ${positions}.`:
                status==='unavailable'?'Автоматическая проверка охвата не завершилась. Сверьте сводку с исходными событиями.':
                status==='no-omissions-found'?'Автоматическая проверка не обнаружила значимых пропусков.':'';
            coverage.className=['possible-omission','unavailable'].includes(status)?'pv-warning':'pv-muted';
            coverage.textContent=coverageText+(coverageText&&edited?' Проверка относилась к версии до правок.':'');
            coverage.hidden=old||!coverage.textContent;
            const chosen=editor.value()?' · '+editor.languageLabel:'';
            save.textContent=draft.commitId?'Повторить проверку сохранения':replacement?'Заменить сводку'+chosen:
                draft.truncated?'Сохранить неполный текст':draft.restoreNumber!=null?`Сохранить главу №${draft.restoreNumber}`+chosen:'Сохранить'+chosen;
            save.hidden=old;
            save.disabled=busy||!editor.canSave||replacement&&incomplete();
            recoveryLink.hidden=!draft.operationId||(!draft.commitId&&!notice.textContent);
            recoveryLink.disabled=busy;
            leave.hidden=!replacement||!!draft.commitId;
            leave.disabled=busy;
            regen.hidden=old;regen.disabled=busy||!!draft.commitId;
            more.hidden=old||!draft.truncated||!draft.generationBatch;more.disabled=regen.disabled;
        };
        const save=button('Сохранить',async()=>{
            if(save.disabled||save.hidden)return;
            saving=true;update();const job=owned();if(job){job.previewError='';job.previewSaving=true;this.generationView.paint(job);}
            try{const saved=await this.e.saveDraft(draft,{title:title.value,text:editor.sourceText(),translation:editor.value()});await this.episodeSaved(draft);dialog.savedEntry=saved;if(dialog.open)dialog.close();else finish();this.postSaveRefresh();this.showNotice('Воспоминание сохранено.');}
            catch(error){notice.textContent=this.issue(error,{severity:'error'});if(job)job.previewError=notice.textContent;}
            finally{saving=false;update();if(job){job.previewSaving=false;this.generationView.paint(job);}}
        },true);
        const generate=async continuation=>{
            if(saving||generating||editor.running||draft.commitId)return;
            generating=true;update();notice.textContent=continuation?'Продолжаю сводку…':'Повторяю генерацию…';
            try{
                if(finished)return;
                if(continuation)await this.e.continueDraft(draft,editor.sourceText());else await this.e.regenerate(draft);
                if(!finished)editor.replace(draft.text);
                notice.textContent='';
            }catch(error){notice.textContent=this.issue(error,{severity:'error'});}
            finally{generating=false;update();}
        };
        const regen=button('Повторить генерацию',()=>generate(false)),more=button('Продолжить генерацию',()=>generate(true));
        const leave=button('Оставить исходную сводку',()=>dialog.close());
        const recoveryLink=button('Открыть восстановление',()=>this.openRecoveryFor(draft.operationId));
        const actions=row(save,recoveryLink,leave,more,regen,button('Скопировать',()=>this.act(()=>copy((version==='old'?originalEditor:editor).currentText()))),button('Отменить генерацию',()=>{if(generating)this.e.cancel();}),button('Отмена',()=>{if(saving){minimize.click();return;}if(generating)this.e.cancel();dialog.close();}));
        if(draft.type==='summary'&&(replacement||draft.restoreNumber!=null))actions.append(this.chapterBackupButton(draft.session));
        body.append(actions);update();
        dialog.oncancel=event=>{if(saving){event.preventDefault();minimize.click();}else if(this.e.busy)this.e.cancel();};dialog.onclose=()=>{if(dialog.pensieveMinimizeClosures){dialog.pensieveMinimizeClosures--;return;}finish();};dialog.showModal();
        });
    }
    openRecordPage(title,key,render){
        const session=this.e.session();
        let viewer=this.recordViewer;
        if(!viewer?.dialog.open){
            const {dialog,body}=this.makeDialog(title,true);
            viewer={dialog,body,session,pages:[],frames:new Map()};this.recordViewer=viewer;
            dialog.onclose=()=>{dialog.remove();if(this.recordViewer===viewer)this.recordViewer=null;};
            dialog.showModal();
        }
        this.e.assert(viewer.session);
        const current=viewer.pages.at(-1);
        if(current?.key===key)return viewer;
        if(current)current.scroll=viewer.body.scrollTop;
        let frame=viewer.frames.get(key),previous=viewer.pages.indexOf(frame);
        if(previous>=0)viewer.pages.length=previous+1;
        else{
            if(!frame){const content=el('div',{class:'pv-record-page'});frame={key,title,content,scroll:0};viewer.frames.set(key,frame);render(viewer.dialog,content);}
            viewer.pages.push(frame);
        }
        this.paintRecordPage(viewer);
        return viewer;
    }
    paintRecordPage(viewer){
        const page=viewer.pages.at(-1);
        viewer.dialog.querySelector('.pv-header h2').textContent=page.title;
        viewer.dialog.setAttribute('aria-label',page.title);
        viewer.body.replaceChildren();
        if(viewer.pages.length>1)viewer.body.append(button('← Назад',()=>{page.scroll=viewer.body.scrollTop;viewer.pages.pop();this.paintRecordPage(viewer);}));
        viewer.body.append(page.content);viewer.body.scrollTop=page.scroll;
    }
    editEntry(entry,editable) {
        const session=this.e.session(),archive=this.e.archive(session);
        return this.openRecordPage(editable?'Редактирование воспоминания':entryDisplayTitle(entry,archive.entries),`entry:${entry.id}:${editable}`,(dialog,body)=>{
        const title=el('input',{value:entry.title,'aria-label':'Название записи'}),text=el('textarea',{'aria-label':'Текст записи'},entry.text);title.readOnly=text.readOnly=!editable;
        let saving=false;
        const editor=this.summaryEditor({text,translation:entry.translation,session,entryId:entry.id,version:entry.version,type:entry.type,
            number:Number(entryNumber(entry,archive.entries))||null,editable,onUpdate:()=>updateSave()});
        dialog.addEventListener('close',editor.close,{once:true});
        body.append(field('Название',title),editor.element);
        const range=this.sourceRanges?.get(entry.id),details=el('div',{class:'pv-record-info'}),state=this.viewState?.byId.get(entry.id);
        const info=el('p',{class:'pv-muted'},`${range?`${range.historical?'Исторические сообщения':'Сообщения'} ${range.start+1}–${range.end+1}`:'Порядок источников требует проверки'} · Версия ${entry.version}`);details.append(info);
        if(hasDetachedSources(entry))details.append(el('p',{class:'pv-muted'},'Исторический диапазон из резервной копии. Исходники не привязаны к текущему чату.'));
        if(state)details.append(el('p',{class:'pv-status-note'},[state.label,state.note].filter(Boolean).join(' · ')));body.prepend(details);
        body.append(button(`Перегенерировать ${{summary:'главу',arc:'часть',volume:'том'}[entry.type]}`,()=>this.act(()=>this.regenerateEntry(entry))));
        if(entry.type!=='summary')body.append(button('Показать содержимое',()=>{this.e.assert(session);this.showContents(entry);}));
        for(const parent of state?.ancestors??[])body.append(button(relationLabel(parent,archive.entries),()=>{this.e.assert(session);this.editEntry(parent,false);}));
        const status=el('p',{role:'status'});body.append(status);
        const recoveryLink=button('Открыть восстановление',()=>this.openRecoveryFor(null,entry.id));
        recoveryLink.hidden=true;
        const syncRecoveryLink=()=>this.e.recoveryItems?.(session).then(items=>{
            recoveryLink.hidden=!items.some(note=>note.entryId===entry.id&&note.intent!=='delete');
        }).catch(()=>{});
        syncRecoveryLink();
        const save=button('Сохранить изменения',async()=>{
            if(save.disabled)return;
            saving=true;updateSave();
            try{
                this.e.assert(session);
                await this.e.edit(entry.id,{title:title.value,text:editor.sourceText(),translation:editor.value()},{session,version:entry.version});
                dialog.close();await this.refresh(true);
            }catch(error){status.textContent=this.issue(error,{severity:'error'});syncRecoveryLink();}
            finally{saving=false;updateSave();}
        },true);
        const updateSave=()=>{
            save.disabled=saving||editor.running||!editor.canSave;
            save.textContent='Сохранить изменения · '+editor.languageLabel;
            title.readOnly=!editable||save.disabled;
            editor.lock(saving);
        };
        if(editable)body.append(save);
        body.append(recoveryLink);
        updateSave();
        if(entry.history.length) {
            const versions=el('select',{'aria-label':'Предыдущая версия'});entry.history.forEach((h,i)=>versions.append(el('option',{value:i},`Версия ${h.version} — ${h.title}`)));
            const historyActions=row(button('Посмотреть версию',()=>{
                const h=entry.history[Number(versions.value)];
                this.openRecordPage(`Версия ${h.version}`,`history:${entry.id}:${h.version}`,(historyDialog,historyBody)=>{
                    const history=this.summaryEditor({text:el('textarea',{'aria-label':'Текст предыдущей версии'},h.text),translation:h.translation,session,editable:false});
                    historyDialog.addEventListener('close',history.close,{once:true});
                    historyBody.append(history.element,button('Скопировать',()=>copy(history.currentText())),button('Закрыть',()=>historyDialog.close()));
                });
            }));
            if(editable)historyActions.append(button('Восстановить версию',async()=>{if(!await this.confirm('Восстановление версии','Сохранить выбранную предыдущую версию как новую редакцию?',session))return;const h=entry.history[Number(versions.value)];try{this.e.assert(session);await this.e.edit(entry.id,{title:h.title,text:h.text,translation:h.translation},{session,version:entry.version});dialog.close();await this.refresh(true);}catch(error){status.textContent=this.issue(error,{severity:'error'});}}));
            body.append(field('Предыдущие версии',versions),historyActions);
        }
        if(editable&&entry.needsReview)body.append(button('Проверено — снять отметку',()=>this.act(async()=>{this.e.assert(session);await this.e.change(a=>a.entries.find(e=>e.id===entry.id).needsReview=false);dialog.close();})));
        body.append(row(button('Скопировать',()=>this.act(()=>copy(editor.currentText()))),button('Закрыть',()=>dialog.close())));});
    }
    showContents(entry) {
        const session=this.e.session(),archive=this.e.archive(session),index=hierarchyIndex(archive.entries),current=index.byId.get(entry.id);
        if(!current)return;
        return this.openRecordPage(`Содержимое: ${entryDisplayTitle(current,archive.entries)}`,`contents:${current.id}`,(dialog,body)=>{
        body.append(el('p',{class:'pv-muted'},'Исходные записи остаются в архиве. Открытие не меняет их активность или текст.'));
        for(const id of childrenIds(current)){
            const child=index.byId.get(id),line=el('article',{class:'pv-source-item','data-source-id':id});
            if(!child){line.append(el('p',{class:'pv-warning'},'Исходная запись недоступна. Сохранённый текст родительской записи не изменён.'));body.append(line);continue;}
            const range=this.sourceRanges?.get(id);line.append(el('strong',{},entryDisplayTitle(child,archive.entries)));
            if(range)line.append(el('small',{},`${range.historical?'Исторические сообщения':'Сообщения'} ${range.start+1}–${range.end+1}`));
            line.append(button('Открыть',()=>{this.e.assert(session);this.editEntry(child,false);}));body.append(line);
        }
        body.append(button('Закрыть',()=>dialog.close()));});
    }
    decorateMessages() {
        let archive;try{archive=this.e.archive();}catch{return;}
        const c=this.e.host.context(),settings=this.e.settings(),processed=messageLabels(archive.entries,c.chat,this.e.key());
        if(this.rangeChatKey===this.e.key())this.resolveRange();
        const valid=this.rangeChatKey===this.e.key()&&Number.isInteger(this.start)&&Number.isInteger(this.end)&&this.start>=0&&this.end>=this.start&&this.end<c.chat.length;
        for(const node of document.querySelectorAll('#chat .mes[mesid]')) {
            const index=Number(node.getAttribute('mesid')),m=c.chat[index];if(!m)continue;
            const menu=node.querySelector('.extraMesButtons');
            if(menu&&!menu.querySelector('[data-pensieve-edge]')){
                const pair=el('span',{class:'pv-range-actions'});
                for(const [edge,title]of [['start','Начало главы'],['end','Конец главы']]){
                    const b=el('button',{type:'button',class:'mes_button pv-message-action','data-pensieve-edge':edge,title,'aria-label':title});
                    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('viewBox','0 0 24 28');svg.setAttribute('aria-hidden','true');svg.setAttribute('focusable','false');
                    const outline=document.createElementNS(svg.namespaceURI,'path');outline.setAttribute('d','M6 3h12a1 1 0 0 1 1 1v21l-7-5-7 5V4a1 1 0 0 1 1-1Z');svg.append(outline);
                    const symbol=document.createElementNS(svg.namespaceURI,'path');symbol.setAttribute('d',edge==='start'?'M12 7 12.9 10.5 15.5 8.5 13.8 11.1 17 12 13.8 12.9 15.5 15.5 12.9 13.8 12 17 11.1 13.8 8.5 15.5 10.2 12.9 7 12 10.2 11.1 8.5 8.5 11.1 10.5Z':'M8.5 12l2.5 2.5 4.5-5');if(edge==='start')symbol.setAttribute('class','pv-bookmark-star');svg.append(symbol);b.append(svg);pair.append(b);
                }
                menu.append(pair);
            }
            const pair=menu?.querySelector('.pv-range-actions');let create=pair?.querySelector('[data-pensieve-create]');
            if(pair&&valid&&settings.enabled&&index===this.end){
                if(!create){create=button('',event=>{event.preventDefault();event.stopPropagation();this.createEpisodeFromChat();});create.className='mes_button pv-message-action';create.dataset.pensieveCreate='true';create.title='Создать главу';create.setAttribute('aria-label','Создать главу');
                    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');svg.setAttribute('focusable','false');const path=document.createElementNS(svg.namespaceURI,'path');path.setAttribute('d','M12 5C8 2 4 2 2 4v15c3-2 7-2 10 1 3-3 7-3 10-1V4c-4-2-7-2-10 1ZM12 5v15M17 7v7M13.5 10.5h7');svg.append(path);create.append(svg);pair.append(create);}
                create.disabled=!!(this.episodeTask||this.e.busy);create.setAttribute('aria-busy',String(!!this.episodeTask));
            }else create?.remove();
            menu?.querySelectorAll('[data-pensieve-edge]').forEach(b=>b.setAttribute('aria-pressed',String(index===this[b.dataset.pensieveEdge])));
            node.classList.toggle('pensieve-start',settings.enabled&&index===this.start);node.classList.toggle('pensieve-end',settings.enabled&&index===this.end);
            const id=m.extra?.[KEY]?.id,label=id?processed.get(id):null;let badge=node.querySelector('.pv-message-status');
            if(label&&settings.enabled&&settings.showMessageLabels!==false){if(!badge){badge=el('div',{class:'pv-message-status'});(node.querySelector('.mes_block')??node).append(badge);}
                if(badge.dataset.label!==label){badge.dataset.label=label;badge.replaceChildren(el('span',{class:'pv-source-mark','aria-hidden':'true'},'◈'),el('span',{class:'pv-source-label'},label));}
            }else badge?.remove();
            node.classList.toggle('pensieve-collapsed',!!(label&&settings.enabled&&settings.collapse&&m.is_system));
        }
    }
}

for(const [name,meta]of Object.entries({readFullBackup:{code:'DATA-007',stage:'import',operation:'backup-import'},exportFullBackup:{code:'DATA-008',stage:'export',operation:'backup-export'}})){const original=UI.prototype[name];UI.prototype[name]=function(...args){return trace(meta,()=>original.apply(this,args));};}
