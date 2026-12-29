import assert from 'node:assert/strict';
import { timedBook,verifyReopen } from './e2e/book-speed.mjs';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createServer } from 'node:http';
import { parseArgs } from 'node:util';
import { createDesktop, createReport, desktopOptions, listenLocal, pluginDir, until } from './e2e/desktop.mjs';
import { fixtureEpub } from './e2e/epub-fixture.mjs';
import { readingRecord } from './e2e/reading-record.mjs';
import { exerciseSpeech, speechFixture } from './e2e/speech.mjs';
import { readerDrag, withBookAi } from './e2e/book-ai.mjs';

const { values: options } = parseArgs({ options: desktopOptions });
if (options.help) {
  console.log('npm run e2e:reader -- --allow-desktop [--report NEW_JSON]');
  process.exit(0);
}
const report = createReport('reader', options);
const desktop = createDesktop(options, 'reader');
const data = fixtureEpub();
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const path = `assets/tc-sha256-${hash(data)}.epub`;
const large = fixtureEpub({padding: 9*1024*1024, nav:false});
const largePath = `assets/tc-sha256-${hash(large)}.epub`;
const remote = fixtureEpub({padding: 10*1024*1024});
const remoteHash = hash(remote), remotePath = `assets/tc-sha256-${remoteHash}.epub`;
const ranges = [];
const pendingSuffix = [];
let holdSuffix = true;
const local = () => {
  const config = JSON.parse(readFileSync(desktop.path(`${pluginDir}/data.json`), 'utf8'));
  return {readingPreferences:config.readingPreferences,readingProgress:{[path]:readingRecord(desktop,path)}};
};
const traffic = [];
const server = createServer((req,res) => {
  traffic.push([req.method, req.url]);
  if (req.method === 'GET' && req.url.endsWith('/'+remoteHash)) {
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
    if (!range) return res.writeHead(416).end();
    const start = Number(range[1]), end = Number(range[2]);
    ranges.push([start,end]);
    const send = () => res.writeHead(206, {'Content-Range':`bytes ${start}-${end}/${remote.length}`,
      'Content-Length':end-start+1, ETag:'"book-v1"'}).end(remote.subarray(start,end+1));
    if (start && holdSuffix) pendingSuffix.push(send);
    else send();
    return;
  }
  if (req.method !== 'GET' || !req.url.endsWith('/'+hash(data))) return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': 'application/epub+zip', 'Content-Length': data.length }).end(data);
});
try {
  const endpoint = await listenLocal(server);
  desktop.put('Start.md','# Reader\n');
  desktop.put('独立航海.epub',data);
  const audioPath='assets/潮声.epub';
  const fixtureAudio=fixtureEpub({extraChapters:2,padding:1024});
  desktop.put(audioPath,fixtureAudio);
  const card = ebook => `---\ntype: book\nebook: "[[${ebook}]]"\n---\n`;
  desktop.put('潮声.md',card(audioPath));
  desktop.put('书.md',card(path));
  desktop.put('大书.md',card(largePath));
  desktop.put('远洋.md',card(remotePath));
  desktop.put('群岛.md',card('assets/islands.epub'));
  desktop.put('assets/islands.epub',fixtureEpub({extraChapters:4,characterErrors:true,illustrations:true}));
  desktop.put(largePath,large);
  const entry = bytes => ({sha256:hash(bytes), size:bytes.length, mime:'application/epub+zip',uploadedAt:new Date().toISOString(),uploadedBy:'fixture'});
  desktop.json('.team/assets-manifest.json', { version:1, files: { [path]:entry(data), [remotePath]:entry(remote) }, retired:{} });
  desktop.json(`${pluginDir}/ai-bridge-seq.json`,{sequence:41});
  desktop.json(`${pluginDir}/inbox-board.json`,{items:['fixture']});
  const { evaluate, send } = await desktop.start({ aiBridgeEnabled:true, gitUsername:'Alice', lazyAttachments:true, attachmentStorageProvider:'webdav', attachmentWebdavUrl:`${endpoint}/`,readingProgress:{'旧书.epub':{spineIndex:1,ratio:.25,updatedAt:12}},privateSyncState:{version:1,entries:{}},diagnosticLogs:[] });
  const pluginJson = name=>JSON.parse(readFileSync(desktop.path(`${pluginDir}/${name}.json`),'utf8'));
  const migrated = await until(()=>pluginJson('local-state'),'local state migration');
  assert.equal(migrated.aiBridgeSeq,41);
  assert.deepEqual(migrated.archivedInboxBoard,{items:['fixture']});
  assert.ok(!('inboxBoard' in migrated));
  await until(()=>readingRecord(desktop,'旧书.epub')?.updatedAt===12 && !pluginJson('local-state').readingProgress?.['旧书.epub'],'legacy ledger');
  assert.equal(pluginJson('private-sync-state').version,1);
  assert.ok(existsSync(desktop.path(`${pluginDir}/diagnostic-logs.json`)));
  for(const name of ['inbox-board','ai-bridge-seq']) assert.ok(!existsSync(desktop.path(`${pluginDir}/${name}.json`)));
  assert.equal(await desktop.version(),'1.15.1');
  const q = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const root = q('.tc-reader');
  const v = q('.tc-reader-viewport');
  const wait = (expr,label) => until(()=>evaluate(expr),label,6500);
  const click = async selector => {
    await wait(`Boolean(${q(selector)}?.getClientRects().length)`,selector);
    await evaluate(`${q(selector)}.click()`);
  };
  const button = label => click(`.tc-reader [aria-label="${label}"]:is(button)`);
  const chapter = text => wait(`${v}?.querySelector('article[data-spine="${text==='海岸'?0:1}"] h1')?.textContent===${JSON.stringify(text)}`,text);
  const open = async (name='书') => {
    await evaluate("app.commands.executeCommandById('team-core:open-bookshelf')");
    await click(`.tc-book[data-path="${name}.md"] .tc-book-title`);
  };
  const close = async () => { await button('关闭阅读'); await wait(`!${root}`,'reader closed'); };
  const key = async (key,code) => {
    for (const type of ['rawKeyDown','keyUp']) await send('Input.dispatchKeyEvent',{type,key,code:key,windowsVirtualKeyCode:code,nativeVirtualKeyCode:code});
  };
  const evidence = async () => {
    const snapshot = await until(local, 'complete data.json snapshot');
    const reader = await evaluate(`(()=>{const v=${v};return {mode:${root}?.dataset.mode,text:v?.textContent.slice(0,100),size:v&&[v.clientWidth,v.clientHeight,v.scrollWidth,v.scrollHeight,v.scrollLeft,v.scrollTop],status:${q('.tc-reader-bottom span')}?.textContent}})()`);
    return {traffic:traffic.slice(),reader,progress:snapshot.readingProgress?.[path],prefs:snapshot.readingPreferences,active:await evaluate('app.workspace.activeLeaf?.getViewState().state?.path')};
  };
  const run = async (id,fn) => {
    await report.test(id,fn,evidence);
    if (!report.data.cases.at(-1).pass) throw new Error(`Prerequisite failed: ${id}`);
  };
  await run('deferred-reader-tab-restores-chinese-title-and-icon',async()=>{
    if(options.screenshots)await until(()=>evaluate(`!document.querySelector('.notice')`),'startup notices cleared',20000);
    const tab=await evaluate(`(async()=>{
      const w=app.workspace,p=app.plugins.plugins['team-core'],previous=w.activeLeaf,state={type:'team-core-book-reader',state:{path:'${audioPath}',card:'潮声.md',title:'潮声'}};
      await previous.openFile(app.vault.getFileByPath('Start.md'));
      const leaf=w.getLeaf('tab');
      w.setActiveLeaf(previous);
      // Simulate only the deferred shell; use Obsidian's real view factory and tab header.
      Object.defineProperties(leaf,{
        isDeferred:{configurable:true,value:true},getDisplayText:{configurable:true,value:()=>state.type},getViewState:{configurable:true,value:()=>state},
        loadIfDeferred:{configurable:true,value:async()=>{
          for(const key of ['isDeferred','getDisplayText','getViewState','loadIfDeferred'])delete leaf[key];
          await leaf.setViewState({...state,active:false});
        }}
      });
      const before=leaf.getDisplayText();await p.restoreGhostTabs();
      return {before,title:leaf.getDisplayText(),icon:leaf.view.getIcon(),lazy:!!leaf.view.deferredState,active:w.activeLeaf===leaf};
    })()`);
    report.data.ghost=tab;
    assert.deepEqual(tab,{before:'team-core-book-reader',title:'潮声',icon:'book-open',lazy:true,active:false});
    await wait(`[...document.querySelectorAll('.workspace-tab-header')].some(e=>e.querySelector('.workspace-tab-header-inner-title')?.textContent==='潮声'&&e.querySelector('.workspace-tab-header-inner-icon svg.lucide-book-open'))`,'rendered restored tab');
    await desktop.screenshot('desktop-v040-ghost');
    await evaluate(`app.workspace.getLeavesOfType('team-core-book-reader')[0].detach()`);
  });
  await run('wav-stream-collapse-restore-speed-highlight-progress-time-stop',async()=>{
    await open('潮声');await chapter('海岸');
    const fixture=await speechFixture();
    try {
      report.data.speech=await exerciseSpeech({evaluate,press:button,fixture,capture:name=>desktop.screenshot('desktop-v040-'+name),whilePlaying:async()=>{
        await until(()=>readingRecord(desktop,audioPath)?.ratio>0,'narration advances saved position',60000);
        await until(()=>readingRecord(desktop,audioPath)?.minutes>=1,'active listening minute recorded',71000);
        assert.equal(await evaluate('app.workspace.activeLeaf.view.tts.isPlaying'),true);
        report.data.narrated=readingRecord(desktop,audioPath);
      }});
    } finally {fixture.close();}
    // Detaching the leaf can precede its asynchronous onClose write. Compare
    // the rename with the actual last sentence, not an earlier debounced save.
    const position=await evaluate('app.workspace.activeLeaf.view.ratio');
    assert.ok(position>0);
    await close();
    await until(()=>Math.abs(readingRecord(desktop,audioPath)?.ratio-position)<.0001,'final listening position written');
  });
  await run('renamed-ebook-preserves-content-progress-and-time',async()=>{
    const renamed='assets/潮声改名.epub';
    const before=readingRecord(desktop,audioPath);
    await evaluate(`(async()=>{const v=app.vault;await app.fileManager.renameFile(v.getFileByPath('${audioPath}'),'${renamed}');return true})()`);
    await wait(`app.vault.adapter.read('潮声.md').then(s=>s.includes('潮声改名'))`,'book link updated');
    await wait(`app.metadataCache.getFileCache(app.vault.getFileByPath('潮声.md'))?.frontmatter?.ebook?.includes('潮声改名')`,'renamed book indexed');
    await open('潮声');await chapter('海岸');
    await wait(`app.workspace.activeLeaf.view.path==='${renamed}' && ${v}.scrollLeft+${v}.scrollTop>0`,'resumed position after rename');
    const after=await until(()=>readingRecord(desktop,renamed),'renamed record');
    assert.equal(readingRecord(desktop,audioPath),undefined);
    assert.equal(hash(readFileSync(desktop.path(renamed))),hash(fixtureAudio));
    report.data.rename={before,after};
    assert.equal(after.minutes,before.minutes);assert.equal(after.spineIndex,before.spineIndex);
    assert.ok(Math.abs(after.ratio-before.ratio)<.02 && after.ratio>0);
    await button('进度');await desktop.screenshot('desktop-v040-rename');await close();
  });
  await run('listen-on-first-click-and-stop-without-network',async()=>{
    await open('群岛');await chapter('海岸');
    assert.equal(await evaluate(`Boolean(${q('.tc-tts-audio')})`),false);
    await evaluate(`(()=>{
      const settings=app.plugins.plugins['team-core'].teamCoreSettings;
      if (settings.ttsEndpoint || settings.gitPassword) throw Error('Expected offline speech fixture');
      window.__spoken=[];
      speechSynthesis.speak=utterance=>window.__spoken.push(utterance.text);
    })()`);
    try {
      await button('听书');
      await wait(`window.__spoken[0]?.length>0 && ${root}.classList.contains('is-tts-open')`,'system speech requested');
      await button('关闭听书');
      assert.equal(await evaluate(`${q('.tc-tts-bar')}.hidden && !${root}.classList.contains('is-tts-open')`),true);
    } finally {
      await evaluate('delete speechSynthesis.speak;delete window.__spoken');
      await close();
    }
  });
  await run('epub-ai-turns-annotation-and-article-diff',()=>withBookAi(desktop,{evaluate,send,wait},async({tool,action,ask,reply})=>{
    await open('群岛');await chapter('海岸');
    const quote='岸边的灯塔照亮了远处的小船，水面上留下长长的倒影。';
    const selectQuote=async()=>{
      await evaluate(`(()=>{const t=[...${v}.querySelectorAll('p')].find(p=>p.textContent.includes('灯塔')).firstChild;
        const r=document.createRange();r.setStart(t,t.data.indexOf('岸边'));r.setEnd(t,t.length);getSelection().removeAllRanges();getSelection().addRange(r)})()`);
      await click('.tc-selection .tc-ask-ai');
    };
    const {stable,drag,firstTurn}=readerDrag({evaluate,send,wait});
    await selectQuote();
    const initial=await stable(), edge=await drag(-1200,-900);
    assert.ok(Math.abs(edge.x)<1 && Math.abs(edge.y)<1);
    await action('关闭');await wait(`!${q('.tc-book-ai')}`,'dragged panel closed');
    await selectQuote();
    assert.deepEqual(await stable(),initial,'fresh session returns to default position');
    const moved=await drag(-80,-100);
    assert.ok(Math.abs(initial.x-moved.x-80)<1 && Math.abs(initial.y-moved.y-100)<1);
    const position=async()=>{const {x,y}=await stable();assert.equal(x,moved.x);assert.equal(y,moved.y);};
    const first=await ask('这段话是怎样表现空间感的？');
    await position();
    assert.equal(first.path,'群岛.md');assert.equal(first.book.quote,quote);assert.equal(first.book.chapter,'海岸');
    assert.equal(first.book.imagePath,undefined);
    const thought='从岸边的灯塔到远处的小船，视线由近及远。';
    await reply(first,thought,'none');
    await position();
    await action('继续追问');
    await position();
    const second=await ask('水面上的倒影又有什么作用？');
    assert.deepEqual(first.book,second.book);
    await position();
    const waiting=await drag(1000,900);
    assert.ok(Math.abs(waiting.right)<1 && Math.abs(waiting.bottom)<1);
    await reply(second,'**倒影将视线引回近处。**\n\n灯塔和小船之间的亮光落在水面上，让读者看见了它们之间的距离。','diagram',
      '<svg viewBox="0 0 400 108"><rect width="400" height="108" rx="8" fill="#162f49"/><path fill="#244761" d="M0 71H400V108H0z"/><path fill="#ffe5a1" d="M47 70L52 26H65L70 70M48 23L58 10L69 23M321 65h40l-10 8h-22z"/><path d="M58 30L344 64 345 48Z" fill="#ffe39d" opacity="0.35"/><path stroke="#eac982" stroke-width="3" stroke-dasharray="21 8" d="M65 96L330 78M130 90L290 82"/></svg>');
    await wait(`!!${q('.tc-book-ai iframe')}`, 'reader interactive widget');
    const replied=await stable();
    assert.ok(replied.y<waiting.y && Math.abs(replied.bottom)<1);
    const placed=await drag(-70,-80);
    assert.ok(Math.abs(placed.right-70)<1 && Math.abs(placed.bottom-80)<1);
    try {
      await evaluate(`${root}.style.width='580px'`);
      await wait(`${root}.clientWidth===580`,'narrow AI pane');
      const narrow=await stable();
      assert.ok(narrow.x<placed.x && Math.abs(narrow.right)<1);
      report.data.readerDrag={initial,edge,moved,waiting,replied,placed,narrow};
    } finally { await evaluate(`${root}.style.removeProperty('width')`); }
    await wait(`Math.abs(${q('.tc-book-ai')}.offsetLeft-${placed.x})<1`,'restore preferred position');
    await stable();
    await desktop.screenshot('desktop-v030-reader-ai');
    await firstTurn();await wait(`!${q('.tc-book-ai iframe')} && ${q('.tc-book-ai .tc-ai-answer')}.textContent.includes('由近及远')`,'prior turn');
    const previous=await stable();assert.equal(previous.x,placed.x);assert.equal(previous.y,placed.y);
    await action('存为批注');
    await wait(`!${q('.tc-book-ai')} && !!${q('.tc-highlight.tc-my-ink')}`,'EPUB saved highlight');
    const annotation=desktop.path('私人笔记/读书批注/《群岛》- Alice.md');
    const raw=readFileSync(annotation,'utf8');assert.ok(raw.includes(quote)&&raw.includes(thought)&&!raw.includes('引回近处'));
    await button('批注');await button('从批注起草长文');
    await evaluate(`${q('.team-core-book-form [name=requirements]')}.value='按意象归类'`);
    await click('.tc-ai-organize');
    await wait(`!!${q('.workspace-leaf.mod-active .tc-ai-card[data-stage=waiting]')}`, 'automatic draft prompt');
    const [draft]=(await tool('poll_obsidian_events')).events;
    assert.equal(draft.type,'note_prompt');assert.match(draft.prompt,/群岛\.md[\s\S]*按意象归类[\s\S]*propose_note_edit/);
    const {content,sha256}=await tool('read_note',{path:draft.path});
    assert.ok(content.includes('[[群岛]]') && content.includes(quote) && content.includes(thought));
    const replacement=content.replace('## 海岸','## 海岸的光与影');
    const result=tool('propose_note_edit',{event_id:draft.id,expected_sha256:sha256,replacement});
    await wait(`!!${q('.tc-ai-accept')}`,'article diff');
    assert.equal(readFileSync(desktop.path(draft.path),'utf8'),content);
    await click('.tc-ai-accept');assert.ok((await result).accepted);
    assert.equal(readFileSync(desktop.path(draft.path),'utf8'),replacement);
    assert.equal(readFileSync(annotation,'utf8'),raw);
    report.data.bookAi={book:first.path,turns:2,savedTurn:1,draft:draft.path,diffConfirmed:true};
    await evaluate(`app.workspace.activeLeaf.detach()`);
    await close();
  }));
  await run('on-demand-epub-and-sanitized-current-chapter',async()=>{
    assert.equal(existsSync(desktop.path(path)),false);
    await open(); await chapter('海岸');
    await wait(`${v}.querySelector('img')?.naturalWidth===1`,'image decoded');
    assert.equal(traffic.length,1);
    assert.equal(await evaluate(`${v}.querySelectorAll('article,script,iframe,[onclick]').length`),1);
    assert.equal(await evaluate(`Boolean(window.badBook)||${v}.textContent.includes('第二章正文')`),false);
    assert.equal(await evaluate(`app.workspace.activeLeaf.view.locate({spineIndex:0,start:0,end:2})?.toString()`),'海岸');
    assert.ok(await evaluate(`${v}.scrollWidth > 3*${v}.clientWidth`));
  });
  await run('toc-docks-at-pane-breakpoint-and-overlays-in-split-view',async()=>{
    await evaluate('app.workspace.leftSplit.collapse();app.workspace.rightSplit.collapse()');
    await wait(`${root}.clientWidth>800`,'wide reader');
    const toc=q('.tc-reader-toc');
    const docked=`${v}.getBoundingClientRect().left>=${toc}.getBoundingClientRect().right`;
    await button('目录');
    await wait(`${toc}.offsetWidth===250 && ${docked}`,'EPUB dock');
    report.data.dock=await evaluate(`[${toc},${v}].map(el=>el.getBoundingClientRect().toJSON())`);
    await desktop.screenshot('v020-epub-toc-dock');
    try {
      for (const width of [759,760]) {
        await evaluate(`${root}.style.width='${width}px'`);
        await wait(`${root}.clientWidth===${width} && (${docked})===${width>=760}`,`pane width ${width}`);
        if(width===759) assert.ok(await evaluate(`${v}.clientWidth>650`));
      }
    } finally {await evaluate(`${root}.style.removeProperty('width')`);}
    await button('目录');
  });
  await run('mouse-double-click-selects-sentence',async()=>{
    const point = await evaluate(`(()=>{
      const p=[...${v}.querySelectorAll('p')].find(p=>p.textContent.includes('灯塔'));
      const n=p.firstChild, i=n.textContent.indexOf('灯塔');
      const r=document.createRange();r.setStart(n,i);r.setEnd(n,i+1);
      const b=r.getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2};
    })()`);
    for(const clickCount of [1,2]) {
      for(const type of ['mousePressed','mouseReleased']) await send('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount});
    }
    await wait(`getSelection().toString()==='岸边的灯塔照亮了远处的小船，水面上留下长长的倒影。'`,'desktop sentence');
    await evaluate('getSelection().removeAllRanges()');
  });
  await run('keyboard-paging-columns-and-anchor',async()=>{
    await key('ArrowRight',39); await wait(`${v}.scrollLeft>0`,'forward page');
    await key('PageUp',33); await wait(`${v}.scrollLeft===0`,'previous page');
    await button('切换单双栏');
    assert.equal(await evaluate(`getComputedStyle(${v}.querySelector('article')).columnCount`),'2');
    await click('.tc-reader-viewport a[href]');
    await wait(`${v}.scrollLeft > 2*${v}.clientWidth`,'internal anchor');
    assert.ok(await evaluate(`(()=>{const p=[...${v}.querySelectorAll('p')].find(p=>p.textContent.includes('· 70。'));const r=p.getBoundingClientRect(),b=${v}.getBoundingClientRect();return r.left>=b.left-1&&r.left<b.right})()`));
  });
  await run('book-search-locates-sentence-and-jumps-back',async()=>{
    await button('目录');await click('.tc-book-tabs button:last-child');
    await evaluate(`(()=>{const input=${q('.tc-book-search input')};input.value='第二章正文 · 87';input.dispatchEvent(new Event('input'))})()`);
    await wait(`${q('.tc-book-hit mark')}?.textContent==='第二章正文 · 87'`,'search result');
    await desktop.screenshot('v030-epub-search');
    await click('.tc-book-hit');await chapter('远航');
    await wait(`(()=>{const p=[...${v}.querySelectorAll('p')].find(e=>e.textContent.includes('正文 · 87')),r=p?.getBoundingClientRect(),b=${v}.getBoundingClientRect();return r&&r.left>=b.left-1&&r.left<b.right})()`,'hit visible');
    await button('进度');await desktop.screenshot('v030-epub-progress');
    await click('.tc-reader-return');await chapter('海岸');
    await click('.tc-reader-return');await chapter('远航');
    await click('.tc-reader-return');await chapter('海岸');await button('进度');
  });
  await run('nested-toc-replaces-chapter',async()=>{
    await button('目录'); await click('.tc-reader-toc ol ol button'); await chapter('远航');
    assert.equal(await evaluate(`${v}.querySelectorAll('article').length`),1);
    assert.equal(await evaluate(`${v}.textContent.includes('第一章正文')`),false);
    assert.equal(await evaluate(`${v}.scrollLeft`),0);
    await evaluate(`${v}.dispatchEvent(new WheelEvent('wheel',{deltaY:-100,bubbles:true,cancelable:true}))`); await chapter('海岸');
    await wait(`Math.abs(${v}.scrollWidth-${v}.clientWidth-${v}.scrollLeft)<2`,'last spread of previous chapter');
    await button('下一页'); await chapter('远航');
  });
  await run('scroll-typography-and-durable-local-progress',async()=>{
    await button('连续滚动'); await button('排版');
    for (const [name,value] of [['fontSize',23],['lineHeight',2],['maxWidth',660]]) {
      await evaluate(`(()=>{const el=${q('.tc-reader-settings [name='+name+']')};el.value='${value}';el.dispatchEvent(new Event('input',{bubbles:true}))})()`);
    }
    await button('增大字号');await button('减小字号');await desktop.screenshot('v020-typography');await button('排版');
    assert.equal(await evaluate(`getComputedStyle(${v}.querySelector('article')).fontSize`),'23px');
    await wait(`${v}.querySelectorAll('article').length===2`,'previous chapter preloaded');
    const second=`${v}.querySelector('article[data-spine="1"]')`;
    await evaluate(`${v}.scrollTop=${second}.offsetTop-100`);await wait(`!!${q('.tc-reader-toc [data-index="0"].is-active')}`,'scroll to first');
    await evaluate(`${v}.scrollTop=${second}.offsetTop+(${second}.offsetHeight-${v}.clientHeight)*.55`);
    await wait(`!!${q('.tc-reader-toc [data-index="1"].is-active')}`,'scroll to second');
    await until(()=>Math.abs(local().readingProgress?.[path]?.ratio-.55)<.01,'progress persisted');
    for (const label of ['目录','批注','关闭批注']) {
      await button(label);
      await wait(`Math.abs((${v}.scrollTop-${second}.offsetTop)/(${second}.offsetHeight-${v}.clientHeight)-.55)<.01`,`${label} preserves chapter position`);
    }
    assert.deepEqual(local().readingPreferences,{mode:'scrolled',columns:2,fontSize:23,lineHeight:2,maxWidth:660,pdfZoomMode:'fit',pdfZoom:1,pdfAutoCrop:false,pdfDarkFilter:false,paper:'white',font:'default',indent:false,margin:16,ttsVoice:'zh-CN-YunjianNeural',ttsSpeed:1.25});
    assert.equal(local().readingProgress[path].spineIndex,1);
    assert.ok(local().readingProgress[path].updatedAt>0);
    const config=pluginJson('data');
    for(const key of ['readingProgress','readingProgressDeleted','privateSyncState','diagnosticLogs','aiBridgeSeq','inboxBoard']) assert.ok(!(key in config));
    assert.ok(pluginJson('local-state').aiBridgeSeq>41);
    report.data.localState={configBytes:Buffer.byteLength(JSON.stringify(config)),legacySequence:41,sequence:pluginJson('local-state').aiBridgeSeq};
    await close();
  });
  await run('book-banner-restores-whole-book-progress-and-second-chapter-position',async()=>{
    await evaluate(`app.workspace.getLeaf('tab').openFile(app.vault.getFileByPath('书.md'))`);
    const resume='.workspace-leaf.mod-active .tc-book-resume';
    const progress=local().readingProgress[path];
    assert.equal(progress.spineCount,2);
    const pct=Math.round(100*(1+progress.ratio)/2);
    await wait(`${q(resume)}?.textContent==='继续阅读（上次进度 ${pct}%）'`,'book-wide progress');
    await click(resume);
    await chapter('远航');
    await wait(`Math.abs(${v}.scrollTop/(${v}.scrollHeight-${v}.clientHeight)-.55)<.015`,'banner restored the second chapter position');
    await close();
  });
  await run('reopen-offline-after-plugin-reload',async()=>{
    await evaluate(`(async()=>{await app.plugins.disablePlugin('team-core');await app.plugins.enablePlugin('team-core')})()`);
    await open(); await chapter('远航');
    assert.equal(await evaluate(`${root}.dataset.mode`),'scrolled');
    await wait(`Math.abs(${v}.scrollTop/(${v}.scrollHeight-${v}.clientHeight)-.55)<.015`,'restored reader ratio');
    assert.equal(traffic.length,1);
    await button('上一章'); await chapter('海岸');
    await button('分页阅读');
  });
  await run('390px-touch-toggle-edge-tap-and-swipe',async()=>{
    try {
      await evaluate('app.workspace.leftSplit.collapse();app.workspace.rightSplit.collapse()');
      await send('Emulation.setDeviceMetricsOverride',{width:390,height:800,deviceScaleFactor:1,mobile:false});
      await send('Emulation.setTouchEmulationEnabled',{enabled:true});
      await wait(`innerWidth===390 && ${v}.clientWidth>=340`,'immersive narrow reader');
      const rect = await evaluate(`${v}.getBoundingClientRect().toJSON()`);
      report.data.narrow = rect;
      await wait(`!!${q('.tc-reader.is-immersive')}`,'immersive by default');
      await evaluate(`${v}.dispatchEvent(new MouseEvent('click',{clientX:195,clientY:400}))`);
      await wait(`!!${q('.tc-thumb')}?.offsetHeight`,'thumb tools');
      await button('目录');
      assert.ok(await evaluate(`${v}.clientWidth>=340 && ${q('.tc-reader-toc')}.getBoundingClientRect().right>${v}.getBoundingClientRect().left`));
      await button('目录');
      assert.equal(await evaluate(`getComputedStyle(${v}.querySelector('article')).columnCount`),'1');
      assert.ok(await evaluate(`[...${root}.querySelectorAll('button')].filter(b=>b.getClientRects().length).every(b=>b.offsetWidth>=36&&b.offsetHeight>=36)`));
      const touch = (type,x) => send('Input.dispatchTouchEvent',{type,touchPoints:x?[{x,y:Math.round(rect.top+rect.height*.58)}]:[]});
      const tap = async x => { await touch('touchStart',x); await touch('touchEnd'); };
      await tap(195); await wait(`getComputedStyle(${q('.tc-reader-top')}).visibility==='hidden'`,'hidden tools');
      const before = await evaluate(`${v}.scrollLeft`);
      await tap(350); await new Promise(resolve=>setTimeout(resolve,400));
      assert.equal(await evaluate(`getComputedStyle(${q('.tc-reader-top')}).visibility`),'hidden');
      assert.equal(await evaluate(`${v}.scrollLeft`),before);
      await touch('touchStart',310); await touch('touchMove',215); await touch('touchMove',80); await touch('touchEnd');
      await wait(`${v}.scrollLeft>${before}`,'touch swipe');
      const after = await evaluate(`${v}.scrollLeft`);
      await tap(40); await wait(`getComputedStyle(${q('.tc-reader-top')}).visibility==='hidden'`,'left edge hides tools');
      assert.equal(await evaluate(`${v}.scrollLeft`),after);
      await tap(195); await wait(`getComputedStyle(${q('.tc-reader-top')}).visibility==='visible'`,'restored tools');
    } finally {
      await send('Emulation.setTouchEmulationEnabled',{enabled:false});
      await send('Emulation.clearDeviceMetricsOverride');
    }
    await close();
  });
  await run('large-offline-epub-and-ncx',async()=>{
    report.data.rangeProbe = await evaluate(`(async()=>{
      const url=app.vault.adapter.getResourcePath('${largePath}');
      const response=await fetch(url,{headers:{Range:'bytes=30-59'},cache:'no-store'});
      const bytes=new Uint8Array(await response.arrayBuffer());
      return {status:response.status,range:response.headers.get('content-range'),size:bytes.length,bytes:[...bytes.slice(0,30)]};
    })()`);
    assert.equal(report.data.rangeProbe.size,30);
    assert.deepEqual(report.data.rangeProbe.bytes,[...large.slice(30,60)]);
    const target='.tc-book[data-path="大书.md"] .tc-book-title';
    const shelf=async()=>{await evaluate("app.commands.executeCommandById('team-core:open-bookshelf')");await wait(`!!${q(target)}`,'large book');};
    await shelf();const cold=await timedBook(evaluate,target,'EPUB');await chapter('海岸');await close();
    await shelf();const warm=await timedBook(evaluate,target,'EPUB');
    report.data.reopen=verifyReopen(cold,warm,true);
    await chapter('海岸'); await button('目录');
    assert.equal(await evaluate(`${q('.tc-reader-toc ol ol button')}.textContent`),'第二节');
    await click('.tc-reader-toc ol ol button'); await chapter('远航');
    await close();
    assert.equal(traffic.length,1);
    assert.equal(readFileSync(desktop.path('书.md'),'utf8'),card(path));
  });
  await run('on-demand-range-progress-touch-cancel-and-resume',async()=>{
    const chunk = 2*1024*1024, action = q('.tc-download-card button');
    const expected = Array.from({length:Math.ceil(remote.length/chunk)},(_,i)=>[i*chunk,Math.min((i+1)*chunk,remote.length)-1]);
    const byOffset = (a,b)=>a[0]-b[0];
    await open('远洋');
    await until(()=>pendingSuffix.length===3,'three ranges pending');
    assert.deepEqual(ranges.slice().sort(byOffset),expected.slice(0,4));
    await wait(`${q('.tc-download-card progress')}?.value===${chunk}`,'first range received');
    assert.equal(await evaluate(`${q('.tc-download-card progress')}.max`),remote.length);
    assert.match(await evaluate(`${v}.textContent`),/正在下载《远洋》2\.0 MB \/ 10\.0 MB · 20%取消下载/);
    const fits = `(()=>{const c=${q('.tc-download-card')}, r=c.getBoundingClientRect(), p=${v}.getBoundingClientRect();
      return c.scrollWidth<=c.clientWidth && Math.abs(r.left+r.right-p.left-p.right)<3 && Math.abs(r.top+r.bottom-p.top-p.bottom)<3 && ${action}.offsetHeight>=44})()`;
    assert.ok(await evaluate(fits));
    try {
      await send('Emulation.setDeviceMetricsOverride',{width:360,height:720,deviceScaleFactor:1,mobile:false});
      await send('Emulation.setTouchEmulationEnabled',{enabled:true});
      await wait(`innerWidth===360 && ${v}.clientWidth>=310 && ${fits}`,'centered narrow download');
      const tap = async () => {
        const r = await evaluate(`${action}.getBoundingClientRect().toJSON()`);
        await send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:r.x+r.width/2,y:r.y+r.height/2}]});
        await send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
      };
      await tap();
      await wait(`${v}.textContent.includes('已取消下载') && ${action}.textContent==='重新下载'`,'cancelled');
      assert.equal(existsSync(desktop.path(remotePath)),false);
      pendingSuffix.splice(0).forEach(send=>send());
      await tap();
      await wait(`!!${q('.tc-download-card progress')}`,'fresh reader request');
      await until(()=>pendingSuffix.length===3,'resumed window pending');
      assert.deepEqual(ranges.slice(4).sort(byOffset),expected.slice(1,4));
      holdSuffix = false;
      pendingSuffix.splice(0).reverse().forEach(send=>send());
      await chapter('海岸');
      assert.deepEqual(ranges.slice(4).sort(byOffset),expected.slice(1));
      assert.equal(hash(readFileSync(desktop.path(remotePath))),remoteHash);
      assert.equal(await evaluate(`!!${q('.tc-reader-download')}`),false);
    } finally {
      await send('Emulation.setTouchEmulationEnabled',{enabled:false});
      await send('Emulation.clearDeviceMetricsOverride');
    }
    await close();
  });
  await run('six-chapter-scroll-window-releases-distant-content',async()=>{
    await open('群岛');await chapter('海岸');await button('连续滚动');
    assert.equal(await evaluate(`app.workspace.activeLeaf.view.book.title`),'航海 & 日志 ©');
    assert.equal(await evaluate(`app.workspace.activeLeaf.view.book.toc[0].label`),'A & B — 海岸');
    const article=index=>`${v}.querySelector('article[data-spine="${index}"]')`;
    for(const i of [1,2,3,4,5,4,3,2,1,0]){
      const forward=await evaluate(`Number(${q('.tc-reader-bottom span')}.textContent.match(/\\d+/)[0])<=${i}`);
      await evaluate(`${v}.scrollTop=${forward?`${v}.scrollHeight`:'0'}`);
      await wait(`!!${article(i)}`,`preload ${i}`);
      if(i===5){
        await wait(`${article(i)}.querySelectorAll('img[alt*="图片不可用"]').length===5 && [...${article(i)}.querySelectorAll('img[src]')].every(im=>im.naturalWidth>0)`,'image decode and local fallback');
        const images=await evaluate(`(async()=>{
          const list=[...${article(i)}.querySelectorAll('img[src]')];
          if(!list.every(im=>im.src.startsWith('blob:')))throw Error('external image');
          const diagram=await (await fetch(list[4].src)).text();
          return {sizes:list.map(im=>[im.naturalWidth,im.naturalHeight]),shared:list[0].src===list[1].src,unsafe:/onload|script|foreignObject|iframe|https:|url\\(/i.test(diagram)};
        })()`);
        assert.deepEqual(images,{sizes:[[1,1],[1,1],[1,1],[1,1],[30,20],[24,12]],shared:true,unsafe:false});
        report.data.illustrations=images;
        assert.equal(await evaluate(`${article(i)}.textContent.includes('<a distant island]航线<继续向前。]')`),true);
        assert.equal(await evaluate(`${article(i)}.querySelector('script,[onclick]')===null`),true);
        assert.equal(await evaluate(`app.workspace.activeLeaf.view.chapters.get(5).anchors.get('A&B').textContent`),'A & B < 5 — © 🚀 � &unknown; &lt;');
        assert.equal(await evaluate(`${article(i)}.textContent.includes('<code>&nbsp;') && ${article(i)}.textContent.includes('<script>')`),true);
        assert.equal(await evaluate(`app.workspace.activeLeaf.view.chapters.get(5).links.get(${article(i)}.querySelector('a')).anchor`),'A&B');
      }
      await evaluate(`${v}.scrollTop=${article(i)}.offsetTop+70`);
      await wait(`${q('.tc-reader-bottom span')}.textContent.startsWith('第 ${i+1} / 6') && Math.abs(${v}.scrollTop-${article(i)}.offsetTop-70)<2`,`anchor ${i}`);
      assert.ok(await evaluate(`[...${v}.querySelectorAll('article')].every(a=>Math.abs(Number(a.dataset.spine)-${i})<=1)`));
    }
    await close();
  });
  await run('failed-preload-stops-until-manual-retry',async()=>{
    await open('群岛');await chapter('海岸');
    const attempts=await evaluate(`(async()=>{
      const view=app.workspace.activeLeaf.view, book=view.book, original=book.chapter, viewport=view.viewport;
      let calls=0;
      book.chapter=async function(index,doc){
        if(index===1){calls++;throw new Error('fixture unavailable');}
        return original.call(this,index,doc);
      };
      try {
        viewport.scrollTop=viewport.scrollHeight;
        for(let i=0;i<20;i++){
          viewport.dispatchEvent(new Event('scroll'));
          await new Promise(resolve=>setTimeout(resolve,10));
        }
        return {calls,notices:[...document.querySelectorAll('.notice')].filter(n=>n.textContent.includes('第 2 章预载失败')).length};
      } finally {book.chapter=original;}
    })()`);
    report.data.preloadFailure=attempts;
    assert.deepEqual(attempts,{calls:1,notices:1});
    await button('目录');await click('.tc-reader-toc ol ol button');await chapter('远航');
    await button('上一章');await chapter('海岸');await close();
  });
  await run('desktop-paper-contrast-and-footer-coverage',async()=>{
    await open('群岛');await chapter('海岸');
    const original=await evaluate(`document.body.classList.contains('theme-dark')?'dark':'light'`);
    const host=mode=>evaluate(`document.body.classList.replace('theme-${mode==='dark'?'light':'dark'}','theme-${mode}')`);
    const contrast=async (text,panel)=>{
      const [fg,bg]=await evaluate(`(()=>{const t=${q(text)},p=${q(panel)};if(!t?.offsetWidth || !t.textContent.trim() || !p?.offsetHeight)throw Error('Hidden ${text}');return [getComputedStyle(t).color,getComputedStyle(p).backgroundColor]})()`);
      const luminance=color=>{
        const [r,g,b]=color.match(/[\d.]+/g).slice(0,3).map(n=>Number(n)/255).map(n=>n<=.04045?n/12.92:((n+.055)/1.055)**2.4);
        return .2126*r+.7152*g+.0722*b;
      };
      const a=luminance(fg),b=luminance(bg);
      return Number(((Math.max(a,b)+.05)/(Math.min(a,b)+.05)).toFixed(2));
    };
    const samples=report.data.paperContrast=[];
    try {
      for(const mode of ['light','dark']) {
        await host(mode);
        for(const paper of ['white','paper','night','green']) {
          await button('主题');await click(`.tc-reader-colors [data-paper="${paper}"]`);await button('主题');
          await wait(`${root}.dataset.paper==='${paper}'`,'paper '+paper);
          const edges=await evaluate(`(()=>{const r=${root}.getBoundingClientRect(),bar=${q('.tc-reader-bottom')},b=bar.getBoundingClientRect();return {gap:r.bottom-b.bottom,covered:bar.contains(document.elementFromPoint(r.left+8,r.bottom-2)),bg:getComputedStyle(bar).backgroundColor,paper:getComputedStyle(${root}).backgroundColor}})()`);
          assert.ok(Math.abs(edges.gap)<1 && edges.covered,JSON.stringify(edges));
          const title=await contrast('.tc-reader-top strong','.tc-reader-top');
          const footer=await contrast('.tc-reader-bottom span','.tc-reader-bottom');
          await button('进度');
          const progress=await contrast('.tc-reader-stats strong','.tc-reader-progress');
          await button('进度');await button('批注');
          const notes=await contrast('.tc-thought-list','.tc-thoughts');
          await button('关闭批注');
          const sample={mode,preset:paper,...edges,title,footer,progress,notes};
          samples.push(sample);
          assert.ok(Math.min(title,progress,notes)>=4.5 && footer>=3,JSON.stringify(sample));
        }
      }
      assert.notEqual(samples[0].bg,samples[4].bg);
      assert.equal(new Set(samples.map(s=>s.paper)).size,4);
      await evaluate(`${v}.scrollTop=${v}.clientHeight`);
      await wait(`${v}.scrollTop>0`,'normal chapter body');
      await desktop.screenshot('desktop-v030-paper-theme');
      console.log('Paper contrast',JSON.stringify(samples));
    } finally { await host(original);await close(); }
  });
  await run('paper-font-spacing-persist-after-reopening',async()=>{
    await open('群岛');await chapter('海岸');await button('主题');await button('暖黄护眼纸');await button('排版');
    await button('字体');await button('首行缩进');await button('增大边距');
    await desktop.screenshot('v030-paper-typography');await close();
    await open('群岛');await chapter('海岸');
    assert.ok(await evaluate(`${root}.dataset.paper==='paper' && ${root}.dataset.font==='sans' && parseFloat(getComputedStyle(${v}.querySelector('p')).textIndent)>0`));
    await close();
  });
  await run('external-epub-protocol-citation-resume-and-collect',async()=>{
    const name='临时航海 # & %23 (1).epub',file=join(dirname(desktop.vault),name);
    writeFileSync(file,data,{flag:'wx'});
    const files=()=>readdirSync(desktop.vault,{recursive:true,withFileTypes:true}).filter(e=>e.isFile()).map(e=>join(e.parentPath,e.name)).sort();
    const start=async()=>{
      await evaluate("app.commands.executeCommandById('team-core:open-external-pdf')");
      await wait(`!!${q('.tc-pdf-drop')}?.getClientRects().length`,'temporary reader');
    };
    await start();
    assert.equal(await evaluate(`${q('.tc-external-pdf input[type=file]')}.accept`),'.pdf,.epub');
    const before=files(),requests=traffic.length;
    const uri=`obsidian://team-core-pdf?vault=TestVault&pdf=${encodeURIComponent(file)}`;
    await evaluate(`app.workspace.protocolHandler.execCapacitorUrl(${JSON.stringify(uri)})`);
    await chapter('海岸');
    assert.equal(await evaluate(`${v}.dataset.source`),'external');
    const state=()=>evaluate('app.workspace.activeLeaf.getViewState().state');
    assert.match((await state()).externalKey,/^[0-9a-f]{64}$/);
    await button('目录');await click('.tc-reader-toc ol ol button');await chapter('远航');
    const citation=`《${name}》第 2 章 · 远航`;
    await withBookAi(desktop,{evaluate,send,wait},async({ask,reply,action})=>{
      await evaluate(`(()=>{const t=${v}.querySelector('article[data-spine="1"] p').firstChild;
        const r=document.createRange();r.setStart(t,t.data.indexOf('岸边'));r.setEnd(t,t.length);getSelection().removeAllRanges();getSelection().addRange(r)})()`);
      await click('.tc-selection .tc-ask-ai');
      const event=await ask('灯塔和倒影如何呼应？');
      assert.match(event.path,/^external-epub:[a-f0-9-]{36}\.epub$/);
      assert.equal(event.book.citation,citation);assert.equal(event.book.page,undefined);
      assert.ok(!JSON.stringify(event).includes('team-core-reader-'));
      const answer='灯塔照亮远处的小船，水面上的倒影又把视线引回岸边。';
      await reply(event,answer,'none');
      await readerDrag({evaluate,send,wait}).stable();
      await desktop.screenshot('desktop-v031-external-epub');
      const paneWidth=await evaluate(`${root}.clientWidth`);
      await evaluate(`(async()=>{const reader=app.workspace.activeLeaf,split=window.epubSplit=app.workspace.getLeaf('split','vertical');await split.openFile(app.vault.getFileByPath('Start.md'),{state:{mode:'source'}});app.workspace.setActiveLeaf(reader);return true})()`);
      await wait(`!!${q('.workspace-leaf-content[data-type=markdown] .cm-content')}`,'split note');
      await action('插入到分屏笔记');
      await until(()=>readFileSync(desktop.path('Start.md'),'utf8').includes(answer+'\n\n'+citation),'EPUB chapter citation in split');
      await evaluate('window.epubSplit.detach();delete window.epubSplit');
      await wait(`${root}.clientWidth===${paneWidth} && !${q('.tc-book-ai')}`,'restored reader pane');
    });
    const second=`${v}.querySelector('article[data-spine="1"]')`;
    const positioned=()=>wait(`!!${second} && Math.abs((${v}.scrollTop-${second}.offsetTop)/(${second}.offsetHeight-${v}.clientHeight)-.42)<.015`,'EPUB restored chapter offset');
    await evaluate(`${v}.scrollTop=${second}.offsetTop+(${second}.offsetHeight-${v}.clientHeight)*.42`);
    await until(()=>{const p=pluginJson('local-state').externalReadingProgress?.[file];return p?.spineIndex===1 && Math.abs(p.ratio-.42)<.015;},'local EPUB position');
    await close();await start();
    await wait(`${q('.tc-pdf-resume')}?.textContent.includes('第 2 章')`,'EPUB recent');
    if(options.screenshots) await wait(`!${q('.notice')}`,'clear notices');
    await desktop.screenshot('desktop-v031-external-epub-start');
    await click('.tc-pdf-resume');await chapter('远航');await positioned();
    assert.deepEqual(files(),before);assert.equal(traffic.length,requests);
    assert.ok(!JSON.stringify(pluginJson('data')).includes(name));
    assert.ok(!JSON.stringify(pluginJson('local-state').readingProgress).includes('external-epub:'));
    await button('收录到书架');await wait(`!!${q('.tc-reader:not(.is-standalone)')} && ${v}.dataset.source!=='external'`,'EPUB collection');
    await chapter('远航');await positioned();
    const collected=await state();
    assert.equal(collected.path,`私人笔记/${path}`);assert.match(collected.card,/^私人笔记\/书库\/《临时航海/);
    assert.ok(readFileSync(desktop.path(collected.card),'utf8').includes(`[[${collected.path}]]`));
    assert.deepEqual(readFileSync(desktop.path(collected.path)),Buffer.from(data));
    assert.deepEqual(readFileSync(file),Buffer.from(data));
    report.data.externalEpub={citation,chapter:2,ratio:.42,addedBeforeCollect:0,requestsBeforeCollect:0,card:collected.card};
    await close();
  });
  await run('standalone-epub-file-menu-and-collection',async()=>{
    await evaluate(`(()=>{const item={setTitle(s){this.label=s;return this},onClick(fn){if(this.label==='用 Team Core 阅读器打开')window.openLooseBook=fn;return this}};
      const menu=new Proxy(item,{get:(obj,key)=>obj[key]??(()=>menu)});
      app.workspace.trigger('file-menu',{addItem(fn){fn(menu);return this},addSeparator(){return this},setSectionSubmenu(){return this}},app.vault.getFileByPath('独立航海.epub'),'file-explorer');
      window.openLooseBook();delete window.openLooseBook;return true})()`);
    await chapter('海岸');assert.equal(await evaluate('app.workspace.activeLeaf.getViewState().state.card'),'');
    await evaluate(`(()=>{const view=app.workspace.activeLeaf.view;view.clock.since=Date.now()-60000;view.clock.activeUntil=Date.now();view.tick(true)})()`);
    await until(()=>readingRecord(desktop,'独立航海.epub')?.minutes===1,'standalone EPUB minute');
    await button('收录到书架');await wait(`!!${q('.tc-reader:not(.is-standalone)')}`,'standalone EPUB collected');
    assert.ok(readFileSync(desktop.path('书库/《独立航海》.md'),'utf8').includes('[[独立航海.epub]]'));
    assert.equal(readingRecord(desktop,'独立航海.epub').minutes,1);assert.equal(readingRecord(desktop,'独立航海.epub').card,'书库/《独立航海》.md');
    await close();
  });
  await run('active-minute-persists-privately-and-shows-on-banner',async()=>{
    await open('群岛');await chapter('海岸');
    await wait(`!document.hidden && app.workspace.activeLeaf.getViewState().state?.card==='群岛.md'`,'active reading pane');
    const point=await evaluate(`(()=>{const b=${q('.tc-reader button[aria-label="进度"]')}.getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2}})()`);
    for(const type of ['mousePressed','mouseReleased']) await send('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1});
    await wait(`!!${q('.tc-reader-stats')}?.getClientRects().length`,'visible reading time');
    const minutes=()=>readingRecord(desktop,'assets/islands.epub')?.minutes??0;
    const initial=minutes();
    const samples=report.data.activeMinute=[];
    await until(async()=>{
      if(minutes()===initial+1)return true;
      if(!samples.length || Date.now()-samples.at(-1).at>=10000){
        samples.push({at:Date.now(),minutes:minutes(),...await evaluate(`(()=>{const v=app.workspace.activeLeaf.view;return {path:v.path,hidden:document.hidden,clock:v.clock,elapsed:v.elapsed}})()`)});
      }
      return false;
    },'first active minute persisted',71000);
    assert.equal(readFileSync(desktop.path('群岛.md'),'utf8'),card('assets/islands.epub'));
    const label=`${initial+1} 分钟`;
    await wait(`${q('.tc-reader-stats')}.textContent.includes('${label}')`,'live elapsed time');
    await close();
    await evaluate(`app.workspace.getLeaf('tab').openFile(app.vault.getFileByPath('群岛.md'))`);
    await wait(`${q('.workspace-leaf.mod-active .tc-book-stats')}?.textContent.includes('已读 ${label}')`,'card reads elapsed time');
  });
  await run('ledger-reading-mode-shows-clickable-cards-without-json',async()=>{
    await evaluate(`app.workspace.getLeaf('tab').openFile(app.vault.getFileByPath('私人笔记/阅读记录.md'),{state:{mode:'preview'}})`);
    const cards='.workspace-leaf.mod-active .markdown-preview-view .tc-ledger';
    await wait(`${q(cards)}?.innerText.includes('累计') && ${q(cards)}?.innerText.includes('群岛')`,'rendered reading cards');
    assert.doesNotMatch(await evaluate(`${q(cards)}.closest('.markdown-preview-view').innerText`),/reading-ledger-data|team-core-reading|spineIndex|updatedAt|tc-sha256-/);
    await evaluate(`[...${q(cards)}.querySelectorAll('button.tc-ledger-title')].find(a=>a.textContent==='群岛').click()`);
    await wait(`app.workspace.getActiveFile()?.path==='群岛.md'`,'open linked card');
  });
  assert.deepEqual(desktop.consoleMessages,[]);
} catch (error) { report.error(error); }
finally { await report.finish(desktop); server.closeAllConnections(); server.close(); }
