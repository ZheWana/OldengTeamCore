import assert from 'node:assert/strict';
import { zipSync } from 'fflate/browser';
import { fixtureEpub } from './epub-fixture.mjs';
import { until } from './desktop.mjs';

// A small, valid five-page document with distinct page images. No remote assets.
function plates(seed,locked=false) {
  const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [3 0 R 5 0 R 7 0 R 9 0 R 11 0 R] /Count 5 >>'];
  for(let page=1;page<=5;page++) {
    const content=`0.${page} 0.2 0.5 rg 0 0 300 400 re f`;
    objects.push(`<< /Type /Page /Parent 2 0 R /Resources << >> /MediaBox [0 0 300 400] /Contents ${objects.length+2} 0 R >>`,
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  }
  // Synthetic password prompt: Standard security dictionary with dummy keys.
  if(locked)objects.push(`<< /Filter /Standard /V 1 /R 2 /Length 40 /O <${'ab'.repeat(32)}> /U <${'bc'.repeat(32)}> /P -4 >>`);
  const security=locked?`/Encrypt ${objects.length} 0 R /ID [<${'44'.repeat(16)}> <${'44'.repeat(16)}>]`:'';
  let pdf=`%PDF-1.4\n%${seed}\n`,xref=`xref\n0 ${objects.length+1}\n0000000000 65535 f \n`;
  objects.forEach((obj,i)=>{
    xref+=`${String(pdf.length).padStart(10,'0')} 00000 n \n`;
    pdf+=`${i+1} 0 obj\n${obj}\nendobj\n`;
  });
  return `${pdf}${xref}trailer\n<< /Root 1 0 R ${security} /Size ${objects.length+1} >>\nstartxref\n${pdf.length}\n%%EOF\n`;
}

// Runs inside a real Obsidian renderer on both platforms. Only the active
// reading interval is advanced; writes, index updates and rendering are real.
async function exercise({pdf,locked,zip,epub,id},run) {
  const {vault,metadataCache,workspace}=app,lib=app.plugins.plugins['team-core'].books;
  const notes=lib.annotations,adapter=vault.adapter,cache=lib.recent.entries;
  const check=(value,label)=>{if(!value)throw Error(`book boundary: ${label}`);run.step=label};
  const wait=async(test,label)=>{
    run.step='waiting: '+label;
    const end=Date.now()+12000;
    while(Date.now()<end){if(await test())return;await new Promise(resolve=>setTimeout(resolve,60))}
    throw Error(`book boundary timeout: ${label}`);
  };
  const bytes=s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0));
  const hash=async data=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',data)),n=>n.toString(16).padStart(2,'0')).join('');
  const digest=async path=>hash(await adapter.readBinary(path));
  const fm=path=>metadataCache.getFileCache(vault.getFileByPath(path))?.frontmatter;
  const image=async color=>{
    const c=document.createElement('canvas');c.width=40;c.height=40;
    const ctx=c.getContext('2d');ctx.fillStyle=color;ctx.fillRect(0,0,40,40);
    return new File([await new Promise(resolve=>c.toBlob(resolve))],'[封面]#.png');
  };
  const cover=await image('#'+id.slice(0,6));
  const input={title:'往返'+id,author:'',category:'',cover,ebook:new File([pdf],'[往返]#^.pdf')};
  const result={rejected:[],names:[],rounds:[],conflicts:[]};
  const snapshot=()=>JSON.stringify(vault.getFiles().map(f=>f.path).sort());
  const before=snapshot(),keys=[...cache.keys()].join();
  const initial=new Set(JSON.parse(before)),owned=new Set();
  const track=path=>{if(!initial.has(path))owned.add(path)};
  const trackBook=async opts=>{
    for(const file of [opts.cover,opts.ebook].filter(Boolean)) {
      const name=`assets/tc-sha256-${await hash(await file.arrayBuffer())}.${file.name.split('.').pop()}`;
      track(name);track('私人笔记/'+name);
    }
  };
  let leaf;
  try {
  for(const [name,data,error] of [['空.pdf','','非空'],['空.epub','','非空'],['伪装.epub',bytes(zip),'EPUB'],['截断.pdf',pdf.slice(0,-40),'不完整'],['损坏.pdf','%PDF-1.7\nstartxref\n100\n%%EOF','损坏']]) {
    let reason='';
    try {await lib.create({...input,ebook:new File([data],name)})} catch(e) {reason=e.message}
    check(reason.includes(error),`${name}: ${reason}`);
    check(snapshot()===before && [...cache.keys()].join()===keys,`partial import: ${name}`);
    result.rejected.push([name,reason]);
  }
  const create=async opts=>{
    await trackBook(opts);
    const file=await lib.create(opts);
    track(file.path);
    await wait(()=>notes.book(file.path)?.ebook,`indexed ${file.path}`);
    return notes.book(file.path);
  };
  const privateRoot='私人笔记/';
  let book=await create(input);
  const base=book.path.slice(privateRoot.length),asset=book.ebook.slice(privateRoot.length);
  const recordPath='私人笔记/阅读记录.md';
  track(recordPath);
  const coverHash=await hash(await cover.arrayBuffer()),pdfHash=await hash(await input.ebook.arrayBuffer());
  const coverPath=`assets/tc-sha256-${coverHash}.png`;
  track(base);
  leaf=workspace.getLeaf('tab');
  await leaf.setViewState({type:'team-core-book-reader',active:true,state:{card:book.path,path:book.ebook,title:book.title}});
  const view=leaf.view;
  const pageCanvas=n=>view.contentEl.querySelector(`.tc-pdf-page[data-page="${n}"][data-ready="true"] canvas`);
  const turn=async n=>{
    view.pdf.go(n);
    await wait(()=>view.pdf.page===n && pageCanvas(n),`page ${n}`);
    await view.flush();
    check(lib.reading.get(book.ebook)?.page===n,`progress ${n}`);
  };
  await wait(()=>view.pdfReady && pageCanvas(1),'initial PDF');
  await turn(3);
  const clip=document.createElement('canvas');clip.width=80;clip.height=80;
  const c=pageCanvas(3);
  clip.getContext('2d').drawImage(c,c.width*.1,c.height*.1,c.width*.2,c.height*.2,0,0,80,80);
  const blob=await new Promise(resolve=>clip.toBlob(resolve));
  const clipHash=await hash(await blob.arrayBuffer());
  const clipPath=`私人笔记/读书批注/assets/${clipHash}.png`;
  track(clipPath);
  const excerpt={kind:'pdf-rect',page:3,rect:[.1,.1,.2,.2],chapter:'第 3 页',quote:'框选'};
  await notes.add(book,excerpt,'blue','原始截图',blob);
  await wait(()=>notes.ownSource(book),'private annotation');
  const source=notes.ownSource(book).path;
  track(source);
  await lib.addReadingMinutes(book.path,book.ebook,7);
  await wait(()=>lib.readingMinutes(book.path)===7,'initial minutes');
  check(cache.has(book.ebook),'initial hot cache');
  let page=3,minutes=7;
  for(const next of [4,3,2]) {
    const old=book,root=old.path.startsWith(privateRoot)?'':privateRoot;
    run.step='move '+old.path+' to '+root+base;
    const dest=await lib.move(old.path);
    check(dest===root+base,'destination');
    await wait(()=>app.plugins.plugins['team-core'].coordinator.snapshot().state!=='syncing' && !document.querySelector('.team-core-mobile-sync-modal'),'migration progress closed');
    await wait(()=>notes.book(dest)?.ebook===root+asset && notes.ownSource(notes.book(dest))?.path===source,'moved links '+dest);
    book=notes.book(dest);
    const text=await adapter.read(source);
    check(!text.includes(`[[${old.path.slice(0,-3)}]]`) && text.includes(`![[${clipPath}]]`),'private note still references old path');
    check(view===leaf.view && view.getState().card===dest && view.getState().path===book.ebook && view.pdf.page===page,'live leaf');
    check(!cache.has(old.ebook) && !cache.has(book.ebook),'stale LRU');
    check(lib.reading.get(book.ebook)?.page===page && !lib.reading.get(old.ebook),'progress transfer');
    check(lib.readingMinutes(dest)===minutes,'minutes transfer');
    const record=await adapter.read(recordPath);
    const rows=JSON.parse(record.match(/^```team-core-reading\r?\n([\s\S]*?)\r?\n```$/m)[1]);
    check(rows[book.ebook]?.page===page && rows[book.ebook].minutes===minutes && rows[book.ebook].card===dest,'Markdown progress and minutes');
    check(!/^reading_/m.test(await adapter.read(dest)),'card contains personal reading');
    check(!rows[old.ebook],'redundant private record');
    for(const path of [old.path,old.ebook,(root?'':privateRoot)+coverPath])check(!await adapter.exists(path),'orphan '+path);
    check(fm(dest).cover===`[[${root+coverPath}]]` && fm(dest).ebook===`[[${book.ebook}]]`,'attachment links');
    check(await digest(root+coverPath)===coverHash && await digest(book.ebook)===pdfHash,'attachment hashes');
    check(await digest(clipPath)===clipHash && !await adapter.exists(`assets/tc-sha256-${clipHash}.png`),'private clip');
    run.step='turn '+next;await turn(next);page=next;
    const thought='轮次'+(result.rounds.length+1);
    await notes.add(view.annotations.book,{kind:'pdf-text',page,rects:[[.1,.1,.3,.1]],quote:'段落',chapter:`第 ${page} 页`},'green',thought);
    const collected=await notes.collect(book);
    check(collected.notes.some(n=>n.clip===clipPath && n.scope==='private') && collected.notes.some(n=>n.thought===thought && n.page===page) && collected.notes.length===result.rounds.length+2,'retained thoughts');
    view.clock.since=Date.now()-60000;view.clock.activeUntil=Date.now();view.tick(true);minutes++;
    await wait(()=>lib.readingMinutes(dest)===minutes,'live reading time');
    check(!await adapter.exists(old.path) && !lib.reading.get(old.ebook),'old path recreated');
    result.rounds.push({card:dest,page,minutes,notes:collected.notes.length,clip:clipPath});
  }
  const replacement=new File([bytes(epub)],'换书.epub');
  await trackBook({ebook:replacement});
  run.step='bind replacement';
  const oldEntry=view.lease.entry;
  await lib.bind(book.path,replacement,book.ebook);
  await wait(()=>leaf.view===view && view.current && view.viewport.querySelector('h1')?.textContent==='海岸' && !view.viewport.querySelector('canvas') && notes.book(book.path)?.ebook===view.path,'replacement chapter');
  check(view.path!==book.ebook && view.path===notes.book(book.path)?.ebook && !cache.has(book.ebook) && !oldEntry.users && !view.pdf,'old PDF released');
  result.rebound=view.viewport.querySelector('h1').textContent;
  const live=view.lease.entry,binding=view.path,files=snapshot();
  let password='';
  try {await lib.bind(book.path,new File([locked],'锁定.pdf'),binding)} catch(e){password=e.message}
  check(password.includes('加密') && snapshot()===files && view.lease.entry===live && cache.get(binding)===live && notes.book(book.path)?.ebook===binding,'failed rebind changed book: '+password);
  await view.navigate({spineIndex:1});
  check(view.current.spineIndex===1 && view.current.root.querySelector('h1')?.textContent==='远航','cannot turn after failed rebind');
  result.failedRebind=password;
  leaf.detach();
  leaf=undefined;

  for(const raw of ['[书]#^|\\/:*?"<>'+id,id+'航海'.repeat(150),'#[]^|/**?']) {
    const named=await create({...input,title:raw,cover:undefined,ebook:new File([pdf+`\n%${raw.length}`],raw+'.pdf')});
    check(!/[\\:*?"<>|#^[\]]/.test(named.title) && !named.title.includes('/') && new TextEncoder().encode(named.title).length<=160,'unsafe title');
    check(fm(named.path).ebook===`[[${named.ebook}]]` && await adapter.exists(named.ebook),'unsafe binding');
    result.names.push(named.title);
  }
  const fixtures=[];
  for(const shared of [false,true]) {
    const card=await create({...input,title:'同一本书'+id,shared,cover:await image(shared?'#742143':'#567385'),ebook:new File([pdf+'\n%'+shared],'同一本书.pdf')});
    const notePath=`${shared?'书库':'私人笔记/读书批注'}/冲突${id}.md`;
    track(notePath);
    await vault.create(notePath,`---\ntype: book-annotation\nbook: "[[${card.path.slice(0,-3)}]]"\nauthor: Reader\n---\n保留${shared}`);
    fixtures.push([card.path,card.ebook,fm(card.path).cover.slice(2,-2),notePath]);
  }
  const hashes=()=>Promise.all(fixtures.flat().map(digest));
  const original=await hashes();
  for(const [path] of fixtures) {
    let error='';try {await lib.move(path)} catch(e){error=e.message}
    check(error.includes('书架已有同名书籍') && JSON.stringify(await hashes())===JSON.stringify(original),'conflict '+error);
    result.conflicts.push(error);
  }
  return result;
  } finally {
    leaf?.detach();
    for(const path of [...owned].sort((a,b)=>Number(b.endsWith('.md'))-Number(a.endsWith('.md')))) {
      const file=vault.getFileByPath(path);
      if(file)await vault.delete(file);
    }
  }
}

export async function bookBoundaries(evaluate) {
  const id=crypto.randomUUID().slice(0,8);
  const opts={id,pdf:plates(id),locked:plates(id,true),zip:Buffer.from(zipSync({'plain.txt':new Uint8Array([65])})).toString('base64'),
    epub:Buffer.from(fixtureEpub({extraChapters:3})).toString('base64')};
  // The full sequence can outlast a single CDP request on Android. Keep each
  // operation's own deadline and propagate its error back to the runner.
  const key=JSON.stringify('__tcBoundary'+id);
  await evaluate(`(()=>{const run=window[${key}]={step:'start'};void (${exercise.toString()})(${JSON.stringify(opts)},run).then(result=>run.result=result,error=>run.error=String(error)+' '+(error?.stack||''))})()`);
  let result;
  try {
    const done=await until(()=>evaluate(`(()=>{const run=window[${key}];const modal=[...document.querySelectorAll('.modal')].find(m=>m.innerText.includes('更新与此文件相关联的内部链接'));
      if(run?.step.startsWith('move ') && modal) {
        const skip=[...modal.querySelectorAll('button')].find(b=>b.innerText.trim()==='不做更新');
        if(skip && !skip.disabled && !skip.dataset.tcAnswered){skip.dataset.tcAnswered='true';skip.click();run.skipped=(run.skipped||0)+1;}
      }
      return run?.result || run?.error ? run : null})()`),'book boundary sequence',45000);
    if(done.error)throw Error(done.error);
    result=done.result;
    result.skippedLinkUpdates=done.skipped||0;
  } catch(error) {
    const state=await evaluate(`({step:window[${key}]?.step,modal:document.querySelector('.modal')?.innerText.slice(0,350),notices:document.querySelector('.notice-container')?.innerText.slice(0,350),view:app.workspace.activeLeaf?.view.getState()?.path})`);
    throw Error(`${error.message} ${JSON.stringify(state)}`);
  } finally {await evaluate(`delete window[${key}]`)}
  assert.deepEqual(result.rounds.map(r=>[r.page,r.minutes,r.notes]),[[4,8,2],[3,9,3],[2,10,4]]);
  assert.ok(result.rebound && result.conflicts.length===2 && result.rejected.length===5 && result.names.length===3);
  console.log('Book boundaries',JSON.stringify(result));
  return result;
}
