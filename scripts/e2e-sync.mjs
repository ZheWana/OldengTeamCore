import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createDesktop, createReport, desktopOptions, listenLocal, until } from './e2e/desktop.mjs';

const { values: options } = parseArgs({ options: { ...desktopOptions, 'author-only': { type: 'boolean' } } });
if (options.help) {
  console.log('npm run e2e:sync -- --allow-desktop [--author-only] [--report NEW_JSON]');
  process.exit(0);
}
const report = createReport('sync', options);
const desktop = createDesktop(options, 'sync');
const root = mkdtempSync(join(options['temp-root'] ?? tmpdir(), 'team-core-sync-remote-'));
const remote = join(root, 'fixture.git');
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, 'empty-gitconfig') };
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 15000 });
const head = cwd => git(cwd, 'rev-parse', 'HEAD').trim();
const ref = cwd => git(cwd, 'for-each-ref', '--format=%(objectname)', 'refs/heads/main').trim();
const tree = cwd => git(cwd, 'ls-tree', '-r', '--name-only', 'HEAD');
const secret = 'fixture-sync-password';
const privateFile = '私人笔记/Secret.md';
const secretBody = '# Private fixture, never publish\n';
const note = 'Public.md';
const issue = 'Blocked.md';
const conflictNote = 'Conflict fixture.md';
const conflictNoteB = 'Conflict second.md';
const read = file => existsSync(desktop.path(file)) ? readFileSync(desktop.path(file), 'utf8') : null;
const embeddedAuthors = (...paths) => Object.fromEntries(paths.map(path => {
  const value = read(path)?.match(/^---\r?\n(?:[^\n]*\n)*?authors: (\[[^\n]+\])\r?\n/);
  return [path,value ? JSON.parse(value[1]) : undefined];
}));
let admin = false;
let minVersion='0.4.0';
let outage = false;
let denyGitWrite = false;
const davRoot = '/fixture-assets/oldeng-team-core-attachments/v1';
const managed = `${davRoot}/sha256/${'a'.repeat(64)}`;
const cacheBody = 'Cache fixture - public bytes';
let corruptCacheRemote = false;
const cacheHash = createHash('sha256').update(cacheBody).digest('hex');
const cachePath = `assets/tc-sha256-${cacheHash}.bin`;
const unrelated = `${davRoot}/sha256/oldeng-team-core-private/v1/index.json`;
const objects = new Map([[managed, 'managed'], [unrelated, 'unrelated']]);
const requests = [];
const routes = new Set(['/fixture.git/info/refs', '/fixture.git/git-upload-pack', '/fixture.git/git-receive-pack']);
const pluginStore = new Map();
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const row = { method: req.method, path: url.pathname, status: null };
  requests.push(row);
  res.on('finish', () => { row.status = res.statusCode; });
  const json = (status, object) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(object));
  if ((routes.has(url.pathname) || url.pathname.startsWith('/team-core-inbox/api/')) && req.headers['x-team-core-version']!=='0.4.0') return json(426,{minVersion:'0.4.0'});
  if (url.pathname === '/team-core-inbox/api/version-policy') return json(200,{minVersion});
  if (url.pathname.startsWith('/fixture-assets/oldeng-team-core-shared-plugins')) {
    if (req.method==='MKCOL' && admin) return res.writeHead(201).end();
    if (req.method==='PUT' && admin) {
      const chunks=[];
      for await(const chunk of req) chunks.push(chunk);
      pluginStore.set(url.pathname,Buffer.concat(chunks));
      return res.writeHead(201).end();
    }
    if (req.method==='GET' && pluginStore.has(url.pathname)) return res.writeHead(200).end(pluginStore.get(url.pathname));
    return json(403,{});
  }
  if (url.pathname === '/team-core-inbox/api/whoami') return json(200, { username: 'fixture-member', isAdmin: admin });
  if (url.pathname === '/team-core-inbox/api/inbox') return json(200, { items: [] });
  if (url.pathname === `${davRoot}/sha256/${cacheHash}` && ['GET', 'HEAD'].includes(req.method)) {
    return res.writeHead(200, { 'Content-Length': cacheBody.length }).end(corruptCacheRemote ? 'x'.repeat(cacheBody.length) : cacheBody);
  }
  if (req.method === 'PROPFIND' && url.pathname === `${davRoot}/sha256/`) {
    return res.writeHead(207, { 'Content-Type': 'application/xml' }).end(`<D:multistatus xmlns:D="DAV:">${[...objects.keys()].map(path => `<D:response><D:href>${path}</D:href><D:propstat><D:prop><D:resourcetype/></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`).join('')}</D:multistatus>`);
  }
  if (req.method === 'DELETE' && url.pathname === managed) {
    objects.delete(url.pathname);
    return res.writeHead(204).end();
  }
  if (!routes.has(url.pathname)) return json(404, {});
  if (outage) return json(503, {});
  if (denyGitWrite && url.pathname.endsWith('/git-receive-pack')) return json(403, {});

  const incoming = [];
  let size = 0;
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 16 * 1024 * 1024) return json(413, {});
      incoming.push(chunk);
    }
  } catch { if (!res.destroyed) json(400, {}); return; }
  row.requestBytes = size;
  const cgi = spawn('git', ['http-backend'], { env: { ...env, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1',
    PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REQUEST_METHOD: req.method,
    CONTENT_TYPE: req.headers['content-type'] ?? '', CONTENT_LENGTH: String(size),
    REMOTE_USER: 'fixture-member' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const chunks = [];
  cgi.stderr.on('data', data => { row.backendError = `${row.backendError ?? ''}${data}`.slice(-500); });
  cgi.stdin.on('error', () => {});
  cgi.stdin.end(Buffer.concat(incoming, size));
  cgi.stdout.on('data', chunk => chunks.push(chunk));
  cgi.once('error', () => { if (!res.destroyed && !res.headersSent) json(500, {}); });
  cgi.once('close', code => {
    if (res.destroyed || res.headersSent) return;
    const output = Buffer.concat(chunks);
    const end = output.indexOf('\r\n\r\n');
    if (code || end < 0) return json(500, {});
    const headers = Object.fromEntries(output.subarray(0, end).toString('ascii').split('\r\n').map(line => {
      const colon = line.indexOf(':');
      return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()];
    }));
    const status = Number(headers.status?.split(' ')[0] ?? 200);
    delete headers.status;
    const body = output.subarray(end + 4);
    row.responseBytes = body.length;
    if (url.pathname.endsWith('/git-upload-pack')) {
      row.packetTypes = [];
      for (let pos = 0; pos + 4 <= body.length;) {
        const prefix = body.toString('ascii', pos, pos + 4);
        if (!/^[0-9a-f]{4}$/i.test(prefix)) break;
        const length = parseInt(prefix, 16);
        row.packetTypes.push(length <= 4 ? prefix : ['ACK ', 'NAK\n'].find(type => body.toString('ascii', pos + 4, pos + 8) === type) ?? `band:${body[pos + 4]}`);
        pos += Math.max(4, length);
      }
    }
    res.writeHead(status, { ...headers, 'content-length': body.length }).end(body);
  });
});

try {
  git(root, 'init', '--bare', '--initial-branch=main', remote);
  git(remote, 'config', 'http.receivepack', 'true');
  desktop.put('Start.md', '# Sync fixture\n');
  desktop.put(note, '# Initial public\n');
  desktop.put(conflictNote, '# Shared fixture\n\nbase line\n');
  desktop.put(conflictNoteB, '# Second shared fixture\n\nbase line\n');
  desktop.put(privateFile, secretBody);
  const endpoint = await listenLocal(server);
  const { evaluate, send } = await desktop.start({ gitUrl: `${endpoint}/fixture.git`, gitUsername: 'fixture-member', gitPassword: secret,
    aiBridgeEnabled: false, debounceMs: 3456, attachmentStorageProvider: 'webdav', attachmentWebdavUrl: `${endpoint}/fixture-assets/` });
  const p = `app.plugins.plugins['team-core']`;
  const sync = `${p}.coordinator`;
  const snapshot = () => evaluate(`${sync}.snapshot()`);
  const observeProgress = async operation => {
    await evaluate(`(()=>{
      const bar=document.querySelector('.team-core-status-progress'),status=bar.closest('.team-core-status');
      const samples=[];
      const observer=new MutationObserver(records=>{
        for(const record of records) if(record.oldValue?.startsWith('同步进度 ')) samples.push(record.oldValue);
        if(!bar.hidden && (!status.textContent.includes('同步中 '+bar.value+'%') || bar.max!==100 || !bar.getAttribute('aria-label')?.endsWith(status.title))) samples.push('mismatch');
      });
      observer.observe(bar,{attributes:true,attributeOldValue:true,attributeFilter:['aria-label']});
      window.finishProgress=()=>{observer.disconnect();return samples};
    })()`);
    await operation();
    const samples=await evaluate('window.finishProgress()');
    assert.ok(!samples.includes('mismatch'),JSON.stringify(samples));
    const values=samples.map(s=>Number(s.match(/(\d+)%/)[1]));
    assert.equal(values[0],0);
    assert.equal(values.at(-1),100);
    assert.deepEqual(values,[...values].sort((a,b)=>a-b));
    assert.ok(new Set(values).size>=4,JSON.stringify(samples));
    return samples;
  };
  const call = method => evaluate(`(async()=>{await ${sync}.${method}();return true})()`);
  const manual = async (catalog = false) => {
    await evaluate(`(()=>{globalThis.__e2eManual={done:false,error:null};${sync}.runManual().then(()=>{globalThis.__e2eManual.done=true},e=>{globalThis.__e2eManual={done:true,error:String(e)}});})()`);
    const finished = await until(() => evaluate(`(()=>{
      const result=globalThis.__e2eManual;
      if(result.done)return result;
      const modal=Array.from((globalThis.activeDocument??document).querySelectorAll('.modal')).find(m=>m.querySelector('.modal-title')?.textContent==='确认同步公共插件配置');
      if(modal && (/^修改 \\.gitignore$/m.test(modal.innerText) || (${catalog} && modal.innerText.includes('.team/shared-plugins.json'))) && /以下 1 项/.test(modal.innerText)) {
        Array.from(modal.querySelectorAll('button')).find(b=>b.textContent==='确认同步公共配置')?.click();
      }
      return false;
    })()`), 'manual sync or expected fixture .gitignore confirmation', 15000);
    assert.equal(finished.error, null);
  };
  const write = (path, content) => evaluate(`(async()=>{
    const path=${JSON.stringify(path)}, text=${JSON.stringify(content)}, file=app.vault.getFileByPath(path);
    if(file)await app.vault.modify(file,text);else await app.vault.create(path,text);
    return true;
  })()`);
  const openNote = async path => {
    await evaluate(`(async()=>{const file=app.vault.getFileByPath(${JSON.stringify(path)});const leaf=app.workspace.getLeaf(false);await leaf.openFile(file);app.workspace.setActiveLeaf(leaf,{focus:true});return true})()`);
    await until(() => evaluate(`app.workspace.getActiveFile()?.path===${JSON.stringify(path)}`), `open ${path}`);
  };
  const clickModalButton = async (text, label = text) => {
    const doc = '(globalThis.activeDocument??document)';
    await until(() => evaluate(`Boolean([...${doc}.querySelectorAll('.modal button, .modal-container button')].find(button=>button.textContent.trim()===${JSON.stringify(text)}))`), `${label} button`);
    await evaluate(`(()=>{const button=[...${doc}.querySelectorAll('.modal button, .modal-container button')].find(button=>button.textContent.trim()===${JSON.stringify(text)});button?.click();return Boolean(button)})()`);
  };
  const escape = async () => {
    const key = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 };
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
  };
  const activeTitle = "document.querySelector('.workspace-leaf.mod-active .inline-title.team-core-inline-title-decorated')";
  const badgeText = `(${activeTitle}?.getAttribute('data-team-core-authors') ?? '')`;
  const clickTitle = async (badge) => {
    const point = await evaluate(`(()=>{
      const title=${activeTitle};
      const range=document.createRange();range.selectNodeContents(title);
      const rect=[...range.getClientRects()].at(-1);
      const x=${badge} ? rect.right+12 : rect.left+rect.width/2;
      const y=rect.top+rect.height*.65;
      return {x,y,hit:document.elementFromPoint(x,y)===title};
    })()`);
    assert.ok(point.hit, 'pointer must hit the rendered inline title: ' + JSON.stringify(point));
    const { x, y } = point;
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await until(() => evaluate(`${activeTitle}.classList.contains('team-core-inline-author-hover')===${badge}`), 'correct title hit test');
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, x, y });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, x, y });
  };
  const openQuickAuthor = async (expected) => {
    await until(() => evaluate(`!document.querySelector('.modal-container')`), 'previous author dialog fully closed');
    await until(async () => expected.test(await evaluate(`getComputedStyle(${activeTitle},'::after').content`)), 'rendered author pseudo-element');
    await clickTitle(true);
    await until(() => evaluate(`Boolean((globalThis.activeDocument??document).querySelector('.team-core-quick-author-modal'))`), 'quick author modal');
  };
  async function run(id, action, paths = [note, issue]) {
    if (options['author-only'] && !/^(initialize-real-git|unclaimed-author|commit-history|file-author-manager|assigned-author|chinese-author)/.test(id)) return;
    const offset = requests.length;
    await report.test(id, () => action(() => requests.slice(offset)), async () => ({
      requests: requests.slice(offset), remoteHead: ref(remote), localHead: existsSync(desktop.path('.git/HEAD')) ? ref(desktop.vault) : null,
      snapshot: await snapshot(),
      log: await evaluate(`${p}.logger.entries().slice(-18)`),
      modals: await evaluate(`Array.from((globalThis.activeDocument??document).querySelectorAll('.modal'),m=>m.innerText)`),
      objects: [...objects.keys()], files: Object.fromEntries(paths.map(path => [path, read(path)?.replaceAll(secret, '[fixture password]') ?? null])),
    }));
  }

  await run('legacy-debounce-setting-migrates-on-real-startup', async () => {
    assert.equal(await evaluate(`${p}.teamCoreSettings.autoSyncIdleMs`), 3456);
    await evaluate(`${p}.teamCoreSettings.autoSyncIdleMs=4321;null`);
    await evaluate(`(async()=>{await ${p}.saveSettings();return true})()`);
    const saved = JSON.parse(read('.obsidian/plugins/team-core/data.json'));
    assert.equal(saved.autoSyncIdleMs, 4321);
    await evaluate(`(async()=>{await app.plugins.disablePlugin('team-core');await app.plugins.enablePlugin('team-core');return true})()`);
    assert.equal(await evaluate(`${p}.teamCoreSettings.autoSyncIdleMs`), 4321);
  });

  await run('non-admin-initialize-is-read-only', async rows => {
    await assert.rejects(call('initializeEmptyRemote'), /仅管理员/);
    assert.equal(ref(remote), '');
    assert.equal(existsSync(desktop.path('.git/HEAD')), false);
    assert.ok(rows().some(row => row.path.endsWith('/whoami')));
    assert.ok(rows().every(row => !routes.has(row.path)));
  });
  await run('initialize-real-git-and-exclude-private-files', async () => {
    admin = true;
    const stages=await observeProgress(()=>call('initializeEmptyRemote'));
    assert.ok(stages.some(s=>s.includes('推送到远端')));
    assert.equal(head(desktop.vault), head(remote));
    assert.equal(git(remote, 'show', `HEAD:${note}`), '# Initial public\n');
    assert.doesNotMatch(tree(remote), /Secret\.md|data\.json/);
    assert.equal(read(privateFile), secretBody);
  });
  assert.ok(ref(remote), 'Remote initialization is a prerequisite for sync tests');

  await run('unclaimed-author-badge-and-claim-modal', async () => {
    const registry = () => embeddedAuthors(note);
    await openNote(note);
    await until(() => evaluate(`Boolean(${activeTitle})`), 'unclaimed inline author decoration');
    const state = await evaluate(`(()=>{const title=${activeTitle};return {className:title.className,text:title.textContent,badge:${badgeText},aria:title.getAttribute('aria-description')}})()`);
    assert.equal(state.text, 'Public');
    assert.match(state.className, /team-core-inline-title-unclaimed/);
    assert.equal(state.badge, ' - 待认领');
    assert.equal(state.aria, '待认领（点击修改作者）');

    await openQuickAuthor(/待认领/);
    const modalState = await evaluate(`(()=>{const doc=globalThis.activeDocument??document;return {value:doc.querySelector('.team-core-quick-author-input')?.value??'',unclaimedChip:[...doc.querySelectorAll('.team-core-quick-author-chip')].some(el=>el.textContent?.includes('待认领'))}})()`);
    assert.equal(modalState.value, '', '待认领 is a display-only fallback, not a manual assignment');
    assert.equal(modalState.unclaimedChip, false, '待认领 must not be offered as a selectable author');
    await evaluate(`(()=>{const doc=globalThis.activeDocument??document;const input=doc.querySelector('.team-core-quick-author-input');input.value='Claimed Author';input.dispatchEvent(new Event('input',{bubbles:true}));[...doc.querySelectorAll('.team-core-quick-author-actions button')].find(button=>button.textContent.trim()==='保存作者')?.click();return true})()`);
    await until(() => registry()[note]?.[0] === 'Claimed Author', 'claim unclaimed note');
    await until(() => evaluate(`${badgeText}===' - Claimed Author'`), 'claimed author badge');
    await openQuickAuthor(/Claimed Author/);
    await evaluate(`(()=>{const doc=globalThis.activeDocument??document;[...doc.querySelectorAll('.team-core-quick-author-actions button')].find(button=>button.textContent.trim()==='清除作者')?.click();return true})()`);
    await until(() => registry()[note] === undefined, 'restore unclaimed default');
    await until(() => evaluate(`${badgeText}===' - 待认领' && !document.querySelector('.team-core-quick-author-modal')`), 'restored unclaimed badge');
    await clickTitle(false);
    assert.equal(await evaluate('document.activeElement.textContent'), 'Public');
    const key = async (key, virtual) => {
      const event = { key, code: key, windowsVirtualKeyCode: virtual, nativeVirtualKeyCode: virtual };
      await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...event });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
    };
    await key('End', 35);
    await send('Input.insertText', { text: ' renamed' });
    await key('Enter', 13);
    await until(() => read('Public renamed.md') === '# Initial public\n' && read(note) === null, 'exact native title rename without author');
    await evaluate("app.fileManager.renameFile(app.vault.getFileByPath('Public renamed.md'),'Public.md')");
  }, [note, '.team/file-authors.json']);

  await run('non-admin-clear-keeps-remote-and-local', async rows => {
    admin = false;
    const before = head(remote);
    await assert.rejects(call('clearRemoteData'), /仅管理员/);
    assert.equal(head(remote), before);
    assert.equal(head(desktop.vault), before);
    assert.equal(read(privateFile), secretBody);
    assert.ok(rows().some(row => row.path.endsWith('/whoami')));
    assert.ok(rows().every(row => !routes.has(row.path)));
  });
  await run('native-git-pre-commit-hook-denies-write', async () => {
    assert.ok(existsSync(desktop.path('.git/hooks/pre-commit')));
    const before = head(desktop.vault);
    assert.throws(() => git(desktop.vault, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'Guard test'), /Oldeng Team Core/);
    assert.equal(head(desktop.vault), before);
    assert.equal(head(remote), before);
  });
  await run('sync-gate-blocks-secret-and-private-link-before-commit', async rows => {
    const before = head(remote);
    await write(issue, `# Blocked\n\n${secret}\n`);
    await manual();
    assert.match((await snapshot()).lastError ?? '', /凭据或配置字符串泄露/);
    assert.equal(head(desktop.vault), before);
    await write(issue, '# Blocked\n\n[[私人笔记/Secret]]\n');
    await manual();
    assert.match((await snapshot()).lastError ?? '', /公共笔记引用了/);
    assert.equal(head(desktop.vault), before);
    assert.equal(head(remote), before);
    assert.ok(!rows().some(row => row.method === 'POST' && row.path.endsWith('/git-receive-pack')));
  });
  await run('recover-after-correction-and-http-503', async rows => {
    const before = head(remote);
    outage = true;
    try {
      await write(issue, '# Corrected\n\n```md\n[[私人笔记/Example]]\n```\n');
      await manual();
      assert.ok((await snapshot()).lastError);
      assert.equal(head(remote), before);
      assert.ok(rows().some(row => row.status === 503));
    } finally { outage = false; }
    await manual();
    assert.equal((await snapshot()).lastError ?? '', '');
    assert.notEqual(head(remote), before);
    assert.equal(git(remote, 'show', `HEAD:${issue}`), read(issue));
    assert.equal(read(privateFile), secretBody);
    assert.doesNotMatch(tree(remote), /Secret\.md/);
  });
  await run('undo-public-edit-and-create-delete-without-sync',async rows=>{
    const before=head(remote), original=read(issue);
    const stateIs=state=>until(async()=> (await snapshot()).state===state,state);
    await write(issue,original+'temporary');
    await stateIs('local-changes');
    await write(issue,original);
    await stateIs('synced');
    assert.deepEqual((await snapshot()).pendingFiles,[]);
    await write('Temporary.md','temporary');
    await stateIs('local-changes');
    await evaluate(`app.vault.delete(app.vault.getFileByPath('Temporary.md'))`);
    await stateIs('synced');
    assert.deepEqual((await snapshot()).localChangeAreas,[]);
    assert.equal(await evaluate(`(${p}.teamCoreSettings.pendingDeletionPaths??[]).includes('Temporary.md')`),false);
    assert.equal(head(remote),before);
    assert.ok(!rows().some(row=>row.path.endsWith('/git-receive-pack')));
  });
  await run('zero-byte-index-recovers-on-public-edit-and-sync', async () => {
    const added = 'Index recovery.md';
    const updated = `${read(issue)}\nRecovered edit\n`;
    const before = head(desktop.vault);
    await write(added, 'Pending before truncation\n');
    await evaluate(`(async()=>{await ${sync}.publicStagePersistence;return true})()`);
    assert.equal(git(desktop.vault, 'show', `:${added}`), read(added));
    writeFileSync(desktop.path('.git/index'), new Uint8Array());
    await write(issue, updated);
    await evaluate(`(async()=>{await ${sync}.publicStagePersistence;return true})()`);
    assert.equal(readFileSync(desktop.path('.git/index')).toString('ascii', 0, 4), 'DIRC');
    assert.equal(head(desktop.vault), before);
    assert.equal(git(desktop.vault, 'show', `:${added}`), '---\nauthors: ["fixture-member"]\n---\nPending before truncation\n');
    assert.equal(git(desktop.vault, 'show', `:${issue}`), updated);
    assert.equal(await evaluate(`${p}.logger.entries().filter(e=>e.level==='warn' && e.message.includes('索引损坏') && e.details?.previousBytes===0).length`), 1);
    assert.equal(await evaluate(`${p}.logger.entries().some(e=>e.message==='Immediate public staging failed')`), false);
    assert.equal(read(privateFile), secretBody);
    await manual();
    assert.equal((await snapshot()).lastError ?? '', '');
    assert.equal(git(remote, 'show', `HEAD:${added}`), '---\nauthors: ["fixture-member"]\n---\nPending before truncation\n');
    assert.equal(git(remote, 'show', `HEAD:${issue}`), updated);
  }, [issue, 'Index recovery.md']);
  await run('weighted-desktop-sync-status-and-details',async rows=>{
    const samples=await observeProgress(manual);
    assert.ok(samples.some(s=>s.includes('拉取远端更改')));
    assert.ok(!samples.some(s=>s.includes('合并远端更改')));
    assert.deepEqual(rows().filter(row=>routes.has(row.path)).map(row=>row.path),['/fixture.git/info/refs']);
    assert.ok(samples.some(s=>s.includes('更新本地同步状态 1/1：作者信息')));
    const writer=join(root,'progress-writer');
    git(root,'clone',remote,writer);
    writeFileSync(join(writer,'Progress.md'),'remote progress');
    git(writer,'add','Progress.md');
    git(writer,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-m','Progress');
    git(writer,'push','origin','main');
    await evaluate(`app.vault.adapter.mkdir('EmptyFolder')`);
    const incoming=await observeProgress(manual);
    assert.ok(incoming.some(s=>s.includes('合并远端更改')));
    assert.equal(read('Progress.md'),'remote progress');
    assert.equal(existsSync(desktop.path('EmptyFolder')),false);
  });
  await run('undo-private-edit-and-create-delete-without-sync',async rows=>{
    const previous=await evaluate(`(async()=>{
      const s=${p}.teamCoreSettings;
      const initial={privateSyncState:s.privateSyncState,privateSyncEnabled:s.privateSyncEnabled,privateSyncWithTeam:s.privateSyncWithTeam};
      const bytes=await app.vault.adapter.readBinary(${JSON.stringify(privateFile)});
      const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),v=>v.toString(16).padStart(2,'0')).join('');
      s.privateSyncState={version:1,baselineEstablished:true,entries:{'Secret.md':{sha256:hash,size:bytes.byteLength,updatedAt:1}},pendingPaths:[]};
      s.privateSyncEnabled=true;
      s.privateSyncWithTeam=false;
      const coordinator=${sync};
      coordinator.privateFullScanPending=false;
      coordinator.privateSyncDirty=false;
      return initial;
    })()`);
    try {
      const stateIs=state=>until(async()=> (await snapshot()).state===state,state);
      await write(privateFile,secretBody+'temporary');
      await stateIs('local-changes');
      await write(privateFile,secretBody);
      await stateIs('synced');
      await write('私人笔记/Temporary.md','temporary');
      await stateIs('local-changes');
      await evaluate(`app.vault.delete(app.vault.getFileByPath('私人笔记/Temporary.md'))`);
      await stateIs('synced');
      assert.deepEqual(await evaluate(`${p}.teamCoreSettings.privateSyncState.pendingPaths`),[]);
      assert.deepEqual((await snapshot()).localChangeAreas,[]);
      assert.equal(read(privateFile),secretBody);
      assert.ok(!rows().some(row=>row.method==='PUT'||row.path.endsWith('/git-receive-pack')));
    } finally {
      await evaluate(`(async()=>{const s=${p}.teamCoreSettings;Object.assign(s,${JSON.stringify(previous)});${sync}.privateFullScanPending=s.privateSyncState.baselineEstablished!==true;${sync}.privateSyncDirty=${sync}.privateFullScanPending;await ${p}.saveSettings()})()`);
    }
  });
  await run('automatic-sync-pulls-remote-commit-while-idle', async () => {
    const writer = join(root, 'writer');
    git(root, 'clone', remote, writer);
    const incoming = '# Actual remote write while idle\n';
    const incomingPath = 'Incoming.md';
    writeFileSync(join(writer, incomingPath), incoming);
    git(writer, 'add', incomingPath);
    git(writer, '-c', 'user.name=Fixture Remote', '-c', 'user.email=remote@example.invalid', 'commit', '-m', 'Remote idle refresh');
    git(writer, 'push', 'origin', 'main');
    const wanted = head(remote);
    assert.notEqual(head(desktop.vault), wanted);
    await evaluate(`${p}.teamCoreSettings.autoSyncIdleMs=1000;${p}.teamCoreSettings.autoSync=true;${sync}.start();null`);
    try {
      await until(async () => ref(desktop.vault) === wanted && (await snapshot()).state === 'synced', 'idle fetch of remote commit', 18000);
      assert.equal(read(privateFile), secretBody);
      assert.equal(read(incomingPath), incoming);
    } finally { await evaluate(`${p}.teamCoreSettings.autoSync=false;${sync}.start();null`); }
  });
  await run('conflict-editor-cancel-preserves-conflict-and-merged-result-syncs', async () => {
    const writer = join(root, 'conflict-writer');
    git(root, 'clone', remote, writer);
    await write(conflictNote, '# Shared fixture\n\nlocal edit\n');
    await write(conflictNoteB, '# Second shared fixture\n\nlocal edit\n');
    writeFileSync(join(writer, conflictNote), '# Shared fixture\n\nremote edit\n');
    writeFileSync(join(writer, conflictNoteB), '# Second shared fixture\n\nremote edit\n');
    git(writer, 'add', conflictNote);
    git(writer, 'add', conflictNoteB);
    git(writer, '-c', 'user.name=Fixture Remote', '-c', 'user.email=remote@example.invalid', 'commit', '-m', 'Remote conflicting edit');
    git(writer, 'push', 'origin', 'main');
    const remoteConflictHead = head(remote);

    await manual();
    const conflictState = await snapshot();
    assert.equal(conflictState.state, 'conflict');
    assert.match(conflictState.lastError ?? '', /Conflict fixture\.md/);
    assert.match(conflictState.lastError ?? '', /Conflict second\.md/);
    assert.equal(head(remote), remoteConflictHead, 'conflict detection must not push the local edit');

    const openConflictFromTools = async () => {
      await evaluate(`app.commands.executeCommandById('team-core:open-tools-menu');true`);
      const input = '.modal-container .prompt-input';
      await until(() => evaluate(`Boolean(document.querySelector(${JSON.stringify(input)}))`), 'tools menu for conflict editor');
      await evaluate(`(()=>{const input=document.querySelector(${JSON.stringify(input)});input.value='conflict';input.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);
      await until(() => evaluate(`Boolean([...document.querySelectorAll('.modal-container .suggestion-item')].find(el=>el.textContent.includes('解决同步冲突')))`), 'conflict editor tool search result');
      await evaluate(`(()=>{[...document.querySelectorAll('.modal-container .suggestion-item')].find(el=>el.textContent.includes('解决同步冲突'))?.click();return true})()`);
      await until(() => evaluate(`Boolean(document.querySelector('.team-core-conflict-modal'))`), 'conflict editor modal');
    };

    await openConflictFromTools();
    const versions = await evaluate(`(()=>({
      path:document.querySelector('.team-core-conflict-file-header strong')?.textContent,
      local:document.querySelector('.team-core-conflict-local textarea')?.value,
      remote:document.querySelector('.team-core-conflict-remote textarea')?.value,
      initialResult:document.querySelector('.team-core-conflict-result textarea')?.value,
      saveDisabled:[...document.querySelectorAll('.team-core-conflict-modal button')].find(button=>button.textContent.includes('保存并同步'))?.disabled
    }))()`);
    assert.equal(versions.path, conflictNote);
    assert.equal(versions.local, '# Shared fixture\n\nlocal edit\n');
    assert.equal(versions.remote, '# Shared fixture\n\nremote edit\n');
    assert.equal(versions.saveDisabled, true, 'unresolved conflict cannot be saved');
    await evaluate(`(()=>[...document.querySelectorAll('.team-core-conflict-modal button')].find(button=>button.textContent.trim()==='取消')?.click())()`);
    await until(() => evaluate(`!document.querySelector('.team-core-conflict-modal')`), 'cancel conflict editor');
    assert.equal((await snapshot()).state, 'conflict', 'cancel leaves Git conflict state intact');
    assert.equal(head(remote), remoteConflictHead);

    await openConflictFromTools();
    const merged = '# Shared fixture\n\ncombined local and remote edit\n';
    await evaluate(`(()=>{
      const result=document.querySelector('.team-core-conflict-result textarea');
      result.value=${JSON.stringify(merged)};
      result.dispatchEvent(new Event('input',{bubbles:true}));
      [...document.querySelectorAll('.team-core-conflict-modal button')].find(button=>button.textContent.includes('标记已解决'))?.click();
      return true;
    })()`);
    await evaluate(`(()=>[...document.querySelectorAll('.team-core-conflict-modal button')].find(button=>button.getAttribute('aria-label')==='下一个冲突文件')?.click())()`);
    await until(() => evaluate(`document.querySelector('.team-core-conflict-file-header strong')?.textContent===${JSON.stringify(conflictNoteB)}`), 'second conflict file');
    const secondVersions = await evaluate(`(()=>({local:document.querySelector('.team-core-conflict-local textarea')?.value,remote:document.querySelector('.team-core-conflict-remote textarea')?.value}))()`);
    assert.equal(secondVersions.local, '# Second shared fixture\n\nlocal edit\n');
    assert.equal(secondVersions.remote, '# Second shared fixture\n\nremote edit\n');
    const mergedB = '# Second shared fixture\n\ncombined local and remote edit\n';
    await evaluate(`(()=>{
      const result=document.querySelector('.team-core-conflict-result textarea');
      result.value=${JSON.stringify(mergedB)};
      result.dispatchEvent(new Event('input',{bubbles:true}));
      [...document.querySelectorAll('.team-core-conflict-modal button')].find(button=>button.textContent.includes('标记已解决'))?.click();
      return true;
    })()`);
    await evaluate(`(()=>[...document.querySelectorAll('.team-core-conflict-modal button')].find(button=>button.getAttribute('aria-label')==='上一个冲突文件')?.click())()`);
    await until(() => evaluate(`document.querySelector('.team-core-conflict-file-header strong')?.textContent===${JSON.stringify(conflictNote)}`), 'first conflict file after second resolution');
    const canSave = await evaluate(`![...document.querySelectorAll('.team-core-conflict-modal button')].find(button=>button.textContent.includes('保存并同步'))?.disabled`);
    assert.equal(canSave, true, 'resolving every conflict file enables save');
    await evaluate(`(()=>[...document.querySelectorAll('.team-core-conflict-modal button')].find(button=>button.textContent.includes('保存并同步'))?.click())()`);
    await until(async () => !await evaluate(`Boolean(document.querySelector('.team-core-conflict-modal'))`)
      && head(remote) !== remoteConflictHead
      && git(remote, 'show', `HEAD:${conflictNote}`) === merged
      && git(remote, 'show', `HEAD:${conflictNoteB}`) === mergedB
      && (await snapshot()).state === 'synced', 'merged conflict commit pushed');
    assert.equal(read(conflictNote), merged);
    assert.equal(read(conflictNoteB), mergedB);
    assert.equal(git(remote, 'show', `HEAD:${conflictNote}`), merged);
    assert.equal(git(remote, 'show', `HEAD:${conflictNoteB}`), mergedB);
    assert.equal(head(desktop.vault), head(remote));
    assert.equal(JSON.parse(read('.obsidian/plugins/team-core/data.json')).publicSyncTransaction, undefined);
  }, [conflictNote, conflictNoteB]);
  await run('local-changes-diff-and-discard-confirmation', async () => {
    const original = read(note);
    const changed = '# Local UI edit\n\nThis change is intentionally discarded.\n';
    await write(note, changed);
    await evaluate(`app.commands.executeCommandById('team-core:open-local-changes');true`);
    await until(() => evaluate(`Boolean(document.querySelector('.team-core-lc-shell'))`), 'local changes view');
    const row = () => evaluate(`([...document.querySelectorAll('.team-core-lc-row')].find(row=>row.querySelector('.team-core-lc-name')?.textContent.trim()==='Public'))?.textContent ?? null`);
    await until(async () => (await row())?.includes('Public'), 'modified Public.md in local changes');
    const localSnapshot = await evaluate(`${sync}.getLocalChangeSnapshot()`);
    assert.ok(localSnapshot.publicChanges.some(change => change.path === note && change.status === 'modified'));

    await evaluate(`(()=>{const row=[...document.querySelectorAll('.team-core-lc-row')].find(row=>row.querySelector('.team-core-lc-name')?.textContent.trim()==='Public');row?.querySelector('.team-core-lc-diff-btn')?.click();return Boolean(row)})()`);
    await until(() => evaluate(`Boolean(document.querySelector('.team-core-lc-preview-modal'))`), 'local change Diff modal');
    const diff = await evaluate(`document.querySelector('.team-core-lc-preview-modal')?.textContent ?? ''`);
    assert.match(diff, /Local UI edit/);
    assert.match(diff, /This change is intentionally discarded/);
    await clickModalButton('查看全文');
    assert.match(await evaluate(`document.querySelector('.team-core-lc-preview-modal')?.textContent ?? ''`), /Local UI edit/);
    await escape();
    await until(() => evaluate(`!document.querySelector('.team-core-lc-preview-modal')`), 'close local change Diff modal');

    await evaluate(`(()=>{const row=[...document.querySelectorAll('.team-core-lc-row')].find(row=>row.querySelector('.team-core-lc-name')?.textContent.trim()==='Public');row?.querySelector('.team-core-lc-undo')?.click();return true})()`);
    await until(() => evaluate(`Boolean(document.querySelector('.team-core-confirm-modal'))`), 'discard confirmation modal');
    assert.match(await evaluate(`document.querySelector('.team-core-confirm-modal')?.textContent ?? ''`), /放弃.*Public\.md/);
    await clickModalButton('取消');
    await until(() => evaluate(`!document.querySelector('.team-core-confirm-modal')`), 'cancel discard confirmation');
    assert.equal(read(note), changed, 'cancel leaves local content unchanged');

    await evaluate(`(()=>{const row=[...document.querySelectorAll('.team-core-lc-row')].find(row=>row.querySelector('.team-core-lc-name')?.textContent.trim()==='Public');row?.querySelector('.team-core-lc-undo')?.click();return true})()`);
    await until(() => evaluate(`Boolean(document.querySelector('.team-core-confirm-modal'))`), 'second discard confirmation modal');
    await clickModalButton('撤销修改');
    await until(async () => read(note) === original && !(await row()), 'discard restores Git baseline');
    assert.equal((await snapshot()).state, 'synced');
  }, [note]);

  await run('local-changes-live-edit-undo-sync-and-private-toggle', async () => {
    const counts = `Array.from(app.workspace.getLeavesOfType('team-core-local-changes')[0].view.containerEl.querySelectorAll('.team-core-lc-seg-count'),el=>Number(el.textContent))`;
    const settled = (pub, priv) => until(() => evaluate(`(()=>{
      const counts=${counts};
      return counts.length===2 && counts[0]===${pub} && counts[1]===${priv} &&
        document.querySelector('.team-core-status-text')?.textContent.includes('${pub || priv ? '有本地修改' : '已同步'}');
    })()`),`live counts ${pub}/${priv} and status bar`);
    await evaluate(`(async()=>{if(!app.workspace.getLeavesOfType('team-core-local-changes').length)await ${p}.openLocalChanges();return true})()`);
    await settled(0,0);
    const original=read(note);
    await write(note,original+'temporary');
    await settled(1,0);
    await write(note,original);
    await settled(0,0);
    await write('Live.md','# live refresh\n');
    await settled(1,0);
    await manual();
    await settled(0,0);
    assert.equal(git(remote,'show','HEAD:Live.md'),'---\nauthors: ["fixture-member"]\n---\n# live refresh\n');
    const toggle=`[...(globalThis.activeDocument??document).querySelectorAll('.setting-item')].find(el=>el.querySelector('.setting-item-name')?.textContent.trim()==='启用私人笔记多端同步')?.querySelector('.checkbox-container')`;
    try {
      await evaluate(`(async()=>{await app.setting.open();await app.setting.openTabById('team-core');return true})()`);
      for (const enabled of [true,false]) {
        await until(()=>evaluate(`Boolean(${toggle})`),'private sync toggle');
        await evaluate(`${toggle}.click()`);
        await settled(0,enabled ? 1 : 0);
        assert.equal(await evaluate(`${p}.teamCoreSettings.privateSyncEnabled`),enabled);
      }
      assert.equal(read(privateFile),secretBody);
      assert.deepEqual((await snapshot()).localChangeAreas,[]);
    } finally { await evaluate('app.setting.close();true'); }
  });
  await run('horizontal-mindmap-ribbon-and-tab', async () => {
    const ribbon=`document.querySelector('.workspace-ribbon [aria-label*="打开知识库导图"]')`;
    const shape=await evaluate(`(()=>{const el=${ribbon},root=el?.querySelector('rect')?.getBoundingClientRect();
      return {svg:el?.querySelector('svg')?.outerHTML.slice(0,650),
        leaves:[...el?.querySelectorAll('circle')??[]].filter(c=>c.getBoundingClientRect().left>root.right).length};})()`);
    assert.equal(shape.leaves,3,JSON.stringify(shape));
    await evaluate(`${ribbon}.click()`);
    await until(()=>evaluate(`app.workspace.activeLeaf?.view.getViewType()==='team-core-mindmap'`),'mindmap opens');
    assert.equal(await evaluate(`app.workspace.activeLeaf.view.getIcon()`),'team-core-mindmap-horizontal');
    assert.equal(await evaluate(`app.commands.commands['team-core:open-mindmap'].icon`),'team-core-mindmap-horizontal');
    await evaluate('app.workspace.activeLeaf.detach();true');
  });

  const historyNote = 'History fixture.md';
  await run('commit-history-filters-file-and-expands-details', async () => {
    await write(historyNote, '# History fixture\n\nA committed history row.\n');
    await manual();
    await until(() => evaluate(`${sync}.snapshot().state==='synced'`), 'history fixture sync');
    assert.equal(read(historyNote),'---\nauthors: ["fixture-member"]\n---\n# History fixture\n\nA committed history row.\n');
    assert.equal(git(remote,'show',`HEAD:${historyNote}`),read(historyNote));
    await evaluate(`app.commands.executeCommandById('team-core:open-commit-history');true`);
    await until(() => evaluate(`Boolean(document.querySelector('.team-core-ch-results'))`), 'commit history view');
    await until(() => evaluate(`document.querySelectorAll('.team-core-ch-item').length>0`), 'commit history rows');
    assert.ok((await evaluate(`[...document.querySelectorAll('.team-core-ch-msg')].map(el=>el.textContent)`)).length > 0);

    await evaluate(`(()=>{const input=document.querySelector('.team-core-ch-search-input');input.value=${JSON.stringify(historyNote)};input.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('.team-core-ch-search-btn')?.click();return true})()`);
    await until(() => evaluate(`document.querySelector('.team-core-ch-filter-status')?.textContent?.includes(${JSON.stringify(historyNote)})`), 'commit history file filter');
    assert.ok(await evaluate(`document.querySelectorAll('.team-core-ch-item').length>0`));
    await evaluate(`document.querySelector('.team-core-ch-row')?.click()`);
    await until(() => evaluate(`Boolean(document.querySelector('.team-core-ch-details'))`), 'commit details');
    await until(() => evaluate(`Boolean(document.querySelector('.team-core-ch-details')?.textContent?.includes('History fixture'))`), 'loaded commit details');
    const details = await evaluate(`document.querySelector('.team-core-ch-details')?.textContent ?? ''`);
    assert.match(details, /History fixture/);
    assert.match(details, /文档/);
  }, [historyNote]);

  await run('file-author-manager-and-inline-author-modal-save-and-clear', async () => {
    const registry = () => embeddedAuthors(historyNote);
    await evaluate(`app.commands.executeCommandById('team-core:open-dashboard');true`);
    await until(() => evaluate(`Boolean(document.querySelector('.team-core-history-content'))`), 'team dashboard view');
    await until(() => evaluate(`Boolean([...document.querySelectorAll('button')].find(button=>button.textContent.includes('管理文件作者')))`), 'file author manager button');
    await evaluate(`[...document.querySelectorAll('button')].find(button=>button.textContent.includes('管理文件作者'))?.click()`);
    await until(() => evaluate(`Boolean(document.querySelector('.team-core-file-authors-modal .team-core-file-authors-editor input[type=text]'))`), 'file author manager modal');
    const toggleUnset = () => evaluate(`(()=>{const label=[...document.querySelectorAll('.team-core-file-authors-modal label')].find(el=>el.textContent.includes('仅看未设置作者'));label.querySelector('input').click();return [...document.querySelectorAll('.team-core-file-author-path')].map(el=>el.textContent)})()`);
    const unset = await toggleUnset();
    assert.ok(unset.includes(note) && !unset.includes(historyNote));
    assert.ok((await toggleUnset()).includes(historyNote));
    await evaluate(`(()=>{const item=[...document.querySelectorAll('.team-core-file-author-item')].find(el=>el.textContent.includes(${JSON.stringify(historyNote)}));item?.querySelector('input')?.click();return Boolean(item)})()`);
    await evaluate(`(()=>{const input=document.querySelector('.team-core-file-authors-editor input[type=text]');input.value='Manager Author';input.dispatchEvent(new Event('input',{bubbles:true}));[...document.querySelectorAll('.team-core-file-authors-actions button')].find(button=>button.textContent.trim()==='设置作者')?.click();return true})()`);
    await until(() => registry()[historyNote]?.[0] === 'Manager Author', 'manager author assignment');
    assert.deepEqual(registry()[historyNote], ['Manager Author']);
    await evaluate(`[...document.querySelectorAll('.team-core-file-authors-actions button')].find(button=>button.textContent.trim()==='清除作者')?.click()`);
    await until(() => registry()[historyNote] === undefined, 'manager author clear');

    await escape();
    await until(() => evaluate(`!document.querySelector('.team-core-file-authors-modal')`), 'close file author manager');
    await openNote(historyNote);
    await until(() => evaluate(`Boolean(${activeTitle})`), 'inline author decoration');
    await openQuickAuthor(/fixture-member/);
    await evaluate(`(()=>{const doc=globalThis.activeDocument??document;const input=doc.querySelector('.team-core-quick-author-input');input.value='Inline A, Inline B';input.dispatchEvent(new Event('input',{bubbles:true}));[...doc.querySelectorAll('.team-core-quick-author-actions button')].find(button=>button.textContent.trim()==='保存作者')?.click();return true})()`);
    await until(() => registry()[historyNote]?.join('|') === 'Inline A|Inline B', 'quick author save');
    assert.deepEqual(registry()[historyNote], ['Inline A', 'Inline B']);
    await openQuickAuthor(/Inline A、Inline B/);
    await evaluate(`(()=>{const doc=globalThis.activeDocument??document;[...doc.querySelectorAll('.team-core-quick-author-actions button')].find(button=>button.textContent.trim()==='清除作者')?.click();return true})()`);
    await until(() => registry()[historyNote] === undefined, 'quick author clear');
  }, [historyNote, '.team/file-authors.json']);

  await run('chinese-author-on-create-and-publication-with-live-weekly-list', async () => {
    const original = await evaluate(`${p}.teamCoreSettings.authorDisplayMappings`);
    try {
      await evaluate(`${p}.teamCoreSettings.authorDisplayMappings={'fixture-member':'测试成员'};true`);
      await evaluate(`app.commands.executeCommandById('team-core:open-dashboard');true`);
      await until(()=>evaluate(`!!document.querySelector('.team-core-weekly-table tr[title="History fixture.md"]')`),'committed article on dashboard');
      await write('Local new.md','---\ntags: [test]\n---\nlocal');
      await evaluate(`${sync}.awaitStaging()`);
      assert.equal(read('Local new.md'),'---\ntags: [test]\nauthors: ["测试成员"]\n---\nlocal');
      await until(()=>evaluate(`!!document.querySelector('.team-core-weekly-table tr[title="Local new.md"]')?.textContent.includes('未提交')`),'live weekly local edit');
      await write('私人笔记/Publish.md','private');
      await evaluate(`app.fileManager.renameFile(app.vault.getFileByPath('私人笔记/Publish.md'),'Publish.md')`);
      await evaluate(`${sync}.awaitStaging()`);
      assert.equal(read('Publish.md'),'---\nauthors: ["测试成员"]\n---\nprivate');
      assert.equal(read(note),'# Initial public\n');
      await call('syncPublicNotes');
      await until(()=>evaluate(`Boolean([...document.querySelectorAll('.team-core-weekly-table tr[title="Local new.md"]')].some(row=>!row.textContent.includes('未提交')))`),'committed weekly row after sync');
    } finally { await evaluate(`${p}.teamCoreSettings.authorDisplayMappings=${JSON.stringify(original)};true`); }
  });
  await run('minimum-version-blocks-public-sync-and-recovers',async()=>{
    const file='Version gate.md',before=head(remote),dialog=`document.querySelector('.team-core-restart-modal')`;
    const prompt=()=>until(()=>evaluate(`${dialog}?.innerText.includes('请先更新插件版本')&&${dialog}.innerText.includes('9.9.9')`),'upgrade required');
    await write(file,'before upgrade');await evaluate(`${sync}.awaitStaging()`);
    const offset=requests.length;
    try {
      minVersion='9.9.9';await evaluate(`${p}.checkVersionPolicy()`);
      await prompt();await clickModalButton('稍后处理');
      await until(()=>evaluate(`!${dialog}`),'policy prompt dismissed');
      await manual();await prompt();
      assert.equal(head(remote),before);assert.ok(!tree(remote).includes(file));
      assert.ok(requests.slice(offset).some(r=>r.path.endsWith('/version-policy')&&r.status===200));
      assert.ok(!requests.slice(offset).some(r=>routes.has(r.path)));
      if(options.screenshots)await until(()=>evaluate(`!document.querySelector('.notice')`),'upgrade prompt unobstructed',16000);
      await desktop.screenshot('desktop-v040-version-gate');
      await clickModalButton('稍后处理');
    } finally {minVersion='0.4.0';await evaluate(`${p}.checkVersionPolicy()`);}
    await manual();assert.notEqual(head(remote),before);
    assert.equal(git(remote,'show','HEAD:'+file),read(file));assert.equal((await snapshot()).state,'synced');
  });
  await run('remote-unclaimed-pull-and-dashboard-ignore-author-migration',async()=>{
    const writer=join(root,'migration-writer'),legacy='Legacy article.md',incoming='Remote draft.md';
    const legacyText='# Legacy article\n',signed='---\nauthors: ["小林"]\n---\n'+legacyText,raw='# Remote draft\n';
    const commit=message=>{git(writer,'add','-A');git(writer,'-c','user.name=Fixture Remote','-c','user.email=remote@example.invalid','commit','-m',message);};
    git(root,'clone',remote,writer);mkdirSync(join(writer,'.team'),{recursive:true});
    writeFileSync(join(writer,legacy),legacyText);
    writeFileSync(join(writer,'.team/file-authors.json'),JSON.stringify({version:1,files:{[legacy]:['小林']}}));
    git(writer,'add','-f','.team/file-authors.json');
    const past=new Date(Date.now()-12*86400000).toISOString();
    env.GIT_AUTHOR_DATE=env.GIT_COMMITTER_DATE=past;
    try {commit('Legacy book before weekly window');}finally{delete env.GIT_AUTHOR_DATE;delete env.GIT_COMMITTER_DATE;}
    git(writer,'push','origin','main');await manual();
    assert.equal(read(legacy),legacyText);
    const active='app.workspace.activeLeaf.view.contentEl';
    const metrics=()=>evaluate(`(()=>{const root=${active},n=sel=>parseInt(root.querySelector(sel)?.textContent);return {heat:n('.team-core-contribution-total'),week:n('.team-core-weekly-count'),paths:[...root.querySelectorAll('.team-core-weekly-table tbody tr')].map(e=>e.title)}})()`);
    const refresh=async()=>{
      await until(()=>evaluate(`!!${active}.querySelector('.team-core-weekly-refresh')`),'dashboard ready');
      await evaluate(`${active}.querySelector('.team-core-weekly-refresh').click()`);
      return until(async()=>{const m=await metrics();return m.heat&&m.week&&m.paths.length&&m;},'rendered dashboard metrics');
    };
    const before=await refresh();assert.ok(!before.paths.includes(legacy));
    writeFileSync(join(writer,legacy),signed);git(writer,'rm','.team/file-authors.json');
    commit('Migrate file authors to frontmatter');git(writer,'push','origin','main');await manual();
    assert.equal(read(legacy),signed);assert.equal(read('.team/file-authors.json'),null);
    const migrated=await refresh();assert.deepEqual(migrated,before);
    writeFileSync(join(writer,incoming),raw);commit('Add remote unclaimed note');git(writer,'push','origin','main');await manual();
    await until(()=>evaluate(`!!app.vault.getFileByPath('${incoming}')`),'remote file in vault');await evaluate(`${sync}.awaitStaging()`);
    const after=await refresh();report.data.migration={before,migrated,after};
    assert.equal(after.heat,before.heat+1);assert.equal(after.week,before.week+1);
    assert.ok(after.paths.includes(incoming)&&!after.paths.includes(legacy));
    assert.equal(read(incoming),raw);assert.equal(head(desktop.vault),head(writer));
    await desktop.screenshot('desktop-v040-dashboard');
    await until(()=>evaluate(`(()=>{const el=${active}.querySelector('.team-core-weekly-table tr[title="Remote draft.md"]');if(!el)return false;el.scrollIntoView({block:'center',behavior:'instant'});const r=el.getBoundingClientRect();return el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})()`),'visible remote article');
    assert.ok(await evaluate(`(()=>{const wrap=${active}.querySelector('.team-core-weekly-table-wrap'),cell=wrap.querySelector('.team-core-weekly-date');return wrap.scrollWidth<=wrap.clientWidth+1&&cell.scrollWidth<=cell.clientWidth+1&&cell.getBoundingClientRect().right<=wrap.getBoundingClientRect().right+1})()`),'weekly date fully visible in the dashboard pane');
    await desktop.screenshot('desktop-v040-weekly');
  },['Legacy article.md','Remote draft.md']);
  await run('advanced-settings-dangerous-action-requires-confirmation', async rows => {
    admin = true;
    await evaluate(`(async()=>{await app.setting.open();await app.setting.openTabById('team-core');return true})()`);
    const docs = '[document,globalThis.activeDocument].filter((doc,index,array)=>doc&&array.indexOf(doc)===index)';
    const findButton = text => `(${docs}).flatMap(doc=>[...doc.querySelectorAll('button')]).find(button=>button.textContent.trim()===${JSON.stringify(text)})`;
    await until(() => evaluate(`Boolean(${findButton('展开高级设置')})`), 'advanced settings toggle');
    await evaluate(`${findButton('展开高级设置')}.click()`);
    await until(() => evaluate(`Boolean(${findButton('清空远端测试数据')})`), 'dangerous settings controls');
    await evaluate(`${findButton('清空远端测试数据')}.click()`);
    await until(() => evaluate(`Boolean([...${docs}.flatMap(doc=>[...doc.querySelectorAll('.modal')])].find(modal=>modal.textContent.includes('确认清空远端测试数据')))`), 'clear remote confirmation');
    const modalText = await evaluate(`[...${docs}.flatMap(doc=>[...doc.querySelectorAll('.modal')])].find(modal=>modal.textContent.includes('确认清空远端测试数据'))?.textContent ?? ''`);
    assert.match(modalText, /此操作不可撤销/);
    assert.match(modalText, /本地笔记和本地附件不会删除/);
    await clickModalButton('取消');
    await until(() => evaluate(`!${docs}.some(doc=>doc.querySelector('.modal-container .modal'))`), 'cancel dangerous action');
    assert.ok(!rows().some(row => routes.has(row.path) || row.method === 'DELETE'));
    await evaluate('app.setting.close();true');
  });
  await run('assigned-author-follows-obsidian-rename', async () => {
    const source = 'Author source.md';
    const target = 'Author renamed.md';
    const author = 'Fixture Author';
    const registry = () => embeddedAuthors(source,target);
    await write(source, '# Author assignment fixture\n');
    await evaluate(`(async()=>{await ${p}.authorService.setAuthors([${JSON.stringify(source)}],[${JSON.stringify(author)}]);return true})()`);
    assert.deepEqual(registry()[source], [author]);
    await evaluate(`(async()=>{await app.fileManager.renameFile(app.vault.getFileByPath(${JSON.stringify(source)}),${JSON.stringify(target)});return true})()`);
    await until(() => registry()[target]?.includes(author), 'author registry updated after Obsidian rename');
    assert.equal(registry()[source], undefined);
    assert.deepEqual(registry()[target], [author]);
    assert.equal(read(source), null);
    assert.equal(read(target), '---\nauthors: ["Fixture Author"]\n---\n# Author assignment fixture\n');
    assert.equal(read('.team/file-authors.json'),null);
    await evaluate(`(async()=>{await ${sync}.publicStagePersistence;return true})()`);
    assert.equal(await evaluate(`${p}.logger.entries().some(e=>e.message==='Immediate public staging failed')`), false);
  });
  await run('public-cache-pin-verify-release-and-rehydrate', async rows => {
    await evaluate(`(async()=>{await app.vault.adapter.mkdir('assets');await app.vault.adapter.write('${cachePath}','${cacheBody}');return true})()`);
    await until(() => evaluate(`!!app.vault.getFileByPath('${cachePath}')`), 'asset indexed');
    await call('normalizeAllAttachments');
    assert.equal(head(desktop.vault), head(remote));
    const before = head(remote);
    const cache = `${sync}.attachmentCache`;
    const marker = `async()=> (await ${cache}.list(true)).find(f=>f.path==='${cachePath}')`;
    assert.equal((await evaluate(`(${marker})()`)).state, 'verified');
    await evaluate(`${cache}.pin('${cachePath}',true)`);
    assert.equal((await evaluate(`(${marker})()`)).pinned, true);
    await assert.rejects(evaluate(`${cache}.release('${cachePath}')`), /保护/);
    await evaluate(`${cache}.pin('${cachePath}',false)`);
    corruptCacheRemote = true;
    try { await assert.rejects(evaluate(`${cache}.release('${cachePath}')`), /哈希校验失败/); }
    finally { corruptCacheRemote = false; }
    assert.equal(read(cachePath), cacheBody);
    assert.equal(await evaluate(`${cache}.release('${cachePath}')`), cacheBody.length);
    assert.equal(read(cachePath), null);
    assert.equal(await evaluate(`${cache}.isEvicted('${cachePath}')`), true);
    await manual();
    assert.equal(head(remote), before);
    assert.equal(read(cachePath), null);
    await evaluate(`${sync}.ensurePublicAsset('${cachePath}')`);
    assert.equal(read(cachePath), cacheBody);
    assert.equal(await evaluate(`${cache}.isEvicted('${cachePath}')`), false);
    await until(() => evaluate(`!!app.vault.getFileByPath('${cachePath}')`), 'rehydrated cache indexed');
    const trimmed = await evaluate(`${cache}.trim(0)`);
    assert.equal(trimmed.released, cacheBody.length);
    await until(() => evaluate(`!app.vault.getFileByPath('${cachePath}')`), 'released cache no longer indexed');
    await evaluate(`${p}.teamCoreSettings.lazyAttachments=false`);
    try { await manual(); }
    finally { await evaluate(`${p}.teamCoreSettings.lazyAttachments=true`); }
    assert.equal(head(remote), before);
    assert.equal(read(cachePath), cacheBody);
    assert.equal(await evaluate(`${cache}.isEvicted('${cachePath}')`), false);
    assert.equal(read(privateFile), secretBody);
    assert.ok(!rows().some(r => r.method === 'DELETE'));
    await evaluate(`app.commands.executeCommandById('team-core:attachment-manager')`);
    await until(() => evaluate(`document.querySelector('.modal')?.textContent.includes('${cachePath}')`), 'cache manager');
    await escape();
    await until(() => evaluate(`!document.querySelector('.modal')`), 'cache manager closed');
  });
  await run('admin-webdav-snapshot-and-pull-only-member-reinstall',async rows=>{
    const dir='.obsidian/plugins/fixture-plugin/';
    desktop.put(dir+'manifest.json',JSON.stringify({id:'fixture-plugin',name:'Fixture',version:'1.0.0'}));
    desktop.put(dir+'main.js','// fixture v1');
    desktop.put(dir+'data.json','{"color":"red"}');
    const publish=()=>evaluate(`${sync}.publishSharedPluginV2('fixture-plugin',{enabled:false,forceConfigOverride:false})`);
    admin=true;
    await publish();
    await manual(true);
    assert.equal(JSON.parse(git(remote,'show','HEAD:.team/shared-plugins.json')).version,2);
    assert.equal(pluginStore.size,2);
    assert.ok(!git(remote,'ls-tree','-r','--name-only','HEAD').includes(dir));
    const offset=rows().length;
    admin=false;
    await assert.rejects(publish(),/管理员/);
    desktop.put(dir+'data.json','{"color":"blue"}');
    desktop.put(dir+'main.js','// local');
    await evaluate(`${sync}.syncSharedPluginsV2Now('fixture-plugin')`);
    assert.equal(read(dir+'main.js'),'// fixture v1');
    assert.equal(read(dir+'data.json'),'{"color":"blue"}');
    const before=head(remote);
    await manual();
    assert.equal(head(remote),before);
    assert.ok(!rows().slice(offset).some(row=>['PUT','MKCOL'].includes(row.method)));
  });
  await run('admin-git-rejection-leaves-webdav-and-local-untouched', async rows => {
    admin = true;
    const before = head(remote);
    denyGitWrite = true;
    try { await assert.rejects(call('clearRemoteData'), /403/); }
    finally { denyGitWrite = false; }
    assert.equal(head(remote), before);
    assert.equal(head(desktop.vault), before);
    assert.equal(read(privateFile), secretBody);
    assert.equal(objects.get(managed), 'managed');
    assert.ok(rows().some(row => row.path.endsWith('/git-receive-pack') && row.status === 403));
    assert.ok(!rows().some(row => row.method === 'DELETE'));
  });
  await run('admin-clear-deletes-git-before-managed-webdav-only', async rows => {
    // Git normally protects the branch named by the bare repository's HEAD.
    // Only this generated remote opts into allowing the intended test reset.
    git(remote, 'config', 'receive.denyDeleteCurrent', 'ignore');
    await call('clearRemoteData');
    const traffic = rows();
    const gitDelete = traffic.findIndex(row => row.path.endsWith('/git-receive-pack') && row.status === 200);
    const davDelete = traffic.findIndex(row => row.method === 'DELETE' && row.path === managed && row.status === 204);
    assert.ok(gitDelete >= 0 && davDelete > gitDelete, JSON.stringify(traffic));
    assert.equal(ref(remote), '');
    assert.equal(existsSync(desktop.path('.git/HEAD')), false);
    assert.equal(objects.has(managed), false);
    assert.equal(objects.get(unrelated), 'unrelated');
    assert.equal(read(privateFile), secretBody);
  });
} catch (error) {
  report.error(error);
} finally {
  server.close();
  server.closeAllConnections();
  report.data.requests = requests;
  await report.finish(desktop);
  if (options.keep) console.log('Git fixture:', root);
  else rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
