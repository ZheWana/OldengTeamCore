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
import { pdfComfort } from './e2e/pdf-comfort.mjs';
import { androidS3, digest } from './e2e/android-s3.mjs';

const serial = '127.0.0.1:16384';
const root = '/storage/emulated/0/Documents/TestVault';
const reports = '.e2e-reports';
const shots = join(reports, 'screenshots');
mkdirSync(shots, { recursive:true });
const adbBytes = (...args) => execFileSync('adb', ['-s', serial, ...args], { maxBuffer:32*1024*1024, timeout:30000 });
const adb = (...args) => adbBytes(...args).toString().trim();
const shell = command => adb('shell', command);
const report = { serial, errors:[], screenshots:[], probes:[] };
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
  const match = frame?.match(/frame=\[0,(\d+)\]\[1080,1920\]/);
  assert.ok(match && +match[1]<1800,`${name}: no visible nonzero IME: ${frame}`);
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
  assert.ok(x>0 && x<1080 && y>0 && y<1920,selector);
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

async function openFromSearch(format, card) {
  await checkKeyboard(format+' shelf');
  await tapAt('.tc-books-tools input[type=search]');
  await checkKeyboard(format+' search','input[type=search]');
  if (format==='EPUB') await imeLayout('search','.tc-books-tools input[type=search]','.tc-books-tools select');
  // DOM click keeps the search field focused until the actual reader handoff.
  await click(card);
  await visible('.tc-reader-viewport');
  await checkKeyboard(format+' open');
}

async function touchReader(format) {
  await tapAt('.tc-reader-viewport');
  await wait(`!!${q('.tc-reader.is-immersive')}`,format+' tap');
  await checkKeyboard(format+' body');
  await tapAt('.tc-reader-viewport');
  await wait(`!${q('.tc-reader.is-immersive')}`,format+' restore tools');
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
  assert.deepEqual([bytes.readUInt32BE(16),bytes.readUInt32BE(20)],[1080,1920]);
  const file = join(shots,`mumu-${name}.png`);
  writeFileSync(file,bytes);
  report.screenshots.push(file);
  console.log(file);
}

async function prepare() {
  assert.equal(shell('getprop ro.build.version.release'),'15');
  assert.match(shell('wm size'),/1080x1920/);
  const pkg = shell('dumpsys package md.obsidian');
  assert.match(pkg,/versionCode=404\b/);
  assert.match(pkg,/versionName=1\.15\.1\b/);
  assert.equal(shell(`realpath ${root}`),root);
  const names = shell(`ls -A ${root}`).split(/\r?\n/);
  const marker = '.team-core-android-fixture';
  if (names.includes(marker)) {
    assert.equal(shell(`cat ${root}/${marker}`),'mumu-v1');
    assert.ok(names.every(n=>[marker,'.obsidian','AGENTS.md','书库','私人笔记','assets'].includes(n)),'Unexpected files in TestVault');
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
    put('书库/键盘测试看板.md','---\nkanban-plugin: board\n---\n\n## 待办\n\n- [ ] 观察潮汐\n');
    put('.obsidian/community-plugins.json',JSON.stringify(['team-core']));
    put(`${pluginDir}/data.json`,JSON.stringify({autoSync:false,aiBridgeEnabled:false,gitUrl:'',gitUsername:'MuMu',privateSyncEnabled:true,
      privateSyncProvider:'s3',privateS3Endpoint:endpoint,privateS3Region:'us-east-1',privateS3Bucket:'fixture',
      privateS3Prefix:'',privateS3AccessKey:'fixture',privateS3SecretKey:'fixture-secret'}));
    for(const file of ['main.js','manifest.json','styles.css']) copyFileSync(join('dist',file),join(stage,pluginDir,file));
    for(const [path,bytes] of uploads) put(`私人笔记/${path}`,bytes);
    for(const [scope,prefix] of [['书库',''],['私人笔记/书库','私人笔记/']]) {
      for(const [title,asset,bytes,color] of [['海岸航记','ocean.epub',epub,'#135679'],['潮汐观察','tide.pdf',pdf,'#99482d']]) {
        if(!prefix) put(`assets/${asset}`,bytes);
        const cover = `${prefix}assets/${asset}.svg`;
        put(cover,`<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="${color}"/><circle cx="200" cy="240" r="65" fill="#ffd69a"/><path d="M0 300 Q90 220 170 300 T320 300 V420 H0" fill="#11294b"/><text x="28" y="80" font-size="46" fill="white">${title}</text></svg>`);
        put(`${scope}/${title}.md`,`---\ntype: book\ntitle: ${title}\ncover: "[[${cover}]]"\nebook: "[[${prefix}assets/${asset}]]"\n---\n`);
      }
    }
    adb('shell','am','force-stop','md.obsidian');
    if(names.includes(marker)) {
      for(const path of downloads.keys()) shell(`rm -f '${root}/私人笔记/${path}'`);
      shell(`rm -f ${root}/.obsidian/workspace-mobile.json`);
    }
    adb('push',`${stage}/.`,`${root}/`);
    adb('shell','am','start','-W','-n','md.obsidian/.MainActivity','-a','android.intent.action.VIEW','-d','obsidian://open?vault=TestVault');
  } finally { rmSync(stage,{recursive:true,force:true}); }
  await attach();
  const resource = await wait('window.app?.vault?.adapter?.getResourcePath("probe.epub")','Open Documents/TestVault in MuMu',20000);
  assert.equal(decodeURIComponent(resource).split('?')[0],`http://localhost/_capacitor_file_${root}/probe.epub`);
  await wait(`!!app.commands.commands['team-core:open-bookshelf']`,'Enable the fixture plugin in Documents/TestVault',20000);
  report.viewport = await evaluate('[innerWidth,innerHeight,devicePixelRatio]');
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
    await wait(`!!${q('.tc-reader.is-immersive')}`,format+' edge hides tools');
    assert.equal(await evaluate(page),before,format+' edge moved page');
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
  await shot(format.toLowerCase()+'-swipe',['.tc-reader-bottom button[aria-label="下一页"]']);
  await tapAt('.tc-reader-bottom button[aria-label="下一页"]');
  await wait(`${page}===${second}`,format+' next button');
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
  assert.equal(await evaluate(`!!${q('.tc-reader.is-immersive')}`),false);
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
  await shot(scope==='私人'?'private':'public',['.tc-books-tools label span','.tc-books-layout button:last-child']);
}

async function checkReaderTop() {
  const layout = await evaluate(`(()=>{const bar=${q('.tc-reader-top')};return {
    safe:parseFloat(getComputedStyle(bar).getPropertyValue('--safe-area-inset-top')),
    firstButton:Math.min(...[...bar.querySelectorAll('button')].filter(b=>b.offsetWidth).map(b=>b.getBoundingClientRect().top)),
    barBottom:bar.getBoundingClientRect().bottom,contentTop:${viewport}.getBoundingClientRect().top
  }})()`);
  assert.ok(layout.safe>0 && layout.firstButton>=layout.safe && layout.contentTop>=layout.barBottom-1,JSON.stringify(layout));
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

async function kanbanInputs() {
  await evaluate(`app.workspace.getLeaf('tab').openFile(app.vault.getFileByPath('书库/键盘测试看板.md'),{active:true})`);
  await wait(`!!${q('.team-core-kanban-lane')}`,'fixture board');
  const check = async (name,card)=>{
    const selector=card?'.team-core-kanban-native-editor .cm-content, .team-core-kanban-modal-textarea':'.team-core-kanban-prompt-input';
    await visible(selector);
    await delay(500);
    await evaluate(`${q(selector)}.focus()`);
    await checkKeyboard(name,selector);
    await cdp.send('Input.insertText',{text:'测试'});
    await imeLayout(name,card?'.team-core-kanban-native-editor':selector,'.modal button.mod-cta');
    await cancelModal();
  };
  await click('.team-core-kanban-add-card-btn');
  await check('add-card',true);
  await evaluate(`${q('.team-core-kanban-card')}.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
  await check('edit-card',true);
  await click('.team-core-kanban-toolbar-right button:nth-child(2)');
  await check('new-lane',false);
  await click('.team-core-kanban-lane-actions button:last-child');
  await menuItem('重命名列');
  await check('rename-lane',false);
}

async function readers() {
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
  await checkPaging('EPUB');
  await checkKeyboard('EPUB turn');
  await btn('连续滚动');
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
  await shot('epub-compose',['.tc-reader-top button[aria-label="目录"]','.tc-compose .cm-content']);
  await btn('取消');
  await checkKeyboard('EPUB cancel');
  await btn('关闭阅读');
  await fromMarkdown('PDF');
  await shelf('私人');
  await openFromSearch('PDF','.tc-book[data-path="私人笔记/书库/潮汐观察.md"] .tc-book-title');
  const canvas = q('.tc-pdf-page canvas');
  await wait(`${canvas}?.width>0 && !!${q('.tc-pdf-text')}`,'PDF.js page',25000);
  await wait(`!${q('.tc-pdf-error')} && !!${q('.tc-pdf-page[data-ready="true"]')}`);
  await checkReaderTop();
  await shot('pdf');
  await touchReader('PDF');
  await evaluate(`(()=>{const t=[...document.querySelectorAll('.tc-pdf-page[data-page="1"] .tc-pdf-text span')].find(e=>e.textContent.startsWith('The tide'));
    const r=document.createRange();r.selectNodeContents(t);getSelection().removeAllRanges();getSelection().addRange(r)})()`);
  await visible('.tc-selection button[aria-label="绿色划线"]');
  await tapAt('.tc-selection button[aria-label="绿色划线"]');
  await visible('.tc-pdf-page[data-page="1"] .tc-pdf-mark.tc-ink-green');
  if(await evaluate(`!${q('.tc-thoughts')}.hidden`))await btn('关闭批注');
  const toggle=name=>tapAt(`.tc-reader-top button[aria-label="${name}"]`);
  report.comfort=await pdfComfort({evaluate,wait,btn:toggle},1,'The tide');
  await shot('pdf-crop-dark',['.tc-reader-top button[aria-label="自动切白边"][aria-pressed=true]','.tc-reader-top button[aria-label="深色护眼"][aria-pressed=true]','.tc-reader-top button[aria-label="关闭阅读"]']);
  const wasPaged=await evaluate(`${q('.tc-reader')}.dataset.mode!=='scrolled'`);
  if(wasPaged) await btn('连续滚动');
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
  if(wasPaged) await btn('分页阅读');
  await wait(`${first}?.dataset.ready==='true' && ${pdfView}.scrollTop===0`,'return to first page');
  await doubleTapSentence('PDF','Follow the waterline at dawn and dusk.','waterline');
  await evaluate(`(()=>{window.__mumuFrames=[];const sample=()=>{const c=${canvas};window.__mumuFrames.push(c?.width||0);if(window.__mumuFrames.length<40)requestAnimationFrame(sample)};sample()})()`);
  await btn('放大');
  await wait(`${q('.tc-reader-bottom span')}?.textContent.includes('125%') && window.__mumuFrames.length===40`);
  report.zoom = await evaluate('window.__mumuFrames');
  assert.ok(report.zoom.every(n=>n>0),'PDF canvas blank during zoom');
  await wait(`${canvas}.width>${report.zoom[0]} && !${q('.tc-pdf-error')}`,'zoomed canvas painted');
  await btn('适应宽度');
  await wait(`${canvas}.width===${report.zoom[0]}`,'fit width restored');
  if(await evaluate(`${q('.tc-reader')}.dataset.mode==='scrolled'`)) await btn('分页阅读');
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
  // The isolated vault retains earlier notes, including old low-resolution crops.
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
  await shot('pdf-drawer',['.tc-reader.is-pdf .tc-reader-top','.tc-thoughts .tc-clip']);
  await btn('编辑想法');
  await checkKeyboard('edit thought','.tc-compose .cm-content');
  await composeLayout('edit');
  await btn('取消');
  await checkKeyboard('edit done');
  await bookInputs(true);
  await btn('关闭阅读');
}

try {
  enableKeyboard();
  await prepare();
  await probe('私人笔记/assets/ocean.epub',epub);
  await probe('私人笔记/assets/tide.pdf',pdf);
  try {
    await evaluate(`app.plugins.plugins['team-core'].syncPrivateNotes()`);
    mock.verify(uploads);
    for(const [path,data] of downloads) assert.equal(digest(adbBytes('exec-out',`cat '${root}/私人笔记/${path}'`)),digest(data),path);
  } catch(error) {
    report.syncFailure=String(error);
    console.error(error.message,await evaluate(`document.querySelector('.notice-container')?.innerText`));
  }
  await readers();
  await kanbanInputs();
  assert.ok(!report.syncFailure,report.syncFailure);
  assert.deepEqual(report.errors,[]);
  console.log('Verified Android readers and private sync',mock.stats);
} catch(error) {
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
  writeFileSync(join(reports,'mumu-android.json'),JSON.stringify(report,null,2));
  if(forward) adb('forward','--remove',`tcp:${forward}`);
  if(reverse) adb('reverse','--remove',reverse);
}
