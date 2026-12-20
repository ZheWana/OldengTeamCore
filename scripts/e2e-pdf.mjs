import assert from 'node:assert/strict';
import { timedBook,verifyReopen } from './e2e/book-speed.mjs';
import { createHash } from 'node:crypto';
import { readingRecord } from './e2e/reading-record.mjs';
import { existsSync, readFileSync, writeFileSync, readdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createServer } from 'node:http';
import { parseArgs } from 'node:util';
import { createDesktop, createReport, desktopOptions, listenLocal, pluginDir, until } from './e2e/desktop.mjs';
import { fixturePdf } from './e2e/pdf-fixture.mjs';
import { pdfComfort } from './e2e/pdf-comfort.mjs';
import { withBookAi } from './e2e/book-ai.mjs';

const {values:options}=parseArgs({options:desktopOptions});
if(options.help){console.log('npm run e2e:pdf -- --allow-desktop [--screenshots] [--report NEW_JSON]');process.exit(0);}
const report=createReport('pdf',options), desktop=createDesktop(options,'pdf');
const pdf=fixturePdf(), hash=createHash('sha256').update(pdf).digest('hex');
const asset=`assets/tc-sha256-${hash}.pdf`,card='书库/《潮汐观察》.md', priv='私人笔记/读书批注/《潮汐观察》- Alice.md';
const pub='书库/批注/《潮汐观察》- Alice.md',peer='书库/批注/《潮汐观察》- Bob.md';
const front=`---\ntype: book\ntitle: 潮汐观察\nebook: "[[${asset}]]"\n---\n`;
const teammate=`---\ntype: book-annotation\nbook: "[[书库/《潮汐观察》]]"\nauthor: Bob\n---\n## 第 2 页\n> The shoreline moves with every season.\n<!-- team-core-loc: {"id":"a","kind":"pdf-text","page":2,"rects":[[0.083,0.29,0.46,0.02]],"color":"pink"} -->\n岸线的季节变化值得记录。\n<!-- team-core-end -->\n`;
const requests=[];
const server=createServer((req,res)=>{
  requests.push([req.method,req.url.split('/').at(-1),req.headers.range]);
  if(requests.at(-1)[1]!==hash)return res.writeHead(404).end();
  const range=/^bytes=(\d+)-(\d+)$/.exec(req.headers.range);
  if(!range)return res.writeHead(416).end();
  const start=Number(range[1]),end=Number(range[2]);
  res.writeHead(206,{'Content-Range':`bytes ${start}-${end}/${pdf.length}`,'Content-Length':end-start+1,'Content-Type':'application/pdf'}).end(pdf.subarray(start,end+1));
});
const read=path=>readFileSync(desktop.path(path),'utf8');
const exists=path=>existsSync(desktop.path(path));
try {
  const endpoint=await listenLocal(server);
  desktop.put('Start.md','# Start'); desktop.put(card,front); desktop.put(peer,teammate);
  const paper='论文/潮汐研究.pdf';
  desktop.put(paper,pdf);
  desktop.put('Reading.md','---\nkanban-plugin: board\n---\n\n## 在读\n\n- [ ] [[书库/《潮汐观察》]]\n');
  desktop.json('.team/assets-manifest.json',{version:1,files:{[asset]:{sha256:hash,size:pdf.length,mime:'application/pdf',uploadedAt:new Date().toISOString(),uploadedBy:'Bob'}},retired:{}});
  const {evaluate,send}=await desktop.start({aiBridgeEnabled:false,gitUsername:'Alice',lazyAttachments:true,attachmentStorageProvider:'webdav',attachmentWebdavUrl:`${endpoint}/`});
  assert.equal(await desktop.version(),'1.15.1');
  const q=s=>`document.querySelector(${JSON.stringify(s)})`,v=q('.tc-reader-viewport'),d=q('.tc-thoughts'),status=q('.tc-reader-bottom span');
  const wait=(expr,label)=>until(()=>evaluate(expr),label,9000);
  const click=async s=>{await wait(`!!${q(s)}?.getClientRects().length`,s);await evaluate(`${q(s)}.click()`);};
  const btn=name=>click(`.tc-reader button[aria-label="${name}"]`);
  const copied=async trigger=>{
    await evaluate(`(()=>{
      const clipboard=navigator.clipboard, prior=Object.getOwnPropertyDescriptor(clipboard,'writeText');
      const writes=[];
      Object.defineProperty(clipboard,'writeText',{configurable:true,value:async text=>{writes.push(text)}});
      window.finishCopy=()=>{if(prior) Object.defineProperty(clipboard,'writeText',prior);else delete clipboard.writeText;
        delete window.finishCopy;return writes};
    })()`);
    let writes;
    try { await trigger(); } finally { writes=await evaluate('window.finishCopy()'); }
    assert.equal(writes.length,1);
    return writes[0];
  };
  const page=n=>q(`.tc-pdf-page[data-page="${n}"]`);
  const ready=n=>wait(`(()=>{const page=${page(n)};if(!page?.dataset.ready || !${status}.textContent.startsWith('${n} / 12'))return false;
    const layer=page.querySelector('.tc-pdf-text');return !!layer && Math.abs(layer.getBoundingClientRect().width-layer.parentElement.getBoundingClientRect().width)<2})()`,`page ${n}`);
  const command=id=>evaluate(`app.commands.executeCommandById('team-core:${id}')`);
  const open=path=>evaluate(`app.workspace.getLeaf('tab').openFile(app.vault.getFileByPath('${path}'),{state:{mode:'source'}})`);
  const evidence=async()=>({requests,notices:await desktop.notices(),view:await evaluate(`({type:app.workspace.activeLeaf.view.getViewType(),status:${status}?.textContent,viewport:${v}?.innerHTML.slice(0,850),drawer:${d}?.textContent,canvases:document.querySelectorAll('.tc-pdf-page canvas').length})`)});
  const run=async(name,test)=>{await report.test(name,test,evidence);if(!report.data.cases.at(-1).pass){await desktop.screenshot('pdf-failure');throw new Error(`Prerequisite failed: ${name}`);}};
  const line=words=>`[...${page(2)}.querySelectorAll('.tc-pdf-text span')].find(s=>s.textContent.startsWith('${words}'))`;
  const select=async (words,ai=false,light=false)=>{
    await evaluate(`(()=>{const t=${line(words)}.firstChild,r=document.createRange();r.setStart(t,0);r.setEnd(t,t.length);getSelection().removeAllRanges();getSelection().addRange(r)})()`);
    await wait(`!${q('.tc-selection')}.hidden`,'text selection');
    assert.equal(await evaluate(`${q('.tc-selection')}.querySelectorAll('button').length`),light?2:ai?7:6);
  };
  const save=async text=>{
    await wait(`!!${d}.querySelector('.cm-content')`,'thought form');
    await evaluate(`${d}.querySelector('.cm-content').focus()`);
    await send('Input.insertText',{text});await btn('保存想法');
    await wait(`!${d}.querySelector('.cm-content') && ${d}.textContent.includes('${text}')`,'saved thought');
  };
  const aligned=async()=>{
    const error=await evaluate(`(()=>{const t=${line('The tide')},r=document.createRange();r.selectNodeContents(t);const a=r.getBoundingClientRect(),b=${q('.tc-pdf-mark.tc-ink-green')}.getBoundingClientRect();return Math.max(...['left','top','right','bottom'].map(k=>Math.abs(a[k]-b[k])))})()`);
    assert.ok(error<3,`text mark offset ${error}px`);return error;
  };
  const progress=()=>readingRecord(desktop,asset);
  await run('lazy-download-range-reader-and-outline',async()=>{
    await evaluate('app.workspace.leftSplit.collapse();app.workspace.rightSplit.collapse()');
    await command('open-bookshelf');const target=`.tc-book[data-path="${card}"] .tc-book-title`;
    await wait(`!!${q(target)}`,'book card');assert.ok(!exists(asset));assert.deepEqual(requests,[]);
    const cold=await timedBook(evaluate,target,'PDF');await ready(1);assert.ok(requests.length>1 && requests.every(([method,key])=>method==='GET'&&key===hash));
    assert.ok(cold.download);await btn('关闭阅读');await wait(`!${v}`,'PDF closed');
    await command('open-bookshelf');await wait(`!!${q(target)}`,'book card');
    report.data.reopen=verifyReopen(cold,await timedBook(evaluate,target,'PDF'),true);await ready(1);
    assert.ok(readFileSync(desktop.path(asset)).equals(pdf));
    assert.equal(await evaluate('app.workspace.activeLeaf.view.getViewType()'),'team-core-book-reader');
    await btn('目录');await ready(1);
    const toc=q('.tc-reader-toc'),input=q('.tc-pdf-goto input'),go=q('.tc-pdf-goto button');
    report.data.toc=await evaluate(`[${toc},${v},${input},${go}].map(el=>el.getBoundingClientRect().toJSON())`);
    const [panel,body,field,submit]=report.data.toc;
    assert.ok(panel.width===250 && body.left>=panel.right && field.width>=80 && field.height===30 && submit.left>=field.right && submit.right<=panel.right,JSON.stringify(report.data.toc));
    assert.equal(await evaluate(`${input}.placeholder`),'输入页码 (1-12)');
    await desktop.screenshot('v020-pdf-toc-goto');
    await evaluate(`${input}.focus()`);await send('Input.insertText',{text:'5'});
    for(const type of ['keyDown','keyUp']) await send('Input.dispatchKeyEvent',{type,key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
    await ready(5);
    await btn('目录');await click('.tc-reader-toc ol button');await ready(2);
  });
  await run('double-click-middle-line-selects-three-lines',async()=>{
    const point=await evaluate(`(()=>{const el=${line('carries the boat')};el.scrollIntoView({block:'nearest'});
      const r=el.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2}})()`);
    for(const clickCount of [1,2]) for(const type of ['mousePressed','mouseReleased']) {
      await send('Input.dispatchMouseEvent',{type,...point,button:'left',buttons:type==='mouseReleased'?0:1,clickCount});
    }
    await wait(`getSelection().rangeCount && getSelection().getRangeAt(0).toString().replace(/\\s/g,'')==='Aquietcurrentcarriestheboattowardstheshore.'`,'complete three-line sentence only');
    await evaluate('getSelection().removeAllRanges()');
  });
  await run('select-highlight-comment-zoom-and-fit',async()=>{
    await select('The tide');await btn('绿色划线');await wait(`!!${q('.tc-pdf-mark.tc-ink-green')}`,'green highlight');
    await select('Each wave');await btn('写想法');await save('潮水留下不同的痕迹。');await btn('关闭批注');
    assert.ok(!exists(pub));assert.equal(read(priv).match(/"kind":"pdf-text"/g).length,2);
    await ready(2);
    await evaluate(`(()=>{const p=${page(2)},old=p.querySelector('canvas');window.zoomFrames={count:0,blank:0,swapped:false};function sample(){
      const canvas=p.querySelector('canvas');zoomFrames.count++;if(!canvas?.width||!canvas.height)zoomFrames.blank++;
      if(canvas!==old && canvas?.width)zoomFrames.swapped=true;else if(zoomFrames.count<300)requestAnimationFrame(sample);
    }sample()})()`);
    await btn('放大');await ready(2);assert.ok(await evaluate(`${v}.scrollWidth>${v}.clientWidth && ${status}.textContent.includes('125%')`));
    await wait('zoomFrames.swapped','offscreen canvas swapped');report.data.zoomFrames=await evaluate('zoomFrames');
    assert.equal(report.data.zoomFrames.blank,0);
    report.data.zoomError=await aligned();await btn('缩小');await ready(2);await btn('缩小');await ready(2);
    assert.match(await evaluate(`${status}.textContent`),/75%/);await btn('适应宽度');await ready(2);
    assert.ok(await evaluate(`Math.abs(${page(2)}.offsetWidth-${v}.clientWidth)<2`));
    await desktop.screenshot('v020-pdf-reader');
    assert.equal(await evaluate(`${page(2)}.dispatchEvent(new WheelEvent('wheel',{ctrlKey:true,deltaY:-100,bubbles:true,cancelable:true}))`),false);
    await ready(2);assert.match(await evaluate(`${status}.textContent`),/110%/);
  });
  await run('crop-dark-original-annotation-coordinates',async()=>{
    report.data.comfort=await pdfComfort({evaluate,wait,btn},2,'The tide');
    await desktop.screenshot('v020-pdf-crop-dark');
    await until(()=>{const p=JSON.parse(read(`${pluginDir}/data.json`)).readingPreferences;return p.pdfAutoCrop && p.pdfDarkFilter;},'remember comfort switches');
  });
  await run('image-only-drag-and-shared-rect',async()=>{
    await btn('下一页');await ready(3);assert.equal(await evaluate(`${page(3)}.querySelector('.tc-pdf-text').textContent`),'');
    await btn('框选批注');const b=await evaluate(`${page(3)}.getBoundingClientRect().toJSON()`);
    for(const [type,x,y] of [['mousePressed',.12,.16],['mouseMoved',.42,.34],['mouseReleased',.42,.34]]){
      await send('Input.dispatchMouseEvent',{type,x:b.x+x*b.width,y:b.y+y*b.height,button:'left',buttons:type==='mouseReleased'?0:1,clickCount:1});
    }
    await save('比较两次潮峰之间的落差。');await wait(`!!${q('.pdf-rect.has-comment')}`,'box overlay');
    const loc=JSON.parse(read(priv).split('<!-- team-core-loc: ').at(-1).split(' -->')[0]);
    assert.equal(loc.kind,'pdf-rect');assert.equal(loc.page,3);assert.ok(loc.rect.every((n,i)=>Math.abs(n-[.12,.16,.3,.18][i])<.005));
    const clip=read(priv).match(/!\[\[(私人笔记\/读书批注\/assets\/([a-f0-9]{64})\.png)\]\]/);
    assert.ok(clip && exists(clip[1]));const image=`assets/tc-sha256-${clip[2]}.png`;
    assert.ok(!exists(image));await wait(`${q('.tc-clip')}?.naturalWidth>10`,'drawer crop');
    await ready(3);assert.ok(await evaluate(`${v}.getBoundingClientRect().right<=${d}.getBoundingClientRect().left`));
    await desktop.screenshot('v020-pdf-rect');await btn('共享我的批注到团队共读');await click('.team-core-confirm-modal .mod-cta');
    await until(()=>exists(pub)&&!exists(priv)&&exists(image)&&read(pub).includes(image)&&!read(pub).includes('私人笔记'),'share');
    assert.equal(createHash('sha256').update(readFileSync(desktop.path(image))).digest('hex'),clip[2]);
    await btn('撤回私密');await click('.team-core-confirm-modal .mod-cta');await until(()=>exists(priv)&&!exists(pub)&&exists(clip[1])&&read(priv).includes(clip[1]),'retract');
  });
  await run('drawer-jump-team-overlay-and-filter',async()=>{
    await btn('定位原文');await ready(2);await wait(`!!${q('.tc-pdf-flash')}`,'flashing anchor');
    await btn('全队共读');await btn('批注');await wait(`${d}.textContent.includes('岸线') && !!${q('.tc-ink-pink.has-comment')}`,'team comment');
    await btn('仅看带想法');assert.ok(await evaluate(`!${q('.tc-pdf-mark.tc-ink-green')} && ${d}.querySelectorAll('.tc-thought').length===3`));
    await btn('仅看带想法');await btn('仅看自己');await btn('关闭批注');assert.equal(await evaluate(`!!${q('.tc-ink-pink.has-comment')}`),false);
  });
  await run('continuous-mode-releases-distant-canvases-and-saves-offset',async()=>{
    await btn('连续滚动');await ready(2);assert.equal(await evaluate(`document.querySelectorAll('.tc-pdf-page').length`),12);
    await evaluate(`window.oldCanvas=${page(2)}.querySelector('canvas');${v}.scrollTop=${page(9)}.offsetTop`);await ready(9);
    await wait(`!window.oldCanvas.width && !window.oldCanvas.height && document.querySelectorAll('.tc-pdf-page canvas').length<=3`,'canvas release');
    for (const label of ['目录','批注','关闭批注']) {
      await btn(label);await ready(9);
      assert.ok(await evaluate(`Math.abs(${v}.scrollTop-${page(9)}.offsetTop)<2`),`page 9 after ${label}`);
    }
    await btn('上一页');await ready(8);await btn('分页阅读');await ready(8);
    await evaluate(`${v}.scrollTop=${page(8)}.offsetHeight*.12`);
    await until(()=>progress()?.page===8 && Math.abs(progress().ratio-.12)<.005,'local page and offset');
    await btn('关闭阅读');await wait(`!${v}`,'reader closed');
  });
  await run('kanban-banner-resume-and-live-progress',async()=>{
    await open('Reading.md');await command('open-kanban');const badge=q('.tc-kanban-reading');
    const fill=q('.team-core-kanban-note-tracker.is-book .team-core-kanban-progress-fill');
    await wait(`${badge}?.textContent==='📖 67%' && ${fill}?.style.width==='67%'`,'kanban reading progress');await open(card);
    const resume='.tc-book-banner .tc-book-resume';await wait(`${q(resume)}?.textContent.includes('67%')`,'banner progress');
    await click(resume);await ready(8);assert.ok(await evaluate(`Math.abs(${v}.scrollTop/${page(8)}.offsetHeight-.12)<.005`));
    for(const name of ['自动切白边','深色护眼'])assert.equal(await evaluate(`${q(`.tc-reader-top button[aria-label="${name}"]`)}.getAttribute('aria-pressed')`),'true');
    assert.match(await evaluate(`${status}.textContent`),/110%/);await btn('适应宽度');await ready(8);
    await btn('下一页');await ready(9);await wait(`${badge}?.textContent==='📖 75%' && ${fill}?.style.width==='75%' && ${q(resume)}?.textContent.includes('75%')`,'live progress');
    await btn('关闭阅读');await wait(`!${v}`,'closed');assert.equal(read(card),front);assert.doesNotMatch(read('Reading.md'),/%/);
  });
  await run('markdown-command-jumps-to-image-only-page',async()=>{
    await open(priv);await wait(`app.workspace.activeLeaf.view.editor?.getValue().includes('潮峰')`,'editor');
    await evaluate(`(()=>{const ed=app.workspace.activeLeaf.view.editor;ed.setCursor(ed.offsetToPos(ed.getValue().indexOf('潮峰')))})()`);
    await wait(`!!${q('.workspace-leaf.mod-active .tc-anchor.tc-ink-blue')} && [...document.querySelectorAll('.workspace-leaf.mod-active .cm-content img')].some(i=>i.naturalWidth>10)`,'live preview and cropped embed');
    await evaluate(`${q('.workspace-leaf.mod-active .tc-anchor.tc-ink-blue')}.scrollIntoView({block:'center'})`);
    if(options.screenshots)await wait(`!document.querySelector('.notice')`,'notices cleared');
    await desktop.screenshot('v020-live-preview');
    await command('jump-to-book-annotation');await ready(3);await wait(`!!${q('.tc-pdf-flash')} && !!${q('.pdf-rect')}`,'located image region');
  });
  await run('live-preview-and-reading-view-badges-jump-to-original',async()=>{
    await btn('关闭阅读');await wait(`!${v}`,'reader closed');
    await click('.workspace-leaf.mod-active .markdown-source-view .tc-anchor.tc-ink-green');await ready(2);
    await btn('关闭阅读');await wait(`!${v}`,'reader closed');
    await evaluate(`app.workspace.getLeaf('tab').openFile(app.vault.getFileByPath('${priv}'),{state:{mode:'preview'}})`);
    const anchor='.workspace-leaf.mod-active .markdown-reading-view .tc-anchor.tc-ink-blue';
    await wait(`!!${q(anchor)}`,'reading view badge');
    await click(anchor);await ready(3);await wait(`!!${q('.tc-pdf-flash')}`,'reading view jump');
  });
  await run('pdf-search-page-stream-and-return',async()=>{
    await btn('目录');await click('.tc-book-tabs button:last-child');
    await evaluate(`(()=>{const input=${q('.tc-book-search input')};input.value='The tide';input.dispatchEvent(new Event('input'))})()`);
    await click('.tc-book-hit[data-index="0"]');await ready(1);
    await btn('进度');await click('.tc-reader-return');await ready(3);await btn('进度');
  });
  await run('pdf-ai-local-crop-and-text-annotation',async()=>{
    await evaluate(`(async()=>{const p=app.plugins.plugins['team-core'];p.teamCoreSettings.aiBridgeEnabled=true;await p.syncAiBridgeState();return true})()`);
    await withBookAi(desktop,{evaluate,send,wait},async({action,ask,reply})=>{
      await ready(3);await btn('框选批注');
      const b=await evaluate(`${page(3)}.getBoundingClientRect().toJSON()`);
      for(const [type,x,y] of [['mousePressed',.29,.12],['mouseMoved',.64,.32],['mouseReleased',.64,.32]]) {
        await send('Input.dispatchMouseEvent',{type,x:b.x+x*b.width,y:b.y+y*b.height,button:'left',buttons:type==='mouseReleased'?0:1,clickCount:1});
      }
      await wait(`!!${d}.querySelector('.cm-content')`,'rectangle form');
      await evaluate(`${d}.querySelector('.cm-content').focus()`);
      await send('Input.insertText',{text:'尚未保存的个人想法'});
      await click('.tc-compose-footer .tc-ask-ai');
      await wait(`${q('.tc-book-ai-quote img')}?.naturalWidth>10`,'reader crop preview');
      const crop=await ask('解释框选区域。');
      assert.equal(crop.path,card);assert.equal(crop.book.page,3);
      assert.ok(!JSON.stringify(crop).includes('尚未保存的个人想法'));
      const png=crop.book.imagePath;
      assert.match(png.replaceAll('\\','/'),/\/ai-clips\/[0-9a-f]{64}\.png$/);
      const bytes=readFileSync(png), digest=createHash('sha256').update(bytes).digest('hex');
      assert.equal(png.replaceAll('\\','/'),desktop.path(`${pluginDir}/ai-clips/${digest}.png`).replaceAll('\\','/'));
      assert.equal(bytes.toString('hex',0,8),'89504e470d0a1a0a');
      await reply(crop,'这是对扫描图的解读。','none');await action('存为批注');
      await wait(`!${q('.tc-book-ai')}`,'saved crop');
      await wait(`!${d}.hidden && ${d}.querySelector('.cm-content')?.textContent==='尚未保存的个人想法'`,'unsent thought restored');
      await btn('关闭批注');
      await until(()=>!existsSync(png),'clean local AI clip');
      const stored=`私人笔记/读书批注/assets/${digest}.png`;
      assert.ok(readFileSync(desktop.path(stored)).equals(bytes));
      assert.ok(read(priv).includes(stored) && read(priv).includes('这是对扫描图的解读。') && !read(priv).includes('ai-clips'));
      await btn('上一页');await ready(2);await select('The tide',true);await click('.tc-selection .tc-ask-ai');
      const text=await ask('解释潮汐。');
      assert.equal(text.path,card);assert.equal(text.book.page,2);assert.match(text.book.quote,/^The tide/);assert.equal(text.book.imagePath,undefined);
      await reply(text,'海面周期性升降。','none');await action('存为批注');
      await wait(`!${q('.tc-book-ai')}`,'saved text');
      assert.ok(read(priv).includes('海面周期性升降。'));assert.equal(read(peer),teammate);
      report.data.bookAi={clipSha256:digest,cleaned:true,quote:text.book.quote};
      await btn('下一页');await ready(3);
    });
  });
  await run('mobile-390-alignment-and-team-bottom-sheet',async()=>{
    try {
      await send('Emulation.setDeviceMetricsOverride',{width:390,height:800,deviceScaleFactor:1,mobile:false});
      await wait(`innerWidth===390&&${v}.clientWidth>340`,'narrow view');
      await evaluate(`${v}.dispatchEvent(new MouseEvent('click',{clientX:195,clientY:400}))`);
      await btn('进度');await evaluate(`(()=>{const input=${q('.tc-reader-progress input')};input.value=1667;input.dispatchEvent(new Event('change'))})()`);await ready(2);await btn('进度');
      report.data.mobileError=await aligned();await btn('批注');await btn('团队共读');await btn('关闭批注');
      const bubble=await evaluate(`${q('.tc-ink-pink .tc-pdf-bubble')}.getBoundingClientRect().toJSON()`);
      assert.ok(bubble.left>await evaluate(`${line('The shoreline')}.getBoundingClientRect().right`));
      for(const type of ['mousePressed','mouseReleased']) await send('Input.dispatchMouseEvent',{type,x:bubble.x+bubble.width/2,y:bubble.y+bubble.height/2,button:'left',clickCount:1});
      await wait(`${d}.querySelector('.is-selected')?.textContent.includes('岸线')`,'mobile team bubble');
      assert.ok(await evaluate(`(()=>{const b=${d}.getBoundingClientRect();return b.width===390 && b.height===400 && b.bottom===800 && [${d},${q('.tc-reader-top')},${q('.tc-reader-bottom')}].every(el=>el.scrollWidth<=390)})()`));
      await desktop.screenshot('v020-pdf-390');assert.equal(read(peer),teammate);
      await btn('关闭批注');await btn('排版');await btn('连续滚动');await ready(2);await btn('目录');
      assert.ok(await evaluate(`${v}.clientWidth>340 && ${q('.tc-pdf-goto input')}.offsetWidth>=80 && ${q('.tc-reader-toc')}.getBoundingClientRect().right>${v}.getBoundingClientRect().left`));
      await evaluate(`${q('.tc-pdf-goto input')}.value=12`);await click('.tc-pdf-goto button');await ready(12);
      assert.equal(await evaluate(`${q('.tc-reader [aria-label="下一页"]')}.disabled`),true);
    } finally {await send('Emulation.clearDeviceMetricsOverride');}
    await btn('关闭阅读');
  });
  await run('standalone-pdf-citation-split-and-collect',async()=>{
    const state=()=>evaluate('app.workspace.activeLeaf.getViewState().state');
    const newCard='书库/《潮汐研究》.md';
    await open(paper);
    await command('open-pdf-reader');await ready(1);
    assert.equal((await state()).card,'');assert.ok(!exists(newCard));
    assert.ok(await evaluate(`!!${q('.tc-reader.is-standalone')} && !${q('.tc-book-only')}.getClientRects().length`));
    await evaluate(`(()=>{const view=app.workspace.activeLeaf.view;view.clock.since=Date.now()-60000;view.clock.activeUntil=Date.now();view.tick(true)})()`);
    await until(()=>readingRecord(desktop,paper)?.minutes===1,'standalone PDF minute');
    await btn('下一页');await ready(2);
    await btn('关闭阅读');await wait(`!${v}`,'standalone closed');
    await open(paper);await command('open-pdf-reader');await ready(2);
    await withBookAi(desktop,{evaluate,send,wait},async({action,ask,reply})=>{
      await select('The tide',true,true);
      const link=`[[${paper}#page=2]]`;
      const selection=await evaluate('getSelection().toString()');
      assert.equal(await copied(()=>btn('复制引用')),selection.trimEnd()+'\n\n'+link);
      await wait(`${q('.tc-selection')}.hidden`,'selection cleared');
      await select('The tide',true,true);await click('.tc-selection .tc-ask-ai');
      const question=await ask('请概括这一句。');
      assert.equal(question.path,paper);assert.equal(question.book.title,'潮汐研究.pdf');assert.equal(question.book.page,2);
      const message='潮水周期性地涌回海湾。';
      await reply(question,message,'none');
      await desktop.screenshot('desktop-v031-standalone-pdf');
      assert.equal(await copied(()=>action('复制（带页码引用）')),message+'\n\n'+link);
      await action('插入到分屏笔记');assert.ok(await evaluate(`!!${q('.tc-book-ai')}`));
      assert.ok((await desktop.notices()).some(s=>s.includes('可编辑的 Markdown 笔记')));
      await evaluate(`(async()=>{const reader=app.workspace.activeLeaf;const leaf=app.workspace.getLeaf('split','vertical');await leaf.openFile(app.vault.getFileByPath('Start.md'),{state:{mode:'source'}});app.workspace.setActiveLeaf(reader);return true})()`);
      await wait(`!!${q('.workspace-leaf-content[data-type=markdown] .cm-content')} && !!${q('.tc-book-ai')}`,'split editor');
      await action('插入到分屏笔记');
      await wait(`!${q('.tc-book-ai')}`,'inserted in split');
      await until(()=>read('Start.md').includes(message+'\n\n'+link),'split note saved');
      assert.ok(!exists(newCard));
      await btn('收录到书架');await wait(`!${q('.tc-reader.is-standalone')} && !!${q('.tc-book-only')}.getClientRects().length`,'full reader');
      assert.ok(read(newCard).includes(`[[${paper}]]`));await ready(2);
      assert.equal(readingRecord(desktop,paper).minutes,1);assert.equal(readingRecord(desktop,paper).card,newCard);
      report.data.standalone={path:question.path,link,card:(await state()).card};
      await btn('关闭阅读');
    });
  });
  await run('external-pdf-protocol-resume-ai-and-collect',async()=>{
    const name='临时潮汐 # & %23 (1).pdf',path=join(dirname(desktop.vault),name);
    writeFileSync(path,pdf,{flag:'wx'});
    const files=()=>readdirSync(desktop.vault,{recursive:true,withFileTypes:true}).filter(e=>e.isFile()).map(e=>join(e.parentPath,e.name)).sort();
    const local=()=>JSON.parse(read(`${pluginDir}/local-state.json`));
    const start=async()=>{await command('open-external-pdf');await wait(`!!${q('.tc-pdf-drop')}?.getClientRects().length`,'temporary reader');};
    await wait(`!${v}`,'previous reader closed');
    await evaluate(`app.workspace.getLeavesOfType('markdown').filter(l=>l.view.file?.path==='Start.md' && l.view.containerEl.getClientRects().length).forEach(l=>l.detach())`);
    await start();
    const before=files(),requestsBefore=requests.length;
    const uri=`obsidian://team-core-pdf?vault=TestVault&pdf=${encodeURIComponent(path)}`;
    await evaluate(`app.workspace.protocolHandler.execCapacitorUrl(${JSON.stringify(uri)})`);
    await ready(1);
    assert.equal(await evaluate(`${v}.dataset.source`),'external');
    assert.equal(await evaluate(`${q('.tc-reader-top strong')}.textContent`),name);
    await btn('下一页');await ready(2);
    await until(()=>local().externalReadingProgress?.[path]?.page===2,'external page persisted');
    assert.deepEqual(local().recentExternalPdfs,[path]);
    assert.deepEqual(files(),before);
    await btn('关闭阅读');await wait(`!${v}`,'external closed');await start();
    await wait(`${q('.tc-pdf-resume')}?.textContent.includes('第 2 页')`,'recent PDF resume page');
    const point=await evaluate(`(()=>{const b=${q('.tc-pdf-drop')}.getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2}})()`);
    for (const type of ['dragEnter','dragOver','drop']) await send('Input.dispatchDragEvent',{type,...point,data:{items:[],files:[path],dragOperationsMask:1}});
    await ready(2);assert.deepEqual(files(),before);
    await btn('关闭阅读');await wait(`!${v}`,'dropped PDF closed');await start();
    if(options.screenshots) await wait(`!${q('.notice')}`,'clear prior notifications');
    await desktop.screenshot('desktop-v031-external-pdf-start');
    await click('.tc-pdf-resume');await ready(2);
    const citation=`《${name}》第 2 页`;
    await withBookAi(desktop,{evaluate,send,wait},async({action,ask,reply})=>{
      await select('The tide',true,true);
      const selection=await evaluate('getSelection().toString()');
      assert.equal(await copied(()=>btn('复制引用')),selection.trimEnd()+'\n\n'+citation);
      await select('The tide',true,true);await click('.tc-selection .tc-ask-ai');
      const question=await ask('这句话描述什么现象？');
      assert.equal(question.book.citation,citation);assert.equal(question.book.page,2);
      assert.equal(question.book.title,name);assert.ok(!JSON.stringify(question).includes('team-core-pdf-'));
      await reply(question,'海水随潮汐周期性地涌回海湾。','diagram','<svg viewBox="0 0 320 75"><path stroke="currentColor" fill="none" stroke-width="2" d="M0 38 Q40 -20 80 38 T160 38 T240 38 T320 38"/></svg>');
      await wait(`!!${q('.tc-book-ai iframe')}`,'inline diagram');
      if(options.screenshots) await wait(`!${q('.notice')}`,'clear copy notification');
      await desktop.screenshot('desktop-v031-external-pdf');
      await action('继续追问');
      const next=await ask('用一句话总结。');assert.equal(next.book.citation,citation);
      const message='潮汐使海面周期性升降。';
      await reply(next,message,'none');
      assert.equal(await copied(()=>action('复制（带页码引用）')),message+'\n\n'+citation);
      await evaluate(`(async()=>{const reader=app.workspace.activeLeaf,split=window.externalSplit=app.workspace.getLeaf('split','vertical');await split.openFile(app.vault.getFileByPath('Start.md'),{state:{mode:'source'}});app.workspace.setActiveLeaf(reader);return true})()`);
      await wait(`!!${q('.workspace-leaf-content[data-type=markdown] .cm-content')}`,'external split');
      await action('插入到分屏笔记');await wait(`!${q('.tc-book-ai')}`,'inserted external answer');
      await until(()=>read('Start.md').includes(message+'\n\n'+citation),'plain source in split');
      await evaluate('window.externalSplit.detach();delete window.externalSplit');
      await wait(`${v}.clientWidth>800`,'full-width reader');
      await evaluate(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))`);
      await ready(2);
      await btn('下一页');await ready(3);await btn('框选区域');
      const b=await evaluate(`${page(3)}.getBoundingClientRect().toJSON()`);
      for(const [type,x,y] of [['mousePressed',.29,.12],['mouseMoved',.64,.32],['mouseReleased',.64,.32]]) {
        await send('Input.dispatchMouseEvent',{type,x:b.x+x*b.width,y:b.y+y*b.height,button:'left',buttons:type==='mouseReleased'?0:1,clickCount:1});
      }
      await click('.tc-selection .tc-ask-ai');
      const crop=await ask('解释这个区域。');
      assert.equal(crop.book.citation,`《${name}》第 3 页`);
      assert.ok(existsSync(crop.book.imagePath));
      await reply(crop,'扫描页示意。','none');await action('关闭');
      await until(()=>!existsSync(crop.book.imagePath),'temporary crop removed');
    });
    assert.deepEqual(files(),before);assert.equal(requests.length,requestsBefore);
    assert.ok(!JSON.stringify(local().readingProgress??{}).includes('external-pdf:'));
    assert.ok(!read(`${pluginDir}/data.json`).includes(name));
    assert.ok(!await evaluate(`JSON.stringify(app.plugins.plugins['team-core'].books.reading.snapshot()).includes(${JSON.stringify(name)})`));
    await btn('收录到书架');await wait(`!!${q('.tc-reader:not(.is-standalone)')} && ${v}.dataset.source!=='external'`,'collected external PDF');
    await ready(3);
    const state=await evaluate('app.workspace.activeLeaf.getViewState().state');
    assert.equal(state.path,`私人笔记/${asset}`);assert.match(state.card,/^私人笔记\/书库\/《临时潮汐/);
    assert.ok(read(state.card).includes(`[[${state.path}]]`));assert.ok(readFileSync(desktop.path(state.path)).equals(pdf));
    assert.ok(readFileSync(path).equals(pdf));assert.equal(readingRecord(desktop,state.path,state.card).page,3);
    report.data.external={name,citation,addedFilesBeforeCollect:0,continuedPage:2,collectedPage:3,card:state.card};
    await btn('关闭阅读');await wait(`!${v}`,'collected closed');
    unlinkSync(path);await start();await click('.tc-pdf-resume');
    await until(async()=> (await desktop.notices()).some(s=>s.includes('找不到本机 PDF')),'missing external PDF notice');
    await click('.tc-pdf-recents button[aria-label^="移除记录"]');
    await until(()=>!local().recentExternalPdfs.length,'remove missing PDF');
  });
  assert.deepEqual(desktop.consoleMessages,[]);
} catch(error){report.error(error);}
finally {server.close();await report.finish(desktop);}
