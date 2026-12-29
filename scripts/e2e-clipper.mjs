import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { connectCdp, createDesktop, createReport, desktopOptions, listenLocal, until } from './e2e/desktop.mjs';

const { values: options } = parseArgs({ options: { ...desktopOptions, chromium: { type: 'string' } } });
if (options.help) {
  console.log('npm run e2e:clipper -- --allow-desktop --chromium PATH_TO_CHROMIUM [--report NEW_JSON]');
  process.exit(0);
}
const report = createReport('clipper', options);
const desktop = createDesktop(options, 'clipper');
const playwright = join(process.env.LOCALAPPDATA ?? tmpdir(), 'ms-playwright');
const installed = existsSync(playwright) ? readdirSync(playwright).reverse().filter(name => /^chromium-\d+$/.test(name)) : [];
const exe = options.chromium ?? process.env.TEAM_CORE_CHROMIUM_EXE ?? installed.map(name => join(playwright, name, 'chrome-win', 'chrome.exe')).find(existsSync);
const extension = fileURLToPath(new URL('../clipper-extension', import.meta.url));
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJvoAAAAASUVORK5CYII=', 'base64');
const hash = createHash('sha256').update(image).digest('hex');
const cover = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMXsAAAAASUVORK5CYII=', 'base64');
const coverPath = `assets/tc-sha256-${createHash('sha256').update(cover).digest('hex')}.png`;
const title = 'Fixture clipping title';
const body = 'Fixture article body, preserved in Markdown.';
const requests = [];
const browserErrors = [];
const server = createServer((req, res) => {
  requests.push({ method: req.method, path: req.url });
  if (req.url === '/cover.png') return res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' }).end(cover);
  if (req.url === '/image.png') return res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' }).end(image);
  if (req.url !== '/article') return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<!doctype html><title>${title}</title><main><article><h1>${title}</h1><p id="excerpt">${body}</p><p>Only full-page mode includes this sentence.</p><img alt="Fixture pixel" src="/image.png"></article></main>`);
});
let profile, child, exited;
const sessions = [];
const note = 'Knowledge/Links.md';
const initialLinks = '# Links\n\n## Incoming\n\n- Existing link\n';
const read = file => readFileSync(desktop.path(file), 'utf8');

try {
  assert.ok(exe && existsSync(exe), 'Use --chromium to select a Chromium executable that supports unpacked extensions');
  desktop.put('Start.md', '# Clipper fixture\n');
  desktop.put(note, initialLinks);
  const pageOrigin = await listenLocal(server);
  const obsidian = await desktop.start({ gitUsername: 'clipper-fixture', authorDisplayMappings: {'clipper-fixture':'剪藏成员'} });
  const plugin = `app.plugins.plugins['team-core']`;
  const bridge = await until(async () => {
    const info = await obsidian.evaluate(`${plugin}.getAiBridgeRuntimeInfo()`);
    return info.running && info.port ? info : false;
  }, 'isolated Clipper bridge');
  assert.ok(bridge.port >= 27124 && bridge.port <= 27128, 'All extension discovery ports are busy');
  const bridgeOrigin = `http://127.0.0.1:${bridge.port}`;
  profile = mkdtempSync(join(options['temp-root'] ?? tmpdir(), 'team-core-clipper-browser-'));
  child = spawn(resolve(exe), ['--headless=new', `--user-data-dir=${profile}`, '--remote-debugging-port=0',
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', `--disable-extensions-except=${extension}`,
    `--load-extension=${extension}`, `${pageOrigin}/article`], { stdio: 'ignore', windowsHide: true });
  exited = new Promise(ok => { child.once('exit', ok); child.once('error', ok); });
  const [port, browserPath] = await until(() => {
    const [port, path] = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/);
    return Number(port) && path?.startsWith('/devtools/browser/') && [Number(port), path];
  }, 'isolated Chromium debugger', 12000);
  const getTargets = async () => (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) })).json();
  async function attach(url, onEvent = () => {}) {
    assert.equal(new URL(url).host, `127.0.0.1:${port}`);
    const cdp = await connectCdp(url, onEvent);
    sessions.push(cdp);
    return cdp;
  }
  const browser = await attach(`ws://127.0.0.1:${port}${browserPath}`);
  report.data.browser = (await browser.send('Browser.getVersion')).product;
  const article = await until(async () => (await getTargets()).find(t => t.type === 'page' && t.url === `${pageOrigin}/article`), 'fixture article');
  const extensionOrigin = await until(async () => (await getTargets()).find(t => t.type === 'service_worker' && /^chrome-extension:\/\/[a-p]{32}\/background\.js$/.test(t.url))?.url.replace('/background.js', ''), 'MV3 service worker');
  const workerTarget = (await getTargets()).find(t => t.url === `${extensionOrigin}/background.js`);
  const worker = await attach(workerTarget.webSocketDebuggerUrl, ({method,params}) => {
    if (method === 'Runtime.exceptionThrown') browserErrors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
  });
  await worker.send('Runtime.enable');
  await worker.send('Network.enable');
  await worker.send('Network.setBlockedURLs',{urls:[27124,27125,27126,27127,27128].filter(p=>p!==bridge.port).map(p=>`http://127.0.0.1:${p}/*`)});
  // Headless Chromium cannot click the OS menu. Invoke the registered listener
  // in the installed MV3 worker, using the actual tab, storage and bridge.
  const menu = async (id,expected='✓') => {
    const result=await worker.evaluate(`(async()=>{
      const [tab]=await chrome.tabs.query({active:true,currentWindow:true});
      if(!chrome.contextMenus.onClicked.hasListener(clipFromMenu)) throw Error('Missing context menu listener');
      await clipFromMenu({menuItemId:${JSON.stringify(id)},frameId:0,pageUrl:tab.url},tab);
      const options={tabId:tab.id};
      return {text:await chrome.action.getBadgeText(options),color:await chrome.action.getBadgeBackgroundColor(options),
        error:(await chrome.storage.session.get(MENU_STATUS_KEY))[MENU_STATUS_KEY]?.message,tabId:tab.id};
    })()`);
    assert.equal(result.text,expected,JSON.stringify(result));
    assert.deepEqual(result.color,expected==='✓'?[21,128,61,255]:[220,38,38,255]);
    return result;
  };
  const addedNote = async (folder,id) => {
    const before=new Set(readdirSync(desktop.path(folder)));
    const result=await menu(id);
    const added=readdirSync(desktop.path(folder)).filter(name=>name.endsWith('.md')&&!before.has(name));
    assert.equal(added.length,1);
    return {text:read(`${folder}/${added[0]}`),tabId:result.tabId};
  };
  const articleCdp = await attach(article.webSocketDebuggerUrl);
  await until(() => articleCdp.evaluate(`document.readyState === 'complete' && !!document.querySelector('#excerpt')`), 'fixture article body ready');
  await articleCdp.evaluate(`(()=>{const r=document.createRange();r.selectNodeContents(document.querySelector('#excerpt'));getSelection().removeAllRanges();getSelection().addRange(r);return getSelection().toString()})()`);

  const responses = [];
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', background: true });
  const popupTarget = await until(async () => (await getTargets()).find(t => t.id === targetId), 'background extension popup target');
  let popup;
  popup = await attach(popupTarget.webSocketDebuggerUrl, ({ method, params }) => {
    if (method === 'Runtime.exceptionThrown') browserErrors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
    if (method === 'Network.responseReceived' && params.response.url.startsWith(`${bridgeOrigin}/clip/`)) {
      responses.push({ route: new URL(params.response.url).pathname, status: params.response.status });
    }
    if (method === 'Fetch.requestPaused') {
      const requestId = params.requestId;
      const allowed = new URL(params.request.url).origin === bridgeOrigin;
      void (allowed ? popup.send('Fetch.continueRequest', { requestId }) : popup.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }))
        .catch(error => browserErrors.push(error.message));
    }
  });
  await popup.send('Runtime.enable');
  await popup.send('Network.enable');
  await popup.send('Fetch.enable', { patterns: [{ urlPattern: 'http://127.0.0.1:*/*' }] });
  await popup.send('Page.navigate', { url: `${extensionOrigin}/popup.html` });
  const ui = popup.evaluate;
  const message = () => ui(`document.querySelector('#clipMsg')?.textContent ?? ''`);
  const ready = () => until(() => ui(`document.querySelector('#statusDot')?.classList.contains('is-online') && document.querySelector('#titleInput')?.value === ${JSON.stringify(title)} && document.querySelector('#clipMsg')?.textContent === ''`), 'connected popup and article metadata');
  const click = selector => ui(`document.querySelector(${JSON.stringify(selector)}).click();null`);
  const fields = properties => ui(`Object.entries(${JSON.stringify(properties)}).forEach(([id, value])=>{const e=document.getElementById(id);if(typeof value==='boolean')e.checked=value;else e.value=value;});null`);
  const waitResult = () => until(async () => { const text = await message(); return /^(✅|❌)/u.test(text) && text; }, 'clip result');
  const save = async properties => {
    await fields({ openInObsidianChk: false, ...properties });
    await click('#clipBtn');
    return waitResult();
  };
  async function run(id, action) {
    const start = responses.length;
    const pageStart = requests.length;
    await report.test(id, action, async () => ({ ui: await message(), bridge: responses.slice(start), fixture: requests.slice(pageStart) }));
  }
  const privateDir = '私人笔记/Clip Test';
  const privateAsset = `私人笔记/assets/tc-sha256-${hash}.png`;
  await run('connect-and-detect-selection', async () => {
    await ready();
    assert.match(await ui(`document.querySelector('#vaultBar').textContent`), /TestVault/);
    assert.equal(await ui(`document.querySelector('#modeSelect').value`), 'selection');
    assert.equal(await ui(`document.querySelector('#folderInput').readOnly`), false);
    assert.ok(responses.some(row => row.route === '/clip/context' && row.status === 200));
  });
  await run('save-private-selection-without-public-side-effects', async () => {
    assert.match(await save({ folderInput: privateDir, titleInput: 'Selected excerpt', downloadImagesChk: false }), /^✅/u);
    const text = read(`${privateDir}/Selected excerpt.md`);
    assert.ok(text.includes(body));
    assert.doesNotMatch(text, /Only full-page/);
    assert.equal(read(note), initialLinks);
    assert.equal(existsSync(desktop.path('assets')), false);
  });
  await run('private-full-page-localizes-and-deduplicates-image', async () => {
    for (const suffix of ['', '-2']) {
      assert.match(await save({ folderInput: privateDir, titleInput: title, modeSelect: 'article', downloadImagesChk: true }), /本地化 1 张图/);
      const text = read(`${privateDir}/${title}${suffix}.md`);
      assert.doesNotMatch(text,/^authors:/m);
      assert.match(text, /Only full-page/);
      assert.ok(text.includes(`![[${privateAsset}]]`));
    }
    assert.deepEqual(readFileSync(desktop.path(privateAsset)), image);
    assert.deepEqual(readdirSync(desktop.path('私人笔记/assets')), [`tc-sha256-${hash}.png`]);
  });
  await run('context-menu-whole-page-and-success-badge',async()=>{
    const {text,tabId}=await addedNote(privateDir,'clip-page');
    assert.match(text,/Only full-page/);
    assert.ok(text.includes(`![[${privateAsset}]]`));
    assert.equal(read(note),initialLinks);
    await until(()=>worker.evaluate(`chrome.action.getBadgeText({tabId:${tabId}}).then(text=>text==='')`),'success badge cleared',5500);
  });
  await run('context-menu-selection-only-and-lost-selection',async()=>{
    const {text}=await addedNote(privateDir,'clip-selection');
    assert.ok(text.includes(body));
    assert.doesNotMatch(text,/Only full-page|tc-sha256/);
    await articleCdp.evaluate('getSelection().removeAllRanges()');
    const before=readdirSync(desktop.path(privateDir));
    assert.match((await menu('clip-selection','!')).error,/选区/);
    assert.deepEqual(readdirSync(desktop.path(privateDir)),before);
    await popup.send('Page.reload');
    await until(()=>ui(`document.querySelector('#menuError')?.textContent.includes('选区')`),'popup explains failed selection');
    await ready();
  });
  await run('public-clip-inserts-link-into-existing-note', async () => {
    await click('[data-scope="public"]');
    await until(() => ui(`document.querySelector('[data-scope="public"]').classList.contains('is-active')`), 'public scope');
    await click('#addToKanbanChk');
    await ui(`(()=>{const input=document.querySelector('#linkNoteInput');input.value=${JSON.stringify(note)};input.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    assert.deepEqual(await ui(`Array.from(document.querySelectorAll('#linkNoteList .folder-item'),e=>e.textContent)`), ['Knowledge/Links']);
    await ui(`document.querySelector('#linkNoteList .folder-item').dispatchEvent(new MouseEvent('mousedown',{bubbles:true,cancelable:true}));null`);
    assert.ok(await ui(`Array.from(document.querySelector('#linkSectionSelect').options,e=>e.value).includes('Incoming')`));
    assert.match(await save({ folderInput: 'Knowledge', titleInput: 'Public clipping', downloadImagesChk: true,
      linkSectionSelect: 'Incoming' }), /已插入链接/);
    assert.ok(read('Knowledge/Public clipping.md').includes(`![[assets/tc-sha256-${hash}.png]]`));
    assert.deepEqual(read('Knowledge/Public clipping.md').match(/^authors:.*$/gm),['authors: ["剪藏成员"]']);
    assert.deepEqual(readFileSync(desktop.path(`assets/tc-sha256-${hash}.png`)), image);
    assert.match(read(note), /\[\[Knowledge\/Public clipping\|Public clipping\]\]/);
    assert.match(read(note), /## Incoming\n[\s\S]*Existing link/);
  });
  await run('disconnected-save-is-retryable-without-partial-note', async () => {
    const prior = read(note);
    await obsidian.evaluate(`(async()=>{await ${plugin}.aiBridge.stop();return true})()`);
    const offline=await save({ folderInput: 'Knowledge', titleInput: 'After reconnect', downloadImagesChk: false, addToKanbanChk: false });
    assert.match(offline,/连接 Obsidian 本地服务失败/);
    assert.doesNotMatch(offline,/failed to fetch/i);
    assert.equal(existsSync(desktop.path('Knowledge/After reconnect.md')), false);
    assert.equal(read(note), prior);
    assert.equal(await ui(`document.querySelector('#clipBtn').disabled`), false);
    const newPort = await obsidian.evaluate(`(async()=>{await ${plugin}.aiBridge.start();return ${plugin}.getAiBridgeRuntimeInfo().port})()`);
    assert.equal(newPort, bridge.port, 'Only the original fixture bridge port is permitted');
    assert.match(await save({ folderInput: 'Knowledge', titleInput: 'After reconnect' }), /^✅/u);
    assert.ok(read('Knowledge/After reconnect.md').includes(body));
  });
  await run('context-menu-public-folder-with-images-disabled',async()=>{
    const {text}=await addedNote('Knowledge','clip-page');
    assert.match(text,/Only full-page/);
    assert.doesNotMatch(text,/tc-sha256/);
  });
  // Fulfil the document inside the isolated browser. Only the local cover server
  // and TestVault bridge accept network traffic; external DNS remains disabled.
  const source = 'https://book.douban.com/subject/123456/';
  const bookPath = '书库/《潮汐》.md';
  const bookHtml = `<!doctype html><meta charset="utf-8"><title>潮汐 (豆瓣)</title>
    <meta property="og:image" content="${pageOrigin}/cover.png"><h1><span property="v:itemreviewed">潮汐</span></h1>
    <div id="info"><span><span class="pl">作者:</span> <a>林一</a> /\n<a>林二</a></span><br>
    <span class="pl">出版社:</span> 海岸出版社<br><span class="pl">ISBN:</span> 0123456789<br></div>
    <div id="interest_sectl"><strong class="rating_num" property="v:average">8.6</strong></div>
    <div id="db-tags-section"><a class="tag">自然</a><a class="tag">随笔</a></div>
    <div id="link-report"><div class="intro">折叠简介</div><div class="all"><div class="intro"><p>关于海的完整简介。</p></div></div></div>`;
  const fixtureTab = await attach(article.webSocketDebuggerUrl, ({method,params})=>{
    if (method==='Runtime.exceptionThrown') browserErrors.push(params.exceptionDetails.text);
    if (method==='Fetch.requestPaused') {
      const html = params.request.url===source ? bookHtml : '<!doctype html><meta charset="utf-8"><title>书评</title><h1>书评</h1><div id="info">作者: 甲</div>';
      void fixtureTab.send('Fetch.fulfillRequest',{requestId:params.requestId,responseCode:200,
        responseHeaders:[{name:'Content-Type',value:'text/html; charset=utf-8'}],body:Buffer.from(html).toString('base64')}).catch(e=>browserErrors.push(e.message));
    }
  });
  await fixtureTab.send('Runtime.enable');
  await fixtureTab.send('Fetch.enable',{patterns:[{urlPattern:'https://book.douban.com/*',resourceType:'Document'}]});
  const visit = async (url,expected) => {
    await fixtureTab.send('Page.navigate',{url});
    await until(()=>fixtureTab.evaluate(`location.href===${JSON.stringify(url)} && document.readyState==='complete'`),'local Douban fixture');
    await popup.send('Page.reload');
    await until(()=>ui(`document.querySelector('#titleInput')?.value===${JSON.stringify(expected)} && document.querySelector('#clipMsg')?.textContent===''`),'updated page metadata');
  };
  await run('douban-review-keeps-ordinary-private-mode',async()=>{
    await visit('https://book.douban.com/review/123456/','书评');
    assert.equal(await ui(`!document.querySelector('#folderInput').readOnly && document.querySelector('[data-scope="private"]').classList.contains('is-active')`),true);
    assert.equal(await ui(`document.querySelector('#folderInput').value`),privateDir);
    assert.match(await save({titleInput:'豆瓣普通剪藏'}),/^✅/u);
    assert.doesNotMatch(read(`${privateDir}/豆瓣普通剪藏.md`),/^type: book$/m);
  });
  await run('douban-book-defaults-to-private-and-isolates-cover',async()=>{
    await visit(source,'潮汐');
    assert.equal(await ui(`!document.querySelector('#bookCardChk') && document.querySelector('[data-scope="private"]').classList.contains('is-active') && document.querySelector('#folderInput').readOnly`),true);
    const folder=()=>ui(`document.querySelector('#folderInput').value`);
    assert.equal(await folder(),'私人笔记/书库');
    if(options.screenshots) {
      // Chromium only paints the active tab. Restore the source tab before extraction.
      await popup.send('Page.bringToFront');
      try {
        const clip=await ui(`document.fonts.ready.then(()=>({x:0,y:0,width:document.body.offsetWidth,height:document.body.offsetHeight,scale:1}))`);
        const {data}=await popup.send('Page.captureScreenshot',{format:'png',clip,captureBeyondViewport:true});
        const dir=join(extension,'..','.e2e-reports','screenshots');
        mkdirSync(dir,{recursive:true});
        writeFileSync(join(dir,'v020-clipper-douban.png'),Buffer.from(data,'base64'));
      } finally {
        await fixtureTab.send('Page.bringToFront');
      }
    }
    await click('[data-scope="public"]');
    assert.equal(await folder(),'书库');
    await click('[data-scope="private"]');
    assert.equal(await folder(),'私人笔记/书库');
    assert.match(await save({}),/已保存：私人笔记\/书库\/《潮汐》\.md.*本地化 1 张图/);
    const text=read(`私人笔记/${bookPath}`);
    for(const field of ['type: book','rating: 8.6','isbn: "0123456789"',`cover: "[[私人笔记/${coverPath}]]"`]) assert.ok(text.includes(field),field);
    assert.deepEqual(readFileSync(desktop.path(`私人笔记/${coverPath}`)),cover);
    assert.equal(existsSync(desktop.path(coverPath)),false);
    assert.equal(existsSync(desktop.path(bookPath)),false);
  });
  await run('context-menu-private-book-and-cover',async()=>{
    await fixtureTab.evaluate(`document.querySelector('h1 span').textContent='远航'`);
    try {
      await menu('clip-page');
      const text=read('私人笔记/书库/《远航》.md');
      assert.ok(text.includes(`cover: "[[私人笔记/${coverPath}]]"`));
      assert.equal(existsSync(desktop.path('书库/《远航》.md')),false);
    } finally { await fixtureTab.evaluate(`document.querySelector('h1 span').textContent='潮汐'`); }
  });
  await run('douban-book-appears-in-open-bookshelf-with-local-cover',async()=>{
    await click('[data-scope="public"]');
    assert.equal(await ui(`document.querySelector('#folderInput').value`),'书库');
    await obsidian.evaluate(`app.commands.executeCommandById('team-core:open-bookshelf')`);
    await until(()=>obsidian.evaluate(`!!document.querySelector('button[aria-label="新建书籍卡"]')`),'open empty bookshelf');
    assert.match(await save({}),/已保存：书库\/《潮汐》\.md.*本地化 1 张图/);
    const text=read(bookPath);
    assert.match(text,/^rating: 8\.6$/m);
    assert.doesNotMatch(text,/私人笔记\//);
    for (const value of ['type: book','title: "潮汐"','author: ["林一","林二"]','category: ["自然","随笔"]','publisher: "海岸出版社"',
      'isbn: "0123456789"','recommended_by: "clipper-fixture"','status: "想读"',`source_url: "${source}"`,`cover: "[[${coverPath}]]"`]) assert.ok(text.includes(value),value);
    assert.equal(text.split('\n---\n')[1].trim(),'关于海的完整简介。');
    assert.deepEqual(readFileSync(desktop.path(coverPath)),cover);
    report.data.book = await until(()=>obsidian.evaluate(`(()=>{const el=document.querySelector('.tc-book[data-path="${bookPath}"]');const img=el?.querySelector('img');return img?.naturalWidth===1&&el.textContent.includes('潮汐')&&{title:el.querySelector('.tc-book-title').textContent,coverWidth:img.naturalWidth}})()`),'new book and decoded cover');
  });
  await run('douban-duplicate-preserves-ebook-binding',async()=>{
    assert.ok(existsSync(desktop.path(bookPath)), 'Original book card must exist before duplicate check');
    await obsidian.evaluate(`app.fileManager.processFrontMatter(app.vault.getFileByPath('${bookPath}'),fm=>{fm.ebook='[[assets/original.epub]]'})`);
    const before=read(bookPath);
    assert.match(before,/original\.epub/);
    assert.match(await save({}),/同名书籍卡已存在/);
    assert.equal(read(bookPath),before);
    assert.equal(existsSync(desktop.path('书库/《潮汐》-2.md')),false);
  });
  await run('context-menu-public-book-uses-last-book-scope',async()=>{
    await fixtureTab.evaluate(`document.querySelector('h1 span').textContent='远航'`);
    await menu('clip-page');
    const text=read('书库/《远航》.md');
    assert.ok(text.includes(`cover: "[[${coverPath}]]"`));
    assert.match(text,/^rating: 8\.6$/m);
    assert.doesNotMatch(text,/私人笔记/);
  });
  await run('douban-cover-network-failure-saves-popup-and-menu-cards',async()=>{
    // External DNS is disabled in this profile, so both worker and in-page fetch fail.
    await fixtureTab.evaluate(`document.querySelector('meta[property="og:image"]').content='https://img1.doubanio.com/blocked-cover.jpg'`);
    const before=readdirSync(desktop.path('assets'));
    const result=await save({titleInput:'无封面弹窗'});
    assert.match(result,/已保存：书库\/《无封面弹窗》\.md，封面下载失败，已跳过/);
    await fixtureTab.evaluate(`document.querySelector('h1 span').textContent='无封面菜单'`);
    await menu('clip-page');
    for(const name of ['无封面弹窗','无封面菜单']) {
      const text=read(`书库/《${name}》.md`);
      for(const field of [`title: "${name}"`,'author: ["林一","林二"]','rating: 8.6','isbn: "0123456789"','关于海的完整简介。']) assert.ok(text.includes(field),field);
      assert.doesNotMatch(text,/^cover:|blocked-cover|book-cover/m);
    }
    assert.deepEqual(readdirSync(desktop.path('assets')),before);
    await popup.send('Page.reload');
    await until(()=>ui(`document.querySelector('#menuError')?.textContent.includes('上次右键剪藏已保存，封面下载失败，已跳过')`),'menu cover skip notice');
  });
  assert.deepEqual(desktop.consoleMessages, []);
  assert.deepEqual(browserErrors, []);
} catch (error) {
  report.error(error);
} finally {
  const browser = sessions[0];
  if (browser) await Promise.race([browser.send('Browser.close').catch(() => {}), delay(1500)]);
  for (const session of sessions) session.close();
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill();
    await Promise.race([exited, delay(2000)]);
  }
  server.close();
  server.closeAllConnections();
  report.data.browserErrors = browserErrors;
  report.data.fixtureRequests = requests;
  await report.finish(desktop);
  if (profile && options.keep) console.log('Chromium profile:', profile);
  else if (profile) rmSync(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
}
