// Open an empty Documents/TestVault in MuMu, grant storage access, then run
// npm run build && npm run e2e:android. Only this disposable fixture is supported.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { connectCdp, listenLocal, pluginDir, until } from './e2e/desktop.mjs';
import { fixtureEpub } from './e2e/epub-fixture.mjs';
import { fixturePdf } from './e2e/pdf-fixture.mjs';
import { bookBoundaries } from './e2e/book-boundaries.mjs';
import { pdfComfort } from './e2e/pdf-comfort.mjs';
import { androidS3, digest } from './e2e/android-s3.mjs';
import { exerciseSpeech, speechFixture } from './e2e/speech.mjs';

const serial = '127.0.0.1:16384';
const root = '/storage/emulated/0/Documents/TestVault';
const reports = '.e2e-reports';
const shots = join(reports, 'screenshots');
mkdirSync(shots, { recursive:true });
const adbBytes = (...args) => execFileSync('adb', ['-s', serial, ...args], { maxBuffer:32*1024*1024, timeout:30000 });
const adb = (...args) => adbBytes(...args).toString().trim();
const shell = command => adb('shell', command);
const report = { serial, errors:[], screenshots:[], probes:[],cases:[],started:new Date().toISOString() };
async function test(id,fn) {
  const entry={id,pass:false};report.cases.push(entry);
  await fn();entry.pass=true;console.log('PASS',id);
}
const boardOnly = process.argv.includes('--kanban');
const epub = Buffer.from(fixtureEpub({padding:9500000}));
const pdf = Buffer.from(fixturePdf());
const small = prefix => Array.from({length:10}, (_,i) => [`${prefix}-${i}.md`, Buffer.from(`${prefix} ${i}\n`)]);
const uploads = new Map([...small('source'), ['assets/ocean.epub',epub], ['assets/tide.pdf',pdf]]);
const downloads = new Map([...small('remote'), ['assets/returned.pdf',pdf]]);
const mock = androidS3(downloads);
report.sync = mock.stats;
let cdp, forward, reverse;
let originalImeSetting;
const testIme = 'rkr.simplekeyboard.inputmethod/.latin.LatinIME';

function enableKeyboard() {
  const enabled = shell('ime list -s').split(/\r?\n/).filter(Boolean);
  const current = shell('settings get secure default_input_method');
  const setting = shell('settings get secure show_ime_with_hard_keyboard');
  assert.match(setting,/^(0|1|null)$/);
  assert.ok(enabled.includes(current) && /^[\w./]+$/.test(current));
  assert.ok(shell('ime list -a -s').split(/\r?\n/).includes(testIme),'Install Simple Keyboard 6.9 in MuMu before running the IME suite');
  report.ime = { enabled, current, available:true, checks:[], layouts:[] };
  originalImeSetting = setting;
  if (!enabled.includes(testIme)) shell(`ime enable ${testIme}`);
  shell(`ime set ${testIme}`);
  assert.equal(shell('settings get secure default_input_method'),testIme);
  shell('settings put secure show_ime_with_hard_keyboard 1');
  assert.equal(shell('settings get secure show_ime_with_hard_keyboard'),'1');
}

function keyboardShown() {
  if (!report.ime.available) return null;
  const match = /\bmInputShown=(true|false)\b/.exec(shell('dumpsys input_method'));
  assert.ok(match,'Android did not report mInputShown');
  return match[1]==='true';
}

async function checkKeyboard(step, editor = null) {
  const focus = `(()=>{const e=document.activeElement;return {tag:e.tagName,editable:e.isContentEditable||e.matches('input,textarea,select'),expected:${editor ? `e.matches(${JSON.stringify(editor)})` : 'true'}}})()`;
  // Allow the keyboard to finish showing/hiding, then check it stays settled.
  const editing = editor!==null;
  await until(async()=>{
    const state = {...await evaluate(focus),shown:keyboardShown()};
    if (!state.expected || state.editable!==editing || (state.shown!==null && state.shown!==editing)) {
      throw new Error(JSON.stringify(state));
    }
    return true;
  },`${step}: focus and IME`,5000);
  await delay(350);
  const state = {step,...await evaluate(focus),shown:keyboardShown()};
  report.ime.checks.push(state);
  console.log('IME',step,state.tag,state.editable,state.shown);
  assert.ok(state.expected && state.editable===editing,step);
  if (report.ime.available) assert.equal(state.shown,editing,step);
}

async function imeLayout(name,...selectors) {
  await delay(450);
  const frame = shell('dumpsys window displays').split('\n').find(l=>/type=ime frame=.*visible=true/.test(l));
  const match = frame?.match(/frame=\[0,(\d+)\]\[(\d+),(\d+)\]/);
  if (match) assert.deepEqual(match.slice(2).map(Number),report.screen);
  assert.ok(match && +match[1]<report.screen[1]-120,`${name}: no visible nonzero IME: ${frame}`);
  const layout = await evaluate(`(()=>{
    const env=document.createElement('div');env.style.height='env(keyboard-inset-height,0px)';document.body.append(env);
    const envHeight=env.offsetHeight;env.remove();
    const {height,offsetTop}=visualViewport;
    const fields=${JSON.stringify(selectors)}.map(selector=>{
      const e=document.querySelector(selector),r=e.getBoundingClientRect();
      return {selector,top:r.top-offsetTop,bottom:r.bottom-offsetTop,hit:e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))};
    });
    const reader=document.querySelector('.tc-reader')?.getBoundingClientRect().toJSON();
    return {height,offsetTop,innerHeight,reader,css:getComputedStyle(document.body).getPropertyValue('--keyboard-height'),envHeight,fields};
  })()`);
  const top = Number(match[1])/report.viewport[2];
  report.ime.layouts.push({name,top,...layout});
  console.log('IME window',name,top,JSON.stringify(layout));
  assert.ok(layout.fields.every(r=>r.top>=23 && r.bottom<=top+1 && r.bottom>r.top && r.hit),name+' input or action obscured');
  assert.equal(keyboardShown(),true);
  await shot('ime-'+name,selectors);
}

async function composeLayout(name) {
  await wait(`![...document.querySelectorAll('.tc-sentence-grip,.tc-selection')].some(e=>e.offsetWidth)`,'no selection handles');
  await imeLayout(name,'.tc-thought-head','.tc-compose-form blockquote','.tc-compose','.tc-compose-footer [aria-label="取消"]','.tc-compose-footer .mod-cta');
}

async function tapAt(selector, fraction = .5) {
  await visible(selector);
  const [x,y] = await evaluate(`(()=>{const b=${q(selector)}.getBoundingClientRect();return [b.x+b.width*${fraction},b.y+b.height/2].map(n=>Math.round(n*devicePixelRatio))})()`);
  assert.ok(x>0 && x<report.screen[0] && y>0 && y<report.screen[1],selector);
  shell(`input tap ${x} ${y}`);
}

async function fromMarkdown(format) {
  await evaluate(`(async()=>{
    const file=app.vault.getFileByPath('私人笔记/source-0.md');
    const leaf=app.workspace.getLeaf('tab');
    await leaf.openFile(file,{active:true,state:{mode:'source'}});
  })()`);
  const line = '.workspace-leaf.mod-active .markdown-source-view .cm-content .cm-line';
  await wait(`${q(line)}?.textContent.includes('source 0')`,'fixture Markdown editor');
  await tapAt(line);
  await checkKeyboard(format+' Markdown','.cm-content');
}

import { timedBook,verifyReopen } from './e2e/book-speed.mjs';
async function openFromSearch(format, card) {
  await checkKeyboard(format+' shelf');
  await tapAt('.tc-books-tools input[type=search]');
  await checkKeyboard(format+' search','input[type=search]');
  if (format==='EPUB') await imeLayout('search','.tc-books-tools input[type=search]','.tc-books-tools select');
  // DOM click keeps the search field focused until the actual reader handoff.
  await visible(card);
  const cold=await timedBook(evaluate,card,format);
  await visible('.tc-reader-viewport');
  await checkKeyboard(format+' open');
  await tapAt('.tc-reader-viewport');await btn('关闭阅读');await wait(`!${q('.tc-reader')}`,'closed before reopen');
  await shelf(format==='EPUB'?'公共':'私人');await visible(card);
  const warm=await timedBook(evaluate,card,format);
  (report.reopen??={})[format]={cold,warm};
  await checkKeyboard(format+' reopened');
}

async function touchReader(format) {
  await wait(`!!${q('.tc-reader.is-immersive')}`,format+' default immersive');
  assert.ok(await evaluate(`(()=>{const nav=${q('.mobile-navbar')},root=${q('.tc-reader')};return nav && !nav.getClientRects().length && root.contains(document.elementFromPoint(innerWidth/2,innerHeight-10))})()`),format+' full-screen reader covers navbar');
  assert.ok(await evaluate(`getComputedStyle(${q('.tc-reader-top')}).visibility==='hidden' && !${q('.tc-thumb')}.offsetHeight && !!${q('.tc-faint-title')}.textContent && !!${q('.tc-faint-page')}.textContent`));
  const gaps=await evaluate(`(()=>{const v=${viewport}.getBoundingClientRect(),t=${q('.tc-faint-title')}.getBoundingClientRect(),p=${q('.tc-faint-page')}.getBoundingClientRect();return {top:v.top,bottom:innerHeight-v.bottom,height:v.height,titleGap:v.top-t.bottom,pageGap:p.top-v.bottom}})()`);
  assert.ok([gaps.titleGap,gaps.pageGap].every(n=>n>=0 && n<=8),JSON.stringify(gaps));
  const position=()=>evaluate(`(()=>{const v=${viewport};return {top:v.getBoundingClientRect().top,height:v.clientHeight,width:v.clientWidth,left:v.scrollLeft,offset:v.scrollTop,extent:v.scrollWidth,page:${q('.tc-faint-page')}.textContent}})()`);
  if(format==='EPUB') {
    shell('input swipe 820 860 280 860 320');
    await wait(`${viewport}.scrollLeft>0`,'immersive second page');
    await shot('v030-immersive',['.tc-reader-viewport']);
  }
  const before=await position();
  await checkKeyboard(format+' body');
  await tapAt('.tc-reader-viewport');
  await wait(`!${q('.tc-reader.is-immersive')}`,format+' restore tools');
  const after=await position();
  assert.deepEqual(after,before,format+' toolbar preserves page and scroll offsets');
  (report.immersiveLayout??={})[format]={gaps,before,after};
  if(format==='EPUB') {
    shell('input swipe 280 860 820 860 320');
    await wait(`${viewport}.scrollLeft===0`,'back to first page');
  }
  assert.deepEqual(await evaluate(`[...document.querySelectorAll('.tc-thumb button')].filter(b=>b.offsetHeight>=44).map(b=>b.innerText.trim())`),['目录','笔记','进度','主题','排版']);
  await checkReaderTop();
}

async function attach() {
  const pid = await until(() => shell('pidof md.obsidian'), 'Obsidian PID');
  assert.match(pid,/^\d+$/);
  forward = adb('forward','tcp:0',`localabstract:webview_devtools_remote_${pid}`);
  const page = await until(async () => {
    const pages = await (await fetch(`http://127.0.0.1:${forward}/json/list`)).json();
    return pages.find(t => t.type==='page' && t.url.startsWith('http://localhost/'));
  }, 'Obsidian WebView',20000);
  cdp = await connectCdp(page.webSocketDebuggerUrl, event => {
    if(event.method==='Runtime.exceptionThrown') report.errors.push(event.params.exceptionDetails.exception?.description ?? event.params.exceptionDetails.text);
  });
  await cdp.send('Runtime.enable');
}

const evaluate = expression => cdp.evaluate(expression);
const wait = (expression,label=expression,ms=12000) => until(()=>evaluate(expression),label,ms);
const q = selector => `document.querySelector(${JSON.stringify(selector)})`;
const visible = selector => wait(`!!${q(selector)}?.getClientRects().length`,selector);
const click = async selector => {
  await visible(selector);
  await evaluate(`${q(selector)}.click()`);
};
const btn = label => click(`.tc-reader button[aria-label="${label}"]`);
async function shot(name, foreground = []) {
  await delay(400);
  assert.match(shell('dumpsys window | grep mCurrentFocus'),/md\.obsidian/);
  if (foreground.length) {
    // Android can leave a fully laid-out reader behind the file explorer.
    const exposed = `(()=>${JSON.stringify(foreground)}.every(selector=>{
      const el=document.querySelector(selector);
      if(!el)return false;
      const r=el.getBoundingClientRect();
      const x=(Math.max(0,r.left)+Math.min(innerWidth,r.right))/2;
      const y=(Math.max(0,r.top)+Math.min(innerHeight,r.bottom))/2;
      return r.width>0 && r.height>0 && el.contains(document.elementFromPoint(x,y));
    }))()`;
    await wait(exposed,`${name} visible in foreground`);
    await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
    assert.ok(await evaluate(exposed),`${name} obscured before capture`);
  }
  const bytes = adbBytes('exec-out','screencap','-p');
  assert.equal(bytes.toString('ascii',1,4),'PNG');
  assert.deepEqual([bytes.readUInt32BE(16),bytes.readUInt32BE(20)],report.screen);
  const file = join(shots,`mumu-${name}.png`);
  writeFileSync(file,bytes);
  report.screenshots.push(file);
  console.log(file);
}

async function prepare() {
  assert.equal(shell('getprop ro.build.version.release'),'15');
  const size = shell('wm size').match(/(\d+)x(\d+)$/);
  assert.ok(size, 'MuMu display size');
  report.screen = size.slice(1).map(Number);
  if (boardOnly) assert.ok(report.screen[0] >= 1080 && report.screen[1] >= 1920 && report.screen[1] > report.screen[0]);
  else assert.ok(report.screen[0]===1080 && [1920,2344].includes(report.screen[1]),JSON.stringify(report.screen));
  const pkg = shell('dumpsys package md.obsidian');
  assert.match(pkg,/versionCode=404\b/);
  assert.match(pkg,/versionName=1\.15\.1\b/);
  assert.equal(shell(`realpath ${root}`),root);
  const names = shell(`ls -A ${root}`).split(/\r?\n/);
  const marker = '.team-core-android-fixture';
  if (names.includes(marker)) {
    assert.equal(shell(`cat ${root}/${marker}`),'mumu-v1');
    // Obsidian retains the previous deletion fixture in its local trash.
    assert.ok(names.every(n=>[marker,'.obsidian','.trash','.team','迁移验收.md','AGENTS.md','书库','私人笔记','assets'].includes(n)),'Unexpected files in TestVault');
    if (names.includes('.team')) {
      const files = shell(`ls -A ${root}/.team`);
      assert.ok(!files || files==='file-authors.json');
      if (files) assert.deepEqual(JSON.parse(shell(`cat ${root}/.team/file-authors.json`)),{version:1,files:{'迁移验收.md':['MuMu']}});
    }
    if (names.includes('迁移验收.md')) assert.match(shell(`cat ${root}/迁移验收.md`).replace(/\r\n/g,'\n'),/^---\ntitle: 测试 # 保留\n(?:authors: \["MuMu"\]\n)?---\n原始正文$/);
    if (names.includes('.trash')) assert.equal(shell(`test -d ${root}/.trash && realpath ${root}/.trash`),`${root}/.trash`);
    assert.equal(shell(`ls -A ${root}/.obsidian/plugins`),'team-core');
  } else {
    assert.deepEqual(names,['.obsidian'],'Use an empty TestVault');
    const plugins = `${root}/.obsidian/plugins`;
    const existing = shell(`find ${root}/.obsidian -path '${plugins}/*'`);
    assert.ok(!existing || existing===`${root}/${pluginDir}`, 'Expected an empty team-core directory');
  }
  assert.equal(shell(`find ${root} -type l`),'');
  const endpoint = await listenLocal(mock.server);
  const port = new URL(endpoint).port;
  adb('reverse','--no-rebind',`tcp:${port}`,`tcp:${port}`);
  reverse = `tcp:${port}`;
  const stage = mkdtempSync(join(reports,'mumu-'));
  const put = (path,bytes) => {
    mkdirSync(dirname(join(stage,path)),{recursive:true});
    writeFileSync(join(stage,path),bytes);
  };
  try {
    put(marker,'mumu-v1');
    const sentence='岸边的灯塔照亮了远处的小船，水面上留下长长的倒影。';
    const prefix='第二章正文 · 0。';
    const start='远航'.length+prefix.length;
    put('私人笔记/读书批注/《海岸航记》- MuMu.md',`---\ntype: book-annotation\nbook: "[[书库/海岸航记]]"\nauthor: MuMu\n---\n## 海岸\n> 海岸\n<!-- team-core-loc: {"id":"mine-coast","spine":0,"start":0,"end":2,"color":"green"} -->\n海边的故事从这里开始。\n<!-- team-core-end -->\n`);
    for(const [author,thought,color] of [['小林','这一句让我想起傍晚归港的船。','green'],['阿远','灯塔和倒影，正好呼应了远航。','blue']]){
      const loc={id:'shared-'+color,spine:1,start,end:start+sentence.length,color};
      put(`书库/批注/海岸航记-${author}.md`,`---\ntype: book-annotation\nbook: "[[书库/海岸航记]]"\nauthor: ${author}\n---\n## 远航\n> ${sentence}\n<!-- team-core-loc: ${JSON.stringify(loc)} -->\n${thought}\n<!-- team-core-end -->\n`);
    }
    put('书库/键盘测试看板.md','---\nkanban-plugin: board\n---\n\n## 待办\n\n- [ ] 观察潮汐\n');
    if (boardOnly) put('书库/键盘测试看板.md', [
      '---','kanban-plugin: board','---','','## 灵感','','- [ ] 收集航海故事 #选题','- [ ] 整理海图 #笔记',
      '','## 在读','','- [ ] [[书库/海岸航记|海岸航记]] #阅读','- [ ] 记录灯塔与潮汐的关系 #笔记','- [ ] 整理第二章摘录 #阅读','- [x] 查阅近海航线图 #笔记',
      '','## 读完','','- [x] 写下本周读书小结 #阅读','','## 归档区','','%% kanban:settings','```',
      JSON.stringify({'team-core-lane-colors':['#e59632','#139780','#805ad5','#65829f'],'list-collapse':[false,true,false,false],'lane-widths':{'在读':900}}),'```','%%',''
    ].join('\n'));
    put('.obsidian/community-plugins.json',JSON.stringify(['team-core']));
    if (!boardOnly) {
      put('迁移验收.md','---\ntitle: 测试 # 保留\n---\n原始正文\n');
      put('.team/file-authors.json',JSON.stringify({version:1,files:{'迁移验收.md':['MuMu']}}));
      put('私人笔记/路由验收.md','---\nkanban-plugin: board\n---\n## 灵感\n\n- [ ] 原卡片\n');
    }
    put(`${pluginDir}/data.json`,JSON.stringify({autoSync:false,aiBridgeEnabled:false,gitUrl:'',gitUsername:'MuMu',privateSyncEnabled:true,
      ...(!boardOnly ? {inboxTargetNotePath:'私人笔记/路由验收.md',inboxTargetSection:'灵感',inboxFeedbackSection:'反馈'} : {}),
      ...(boardOnly ? {readingProgress:{'assets/ocean.epub':{spineIndex:1,spineCount:4,ratio:.52,updatedAt:Date.now()}}} : {}),
      privateSyncProvider:'s3',privateS3Endpoint:endpoint,privateS3Region:'us-east-1',privateS3Bucket:'fixture',
      privateS3Prefix:'',privateS3AccessKey:'fixture',privateS3SecretKey:'fixture-secret'}));
    for(const file of ['main.js','manifest.json','styles.css']) copyFileSync(join('dist',file),join(stage,pluginDir,file));
    for(const [path,bytes] of uploads) put(`私人笔记/${path}`,bytes);
    for(const [scope,prefix] of [['书库',''],['私人笔记/书库','私人笔记/']]) {
      for(const [title,asset,bytes,color] of [['海岸航记','ocean.epub',epub,'#135679'],['潮汐观察','tide.pdf',pdf,'#99482d']]) {
        if(!prefix) put(`assets/${asset}`,bytes);
        const cover = `${prefix}assets/${asset}.svg`;
        put(cover,`<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="${color}"/><circle cx="200" cy="240" r="65" fill="#ffd69a"/><path d="M0 300 Q90 220 170 300 T320 300 V420 H0" fill="#11294b"/><text x="28" y="80" font-size="46" fill="white">${title}</text></svg>`);
        put(`${scope}/${title}.md`,`---\ntype: book\ntitle: ${title}\nreading_minutes: 72\ncover: "[[${cover}]]"\nebook: "[[${prefix}assets/${asset}]]"\n---\n`);
      }
    }
    adb('shell','am','force-stop','md.obsidian');
    if(names.includes(marker)) {
      for(const path of downloads.keys()) shell(`rm -f '${root}/私人笔记/${path}'`);
      shell(`rm -f ${root}/.obsidian/workspace-mobile.json`);
      // Each run uses a new mock endpoint. Never reuse a previous fixture's
      // target binding or progress journal against this empty store.
      const previous = `/storage/emulated/0/Documents/.tc-mumu-state-${Date.now()}`;
      shell(`mkdir '${previous}'`);
      for(const folder of ['书库','私人笔记']) for(const name of ['新建','公开','原作']) {
        const file=`${root}/${folder}/${name}验收.md`;
        shell(`if test -f '${file}'; then mv '${file}' '${previous}/${folder}-${name}.md'; fi`);
      }
      // Repeated fixture swipes at identical coordinates otherwise stack opaque highlights.
      for (const file of ['private-sync-state.json','local-state.json','reading-write.json','diagnostic-logs.json'].map(name=>`${pluginDir}/${name}`).concat('私人笔记/阅读记录.md','私人笔记/读书批注/《潮汐观察》- MuMu.md')) {
        shell(`if test -f '${root}/${file}'; then mv '${root}/${file}' '${previous}/'; fi`);
      }
    }
    adb('push',`${stage}/.`,`${root}/`);
    adb('shell','am','start','-W','-n','md.obsidian/.MainActivity','-a','android.intent.action.VIEW','-d','obsidian://open?vault=TestVault');
  } finally { rmSync(stage,{recursive:true,force:true}); }
  await attach();
  // After an interrupted launch Obsidian can show the vault recovery screen.
  // Only open the marked fixture, never a similarly named vault or another app.
  await wait(`window.app?.vault?.adapter?.getResourcePath('probe.epub') || (()=>{
    const lines=document.body.innerText.split('\\n').map(line=>line.trim());
    if(!lines.includes('此仓库位于 ${root}') || !lines.includes('TestVault'))return false;
    const buttons=[...document.querySelectorAll('button')].filter(b=>b.innerText.trim()==='打开仓库');
    if(buttons.length!==1)return false;
    buttons[0].click();return true;
  })()`,'Launch Documents/TestVault in MuMu',20000);
  const resource = await wait('window.app?.vault?.adapter?.getResourcePath("probe.epub")','Open Documents/TestVault in MuMu',20000);
  assert.equal(decodeURIComponent(resource).split('?')[0],`http://localhost/_capacitor_file_${root}/probe.epub`);
  await wait(`!!app.commands.commands['team-core:open-bookshelf']`,'Enable the fixture plugin in Documents/TestVault',20000);
  report.viewport = await evaluate('[innerWidth,innerHeight,devicePixelRatio]');
  if (!boardOnly) {
    await wait(`app.vault.adapter.read('私人笔记/路由验收.md').then(s=>s.includes('team-core-inbox') && s.includes('原卡片') && s.includes('反馈'))`,'migrate private board route');
    // This private-sync fixture has no public Git baseline. Verify refusal first,
    // then exercise Android Vault.process directly on the seeded legacy entry.
    const refused=await evaluate(`(async()=>{
      const p=app.plugins.plugins['team-core'],a=app.vault.adapter;
      try {await p.coordinator.migrateNoteAuthors(p.authorService);} catch (error) {
        return [String(error),await a.read('迁移验收.md'),await a.exists('.team/file-authors.json')];
      }
    })()`);
    assert.match(refused[0],/请先同步/);
    assert.deepEqual(refused.slice(1),['---\ntitle: 测试 # 保留\n---\n原始正文\n',true]);
    const migrated=await evaluate(`(async()=>{const p=app.plugins.plugins['team-core'];await p.authorService.migrateDocuments(['迁移验收.md']);const a=app.vault.adapter;return [await a.read('迁移验收.md'),await a.exists('.team/file-authors.json')]})()`);
    assert.deepEqual(migrated,['---\ntitle: 测试 # 保留\nauthors: ["MuMu"]\n---\n原始正文\n',false]);
    report.migration={authors:true,inbox:true};
  }
}

async function probe(path, bytes) {
  const result = await evaluate(`(async()=>{
    const path=${JSON.stringify(path)},a=app.vault.adapter,u=a.getResourcePath(path),{size}=await a.stat(path),rows=[];
    for(const range of ['bytes=0-31','bytes=4096-4127','bytes='+(size-65557)+'-'+(size-1),'bytes=0-8388607',null]) {
      const r=await fetch(u,{headers:range?{Range:range}:{},cache:'no-store'}),b=await r.blob();
      rows.push({range,status:r.status,contentRange:r.headers.get('content-range'),length:r.headers.get('content-length'),actual:b.size});
    }
    return {path,url:u,expected:size,rows};
  })()`);
  report.probes.push(result);
  console.log(JSON.stringify(result));
  assert.equal(result.expected,bytes.length);
  assert.equal(result.rows.at(-1).actual,bytes.length);
}

const viewport = q('.tc-reader-viewport');

async function checkPaging(format) {
  const page = format==='PDF' ? `Number(${q('.tc-pdf-page')}?.dataset.page)` : `${viewport}.scrollLeft`;
  const first = await evaluate(page);
  const edge = async fraction => {
    const before = await evaluate(page);
    await tapAt('.tc-reader-viewport',fraction);
    await delay(410);
    assert.equal(await evaluate(`!!${q('.tc-reader.is-immersive')}`),false);
    assert.equal(await evaluate(page),before,format+' edge moved page');
    await tapAt('.tc-reader-viewport',.5);
    await wait(`!!${q('.tc-reader.is-immersive')}`,format+' center hides tools');
    await tapAt('.tc-reader-viewport',.5);
    await wait(`!${q('.tc-reader.is-immersive')}`,format+' center restores tools');
  };
  await edge(.9);
  shell('input swipe 820 860 280 860 320');
  await wait(`${page}>${first}`,format+' swipe forward');
  const second = await evaluate(page);
  await edge(.1);
  shell('input swipe 280 860 820 860 320');
  await wait(`${page}===${first}`,format+' swipe back');
  await shot(format.toLowerCase()+'-swipe',['.tc-thumb button[aria-label="进度"]']);
  shell('input swipe 820 860 280 860 320');
  await wait(`${page}===${second}`,format+' next swipe');
  (report.paging ??= {})[format] = {first,second};
}

async function doubleTapSentence(format, expected, needle) {
  const pos = await evaluate(`(()=>{
    const v=${viewport}, b=v.getBoundingClientRect();
    const w=document.createTreeWalker(v,NodeFilter.SHOW_TEXT);
    for(let n=w.nextNode();n;n=w.nextNode()){
      const offset=n.data.indexOf(${JSON.stringify(needle)});
      if(offset<0)continue;
      const r=document.createRange();r.setStart(n,offset);r.setEnd(n,offset+1);
      const a=r.getBoundingClientRect();
      if(a.top>b.top+40 && a.bottom<b.bottom-100 && a.left>b.left && a.right<b.right)
        return [a.x+a.width/2,a.y+a.height/2].map(n=>Math.round(n*devicePixelRatio));
    }
  })()`);
  assert.ok(pos,format+' visible sentence');
  const command = `input tap ${pos.join(' ')}`;
  shell(`${command} && ${command}`);
  await delay(700);
  const selected = await evaluate('getSelection().toString()');
  console.log('sentence',format,pos,selected);
  assert.equal(selected,expected);
  assert.equal(await evaluate(`!!${q('.tc-reader.is-immersive')}`),true);
  await checkKeyboard(format+' sentence');
  await shot(format==='EPUB'?'sentence-select':'pdf-sentence-select',['.tc-selection.is-docked button[aria-label="写想法"]','.tc-sentence-grip.is-start','.tc-sentence-grip.is-end']);
  (report.sentences ??= {})[format] = selected;
  if (format==='EPUB') {
    const drag = await evaluate(`(()=>{
      const b=${q('.tc-sentence-grip.is-start')}.getBoundingClientRect();
      const n=getSelection().getRangeAt(0).startContainer;
      const r=document.createRange();r.setStart(n,0);r.setEnd(n,1);
      const a=r.getBoundingClientRect();
      return [b.x+b.width/2,b.top+9,a.x+a.width/2,a.bottom+9].map(n=>Math.round(n*devicePixelRatio));
    })()`);
    // Hold the final coordinate for a frame before lifting. Android's shell
    // swipe can coalesce the last move when the WebView is under load.
    const [x0,y0,x1,y1] = drag.map(n=>n/report.viewport[2]);
    const touch = (type,touchPoints)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints});
    await touch('touchStart',[{x:x0,y:y0}]);
    try {
      for(let i=1;i<=12;i++) await touch('touchMove',[{x:x0+(x1-x0)*i/12,y:y0+(y1-y0)*i/12}]);
      await wait(`getSelection().toString().startsWith('第一章正文')`,'extend to first character');
    } finally { await touch('touchEnd',[]); }
    await delay(400);
    report.expanded = await evaluate('getSelection().toString()');
    assert.ok(report.expanded.startsWith('第一章正文') && report.expanded.endsWith(expected),report.expanded);
    await checkKeyboard('EPUB extend');
    await shot('sentence-extend',['.tc-selection button[aria-label="复制"]']);
  }
  await evaluate('getSelection().removeAllRanges()');
  await wait(`${q('.tc-selection')}.hidden`,'dismiss selection');
}
async function shelf(scope) {
  await evaluate(`app.commands.executeCommandById('team-core:open-bookshelf')`);
  await visible('.tc-books-grid');
  await evaluate(`[...document.querySelectorAll('.tc-book-scopes button')].find(b=>b.textContent==='${scope}书架').click()`);
  await wait(`(()=>{const cards=[...document.querySelectorAll('.tc-book')].filter(c=>c.getClientRects().length);return cards.length===2 && cards.every(c=>c.dataset.path.startsWith('${scope==='私人'?'私人笔记/书库/':'书库/'}') && c.querySelector('.tc-book-cover img')?.naturalWidth>0) && new Set(cards.map(c=>c.getBoundingClientRect().left)).size===2})()`,`${scope} two columns with covers`);
  const toolbar = await evaluate(`(()=>{const t=${q('.tc-books-tools')};return {
    width:t.clientWidth,content:t.scrollWidth,search:t.querySelector('input[type=search]').offsetWidth
  }})()`);
  assert.ok(toolbar.content<=toolbar.width && toolbar.search>=140,JSON.stringify(toolbar));
  report.toolbar = toolbar;
  const filter='.tc-books-filter-toggle';
  if (await evaluate(`${q(filter)}?.getAttribute('aria-expanded')==='false'`)) await tapAt(filter);
  await shot(scope==='私人'?'private':'public',['.tc-books-tools label span','.tc-books-layout button:last-child']);
}

async function checkReaderTop() {
  const layout = await evaluate(`(()=>{const bar=${q('.tc-reader-top')},root=bar.closest('.tc-reader');return {
    popover:root.hasAttribute('popover'),active:app.workspace.activeLeaf.view.contentEl===root,canPopover:typeof root.showPopover,position:getComputedStyle(root).position,rootHeight:root.offsetHeight,screen:innerHeight,bottom:document.elementFromPoint(innerWidth/2,innerHeight-10)?.className,
    safe:parseFloat(getComputedStyle(bar).getPropertyValue('--safe-area-inset-top')),
    firstButton:Math.min(...[...bar.querySelectorAll('button')].filter(b=>b.offsetWidth).map(b=>b.getBoundingClientRect().top)),
    barBottom:bar.getBoundingClientRect().bottom,contentTop:${viewport}.getBoundingClientRect().top
  }})()`);
  assert.ok(layout.safe>0 && layout.firstButton>=layout.safe && Math.abs(layout.contentTop-layout.safe-24)<1,JSON.stringify(layout));
  (report.readerLayouts ??= []).push(layout);
}

async function menuItem(label) {
  await wait(`(()=>{const item=[...document.querySelectorAll('.menu-item')].find(el=>el.querySelector('.menu-item-title')?.textContent.trim()===${JSON.stringify(label)});if(!item)return false;item.click();return true})()`,label);
}

async function cancelModal() {
  const paths = 'app.vault.getMarkdownFiles().map(f=>f.path).sort()';
  const files = await evaluate(paths);
  await evaluate(`[...document.querySelectorAll('.modal button')].find(e=>e.textContent==='取消').click()`);
  await wait(`!document.querySelector('.modal')`,'modal closed');
  await delay(450);
  assert.deepEqual(await evaluate(paths),files,'cancel changed fixture files');
}

async function bookInputs(draft=false) {
  const input = name=>`.modal .team-core-book-form input[name="${name}"]`;
  const field = async (name,shotName)=>{
    await visible(input(name));
    await evaluate(`${q(input(name))}.focus()`);
    await checkKeyboard(shotName,input(name));
    await cdp.send('Input.insertText',{text:'航海'});
    await imeLayout(shotName,input(name),'.modal .team-core-book-actions .mod-cta');
  };
  if (!draft) {
    await evaluate(`app.commands.executeCommandById('team-core:new-book-card')`);
    await visible(input('title'));
    await delay(550);
    await field('category','category');
    await field('source_url','source');
    await click('.team-core-book-form summary');
    await field('summary','book-modal');
    await cancelModal();
    await click('.tc-book-more');
    await menuItem('写关联长文');
  } else await btn('从批注起草长文');
  await visible(input('title'));
  await delay(500);
  await field('title',draft?'draft-title':'article-title');
  await field('folder',draft?'draft':'article');
  await cancelModal();
}

async function phoneBoard() {
  const path='书库/键盘测试看板.md';
  const open=async file=>{
    await wait(`!!app.vault.getFileByPath(${JSON.stringify(file)})`,'indexed '+file);
    await evaluate(`app.workspace.getLeaf(false).openFile(app.vault.getFileByPath(${JSON.stringify(file)}),{active:true})`);
  };
  await open('书库/海岸航记.md');
  await wait(`app.workspace.activeLeaf.view.getViewType()==='markdown'`,'phone note');
  report.entries=await evaluate(`(()=>{
    const commands=Object.keys(app.commands.commands).filter(id=>id.startsWith('team-core:'));
    const ribbon=app.workspace.leftRibbon;
    const labels=Object.values(ribbon?.items||{}).map(item=>item.title||item.name).filter(Boolean);
    const view=app.workspace.activeLeaf.view;
    return {commands,labels,note:view.file.path,header:!!view.containerEl.querySelector('.team-core-switch-outline-mindmap-action'),bridge:app.plugins.plugins['team-core'].getAiBridgeRuntimeInfo().running};
  })()`);
  console.log('Phone entries',report.entries);
  assert.equal(report.entries.header,false);
  assert.equal(report.entries.bridge,false);
  assert.ok(report.entries.commands.includes('team-core:open-kanban'));
  assert.ok(!report.entries.commands.some(id=>/mindmap|send-to-ai|external-ai|ai-queue/.test(id)));
  assert.ok(report.entries.labels.includes('打开看板'));
  assert.ok(!report.entries.labels.some(label=>/导图|发送给 AI/.test(label)));
  await open(path);
  const pill='.tc-lane-pill', card='.team-core-kanban-card', more='.tc-card-more', bar='.tc-kanban-reading';
  const counts=()=>evaluate(`Array.from(document.querySelectorAll('.tc-lane-total'),el=>Number(el.textContent))`);
  const select=async title=>{
    await click(`${pill}[aria-label="${title}"]`);
    await visible(`${pill}[aria-pressed="true"][aria-label="${title}"]`);
    assert.equal(await evaluate(`document.querySelectorAll('.team-core-kanban-lane').length`),1);
  };
  await select('灵感');
  assert.deepEqual(await counts(),[2,4,1,0]);
  await select('在读');
  await visible(bar);
  report.board=await evaluate(`(()=>{
    const lane=${q('.team-core-kanban-lane')}, tools=${q('.team-core-kanban-toolbar')}, active=${q('.tc-lane-pill[aria-pressed=true]')};
    return {width:innerWidth,lane:lane.clientWidth,card:${q(card)}.clientWidth,toolbarOverflow:tools.scrollWidth-tools.clientWidth,accent:getComputedStyle(active.querySelector('.team-core-kanban-lane-dot')).backgroundColor,progress:${q(bar)}.textContent,percent:${q('.team-core-kanban-note-tracker.is-book .team-core-kanban-progress-bar')}.getAttribute('aria-valuenow'),cards:document.querySelectorAll('${card}').length};
  })()`);
  console.log('Phone layout',report.board);
  assert.ok(report.board.lane>=report.board.width*.9 && report.board.card>=report.board.width*.8);
  assert.equal(report.board.toolbarOverflow,0);
  assert.equal(report.board.accent,'rgb(19, 151, 128)');
  assert.equal(report.board.cards,4);
  assert.equal(report.board.percent,'38');
  const swatches = '.team-core-kanban-swatch';
  const visibleColors = () => evaluate(`Array.from(document.querySelectorAll('${swatches}')).filter(e=>e.getClientRects().length).length`);
  report.board.initialSwatches = await visibleColors();
  assert.equal(report.board.initialSwatches,0,'palette must be closed before tapping');
  await wait(`!document.querySelector('.notice')`,'notices cleared');
  await shot('v022-mobile-kanban',[pill+'[aria-pressed=true]',bar,more,'.team-core-kanban-add-card-btn']);
  await tapAt('.team-core-kanban-color-stripe');
  await visible(swatches);
  report.board.openSwatches = await visibleColors();
  assert.equal(report.board.openSwatches,8);
  await click(swatches+'[aria-label="#3b82f6"]');
  await wait(`!${q(swatches)}?.getClientRects().length`,'palette closes after choosing a color');
  await wait(`getComputedStyle(${q('.tc-lane-pill[aria-pressed=true] .team-core-kanban-lane-dot')}).backgroundColor==='rgb(59, 130, 246)'`,'updated lane color');
  report.board.finalSwatches = await visibleColors();
  assert.equal(report.board.finalSwatches,0);
  console.log('Phone palette',report.board.initialSwatches,report.board.openSwatches,report.board.finalSwatches);
  const filter=async text=>evaluate(`(()=>{const e=${q('.team-core-kanban-search')};e.value=${JSON.stringify(text)};e.dispatchEvent(new Event('input',{bubbles:true}))})()`);
  await filter('灯塔');
  assert.deepEqual(await counts(),[0,1,0,0]);
  await filter('');
  await click('.team-core-kanban-filter-pill');
  assert.ok((await counts())[1]<4);
  await click('.team-core-kanban-filter-pill.is-active');
  await click('.team-core-kanban-checkbox');
  assert.ok(await evaluate(`${q('.team-core-kanban-checkbox')}.checked`));
  await click('.team-core-kanban-checkbox');
  await click(more);
  await menuItem('下移');
  await wait(`${q(card)}.innerText.includes('灯塔')`,'reordered card');
  await click(more);
  await menuItem('移动到列');
  await visible('.tc-move-target');
  assert.deepEqual(await evaluate(`Array.from(document.querySelectorAll('.tc-move-target'),el=>el.textContent)`),['灵感','读完','归档区']);
  await shot('v022-mobile-move',['.tc-move-target']);
  await click('.tc-move-target');
  assert.deepEqual(await counts(),[3,3,1,0]);
  await select('灵感');
  assert.ok(await evaluate(`${q('.team-core-kanban-cards')}.innerText.includes('灯塔')`));
  await select('在读');
  for(const [mode,title] of [['list','列表视图'],['table','表格视图'],['board','看板视图']]) {
    await evaluate(`app.workspace.activeLeaf.view.containerEl.querySelector('[aria-label^="切换视图形态"]').click()`);
    await menuItem(title);
    await visible('.team-core-kanban-body.mode-'+mode);
  }
  await visible('.tc-lane-pill[aria-pressed=true][aria-label="在读"]');
  await wait(`(async()=>{const text=await app.vault.read(app.vault.getFileByPath(${JSON.stringify(path)}));return text.includes('灯塔') && text.indexOf('灯塔')<text.indexOf('## 在读') && text.includes('kanban-plugin: board')})()`,'move saved to Markdown');
  await open('书库/海岸航记.md');
  await open(path);
  await visible('.tc-lane-pill[aria-pressed=true][aria-label="在读"]');
  assert.deepEqual(await counts(),[3,3,1,0]);
  report.board.savedCounts=await counts();
}

async function kanbanInputs() {
  if (!boardOnly) await evaluate(`app.workspace.getLeaf('tab').openFile(app.vault.getFileByPath('书库/键盘测试看板.md'),{active:true})`);
  await wait(`!!${q('.team-core-kanban-lane')}`,'fixture board');
  const check = async (name,card)=>{
    const selector=card?'.team-core-kanban-native-editor .cm-content, .team-core-kanban-modal-textarea':'.team-core-kanban-prompt-input';
    await visible(selector);
    await delay(500);
    if (boardOnly) {
      const [x,y] = await evaluate(`(()=>{const e=${q(selector)},r=e.getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2].map(v=>Math.round(v*devicePixelRatio))})()`);
      assert.ok(x>0 && x<report.screen[0] && y>0 && y<report.screen[1]);
      shell(`input tap ${x} ${y}`);
    } else await evaluate(`${q(selector)}.focus()`);
    await checkKeyboard(name,selector);
    await cdp.send('Input.insertText',{text:'测试'});
    await imeLayout(name,card?'.team-core-kanban-native-editor':selector,'.modal button.mod-cta');
    await cancelModal();
  };
  await click('.team-core-kanban-add-card-btn');
  await check('add-card',true);
  await click('.tc-card-more');
  await menuItem('编辑卡片');
  await check('edit-card',true);
  await click('.team-core-kanban-toolbar-right button:nth-child(2)');
  await check('new-lane',false);
  await click('.team-core-kanban-lane-actions button:last-child');
  await menuItem('重命名列');
  await check('rename-lane',false);
}

async function formatButton(name) {
  await tapAt('.tc-thumb [aria-label="排版"]');
  await delay(260);
  const epubMode=await evaluate(`!${q('.tc-reader.is-pdf')}`) && ['连续滚动','分页阅读'].includes(name);
  await tapAt(`.tc-reader-settings [aria-label="${epubMode?'翻页方式':name}"]`);
  await tapAt('.tc-thumb [aria-label="排版"]');
}

async function fullDrawer(selector,name) {
  await wait(`!!${q(selector)}?.offsetHeight && !!${q('.tc-thumb')}?.offsetHeight`,name+' and thumb controls visible');
  const layout=await evaluate(`(()=>{const d=${q(selector)},r=d.getBoundingClientRect(),bar=${q('.tc-thumb')},root=d.closest('.tc-reader');
    const start=root.getBoundingClientRect().top,safe=parseFloat(getComputedStyle(root).getPropertyValue('--safe-area-inset-top'));
    return {start,safe,top:r.top,bottom:r.bottom,width:r.width,footer:bar.getBoundingClientRect().top,covered:[1,innerWidth/2,innerWidth-2].every(x=>d.contains(document.elementFromPoint(x,start+2))),keys:[...bar.querySelectorAll('button')].filter(b=>{const p=b.getBoundingClientRect();return b.contains(document.elementFromPoint(p.x+p.width/2,p.y+p.height/2))}).length}})()`);
  assert.ok((layout.start===0||Math.abs(layout.start-layout.safe)<.01) && layout.top===layout.start && layout.width===report.viewport[0] && Math.abs(layout.bottom-layout.footer)<.01 && layout.covered && layout.keys===5,JSON.stringify(layout));
  (report.fullDrawers??={})[name]=layout;
}

async function readerTools(format) {
  const epubBook=format==='EPUB';
  const query=epubBook?'灯塔':'Each wave';
  await tapAt('.tc-thumb [aria-label="目录"]');
  await tapAt('.tc-book-tabs button:last-child');
  await wait(`document.activeElement===${q('.tc-book-search input')}`,'search focused');
  await cdp.send('Input.insertText',{text:query});
  await wait(`${q('.tc-book-hit mark')}?.textContent==='${query}' && ${q('.tc-search-count')}.textContent.includes('找到')`,'streamed results',25000);
  await imeLayout(format+'-book-search','.tc-book-search input');
  await evaluate(`${q('.tc-book-search input')}.blur()`);
  await checkKeyboard(format+' results');
  await fullDrawer('.tc-reader-toc',format+' search');
  if(epubBook) await shot('v030-book-search',['.tc-book-tabs','.tc-book-hit mark']);
  const before=await evaluate(`${viewport}.scrollLeft`);
  const row=epubBook?'.tc-book-hit:nth-of-type(16)':'.tc-book-hit[data-index="1"]';
  await evaluate(`(()=>{const el=${q(row)};el.scrollIntoView({block:'center',behavior:'instant'})})()`);
  await wait(`(()=>{const e=${q(row)},b=e.getBoundingClientRect();return e.contains(document.elementFromPoint(b.x+b.width/2,b.y+b.height/2))})()`,'hit within drawer');
  await tapAt(row);
  await wait(`${q('.tc-reader-toc')}.hidden`,'result selected');
  if(epubBook) await wait(`${viewport}.scrollLeft>${before}`,'EPUB hit moved to selected passage');
  else await wait(`${q('.tc-reader-bottom span')}.textContent.startsWith('2 /')`,'PDF page result');
  await visible('.tc-reader-pill');
  await tapAt('.tc-reader-pill');
  if(!epubBook) await wait(`${q('.tc-reader-bottom span')}.textContent.startsWith('1 /')`,'PDF return');
  await wait(`Math.abs(${viewport}.scrollLeft-${before})<2 && ${q('.tc-reader-pill')}.isConnected`,'jump back');
  await tapAt('.tc-thumb [aria-label="进度"]');
  await visible('.tc-reader-return');
  await delay(280);
  if(epubBook){
    await tapAt('.tc-reader-progress input',.7);
    await wait(`${q('.tc-reader-bottom span')}.textContent.includes('第 2 / 2')`,'slider changes chapter');
    await shot('v030-bottom-progress',['.tc-reader-stats','.tc-reader-return','.tc-thumb [aria-label="进度"]']);
    await tapAt('.tc-reader-return');
    await wait(`${q('.tc-reader-bottom span')}.textContent.includes('第 1 / 2')`,'slider back');
  }
  (report.phaseA??={})[format]=await evaluate(`({stats:${q('.tc-reader-stats')}.innerText,hits:${q('.tc-search-count')}.textContent})`);
  await tapAt('.tc-thumb [aria-label="进度"]');
}

async function phaseB(){
  const thumb=name=>tapAt(`.tc-thumb [aria-label="${name}"]`);
  await thumb('主题');await delay(240);await tapAt('.tc-reader-colors [data-paper="paper"]');
  await thumb('目录');await tapAt('.tc-reader-toc ol [data-index="1"]');
  await wait(`!!${q('article[data-spine="1"]')}`,'second chapter');
  await thumb('排版');await delay(240);
  await tapAt('.tc-type-pills [aria-label="字体"]');await tapAt('.tc-type-pills [aria-label="首行缩进"]');
  await wait(`!!${q('.tc-reader.tc-indent[data-font="sans"][data-paper="paper"]')}`,'warm theme and font');
  await shot('v030-theme-typography',['.tc-type-pills button','.tc-type-row input']);
  await thumb('排版');await thumb('批注');
  await fullDrawer('.tc-thoughts','personal');
  await thumb('目录');await fullDrawer('.tc-reader-toc','contents');
  await thumb('批注');await fullDrawer('.tc-thoughts','notes');
  await tapAt('.tc-notes-tabs [aria-label="团队共读"]');
  await wait(`document.querySelectorAll('.tc-notes-chapter').length===2`,'both chapters');
  const tools=report.noteTools=await evaluate(`(()=>{const t=${q('.tc-thought-tools')},quote=getComputedStyle(${q('.tc-quote')}),meta=${q('.tc-note-meta')};return {labels:[...t.children].map(b=>b.textContent),rows:[...t.children].map(b=>b.offsetTop),overflow:t.scrollWidth-t.clientWidth,radius:quote.borderRadius,line:quote.borderLeftWidth,author:meta.innerText,actions:[...meta.querySelectorAll('button')].map(b=>[b.offsetWidth,b.offsetHeight])}})()`);
  assert.deepEqual(tools.labels,['仅看想法','起草长文','共享批注']);
  // CSS borders are snapped to physical pixels at fractional Android densities.
  assert.ok(new Set(tools.rows).size===1 && !tools.overflow && tools.radius==='0px' && Math.abs(parseFloat(tools.line)-3)*report.viewport[2]<1 && tools.author.includes('MuMu'),JSON.stringify(tools));
  assert.deepEqual(tools.actions,[[28,28],[28,28]]);
  await shot('v030-notes-tabs',['.tc-notes-tabs button:last-child','.tc-quote','.tc-note-meta button','.tc-thought-tools button:last-child','.tc-thumb [aria-label="目录"]']);
  await tapAt('.tc-thought-list .tc-thought small');
  await wait(`!!${q('article[data-spine="0"]')}`,'note card jumps to first chapter');
  await tapAt('.tc-reader-pill');
  await wait(`!!${q('article[data-spine="1"]')}`,'note jump restores second chapter');
  const badge='.tc-peer-bubble[data-count="2"]';
  await visible(badge);
  assert.ok(await evaluate(`getComputedStyle(${q('.tc-peer-comment')}).textDecorationStyle==='dashed' && ${q('.tc-peer-comment')}.textContent==='岸边的灯塔照亮了远处的小船，水面上留下长长的倒影。'`));
  await tapAt(badge);
  await wait(`${q('.tc-thread')}?.textContent.includes('傍晚归港') && ${q('.tc-thread')}?.textContent.includes('呼应')`,'shared thoughts');
  await shot('v030-shared-bubble',[badge,'.tc-thread-reply']);
  await tapAt('.tc-thread-reply');await visible('.tc-compose');await btn('取消');
  await btn('我的笔记');await btn('关闭批注');
  await checkKeyboard('EPUB thread closed');
  await wait(`(()=>{const b=${q('.tc-thumb [aria-label="进度"]')},r=b.getBoundingClientRect();return !${q('.tc-thoughts')}.offsetHeight && b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()`,'progress reachable after reply');
  await thumb('进度');
  await wait(`!!${q('.tc-reader-progress')}?.offsetHeight && !!${q('.tc-reader-return')}?.offsetHeight`,'progress return after note jump');
  await tapAt('.tc-reader-return');
  await wait(`!!${q('article[data-spine="0"]')}`,'return to first chapter');await thumb('进度');
  await thumb('排版');await delay(240);await btn('字体');await btn('字体');await btn('首行缩进');await thumb('排版');
  report.phaseB={threads:2,chapters:2,paper:'paper'};
}

async function mobileAuthors() {
  const result=await evaluate(`(async()=>{
    const p=app.plugins.plugins['team-core'],v=app.vault,settings=p.teamCoreSettings,original=settings.authorDisplayMappings;
    settings.authorDisplayMappings={mumu:'沐沐'};
    const create=async(path,text)=>{const file=await v.create(path,text);await p.coordinator.awaitStaging();return file};
    const records=[];
    try {
      const note=await create('书库/新建验收.md','---\\ntags: [测试]\\n---\\n海岸');
      records.push(await v.read(note));
      for(const [name,body] of [['公开验收','草稿'],['原作验收','---\\nauthors: ["小林"]\\n---\\n原作']]){
        const file=await create('私人笔记/'+name+'.md',body);
        records.push(await v.read(file));
        await app.fileManager.renameFile(file,'书库/'+name+'.md');await p.coordinator.awaitStaging();
        records.push(await v.read(file));
      }
      return records;
    } finally {settings.authorDisplayMappings=original;}
  })()`);
  const signed='---\nauthors: ["小林"]\n---\n原作';
  assert.deepEqual(result,['---\ntags: [测试]\nauthors: ["沐沐"]\n---\n海岸','草稿','---\nauthors: ["沐沐"]\n---\n草稿',signed,signed]);
  report.authors=result;
}

async function mobileDashboard() {
  const row='.team-core-weekly-table tr[title="书库/新建验收.md"]',manager='.team-core-author-assignments button';
  const scroll=async selector=>{await visible(selector);await evaluate(`${q(selector)}.scrollIntoView({block:'center'})`);};
  const check=async selectors=>{
    const sizes=await evaluate(`(${JSON.stringify(selectors)}).map(sel=>{const el=document.querySelector(sel),r=el.getBoundingClientRect();return {sel,x:r.left,right:r.right,overflow:el.scrollWidth-el.clientWidth}})`);
    (report.dashboardLayouts??=[]).push(sizes);
    assert.ok(sizes.every(b=>b.x>=-1&&b.right<=report.viewport[0]+1&&b.overflow<=1),JSON.stringify(sizes));
  };
  await evaluate(`app.commands.executeCommandById('team-core:open-dashboard')`);
  await scroll(row);
  await wait(`!document.querySelector('.notice')`,'dashboard notices cleared');
  await shot('v040-dashboard',[row,'.team-core-weekly-refresh']);
  await check(['.team-core-history-content','.team-core-weekly-table-wrap']);
  await scroll(manager);await tapAt(manager);
  const modal='.team-core-file-authors-modal',filter=modal+' label:not(.team-core-file-author-item) input',save=modal+' .mod-cta',clear=modal+' .team-core-file-authors-actions button:first-child';
  await visible(filter);
  const paths=`[...document.querySelectorAll('.team-core-file-author-path')].map(e=>e.textContent)`;
  assert.ok((await evaluate(paths)).includes('书库/新建验收.md'));
  await tapAt(filter);
  await wait(`${q(filter)}.checked && !${paths}.includes('书库/新建验收.md')`,'unset authors only');
  const target='书库/海岸航记.md',read=`app.vault.adapter.read('${target}')`;
  const before=await evaluate(read);
  assert.ok((await evaluate(paths)).includes(target));
  await check([modal+' .modal-content','.team-core-file-authors-controls','.team-core-file-authors-editor']);
  await shot('v040-author-filter',[filter,save,clear]);
  const select=()=>evaluate(`(()=>{const item=[...document.querySelectorAll('.team-core-file-author-item')].find(el=>el.querySelector('.team-core-file-author-path').textContent==='${target}');item.querySelector('input').click();return true})()`);
  await select();
  await evaluate(`document.querySelector('.team-core-file-authors-editor input').value='沐沐';true`);
  await tapAt(save);
  await wait(`!${paths}.includes('${target}')`,'claimed article leaves filter');
  assert.equal(await evaluate(read),before.replace('\n---\n','\nauthors: ["沐沐"]\n---\n'));
  await tapAt(filter);await wait(`${paths}.includes('${target}')`,'show assigned note');
  await select();await tapAt(clear);
  await wait(`${read}.then(s=>s===${JSON.stringify(before)})`,'cleared property preserves entire book card');
  shell('input keyevent KEYCODE_BACK');
  await wait(`!${q(modal)}`,'author modal closed');
  await evaluate(`(async()=>{const v=app.vault;for(const n of ['新建','公开','原作'])await v.delete(v.getFileByPath('书库/'+n+'验收.md'));return true})()`);
}

async function mobileSpeech(){
  const fixture=await speechFixture(),port='tcp:'+fixture.port;
  let bound=false;
  try {
    adb('reverse','--no-rebind',port,port);bound=true;
    report.speech=await exerciseSpeech({fixture,evaluate,mobile:true,press:label=>tapAt(`.tc-reader button[aria-label="${label}"]`),capture:(name,selectors)=>shot('v040-'+name,selectors)});
  }finally{fixture.close();if(bound)adb('reverse','--remove',port);}
}

async function readers() {
  const navigation=await evaluate(`document.body.classList.contains('is-phone')?'.mobile-navbar':'.workspace-tabs.mod-top > .workspace-tab-header-container'`);
  await visible(navigation);
  await fromMarkdown('EPUB');
  await shelf('公共');
  await bookInputs();
  await shelf('公共');
  await click('.tc-book-more');
  await visible('.menu');
  await shot('menu');
  await evaluate(`document.querySelector('.menu-bg')?.click()`);
  if(await evaluate(`!!document.querySelector('.menu')`)) shell('input keyevent BACK');
  await wait(`!document.querySelector('.menu')`);
  await openFromSearch('EPUB','.tc-book[data-path="书库/海岸航记.md"] .tc-book-title');
  await wait(`${viewport}?.textContent.includes('海岸')`,'EPUB chapter');
  if(await evaluate(`${q('.tc-reader')}.dataset.mode==='scrolled'`)) await btn('分页阅读');
  await wait(`${viewport}.scrollWidth>${viewport}.clientWidth`);
  await shot('epub');
  await touchReader('EPUB');
  await test('wav-playback-hide-reopen-skip-speed-stop',mobileSpeech);
  await readerTools('EPUB');
  await phaseB();
  await checkPaging('EPUB');
  await checkKeyboard('EPUB turn');
  await formatButton('连续滚动');
  await wait(`${viewport}?.scrollHeight > ${viewport}?.clientHeight`);
  await btn('目录');
  await visible('.tc-reader-toc ol button');
  await shot('toc');
  await click('.tc-reader-toc ol ol button');
  await wait(`${q('.tc-reader-bottom span')}.textContent.includes('第 2 / 2')`,'EPUB second chapter');
  await checkKeyboard('EPUB chapter');
  await btn('目录');
  await click('.tc-reader-toc ol button');
  await delay(500);
  await doubleTapSentence('EPUB','岸边的灯塔照亮了远处的小船，水面上留下长长的倒影。','灯塔');
  const point = await evaluate(`(()=>{const v=${viewport},box=v.getBoundingClientRect();
    for(const p of v.querySelectorAll('p')){if(p.textContent.length<15)continue;
      const r=document.createRange();r.selectNodeContents(p);const b=r.getClientRects()[0];
      if(b && b.y>box.top+20 && b.bottom<box.bottom-20)return [b.x+b.width/2,b.y+b.height/2].map(n=>Math.round(n*devicePixelRatio));}})()`);
  assert.ok(point,'Visible paragraph for Android long press');
  shell(`input swipe ${point.join(' ')} ${point.join(' ')} 850`);
  report.selection = await wait('getSelection().toString()','native Android selection');
  await visible('.tc-selection');
  const bar = report.selectionBar = await evaluate(`(()=>{
    const el=${q('.tc-selection')}, b=el.getBoundingClientRect();
    const buttons=[...el.querySelectorAll('button')];
    const reachable=buttons.filter(button=>{
      const r=button.getBoundingClientRect();
      return r.width>=36 && r.height>=36 && button.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
    });
    const nav=document.querySelector('.mobile-navbar')?.getBoundingClientRect();
    return {center:b.left+b.width/2,bottomGap:innerHeight-b.bottom,
      navClearance:nav?.height ? nav.top-b.bottom : null,
      safe:parseFloat(getComputedStyle(el).getPropertyValue('--safe-area-inset-bottom'))||0,
      reachable:reachable.map(button=>button.getAttribute('aria-label')),width:b.width};
  })()`);
  assert.ok(Math.abs(bar.center-report.viewport[0]/2)<1 && bar.width<=report.viewport[0],JSON.stringify(bar));
  assert.ok(bar.bottomGap>=bar.safe+15 && bar.bottomGap<=bar.safe+report.viewport[1]*.2,JSON.stringify(bar));
  assert.ok(bar.navClearance===null || bar.navClearance>=0,JSON.stringify(bar));
  assert.deepEqual(bar.reachable,['黄色划线','绿色划线','蓝色划线','粉色划线','写想法','复制']);
  await shot('selection-bar',['.tc-selection button[aria-label="写想法"]']);
  await evaluate('getSelection().removeAllRanges()');
  await wait(`${q('.tc-selection')}.hidden`,'dismiss long press');
  const double = `input tap ${point.join(' ')}`;
  shell(`${double} && ${double}`);
  await visible('.tc-sentence-grip.is-start');
  await visible('.tc-selection button[aria-label="写想法"]');
  await tapAt('.tc-selection button[aria-label="写想法"]');
  await visible('.tc-compose .cm-content');
  await delay(550);
  await tapAt('.tc-compose .cm-content');
  await checkKeyboard('EPUB thought','.tc-compose .cm-content');
  await cdp.send('Input.insertText',{text:'海面上的倒影与灯塔。'});
  await wait(`${q('.tc-compose .cm-content')}?.textContent.includes('灯塔')`);
  await composeLayout('compose');
  if (keyboardShown()) shell('input keyevent BACK');
  await wait(`innerHeight===${report.viewport[1]} && !${q('.tc-thoughts.tc-ime-panel')}`,'full reader height');
  report.drawer = await evaluate(`${q('.tc-thoughts')}.getBoundingClientRect().toJSON()`);
  assert.ok(Math.abs(report.drawer.height-report.viewport[1]/2)<2 && report.drawer.bottom<=report.viewport[1]+1);
  await wait(`${q('.tc-reader button[aria-label="保存想法"]')}.getBoundingClientRect().bottom<=innerHeight`,'save button in viewport');
  await checkReaderTop();
  await shot('epub-compose',['.tc-reader-top button[aria-label="关闭阅读"]','.tc-compose .cm-content']);
  await btn('取消');
  await checkKeyboard('EPUB cancel');
  await btn('关闭批注');
  await btn('关闭阅读');
  await visible(navigation);
  await fromMarkdown('PDF');
  await shelf('私人');
  await openFromSearch('PDF','.tc-book[data-path="私人笔记/书库/潮汐观察.md"] .tc-book-title');
  const canvas = q('.tc-pdf-page canvas');
  await wait(`${canvas}?.width>0 && !!${q('.tc-pdf-text')}`,'PDF.js page',25000);
  await wait(`!${q('.tc-pdf-error')} && !!${q('.tc-pdf-page[data-ready="true"]')}`);
  await shot('pdf');
  await touchReader('PDF');
  await readerTools('PDF');
  await evaluate(`(()=>{const t=[...document.querySelectorAll('.tc-pdf-page[data-page="1"] .tc-pdf-text span')].find(e=>e.textContent.startsWith('The tide'));
    const r=document.createRange();r.selectNodeContents(t);getSelection().removeAllRanges();getSelection().addRange(r)})()`);
  await visible('.tc-selection button[aria-label="绿色划线"]');
  await tapAt('.tc-selection button[aria-label="绿色划线"]');
  await visible('.tc-pdf-page[data-page="1"] .tc-pdf-mark.tc-ink-green');
  if(await evaluate(`!${q('.tc-thoughts')}.hidden`))await btn('关闭批注');
  if(await evaluate(`!!${q('.tc-reader.is-immersive')}`)) {
    await tapAt('.tc-reader-viewport');
    await visible('.tc-thumb [aria-label="主题"]');
  }
  const toggle=async name=>{
    if(name!=='深色护眼')return formatButton(name);
    await tapAt('.tc-thumb [aria-label="主题"]');await delay(260);
    await tapAt('.tc-reader-theme [aria-label="深色护眼"]');
    await tapAt('.tc-thumb [aria-label="主题"]');
  };
  report.comfort=await pdfComfort({evaluate,wait,btn:toggle},1,'The tide');
  await shot('pdf-crop-dark',['.tc-thumb [aria-label="排版"]','.tc-reader-top button[aria-label="关闭阅读"]']);
  const wasPaged=await evaluate(`${q('.tc-reader')}.dataset.mode!=='scrolled'`);
  if(wasPaged) await formatButton('连续滚动');
  const pdfView=q('.tc-reader.is-pdf .tc-reader-viewport');
  const first=q('.tc-pdf-page[data-page="1"]'), second=q('.tc-pdf-page[data-page="2"]');
  await wait(`${first}?.dataset.ready && !!${second}`,'continuous PDF layout');
  await evaluate(`${pdfView}.scrollTop=${second}.offsetTop-${pdfView}.clientHeight/2`);
  await wait(`${second}?.dataset.ready==='true'`,'second page painted');
  report.comfort.join=await evaluate(`(()=>{
    const a=${first}.getBoundingClientRect(), b=${second}.getBoundingClientRect(), v=${pdfView}.getBoundingClientRect();
    return {gap:b.top-a.bottom,y:b.top,left:b.left,right:b.right,visible:b.top>v.top && b.top<v.bottom};
  })()`);
  assert.equal(report.comfort.join.gap,0);
  assert.ok(report.comfort.join.visible);
  await shot('pdf-join');
  await evaluate(`${pdfView}.scrollTop=0`);
  if(wasPaged) await formatButton('分页阅读');
  await wait(`${first}?.dataset.ready==='true' && ${pdfView}.scrollTop===0`,'return to first page');
  await doubleTapSentence('PDF','Follow the waterline at dawn and dusk.','waterline');
  await tapAt('.tc-reader-viewport');
  await visible('.tc-thumb [aria-label="排版"]');
  await evaluate(`(()=>{window.__mumuFrames=[];const sample=()=>{const c=${canvas};window.__mumuFrames.push(c?.width||0);if(window.__mumuFrames.length<40)requestAnimationFrame(sample)};sample()})()`);
  await formatButton('放大');
  await wait(`${q('.tc-reader-bottom span')}?.textContent.includes('125%') && window.__mumuFrames.length===40`);
  report.zoom = await evaluate('window.__mumuFrames');
  assert.ok(report.zoom.every(n=>n>0),'PDF canvas blank during zoom');
  await wait(`${canvas}.width>${report.zoom[0]} && !${q('.tc-pdf-error')}`,'zoomed canvas painted');
  await formatButton('适应宽度');
  await wait(`${canvas}.width===${report.zoom[0]}`,'fit width restored');
  if(await evaluate(`${q('.tc-reader')}.dataset.mode==='scrolled'`)) await formatButton('分页阅读');
  await checkPaging('PDF');
  await wait(`${q('.tc-pdf-page[data-page="2"] canvas')}?.width>0`,'PDF next');
  await checkKeyboard('PDF turn');
  await btn('目录');
  await checkKeyboard('PDF TOC');
  await tapAt('.tc-pdf-goto input');
  await checkKeyboard('PDF number','.tc-pdf-goto input');
  await imeLayout('page','.tc-pdf-goto input','.tc-pdf-goto button');
  await cdp.send('Input.insertText',{text:'1'});
  await tapAt('.tc-pdf-goto button');
  await wait(`${q('.tc-pdf-page[data-page="1"] canvas')}?.width>0`,'PDF jump');
  await checkKeyboard('PDF jump');
  await click('.tc-reader button[aria-label="目录"]');
  await click('.tc-reader-toc ol button');
  await wait(`${q('.tc-pdf-page[data-page="2"] canvas')}?.width>0`);
  const markCount = `document.querySelectorAll('.tc-pdf-page[data-page="2"] .pdf-rect.has-comment').length`;
  await wait(`${q('.tc-pdf-page[data-page="2"]')}?.dataset.ready==='true'`);
  const previousMarks = await evaluate(markCount);
  await btn('框选批注');
  const b=await evaluate(`${q('.tc-pdf-page[data-page="2"] .tc-pdf-stage')}.getBoundingClientRect().toJSON()`);
  const xy = (x,y) => [b.x+b.width*x,b.y+b.height*y].map(n=>Math.round(n*report.viewport[2])).join(' ');
  shell(`input swipe ${xy(.14,.18)} ${xy(.78,.38)} 600`);
  await visible('.tc-compose .cm-content');
  await wait(`!document.elementFromPoint(innerWidth/2,innerHeight/2)?.closest('.workspace-drawer-backdrop')`,'PDF selection did not open file explorer');
  await delay(550);
  await tapAt('.tc-compose .cm-content');
  await checkKeyboard('PDF thought','.tc-compose .cm-content');
  // Identify this run's crop independently of any other notes.
  const thought = `观察潮汐变化。${Date.now()}`;
  const newClip = `[...document.querySelectorAll('.tc-thoughts .tc-clip')].find(img=>img.parentElement.parentElement.textContent.includes(${JSON.stringify(thought)}))`;
  await cdp.send('Input.insertText',{text:thought});
  await wait(`${q('.tc-compose .cm-content')}?.textContent.includes('潮汐变化')`);
  await composeLayout('pdf-compose');
  await tapAt('.tc-compose-footer .mod-cta');
  await wait(`!${q('.tc-compose')} && ${q('.tc-thoughts')}?.textContent.includes('潮汐变化')`,'saved PDF annotation');
  await checkKeyboard('PDF saved');
  await wait(`${markCount}>${previousMarks} && ${newClip}?.naturalWidth>10`,'new PDF crop in drawer');
  report.comfort.region=await evaluate(`(()=>{
    const s=${q('.tc-pdf-page[data-page="2"] .tc-pdf-stage')},p=s.getBoundingClientRect(),m=[...s.querySelectorAll('.pdf-rect.has-comment')].at(-1).getBoundingClientRect();
    const img=${newClip},c=document.createElement('canvas'),ctx=c.getContext('2d');ctx.drawImage(img,0,0);
    return {rect:[(m.x-p.x)/p.width,(m.y-p.y)/p.height,m.width/p.width,m.height/p.height],paper:ctx.getImageData(3,3,1,1).data[0],pixels:img.naturalWidth,expected:s.querySelector('canvas').width*m.width/p.width};
  })()`);
  report.comfort.region.rect.forEach((n,i)=>assert.ok(Math.abs(n-[.14,.18,.64,.20][i])<.005,JSON.stringify(report.comfort.region)));
  const {paper,pixels,expected}=report.comfort.region;
  assert.ok(paper>230 && pixels>500 && Math.abs(pixels-expected)<2,JSON.stringify(report.comfort.region));
  await evaluate(`${q('.tc-thoughts .tc-clip')}.scrollIntoView({block:'nearest'})`);
  await fullDrawer('.tc-thoughts','PDF notes');
  await shot('pdf-drawer',['.tc-notes-tabs','.tc-thoughts .tc-clip']);
  await btn('编辑想法');
  await checkKeyboard('edit thought','.tc-compose .cm-content');
  await composeLayout('edit');
  await btn('取消');
  await checkKeyboard('edit done');
  await bookInputs(true);
  await btn('关闭阅读');
  await visible(navigation);
  await shelf('私人');
  const path='私人笔记/书库/潮汐观察.md',item=`.tc-book[data-path="${path}"]`;
  const more=item+' .tc-book-more';
  await evaluate(`(()=>{const b=${q(more)},list=b.closest('.tc-books-results');list.scrollTop=list.scrollHeight;})()`);
  report.moreButton=await evaluate(`(()=>{const b=${q(more)},r=b.getBoundingClientRect();return {rect:r.toJSON(),hit:document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.className,phone:document.body.classList.contains('is-phone')}})()`);
  await wait(`(()=>{const b=${q(more)},r=b.getBoundingClientRect();return b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()`,'private book menu in view');
  await tapAt(more);
  await menuItem('删除书籍');
  await visible('.tc-book-cleanup input');
  assert.ok(await evaluate(`${q('.tc-book-cleanup input')}.checked && ${q('.team-core-confirm-description')}.textContent.includes('私人书架')`));
  await shot('v030-delete-book',['.tc-book-cleanup input','.team-core-confirm-modal .mod-cta']);
  await tapAt('.team-core-confirm-modal .mod-cta');
  await wait(`!${q(item)} && !app.vault.getFileByPath('${path}') && !app.vault.getFileByPath('私人笔记/assets/tide.pdf') && !app.vault.getFileByPath('私人笔记/assets/tide.pdf.svg')`,'delete private book and unused assets');
  assert.ok(await evaluate(`!!app.vault.getFileByPath('assets/tide.pdf') && app.vault.getMarkdownFiles().some(f=>f.path.includes('读书批注/') && f.path.includes('潮汐观察'))`));
  report.bookDeletion=true;
}

async function mobileProgress() {
  const plugin=`app.plugins.plugins['team-core']`,modal='.team-core-mobile-sync-modal',button='.team-core-sync-background';
  const begin=()=>evaluate(`(()=>{window.fixtureSyncFinished=false;${plugin}.syncPrivateNotes().finally(()=>{window.fixtureSyncFinished=true});})()`);
  const release=mock.hold((method,index)=>!index&&method==='PUT');
  try {
    await begin();
    await visible(button);
    await wait(`${q(modal+' progress')}?.value>0 && ${q(modal+' .team-core-mobile-sync-item')}?.textContent.length>0`,'nonempty private sync progress',25000);
    await until(()=>mock.stats.requests.includes('HEAD hit') && mock.stats.ranges.length===mock.rangeCount,'remote download staged',20000);
    report.mobileProgress=await evaluate(`(()=>{
      const m=${q(modal)},b=m.querySelector('progress'),p=${plugin}.coordinator.snapshot().progress;
      const backdrop=m.parentElement.querySelector('.modal-bg');
      const point=[.08,.92,.2,.8,.4,.6].flatMap(y=>[.5,.02,.98].map(x=>[innerWidth*x,innerHeight*y])).find(([x,y])=>{const hit=document.elementFromPoint(x,y);return hit && !m.contains(hit) && (backdrop?.contains(hit)||hit===m.parentElement)});
      window.fixtureModal=m;
      // Obsidian 1.15.1 on Android renders the X inside a raised header button.
      const closeControls=[...m.querySelectorAll('.modal-header-button,.modal-close-button')].map(el=>({
        classes:el.className,hasX:!!el.querySelector('svg.lucide-x'),
        display:getComputedStyle(el).display,rects:el.getClientRects().length
      }));
      const rect=m.getBoundingClientRect();
      const corner=[rect.right-34,rect.top+34];
      const cornerControl=document.elementFromPoint(...corner)?.closest('button,.clickable-icon,[role="button"]');
      return {text:m.innerText,value:b.value,max:b.max,p,point,closeControls,corner,closeVisible:closeControls.some(c=>c.rects>0),cornerClickable:!!cornerControl};
    })()`);
    const {text,value,max,p,point,closeControls,corner,closeVisible,cornerClickable}=report.mobileProgress;
    assert.equal(value,p.overallPercent);assert.equal(max,100);
    assert.ok(text.includes(`同步中 · ${value}%`) && text.includes(p.phase) && text.includes(`${p.current}/${p.total}`) && text.includes('后台执行'),text);
    assert.ok(closeControls.some(c=>c.hasX),'Expected the native Android X control to exist');
    for(const control of closeControls) assert.equal(control.display,'none',JSON.stringify(control));
    assert.equal(closeVisible,false);
    assert.equal(cornerClickable,false);
    shell(`input tap ${corner.map(v=>Math.round(v*report.viewport[2])).join(' ')}`);
    assert.ok(await evaluate(`fixtureModal===${q(modal)} && fixtureModal.isConnected`));
    assert.ok(point,JSON.stringify(report.mobileProgress));
    shell(`input tap ${point.map(v=>Math.round(v*report.viewport[2])).join(' ')}`);
    await shot('v021-sync-progress',[button]);
    assert.ok(await evaluate(`fixtureModal===${q(modal)} && fixtureModal.isConnected`));
    await evaluate(`(()=>{
      window.fixtureNotices=[];
      window.fixtureReopened=false;
      window.fixtureObserver=new MutationObserver(records=>{
        for(const record of records)for(const node of record.addedNodes){
          if(node.nodeType!==1) continue;
          if(node.matches('${modal}') || node.querySelector('${modal}'))window.fixtureReopened=true;
          if(node.matches('.notice,.notice-message') || node.closest('.notice-container') || node.textContent.includes('同步已完成'))fixtureNotices.push(node.innerText||node.textContent);
        }
      });
      fixtureObserver.observe(document.body,{subtree:true,childList:true});
    })()`);
    await tapAt(button);
    await wait(`!${q(modal)} && !fixtureSyncFinished`,'background immediately closes');
    assert.equal(await evaluate(`${plugin}.mobileSession.session.dismissedForCurrentSync`),true);
  } finally { release(); }
  await wait('fixtureSyncFinished','background transfer finishes',60000);
  report.mobileProgress.completion=await evaluate(`({notices:fixtureNotices,session:${plugin}.mobileSession.session,snapshot:${plugin}.coordinator.snapshot(),visible:document.querySelector('.notice-container')?.innerText})`);
  console.log('Mobile completion',JSON.stringify(report.mobileProgress.completion));
  const completion=report.mobileProgress.completion.snapshot;
  assert.notEqual(completion.state,'error',completion.lastError || '私人笔记同步失败');
  await wait(`fixtureNotices.some(t=>t.includes('同步已完成')) || document.body.innerText.includes('同步已完成')`,'background success notice');
  assert.equal(await evaluate(`fixtureObserver.disconnect();window.fixtureReopened`),false);
  report.mobileProgress.background=true;
  const resume=mock.hold((method,index)=>index && method==='GET');
  try { await begin();await visible(button); } finally { resume(); }
  await wait(`fixtureSyncFinished && !${q(modal)}`,'next round closes itself',30000);
  report.mobileProgress.reset=true;
}

try {
  enableKeyboard();
  await test('prepare-isolated-vault',prepare);
  report.version=await evaluate(`app.plugins.plugins['team-core'].manifest.version`);
  assert.equal(report.version,'0.4.0');
  if (boardOnly) {
    await test('phone-board-move-color-focus',phoneBoard);
    await test('kanban-ime',kanbanInputs);
    assert.deepEqual(report.errors,[]);
    console.log('PASS MuMu Android 15 phone board, restored focus, entry visibility and IME');
  } else {
    await test('epub-bytes',()=>probe('私人笔记/assets/ocean.epub',epub));
    await test('pdf-bytes',()=>probe('私人笔记/assets/tide.pdf',pdf));
    try {
      await test('private-sync-progress-background-reset',mobileProgress);
      mock.verify(uploads);
      for(const [path,data] of downloads) assert.equal(digest(adbBytes('exec-out',`cat '${root}/私人笔记/${path}'`)),digest(data),path);
    } catch(error) {
      report.syncFailure=String(error);
      console.error(error.message,await evaluate(`document.querySelector('.notice-container')?.innerText`));
      throw error;
    }
    await test('new-public-and-published-draft-authors',mobileAuthors);
    await test('weekly-dashboard-and-author-management',mobileDashboard);
    await test('epub-pdf-navigation-drawers-annotations',readers);
    await test('kanban-ime',kanbanInputs);
    await test('book-import-boundaries',async()=>{report.boundaries=await bookBoundaries(evaluate);});
    for (const [format,{cold,warm}] of Object.entries(report.reopen)) await test(format+'-warm-reopen',()=>verifyReopen(cold,warm));
    assert.ok(!report.syncFailure,report.syncFailure);
    assert.deepEqual(report.errors,[]);
    console.log('Verified Android readers and private sync',mock.stats);
  }
} catch(error) {
  if (boardOnly && cdp) console.error(shell('dumpsys window displays').split('\n').filter(l=>l.includes('type=ime frame=')),shell('dumpsys input_method').split('\n').filter(l=>l.includes('mInputShown')).slice(0,2));
  if(cdp) console.error(await evaluate(`({vault:window.app?.vault?.getName(),modal:document.querySelector('.modal')?.innerText.slice(0,180),buttons:[...document.querySelectorAll('button')].map(b=>b.ariaLabel||b.textContent).slice(-32),cards:[...document.querySelectorAll('.tc-book')].map(c=>[c.dataset.path,c.offsetLeft,c.querySelector('img')?.naturalWidth]),notices:document.querySelector('.notice-container')?.innerText})`).catch(()=>null));
  console.error(report.errors,mock.stats);
  report.failure = String(error);
  throw error;
} finally {
  cdp?.close();
  mock.server.close();
  if(originalImeSetting!==undefined) {
    try {
      shell(`ime set ${report.ime.current}`);
      if (!report.ime.enabled.includes(testIme)) shell(`ime disable ${testIme}`);
      assert.equal(shell('settings get secure default_input_method'),report.ime.current);
    } finally {
      shell(originalImeSetting==='null'?'settings delete secure show_ime_with_hard_keyboard':`settings put secure show_ime_with_hard_keyboard ${originalImeSetting}`);
      assert.equal(shell('settings get secure show_ime_with_hard_keyboard'),originalImeSetting);
    }
  }
  report.finished=new Date().toISOString();
  console.log('MuMu cases',report.cases.filter(c=>c.pass).length,'/',report.cases.length);
  writeFileSync(join(reports,boardOnly?'mumu-kanban-355.json':'mumu-android.json'),JSON.stringify(report,null,2));
  if(forward) adb('forward','--remove',`tcp:${forward}`);
  if(reverse) adb('reverse','--remove',reverse);
}
