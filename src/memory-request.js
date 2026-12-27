import {memoryVersion} from './core.js';
import {entryDisplayTitle} from './view-state.js';

const normalize=text=>text.replace(/\r\n?/g,'\n');

function requestTexts(data) {
    const prompt=data.messages??data.prompt??data.input;
    let texts;
    if(typeof prompt==='string')texts=[prompt];
    else if(Array.isArray(prompt)) {
        texts=[];
        for(const message of prompt){
            const content=message?.content;
            if(typeof content==='string')texts.push(content);
            else if(Array.isArray(content)){
                for(const part of content)if(part?.type==='text'){
                    if(typeof part.text!=='string')return null;
                    texts.push(part.text);
                }
            }else if(content!=null)return null;
        }
    }else return null;
    for(const key of ['assistant_prefill','negative_prompt'])if(typeof data[key]==='string')texts.push(data[key]);
    return texts.map(normalize);
}

/** Reports exact text matches and retains only the known memories in those matches. */
export function inspectMemoryRequest(data,entries,archive,delivered) {
    const texts=requestTexts(data),matches=[],rows=[];
    if(!texts)return {status:'unavailable'};
    for(const entry of entries){
        const original=memoryVersion({...entry,translation:undefined});
        const variants=[original];
        if(entry.translation?.text?.trim()&&normalize(entry.translation.text)!==normalize(original.text))variants.push({text:entry.translation.text,language:'EN'});
        const counts={};
        for(const variant of variants){
            const needle=normalize(variant.text);
            if(!needle.trim())continue;
            for(const [part,text]of texts.entries()){
                let at=0;
                while((at=text.indexOf(needle,at))!==-1){
                    if(matches.length>=256)return {status:'unavailable'};
                    matches.push({part,start:at,end:at+needle.length,text:variant.text});
                    counts[variant.language]=(counts[variant.language]??0)+1;
                    at+=needle.length;
                }
            }
        }
        if(Object.keys(counts).length)rows.push({title:entryDisplayTitle(entry,archive),counts});
        else if(delivered)return {status:'unavailable'};
    }
    if(!matches.length)return {status:delivered?'unavailable':'absent'};
    // Exact matches can still be ambiguous when two saved versions share the same passage.
    matches.sort((a,b)=>a.part-b.part||a.start-b.start);
    if(matches.some((m,i)=>i>0&&m.part===matches[i-1].part&&m.start<matches[i-1].end))return {status:'unavailable'};
    return {status:'found',rows,fragment:matches.map(m=>m.text).join('\n\n')};
}
