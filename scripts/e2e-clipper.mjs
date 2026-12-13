import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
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
const title = 'Fixture clipping title';
const body = 'Fixture article body, preserved in Markdown.';
const requests = [];
const browserErrors = [];
const server = createServer((req, res) => {
  requests.push({ method: req.method, path: req.url });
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
  const obsidian = await desktop.start({ gitUsername: 'clipper-fixture' });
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
  const articleCdp = await attach(article.webSocketDebuggerUrl);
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
      assert.match(text, /Only full-page/);
      assert.ok(text.includes(`![[${privateAsset}]]`));
    }
    assert.deepEqual(readFileSync(desktop.path(privateAsset)), image);
    assert.deepEqual(readdirSync(desktop.path('私人笔记/assets')), [`tc-sha256-${hash}.png`]);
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
    assert.deepEqual(readFileSync(desktop.path(`assets/tc-sha256-${hash}.png`)), image);
    assert.match(read(note), /\[\[Knowledge\/Public clipping\|Public clipping\]\]/);
    assert.match(read(note), /## Incoming\n[\s\S]*Existing link/);
  });
  await run('disconnected-save-is-retryable-without-partial-note', async () => {
    const prior = read(note);
    await obsidian.evaluate(`(async()=>{await ${plugin}.aiBridge.stop();return true})()`);
    assert.match(await save({ folderInput: 'Knowledge', titleInput: 'After reconnect', downloadImagesChk: false, addToKanbanChk: false }), /^❌/u);
    assert.equal(existsSync(desktop.path('Knowledge/After reconnect.md')), false);
    assert.equal(read(note), prior);
    assert.equal(await ui(`document.querySelector('#clipBtn').disabled`), false);
    const newPort = await obsidian.evaluate(`(async()=>{await ${plugin}.aiBridge.start();return ${plugin}.getAiBridgeRuntimeInfo().port})()`);
    assert.equal(newPort, bridge.port, 'Only the original fixture bridge port is permitted');
    assert.match(await save({ folderInput: 'Knowledge', titleInput: 'After reconnect' }), /^✅/u);
    assert.ok(read('Knowledge/After reconnect.md').includes(body));
  });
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
