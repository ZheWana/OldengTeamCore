import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createDesktop, createReport, desktopOptions, listenLocal, pluginDir as plugin, requireDesktopOptIn, startMcp, until } from './e2e/desktop.mjs';

const { values: options } = parseArgs({ options: {
  ...desktopOptions, suite: { type: 'string', default: 'all' }, case: { type: 'string' },
  storage: { type: 'string', default: 'webdav' }, 'fixture-port': { type: 'string', default: '0' },
  'pointer-drag': { type: 'boolean' },
} });
const suites = ['all', 'base', 'links', 'transport', 'workflow', 'settings', 'recovery', 'popout', 'nativeFailures'];
if (options.help) {
  console.log(`npm run e2e:move -- --allow-desktop [--suite ${suites.join('|')}] [--case SUBSTRING] [--storage webdav|s3] [--fixture-port PORT] [--obsidian EXE] [--temp-root DIR] [--keep] [--pointer-drag] [--report NEW_JSON]`);
  process.exit(0);
}
assert.ok(suites.includes(options.suite), `Unknown suite: ${options.suite}`);
assert.ok(['webdav', 's3'].includes(options.storage), `Unknown storage: ${options.storage}`);
const port = Number(options['fixture-port']);
assert.ok(/^\d+$/.test(options['fixture-port']) && port <= 65535, 'Invalid fixture port');
requireDesktopOptIn(options);
const report = createReport('move-attachments', options);
Object.assign(report.data, { group: options.suite, storage: options.storage, drag: options['pointer-drag'] ? 'pointer' : 'dom' });
if (options.suite === 'all') {
  assert.ok(!options.case, 'Use --case with a specific --suite');
  const dir = mkdtempSync(join(options['temp-root'] ?? tmpdir(), 'team-core-move-reports-'));
  report.data.groups = [];
  report.data.runtimeExceptions = [];
  try {
    for (const group of suites.slice(1)) {
      const output = join(dir, `${group}.json`);
      const args = [fileURLToPath(import.meta.url), '--allow-desktop', '--suite', group, '--report', output];
      for (const key of ['obsidian', 'temp-root', 'storage', 'fixture-port']) {
        if (options[key] !== undefined) args.push(`--${key}`, options[key]);
      }
      for (const key of ['keep', 'pointer-drag']) if (options[key]) args.push(`--${key}`);
      const child = spawnSync(process.execPath, args, { stdio: 'inherit' });
      if (child.error) report.error(child.error);
      if (child.status !== 0) report.error(new Error(`${group} exited with ${child.status ?? child.signal}`));
      if (!existsSync(output)) continue;
      const result = JSON.parse(readFileSync(output, 'utf8'));
      const { cases, ...diagnostics } = result;
      report.data.groups.push(diagnostics);
      report.data.runtimeExceptions.push(...result.runtimeExceptions);
      report.data.cases.push(...cases.map(row => ({ group, ...row })));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await report.finish();
  }
  process.exit(process.exitCode ?? 0);
}
const desktop = createDesktop(options, 'move');
const { vault, put, json, listPages } = desktop;
const requests = [];
const traffic = [];
const images = new Map();
const cases = [];
let mcp, channel, dragEvent;
const cdp = (...args) => channel.send(...args);
const evaluate = expression => channel.evaluate(expression);
const onEvent = message => { if (message.method === 'Input.dragIntercepted') dragEvent = message.params.data; };
const exists = (name) => existsSync(join(vault, name));
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMXsAAAAASUVORK5CYII=', 'base64');
const manifest = {version: 1, files: {}, retired: {}};
const suite = options.suite;
const matches = id => !options.case || id.includes(options.case);
const baseCases = suite === 'base';
for (const mode of ['single', 'folder', 'multi', 'mcp']) {
  for (const fail of [false, true]) {
    const id = `${mode}-${fail ? 'fail' : 'ok'}`;
    if (!baseCases || !matches(id)) continue;
    const data = Buffer.concat([png, Buffer.from(id)]);
    const hash = createHash('sha256').update(data).digest('hex');
    const asset = `assets/tc-sha256-${hash}.png`;
    const dir = `source-${id}`;
    const dest = `destinations/target-${id}`;
    const files = mode === 'folder' ? [`${dir}/one.md`,`${dir}/nested/two.md`] : mode === 'multi' ? [`${dir}/one.md`,`${dir}/two.md`] : [`${dir}/one.md`];
    const targets = files.map(f => mode === 'folder' ? `${dest}/${f}` : `${dest}/${f.split('/').at(-1)}`);
    manifest.files[asset] = {sha256: hash, size: data.length, mime:'image/png', uploadedAt:'2026-12-09T00:00:00.000Z', uploadedBy:'fixture'};
    for (const f of files) put(f, `# Fixture\n\n![[${'../'.repeat(f.split('/').length - 1)}${asset}|700]]\n`);
    mkdirSync(join(vault, dest), { recursive: true });
    cases.push({mode, fail, id, hash, asset, dir, dest, files, targets});
    images.set(hash, {data, fail});
  }
}
function addEdge(id, {mode='mcp', link='relative', behavior='ok', cache, large=false, policy, failure, noGet=false, verifyLink=true, hook, conflict, sameFolder, include=true, image=true, unicode=false}={}) {
  const dir = unicode ? `中文 来源 ${id}` : hook==='root' ? '000-edge-root' : hook==='retry-batch' ? '001-retry-source' : hook==='popout' ? '003-popout-source' : hook==='private' ? `私人笔记/edge-${id}` : `edge-${id}`;
  const dest = unicode ? `destinations/中文 目标 ${id}` : hook==='retry-batch' ? '002-retry-target' : hook==='popout' ? '004-popout-target' : hook==='private' ? `私人笔记/target-${id}` : `destinations/edge-${id}`;
  const extension = large ? 'pdf' : 'png';
  const data = Buffer.concat([large ? Buffer.alloc(8*1024*1024+37, id.charCodeAt(0)) : png, Buffer.from(id)]);
  const hash = createHash('sha256').update(data).digest('hex');
  const basename = `tc-sha256-${hash}.${extension}`;
  const asset = `assets/${basename}`;
  const files = [`${dir}/${unicode ? '第一 篇' : 'one'}.md`];
  if(mode==='multi') files.push(`${dir}/two.md`);
  const targets = files.map(f=>sameFolder ? `${dir}/renamed.md` : `${dest}/${f.split('/').at(-1)}`);
  const reference = ({relative:`![[../${asset}|700]]`,absolute:`![[${asset}|700]]`,short:`![[${basename}|700]]`,markdown:`![Preview|700](../${asset})`,mdshort:`![Preview|700](${basename})`,code:`\`![[../${asset}|700]]\`\n\n\`\`\`md\n![[${asset}|700]]\n\`\`\``,external:'![](https://example.invalid/image.png)',none:'plain text'})[link];
  const text = `# Edge ${id}\n\n${reference}\n` + (hook==='mixed' ? `\n[[../OrdinaryNote]]\n\n\`\`\`md\n![[../${asset}|700]]\n\`\`\`\n` : '');
  const setup = () => {
    for(const f of files) put(f,text);
    if (['update-once','decline-update'].includes(hook)) put(id+'-backlink.md','[['+files[0].slice(0,-3)+']]');
    if(hook==='mixed'){
      put('OrdinaryNote.md','# Ordinary note');
      put('Backlink.md',`# Backlink\n\n[[${files[0].replace(/\.md$/,'')}]]\n`);
    }
    mkdirSync(join(vault,dest),{recursive:true});
    if(include) manifest.files[asset] = {sha256:hash,size:data.length,mime:image && !large?'image/png':'application/pdf',uploadedAt:'2026-12-09T00:00:00.000Z',uploadedBy:'fixture'};
    if(cache) put(asset, cache==='corrupt' ? Buffer.alloc(data.length,0) : data);
    if(conflict) put(targets[0], 'existing target must not change');
    images.set(hash,{data,behavior});
  };
  return {id,mode,dir,dest,asset,files,targets,hash,text,reference,policy,failure,noGet,verifyLink,link,large,cache,hook,conflict,sameFolder,setup};
}
const groups = {
  links: [
    addEdge('cached',{cache:'good',noGet:true}), addEdge('corrupt-cache',{cache:'corrupt'}),
    addEdge('corrupt-cache-large',{cache:'corrupt',large:true}),
    addEdge('no-attachments',{link:'none',noGet:true,verifyLink:false}), addEdge('examples-only',{link:'code',noGet:true,verifyLink:false}),
    addEdge('absolute-wiki',{link:'absolute'}), addEdge('short-wiki',{link:'short'}),
    addEdge('relative-markdown',{link:'markdown'}), addEdge('short-markdown',{link:'mdshort'}),
    addEdge('unicode-path',{mode:'single',unicode:true}), addEdge('not-in-manifest',{include:false,noGet:true,verifyLink:false}),
    addEdge('same-folder-rename',{sameFolder:true,noGet:true,verifyLink:false}),
    addEdge('lazy-disabled',{policy:'disabled',noGet:true,verifyLink:false}),
    addEdge('obsidian-shortest',{policy:'shortest'}), addEdge('obsidian-absolute',{policy:'absolute'})
  ],
  transport: [
    addEdge('http-403',{behavior:'403',failure:'403'}),addEdge('http-503',{behavior:'503',failure:'503'}),
    addEdge('connection-reset',{behavior:'disconnect',failure:'network'}),addEdge('bad-checksum',{behavior:'corrupt',failure:'校验'}),
    addEdge('large-range',{large:true}),addEdge('large-bad-range',{large:true,behavior:'bad-range',failure:'分片'}),
    addEdge('large-second-chunk-404',{large:true,behavior:'second-404',failure:'附件未下载完成'}),
    addEdge('private-relative-markdown',{link:'markdown'}),addEdge('private-short-wiki',{link:'short'})
  ],
  workflow: [
    addEdge('mcp-existing-target',{conflict:true,failure:'目标路径已存在',noGet:true}),
    addEdge('private-occupied-rollback',{hook:'late-target',behavior:'404',failure:'附件未下载完成'}),
    addEdge('private-source-moved',{hook:'source-moved'}),
    addEdge('private-edit-during-download',{hook:'edit'}),
    addEdge('private-open-during-download',{hook:'open'}),
    addEdge('short-wiki-open',{mode:'open',link:'short'}),addEdge('short-markdown-open',{mode:'open',link:'mdshort'}),
    addEdge('cut-paste',{mode:'paste'}),addEdge('native-move-command',{mode:'command'}),
    addEdge('batch-root',{mode:'multi',hook:'root'})
  ],
  settings: [
    addEdge('native-update-once',{hook:'update-once'}),
    addEdge('native-decline-update',{hook:'decline-update'}),
    addEdge('private-drag',{mode:'single',hook:'private',link:'absolute',noGet:true,verifyLink:false}),
    addEdge('mixed-wikilinks-and-code',{hook:'mixed'}),
    addEdge('external-embed',{link:'external',noGet:true,verifyLink:false})
  ],
  recovery: [
    addEdge('retry-private',{hook:'retry'}),
    addEdge('retry-mixed-batch',{hook:'retry-batch'})
  ],
  popout: [addEdge('popout-multi-drop',{mode:'multi',hook:'popout'})],
  nativeFailures: [
    addEdge('cut-paste-404',{mode:'paste',behavior:'404',failure:'附件未下载完成'}),
    addEdge('native-move-command-404',{mode:'command',behavior:'404',failure:'附件未下载完成'})
  ],
};
const missingInBatch = addEdge('missing-in-batch');
const retryBatch = groups.recovery[1];
const selected = (groups[suite] ?? []).filter(test => matches(test.id));
for (const test of selected) {
  test.privatize = ['transport','recovery'].includes(suite) || ['edit','source-moved','open','late-target'].includes(test.hook) || test.cache==='corrupt';
  if (test.privatize) test.targets[0] = '私人笔记/' + test.id + '.md';
  test.setup();
}
if (selected.includes(retryBatch)) {
  missingInBatch.setup();
  put(retryBatch.files[0], retryBatch.text + '\n![[../' + missingInBatch.asset + '|700]]\n');
}
const s3 = options.storage === 's3';
const server = createServer((req, res) => {
  const hash = req.url?.split('/').at(-1);
  const image = images.get(hash);
  const entry = { method: req.method, path: req.url, range: req.headers.range ?? null, status: null };
  traffic.push(entry);
  res.once('finish', () => { entry.status = res.statusCode; });
  if (!image || !['GET','HEAD'].includes(req.method)) { res.writeHead(404).end(); return; }
  if (req.method==='HEAD') { res.writeHead(200,{'Content-Length':image.data.length}).end();return; }
  const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
  const record = {hash, range:entry.range, released:false, release:respond};
  function respond() {
    if(record.released)return;
    record.released = true;
    const behavior=image.behavior;
    if(behavior==='disconnect') { entry.disconnected = true;res.destroy();return; }
    if(image.fail || ['403','404','503'].includes(behavior) || (behavior==='second-404' && Number(range?.[1])>0)) {res.writeHead(Number(behavior)||404).end();return;}
    const data = behavior==='corrupt' ? Buffer.alloc(image.data.length) : image.data;
    if(range){
      const start=Number(range[1]), end=Number(range[2]);
      res.writeHead(206,{'Content-Range':`bytes ${start}-${end}/${data.length+(behavior==='bad-range'?1:0)}`, 'Content-Length':end-start+1}).end(data.subarray(start,end+1));
    }else res.writeHead(200, {'Content-Type':'image/png','Content-Length':data.length}).end(data);
  }
  const list=requests.filter(r=>r.hash===hash);
  requests.push(record);
  if(list.length)respond();
});
const row = (path, folder = false) => `document.querySelector(${JSON.stringify(`.nav-${folder ? 'folder' : 'file'}-title[data-path="${path}"]`)})`;
async function reveal(path) {
  const selector = row(path, true);
  if (!await evaluate(`Boolean(${selector})`)) {
    await evaluate(`app.workspace.getLeavesOfType('file-explorer')[0].view.revealInFolder(app.vault.getFolderByPath(${JSON.stringify(path)}))`);
    await until(()=>evaluate(`Boolean(${selector})`),`folder visible: ${path}`,2500);
  }
  await evaluate(`(()=>{const el=${selector};if(el.parentElement.classList.contains('is-collapsed')) el.click()})()`);
  await delay(130);
}
async function center(path, folder) {
  const selector=row(path,folder);
  const hit = `(()=>{const el=${selector};if(!el)return;const r=el.getBoundingClientRect();if(!r.width||!r.height)return;const x=Math.round(r.left+Math.min(95,r.width/2)),y=Math.round(r.top+r.height/2);if(el.contains(document.elementFromPoint(x,y)))return {x,y};el.scrollIntoView({block:'center',behavior:'instant'});})()`;
  try { return await until(()=>evaluate(hit), `hit-test visible row ${path}`, 3500); }
  catch(e){ console.log('HIT DEBUG', await evaluate(`(()=>{const el=${selector}, r=el?.getBoundingClientRect();return {visible:document.visibilityState,layout:[innerWidth,innerHeight,devicePixelRatio],rect:r?.toJSON(), hit:r&&document.elementFromPoint(r.left+Math.min(95,r.width/2),r.top+r.height/2)?.outerHTML.slice(0,150), nav:document.querySelector('.nav-files-container')?.getBoundingClientRect().toJSON(),parent:el?.parentElement.className}})()`));throw e; }
}
const mouse = (type, point, params={}) => cdp('Input.dispatchMouseEvent', {type,...point,...params});
async function drag(test) {
  if (!options['pointer-drag']) {
    if(test.hook!=='root') {
      await evaluate(`(()=>{const view=app.workspace.getLeavesOfType('file-explorer').find(leaf=>leaf.view.containerEl.ownerDocument===document).view;view.revealInFolder(view.fileItems[${JSON.stringify(test.dest)}].file);return null})()`);
      await until(()=>evaluate(`Boolean(${row(test.dest,true)}?.closest('.nav-files-container'))`),`connected drop target: ${test.dest}`,4500);
    }
    const outcome = await evaluate(`(()=>{
      const sourcePaths=${JSON.stringify(test.mode==='folder'?[test.dir]:test.files)};
      const explorer=app.workspace.getLeavesOfType('file-explorer').find(leaf=>leaf.view.containerEl.ownerDocument===document).view;
      const sources=sourcePaths.map(path=>explorer.fileItems[path]);
      const dest=${test.hook==='root'?`explorer.navFileContainerEl`:`explorer.fileItems[${JSON.stringify(test.dest)}]?.selfEl`};
      if(!dest?.isConnected||sources.some(item=>!item))return {missing:true,connected:dest?.isConnected};
      const tree=explorer.tree, manager=app.dragManager, win=document.defaultView;
      tree.clearSelectedDoms();
      if(${test.mode==='multi'})for(const item of sources)tree.selectItem(item);
      const dataTransfer=new win.DataTransfer();
      try {
        const item=sources[0], isMulti=${test.mode==='multi'}, isFolder=${test.mode==='folder'};
        item.selfEl.addEventListener('dragstart',event=>{
          const payload=isMulti ? manager.dragFiles(event,sources.map(source=>source.file),explorer) : isFolder ? manager.dragFolder(event,item.file,explorer) : manager.dragFile(event,item.file,explorer);
          manager.onDragStart(event,payload);
        },{capture:true,once:true});
        item.selfEl.dispatchEvent(new win.DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer}));
        const type=manager.draggable?.type;
        if(!type)return {type:null};
        const drop=new win.DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer});
        dest.dispatchEvent(drop);
        return {type,handled:drop.defaultPrevented};
      } finally { manager.onDragEnd(); }
    })()`);
    assert.ok(outcome?.handled,`native explorer received the drop: ${JSON.stringify(outcome)}`);
    if(test.mode==='multi')assert.equal(outcome.type,'files');
    else assert.ok(['file','folder'].includes(outcome.type));
    return;
  }
  await evaluate(`document.querySelectorAll('.notice').forEach(el=>el.click())`);
  if(!['retry-batch','popout'].includes(test.hook)) await reveal(test.hook==='private'?'私人笔记':'destinations');
  if (test.mode !== 'folder') await reveal(test.dir);
  if (test.mode === 'multi') {
    for (const f of test.files) {
      const point = await center(f);
      await mouse('mousePressed',point,{button:'left',buttons:1,clickCount:1,modifiers:1});
      await mouse('mouseReleased',point,{button:'left',buttons:0,clickCount:1,modifiers:1});
      await until(()=>evaluate(`Boolean(${row(f)}?.matches('.is-selected,.nav-file.is-selected .nav-file-title'))`),`native selection ${f}`,1600);
    }
    const selected = await evaluate(`Array.from(document.querySelectorAll('.nav-file-title.is-selected,.nav-file.is-selected .nav-file-title')).map(el=>el.getAttribute('data-path'))`);
    if (selected.length < 2) {
      const observed = await evaluate(`app.workspace.getLeavesOfType('file-explorer')[0]?.view.tree.selectedDoms.size`);
      assert.equal(observed,2,'two files selected in native tree');
    }
  }
  const isFolder = test.mode === 'folder';
  const source = isFolder ? test.dir : test.files[0];
  const point = await center(source,isFolder);
  dragEvent = undefined;
  await mouse('mouseMoved',point);
  await mouse('mousePressed',point,{button:'left',buttons:1,clickCount:1});
  await mouse('mouseMoved',{x:point.x+14,y:point.y+1},{button:'left',buttons:1});
  const data = await until(()=>dragEvent,`native dragstart ${test.id}`);
  const active = await evaluate(`app.dragManager.draggable?.type`);
  if (test.mode === 'multi') assert.equal(active,'files');
  else assert.notEqual(active,'files');
  const dest = test.hook==='root' ? await evaluate(`(()=>{const r=document.querySelector('.nav-files-container').getBoundingClientRect();return {x:Math.floor(r.right-20),y:Math.floor(r.bottom-6)}})()`) : await center(test.dest,true);
  for(const type of ['dragEnter','dragOver','drop']) await cdp('Input.dispatchDragEvent',{type,...dest,data});
  await mouse('mouseReleased',dest,{button:'left',buttons:0,clickCount:1});
}
const mv = (from, to) => mcp.call('move_note', { source_path: from, target_path: to });
async function openNote(path) { await evaluate(`app.workspace.getLeaf(false).openFile(app.vault.getFileByPath(${JSON.stringify(path)}))`); }
function output(response){return response.result?.content?.map(item=>item.text).join('\n') || JSON.stringify(response);}
const read = path => readFileSync(join(vault, path), 'utf8');
async function verifyPublicMove(test) {
  const {files, targets, asset, hash} = test;
  await until(() => targets.every(exists), 'native move completed without waiting for the object store');
  assert.ok(files.every(path => !exists(path)));
  for (const target of targets) {
    if (test.verifyLink === false) continue;
    if (test.cache) {
      await until(async () => {
        const link = /!\[\[([^|\]]+)\|700\]\]/.exec(read(target))?.[1];
        return link && await evaluate(`app.metadataCache.getFirstLinkpathDest(${JSON.stringify(link)},${JSON.stringify(target)})?.path`) === asset;
      }, 'native cached link resolves at ' + target);
    } else {
      const relative = '../'.repeat(target.split('/').length-1) + asset;
      const expected = ['absolute','short','mdshort'].includes(test.link) ? test.reference
        : test.link === 'markdown' ? '![Preview|700](' + relative + ')' : '![[' + relative + '|700]]';
      await until(() => read(target).includes(expected), 'correct cold link ' + expected + ' at ' + target, 4000);
    }
  }
  assert.equal(exists(asset), Boolean(test.cache));
  assert.equal(traffic.filter(r => r.path.endsWith('/' + hash)).length, 0, 'public move must not contact object store');
}

async function runPrivatization(test) {
  const {files:[source], targets:[target], asset, hash, hook, failure} = test;
  const privateAsset = '私人笔记/' + asset;
  const calls = hash => requests.filter(r => r.hash === hash);
  const move = () => evaluate(`app.fileManager.renameFile(app.vault.getFileByPath(${JSON.stringify(source)}),${JSON.stringify(target)})`);
  const settled = () => evaluate("app.plugins.plugins['team-core'].coordinator.pendingNotePrivatizations.size===0");
  const retry = hook==='retry' || hook==='retry-batch';
  const failed = hook==='retry-batch' ? missingInBatch : test;
  const original = read(source);
  if (retry) images.get(failed.hash).fail = true;
  try {
    await move();
    const first = await until(() => calls(hash)[0], 'private migration requested referenced object');
    assert.ok(exists(target) && !exists(source), 'native move precedes attachment retrieval');
    assert.ok(!exists(privateAsset), 'no copy before successful download');
    if (hook==='edit') await evaluate(`app.vault.append(app.vault.getFileByPath(${JSON.stringify(target)}),'edited during download')`);
    if (hook==='source-moved') await evaluate(`app.vault.rename(app.vault.getFileByPath(${JSON.stringify(target)}),${JSON.stringify(target+'.moved.md')})`);
    if (hook==='late-target') await evaluate(`app.vault.create(${JSON.stringify(source)},'replacement note').then(()=>null)`);
    if (hook==='open') await openNote(target);
    first.release();
    if (hook==='retry-batch') (await until(() => calls(failed.hash)[0], 'second object requested')).release();
    await until(settled,'private migration settled',15000);
    if (hook==='source-moved') {
      assert.equal(read(target+'.moved.md'),original);
      assert.ok(!exists(privateAsset) && !exists(source) && !exists(target));
      return;
    }
    if (failure || retry || hook==='edit') {
      const message = (await desktop.notices()).join(' ');
      assert.match(message,/移入.*私人笔记.*失败/);
      if (failure==='校验') assert.match(message,/校验|hash verification failed/i);
      else if (failure==='分片') assert.match(message,/分片|range response was invalid/i);
      else if (failure && failure!=='network') assert.ok(message.includes(failure),message);
      assert.ok(!exists(privateAsset));
      if (hook==='late-target') {
        assert.equal(read(source),'replacement note');
        assert.equal(read(target),original);
      } else if (hook==='edit') {
        assert.equal(read(target),original+'edited during download');
        assert.ok(!exists(source), 'never roll edits made in private back into the public tree');
      } else {
        assert.equal(read(source),original);
        assert.ok(!exists(target));
      }
      if (test.large) {
        const dir = join(vault,plugin,'.downloads');
        assert.equal(existsSync(dir)?readdirSync(dir).filter(name=>name.endsWith('.part')).length:0,0);
      }
      if (!retry) return;
      assert.ok(!exists(failed.asset));
      images.get(failed.hash).fail=false;
      await move();
      await until(() => calls(failed.hash).length===2,'retry requested missing object again');
      await until(settled,'retry settled');
      assert.equal(calls(failed.hash).length,2);
    }
    assert.ok(!exists(source) && exists(target));
    for (const item of hook==='retry-batch' ? [test,missingInBatch] : [test]) {
      const copy = '私人笔记/' + item.asset;
      assert.deepEqual(readFileSync(join(vault,copy)),images.get(item.hash).data);
      const expected = test.link==='markdown' ? '![Preview|700]('+copy+')' : '![['+copy+'|700]]';
      assert.ok(read(target).includes(expected),read(target));
      await until(() => evaluate(`app.metadataCache.getFirstLinkpathDest(${JSON.stringify(copy)},${JSON.stringify(target)})?.path===${JSON.stringify(copy)}`),'private copy resolves');
    }
    if (test.large) {
      const size=images.get(hash).data.length, chunk=2*1024*1024;
      const ranges=Array.from({length:Math.ceil(size/chunk)},(_,i)=>`bytes=${i*chunk}-${Math.min((i+1)*chunk,size)-1}`);
      assert.deepEqual(calls(hash).map(r=>r.range).sort(),ranges.sort(),'each 2 MiB range exactly once');
    } else if (hook!=='retry') assert.equal(calls(hash).length,1,'one GET per uncached object');
  } finally {
    for (const request of [...calls(hash), ...calls(failed.hash)]) request.release();
  }
}
async function runEdge(test){
  if (test.privatize) return runPrivatization(test);
  const {id,files,targets,hash, asset}=test;
  const nativePrompt = ['update-once','decline-update'].includes(test.hook);
  if(nativePrompt) await evaluate(`app.vault.setConfig('alwaysUpdateLinks',false)`);
  if(test.policy==='disabled') await evaluate(`app.plugins.plugins['team-core'].teamCoreSettings.lazyAttachments=false`);
  if(test.policy==='shortest' || test.policy==='absolute') await evaluate(`app.vault.setConfig('newLinkFormat',${JSON.stringify(test.policy)})`);
  let pending;
  let request, mainSocket, popoutSocket;
  const checkRequests=()=>requests.filter(r=>r.hash===hash);
  try {
    if(test.hook==='popout'){
      const ids=new Set((await listPages()).map(page=>page.id));
      await evaluate(`(async()=>{const leaf=app.workspace.openPopoutLeaf();await leaf.setViewState({type:'file-explorer',active:true});return null})()`);
      const page=await until(async()=> (await listPages()).find(page=>page.type==='page'&&!ids.has(page.id)), 'explorer pop-out');
      mainSocket=channel;
      channel=popoutSocket=await desktop.attach(page, onEvent);
      if (options['pointer-drag']) await cdp('Input.setInterceptDrags',{enabled:true});
      await until(()=>evaluate(`Boolean(document.querySelector('.nav-files-container'))`),'explorer in pop-out');
      await evaluate(`globalThis.app ??= window.opener?.app; null`);
    }
    if(test.hook==='root') for(let i=0;i<targets.length;i++){
      const newName=`root-edge-${i}.md`;
      await evaluate(`app.vault.rename(app.vault.getFileByPath(${JSON.stringify(files[i])}),${JSON.stringify(test.dir+'/'+newName)})`);
      files[i]=`${test.dir}/${newName}`; targets[i]=newName;
    }
    if(test.mode==='mcp') pending=mv(files[0],targets[0]);
    else if(test.mode==='open') await openNote(files[0]);
    else if(test.mode==='paste') {
      await reveal('destinations');
      await evaluate(`(()=>{const view=app.workspace.getLeavesOfType('file-explorer')[0].view;view.tree.setFocusedItem(view.fileItems[${JSON.stringify(test.dest)}],true);app.workspace.setActiveLeaf(view.leaf,{focus:true});const data=new DataTransfer();data.setData('obsidian/files',JSON.stringify({operation:'cut',paths:${JSON.stringify(files)}}));view.navFileContainerEl.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));})()`);
    } else if(test.mode==='command') {
      // Disable only while opening, so the command itself starts with a cold cache.
      await evaluate(`app.plugins.plugins['team-core'].teamCoreSettings.lazyAttachments=false`);
      await openNote(files[0]);
      await evaluate(`app.plugins.plugins['team-core'].teamCoreSettings.lazyAttachments=true;app.commands.executeCommandById('file-explorer:move-file');`);
      await until(()=>evaluate(`Boolean(document.querySelector('.prompt-input'))`),'move folder picker');
      await cdp('Input.insertText',{text:test.dest});
      await until(()=>evaluate(`document.querySelector('.suggestion-item')?.textContent?.includes(${JSON.stringify(test.dest)})`),'move picker matching folder');
      await evaluate(`document.querySelector('.suggestion-item').click()`);
      await until(()=>evaluate(`!document.querySelector('.prompt-input') || !document.querySelector('.prompt-input').getClientRects().length`),'move picker submitted');
    }else await drag(test);
    if (test.mode === 'open') {
      request = await until(() => checkRequests()[0], 'download on open');
      request.release();
    }
    if(nativePrompt){
      const count = await until(()=>evaluate(`Array.from(document.querySelectorAll('.modal .modal-button-container')).find(el=>el.querySelectorAll('button').length===3)?.querySelectorAll('button').length`),'native link-update dialog');
      assert.equal(count,3);
      await evaluate(`Array.from(document.querySelectorAll('.modal .modal-button-container')).find(el=>el.querySelectorAll('button').length===3).querySelectorAll('button')[${test.hook==='update-once'?1:2}].click()`);
      assert.equal(await evaluate(`app.vault.getConfig('alwaysUpdateLinks')`),false);
    }
    const reply=pending?await pending:undefined;
    if (test.conflict) {
      assert.equal(reply?.result?.isError,true,output(reply));
      assert.match(output(reply), /目标路径已存在/);
      assert.equal(read(targets[0]),'existing target must not change');
      assert.equal(read(files[0]),test.text);
      assert.equal(checkRequests().length,0);
    } else {
      if (reply) assert.equal(reply.result?.isError??false,false,output(reply));
      if (test.mode==='open') await until(()=>exists(asset),'download from file-open');
      else await until(()=>targets.every(exists),'move finished');
      if (test.link==='code' || test.link==='none' || test.link==='external' || test.policy==='disabled' || !manifest.files[asset]) assert.equal(read(targets[0]),test.text);
      if(test.hook==='mixed'){
        const newText = readFileSync(join(vault,targets[0]),'utf8');
        assert.ok(newText.includes(`\`\`\`md\n![[../${asset}|700]]\n\`\`\``),'example remains unchanged');
        for(const [source,target] of [[targets[0],'OrdinaryNote.md'],['Backlink.md',targets[0]]]){
          const match = /^\[\[([^\]]+)\]\]$/m.exec(readFileSync(join(vault,source),'utf8'));
          assert.ok(match,'ordinary wikilink remains');
          assert.equal(await evaluate(`app.metadataCache.getFirstLinkpathDest(${JSON.stringify(match[1])},${JSON.stringify(source)})?.path`),target);
        }
      }
      if (test.mode !== 'open') await verifyPublicMove(test);
      else assert.equal(checkRequests().length, 1);
    }
  } finally {
    if(mainSocket){popoutSocket?.close();channel=mainSocket;}
    if(!request) request=checkRequests()[0];
    if(request && !request.released) {try{request.release()}catch{}}
    if(test.policy==='disabled') await evaluate(`app.plugins.plugins['team-core'].teamCoreSettings.lazyAttachments=true`);
    if(test.policy==='absolute'||test.policy==='shortest') await evaluate(`app.vault.setConfig('newLinkFormat','relative')`);
    if(nativePrompt) await evaluate(`app.vault.setConfig('alwaysUpdateLinks',true)`);
  }
}
function evidence(test) {
  const hashes = [test.hash];
  if (test.hook === 'retry-batch') hashes.push(missingInBatch.hash);
  const paths = [...test.files, ...test.targets];
  if (test.hook === 'mixed') paths.push('Backlink.md');
  return {
    requests: traffic.filter(entry => hashes.some(hash => entry.path?.endsWith(`/${hash}`))),
    files: Object.fromEntries(paths.map(path => [path, exists(path) ? readFileSync(join(vault, path), 'utf8') : null])),
  };
}

try {
  assert.ok(cases.length || selected.length, 'No move cases selected');
  const endpoint = await listenLocal(server, port);
  json('.team/assets-manifest.json',manifest);
  put('Start.md','# Empty starting note');
  channel = await desktop.start({ aiBridgeAllowWrite: true, lazyAttachments: true,
    attachmentStorageProvider: s3 ? 's3' : 'webdav', attachmentWebdavUrl: `${endpoint}/`,
    s3Endpoint: endpoint, s3Bucket: 'fixture', s3Region: 'test', s3AccessKey: 'fixture', s3SecretKey: 'fixture',
  }, onEvent);
  if (options['pointer-drag']) await cdp('Input.setInterceptDrags', { enabled: true });
  if ([...cases, ...selected].some(test => test.mode === 'mcp')) {
    mcp = await startMcp(desktop);
    assert.ok(mcp.tools.some(tool => tool.name === 'move_note'));
  }
  for (const test of cases) {
    await report.test(test.id, async () => {
      await evaluate(`document.querySelectorAll('.notice').forEach(el=>el.click())`);
      assert.equal(exists(test.asset),false);
      assert.ok(test.files.every(exists));
      let move;
      if(test.mode==='mcp') move=mv(test.files[0],test.targets[0]);
      else await drag(test);
      if (move) {
        const response = await move;
        assert.equal(response.result?.isError ?? false, false, output(response));
        assert.match(output(response), /moved_to/);
      }
      await verifyPublicMove(test);
    }, () => {
      for (const request of requests.filter(request => request.hash === test.hash)) request.release();
      return evidence(test);
    });
  }
  for (const test of selected) await report.test(test.id, () => runEdge(test), () => evidence(test));
} catch (error) {
  report.error(error);
} finally {
  await mcp?.close();
  server.close();
  server.closeAllConnections();
  report.data.requests = traffic;
  await report.finish(desktop);
}
