import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { parseArgs } from 'node:util';
import { createDesktop, createReport, desktopOptions, listenLocal, pluginDir, until } from './e2e/desktop.mjs';
import { fixtureEpub } from './e2e/epub-fixture.mjs';
import { bookBoundaries } from './e2e/book-boundaries.mjs';

const { values: options } = parseArgs({ options: desktopOptions });
if (options.help) {
  console.log('npm run e2e:bookshelf -- --allow-desktop [--obsidian EXE] [--temp-root DIR] [--keep] [--report NEW_JSON]');
  process.exit(0);
}
const report = createReport('bookshelf', options);
const desktop = createDesktop(options, 'bookshelf');
const read = path => readFileSync(desktop.path(path), 'utf8');
const exists = path => existsSync(desktop.path(path));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const asset = (bytes, ext) => `assets/tc-sha256-${hash(bytes)}.${ext}`;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMXsAAAAASUVORK5CYII=', 'base64');
const cover = asset(png, 'png');
const epub = Buffer.from(fixtureEpub({padding:8 * 1024 * 1024 + 137}));
// Reconstruct the stored zero padding in the renderer, rather than sending 11 MB over CDP.
const paddingStart = epub.indexOf(Buffer.alloc(1024));
assert.ok(paddingStart>0);
const suffixStart = paddingStart + 8 * 1024 * 1024;
const ebook = asset(epub, 'epub');
const logbook = Buffer.from(fixtureEpub());
const card = '书库/《山海》.md';
const remote = '其他目录/《海图》.md';
const art = '随笔/阅读随笔.md';
const sample = '书库/《行旅》.md';
const target = path => `.tc-book[data-path="${path}"]`;
const requests = [];
function blankPdf(info) {
  let data = '%PDF-1.4\n';
  const objects=['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /Resources << >> /MediaBox [0 0 200 300] >>'];
  if (info) objects.push(info);
  let xref = `xref\n0 ${objects.length+1}\n0000000000 65535 f \n`;
  objects.forEach((object, i) => {
    xref += `${String(data.length).padStart(10, '0')} 00000 n \n`;
    data += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  return Buffer.from(`${data}${xref}trailer\n<< /Size ${objects.length+1} /Root 1 0 R ${info?'/Info 4 0 R':''} >>\nstartxref\n${data.length}\n%%EOF\n`);
}
const pdf = blankPdf();
const pdfPath = asset(pdf, 'pdf');
const server = createServer((req, res) => {
  const key = req.url.split('/').at(-1);
  requests.push([req.method, key]);
  const body = key === hash(png) ? png : key === hash(pdf) ? pdf : null;
  if (!body) return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Length': body.length, 'Content-Type': body === png ? 'image/png' : 'application/pdf' }).end(body);
});

try {
  const endpoint = await listenLocal(server);
  desktop.put('Start.md', '# Start\n');
  desktop.put('私人笔记/隐藏.md', '---\ntype: book\ntitle: 不可展示\n---\n');
  desktop.put(remote, `---\ntype: book\ncover: "[[${cover}]]"\nebook: "[[${pdfPath}]]"\n---\n`);
  desktop.put(sample, '---\ntype: book\ncategory: 小说\n---\n');
  const entry = (bytes, mime) => ({ sha256: hash(bytes), size: bytes.length, mime, uploadedAt: new Date().toISOString(), uploadedBy: 'remote' });
  desktop.json('.team/assets-manifest.json', { version: 1, files: { [cover]: entry(png, 'image/png'), [pdfPath]: entry(pdf, 'application/pdf') }, retired: {} });
  const { evaluate, send } = await desktop.start({ aiBridgeEnabled: false, gitUsername: 'Reader', authorDisplayMappings: {reader:'读者甲'}, lazyAttachments: true,
    attachmentStorageProvider: 'webdav', attachmentWebdavUrl: `${endpoint}/` });
  assert.equal(await desktop.version(), '1.15.1');
  const q = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const wait = (expr, label) => until(() => evaluate(expr), label);
  const visible = selector => wait(`Boolean(${q(selector)}?.getClientRects().length)`, selector);
  const click = async selector => { await visible(selector); await evaluate(`${q(selector)}.click()`); };
  const command = id => evaluate(`app.commands.executeCommandById('team-core:${id}')`).then(result => assert.equal(result, true));
  const shelf = async () => { await command('open-bookshelf'); await visible('.workspace-leaf.mod-active .tc-books-grid'); };
  const menu = async (path,label,more=false) => {
    await visible(target(path));
    if (more) await click(`${target(path)} .tc-book-more`);
    else await evaluate(`(()=>{const card=${q(target(path))},b=card.getBoundingClientRect();card.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2,clientX:b.left+10,clientY:b.top+10}))})()`);
    const item=`[...document.querySelectorAll('.menu .menu-item-title')].find(el=>el.getClientRects().length && el.textContent===${JSON.stringify(label)})`;
    await wait(`!!${item}`,label);
    await evaluate(`${item}.closest('.menu-item').click()`);
  };
  const field = (selector, value, event = 'input') => evaluate(`(()=>{const el=${q(selector)};el.value=${JSON.stringify(value)};el.dispatchEvent(new Event('${event}',{bubbles:true}))})()`);
  const create = (path, text) => evaluate(`app.vault.create(${JSON.stringify(path)},${JSON.stringify(text)}).then(()=>null)`);
  const metadata = path => evaluate(`app.metadataCache.getFileCache(app.vault.getFileByPath(${JSON.stringify(path)}))?.frontmatter`);
  const items = () => evaluate(`[...document.querySelectorAll('.tc-book')].map(el=>el.dataset.path)`);
  const counts = () => evaluate(`[...document.querySelectorAll('${target(card)} .tc-book-counts > span')].map(el=>el.textContent)`);
  const form = '.team-core-book-form';
  // All file selections now start a lookup, including the long-name fixture.
  await evaluate(`(()=>{globalThis.fixtureQueries=[];app.plugins.plugins['team-core'].books.lookup.request=async url=>{fixtureQueries.push(url);return {status:200,json:null}}})()`);
  // A distinct generated cover exercises both a private-only image and a
  // public hash shared by other cards. No external images are fetched.
  const journalArt = await evaluate(`(()=>{
    const canvas=document.createElement('canvas');canvas.width=400;canvas.height=600;
    const ctx=canvas.getContext('2d');ctx.fillStyle='#f5e9cf';ctx.fillRect(0,0,400,600);
    ctx.fillStyle='#193e55';ctx.font='bold 54px serif';ctx.fillText('航海日志',42,166);
    ctx.font='20px sans-serif';ctx.fillText('FIELD NOTES   /   2021',44,210);
    ctx.fillStyle='#e79158';ctx.beginPath();ctx.arc(282,343,64,0,2*Math.PI);ctx.fill();
    for(const [i,color] of ['#86b5ad','#478896','#24637c','#193e55'].entries()){
      ctx.fillStyle=color;ctx.beginPath();ctx.moveTo(0,600);
      for(let x=0;x<=400;x++)ctx.lineTo(x,380+i*54+24*Math.sin(x/66+i));
      ctx.lineTo(400,600);ctx.fill();
    }
    return canvas.toDataURL().split(',')[1];
  })()`);
  const journalCover=asset(Buffer.from(journalArt,'base64'),'png');
  const capture = async name=>{
    if(!options.screenshots)return;
    await wait(`!document.querySelector('.notice')`,'notices cleared');
    await desktop.screenshot(name);
  };
  const evidence = async () => ({ visible: await items(), notices: await desktop.notices(), traffic: requests.slice(),
    card: exists(card) ? read(card) : null, counts: await counts() });
  const run = async (id, action) => {
    await report.test(id, action, evidence);
    if (!report.data.cases.at(-1).pass) {await desktop.screenshot('v020-shelf-failure');throw new Error(`Prerequisite failed: ${id}`);}
  };
  await run('open-public-bookshelf-and-lazy-cover-only', async () => {
    await shelf();
    await visible(target(remote));
    await wait(`${q(target(remote) + ' img')}?.naturalWidth===1`, 'decoded remote cover');
    assert.deepEqual((await items()).sort(), [remote, sample].sort());
    assert.deepEqual(requests, [['GET', hash(png)]]);
    assert.equal(exists(pdfPath), false);
    const rect = await evaluate(`${q('.tc-book-cover')}.getBoundingClientRect().toJSON()`);
    assert.ok(Math.abs(rect.width / rect.height - 2/3) < 0.01, JSON.stringify(rect));
  });
  await run('long-epub-name-ellipsizes-without-modal-overflow', async () => {
    await click('.tc-books-header .mod-cta');
    await visible(form);
    const bytes = Buffer.from(fixtureEpub()).toString('base64');
    await evaluate(`(()=>{const data=new DataTransfer();data.items.add(new File([Uint8Array.from(atob('${bytes}'),c=>c.charCodeAt(0))],
      '海岸航行'.repeat(20)+'.epub',{type:'application/epub+zip'}));
      ${q('.tc-book-dropzone')}.dispatchEvent(new DragEvent('drop',{dataTransfer:data,bubbles:true,cancelable:true}))})()`);
    await wait(`${q(form+' [name=title]')}.value==='航海日志'`, 'EPUB metadata recognized');
    report.data.modalWidths = [];
    try {
      for (const width of [await evaluate('innerWidth'), 390]) {
        if (width === 390) await send('Emulation.setDeviceMetricsOverride',{width,height:800,deviceScaleFactor:1,mobile:false});
        await wait(`innerWidth===${width} && ${q(form)}.clientWidth<=innerWidth`, 'book modal resized');
        const layout = await evaluate(`(()=>{const sub=${q('.tc-book-dropzone-sub')}, style=getComputedStyle(sub);
          const widths=[];for(let el=sub.parentElement;el;el=el.parentElement){widths.push([el.className,el.clientWidth,el.scrollWidth]);if(el.matches('.modal'))break;}
          return {viewport:innerWidth,widths,filename:sub.textContent,ellipsis:style.textOverflow,overflow:style.overflowX,clipped:sub.scrollWidth>sub.clientWidth && sub.clientWidth>0}})()`);
        report.data.modalWidths.push(layout);
        assert.ok(layout.widths.every(([,client,scroll])=>client===scroll && client<=width),JSON.stringify(layout));
        assert.ok(layout.filename.startsWith('海岸航行'.repeat(20)+'.epub'));
        assert.equal(layout.ellipsis,'ellipsis');
        assert.equal(layout.overflow,'hidden');
        assert.equal(layout.clipped,true);
      }
    } finally {
      await send('Emulation.clearDeviceMetricsOverride');
      await click(`${form} .team-core-book-actions button:first-child`);
    }
  });
  await run('create-card-and-reuse-existing-cover', async () => {
    await click('.tc-books-header .mod-cta');
    await visible(form);
    assert.equal(await evaluate(`${q(form+' .tc-book-scopes [aria-pressed=true]')}.textContent`),'私人书架');
    await click(`${form} [aria-label="公共书架"]`);
    await field(`${form} [name=title]`, '山海');
    await field(`${form} [name=author]`, '小明、甲');
    await field(`${form} [name=category]`, '地理，随笔');
    await field(`${form} select`, '在读', 'change');
    await field(`${form} [name=source_url]`, `${endpoint}/source`);
    await evaluate(`(()=>{const data=new DataTransfer();data.items.add(new File([Uint8Array.from(atob('${png.toString('base64')}'),c=>c.charCodeAt(0))],'cover.png',{type:'image/png'}));${q(form+' [name=cover]')}.files=data.files})()`);
    await click(`${form} .mod-cta`);
    await visible(target(card));
    const fm = await metadata(card);
    assert.equal(fm.cover, `[[${cover}]]`);
    assert.equal(fm.recommended_by, 'Reader');
    assert.deepEqual(fm.authors, ['读者甲']);
    assert.deepEqual(fm.author, ['小明','甲']);
    assert.deepEqual(fm.category, ['地理','随笔']);
    assert.equal(fm.status, '在读');
    assert.equal(await evaluate(`${q(target(card)+' .tc-book-by a')}.href`), `${endpoint}/source`);
    assert.equal(read(card).split('---').at(-1).trim(), '');
  });
  const dropOnCard = name => evaluate(`(()=>{const data=new DataTransfer();const bytes=new Uint8Array(${epub.length});
    const decode=s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0));
    bytes.set(decode('${epub.subarray(0,paddingStart).toString('base64')}'));
    bytes.set(decode('${epub.subarray(suffixStart).toString('base64')}'),${suffixStart});
    data.items.add(new File([bytes],${JSON.stringify(name)},{type:'application/epub+zip'}));const el=${q(target(card))};for(const type of ['dragover','drop']) el.dispatchEvent(new DragEvent(type,{dataTransfer:data,bubbles:true,cancelable:true}))})()`);
  const cancelMismatch = async replacing => {
    await dropOnCard('远航.epub');
    const modal='.team-core-confirm-modal';
    await visible(modal);
    const text=await evaluate(`${q(modal)}.textContent`);
    assert.match(text,/远航.epub.*山海.*不匹配/);
    assert.equal(text.includes('原附件将保留'),replacing);
    await click(`${modal} .team-core-confirm-actions button:first-child`);
    await wait(`!${q(modal)}`,'cancel mismatch');
  };
  await run('mismatched-title-cancel-on-empty-card', async () => {
    await cancelMismatch(false);
    assert.equal((await metadata(card)).ebook,undefined);
    assert.ok(!exists(ebook));
  });
  await run('drop-multichunk-epub-and-preserve-card', async () => {
    await dropOnCard('山 海（第2版）.EPUB');
    await visible(`${target(card)} .tc-book-format`);
    assert.equal((await metadata(card)).ebook, `[[${ebook}]]`);
    assert.equal((await metadata(card)).cover, `[[${cover}]]`);
    assert.equal(hash(readFileSync(desktop.path(ebook))), hash(epub));
    assert.deepEqual(readdirSync(desktop.path(`${pluginDir}/.imports`)), []);
    await wait(`Boolean(app.vault.getFileByPath('${ebook}'))`, 'ebook in vault index');
    assert.equal(await evaluate(`${q(target(card)+' .tc-book-format')}.textContent`), 'EPUB');
    await visible(`${target(card)} .tc-book-more`);
    assert.equal(await evaluate(`!!${q(target(card)+' [aria-label="阅读"]')}`),false);
  });
  const saved = read(card);
  await run('mismatched-replacement-combines-warning', async () => {
    await cancelMismatch(true);
    assert.equal(read(card),saved);
  });
  await run('dynamic-public-private-annotations-and-deduplicated-links', async () => {
    const ref = 'book: "[[书库/《山海》]]"';
    const annotation = `---\ntype: book-annotation\n${ref}\n---\n`;
    await create('私人笔记/私人批注.md', annotation);
    await create('书库/公共批注.md', annotation);
    await create('引用.md', `---\n${ref}\n---\n[[书库/《山海》]] [[书库/《山海》]]`);
    await create('反链.md', '[[书库/《山海》]]');
    await create('私人笔记/私人长文.md', '[[书库/《山海》]]');
    await until(async () => (await counts()).join() === '共读 1,私人 1,长文 2', 'two articles plus annotations');
    await evaluate("app.vault.delete(app.vault.getFileByPath('反链.md'))");
    await until(async () => (await counts()).join() === '共读 1,私人 1,长文 1', 'removed backlink');
    assert.equal(read(card), saved);
  });
  await run('combine-search-filters-and-table', async () => {
    await click('.tc-books-tools input[type=checkbox]');
    assert.deepEqual((await items()).sort(), [remote,card].sort());
    await field('.tc-books-tools input[type=search]', '小明');
    assert.deepEqual(await items(), [card]);
    await field('.tc-books-tools input[type=search]', '');
    await field('.tc-books-tools select', '在读', 'change');
    assert.deepEqual(await items(), [card]);
    await field('.tc-books-tools select', '', 'change');
    await evaluate(`Array.from(document.querySelectorAll('.tc-books-categories button')).find(el=>el.textContent==='地理').click()`);
    await click('[aria-label="表格"]');
    await visible('tbody ' + target(card));
    assert.deepEqual(await items(), [card]);
    await click('.tc-books-categories button');
    await click('.tc-books-tools input[type=checkbox]');
    await click('[aria-label="封面墙"]');
    assert.equal((await items()).length, 3);
  });
  await run('narrow-desktop-viewport-two-columns-and-touch-targets', async () => {
    try {
      // A desktop file explorer stays docked even at 390px, unlike a mobile drawer.
      await evaluate('app.workspace.leftSplit.collapse();app.workspace.rightSplit.collapse()');
      await send('Emulation.setDeviceMetricsOverride',{width:390,height:800,deviceScaleFactor:1,mobile:false});
      await wait(`innerWidth===390 && ${q('.tc-books-grid')}.clientWidth>=280`, 'usable narrow viewport');
      // Open the compact controls so every target is measured, including hidden filters.
      await click('.tc-books-filter-toggle');
      await visible('.tc-books-tools select');
      const layout = await evaluate(`(()=>{const grid=${q('.tc-books-grid')};return {columns:getComputedStyle(grid).gridTemplateColumns,width:grid.clientWidth,scroll:grid.scrollWidth,targets:[...document.querySelectorAll('.team-core-bookshelf :is(button,a,label,select,input[type=search])')].map(b=>[b.ariaLabel??b.textContent,b.offsetWidth,b.offsetHeight])}})()`);
      report.data.narrow = layout;
      assert.equal(layout.columns.split(' ').length, 2, JSON.stringify(layout));
      assert.equal(layout.scroll, layout.width);
      assert.ok(layout.targets.every(([,w,h])=>w>=36 && h>=36), JSON.stringify(layout.targets));
      await click('.tc-books-filter-toggle');
    } finally { await send('Emulation.clearDeviceMetricsOverride'); }
  });
  await run('create-public-article-and-open-book-card', async () => {
    await menu(card,'写关联长文');
    await visible(form);
    await field(`${form} [name=title]`, '阅读随笔');
    await field(`${form} [name=folder]`, '随笔');
    await click(`${form} .mod-cta`);
    await wait(`app.workspace.activeLeaf.view.file?.path==='${art}' && ${q('.workspace-leaf.mod-active .markdown-source-view')}?.getClientRects().length`, 'new article in editor');
    assert.ok(read(art).includes('book: "[[书库/《山海》]]"'));
    assert.deepEqual(read(art).match(/^authors:.*$/gm),['authors: ["读者甲"]']);
    // Wait for the article to load, not just the initial empty editor container.
    await wait(`app.workspace.activeLeaf.view.editor?.getValue().includes('[[书库/《山海》]]')`, 'new article loaded');
    await evaluate(`new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(true))))`);
    await shelf();
    await until(async () => (await counts()).join() === '共读 1,私人 1,长文 2', 'new article linked');
    assert.equal(read(card), saved);
    await menu(card,'查看书卡',true);
    await wait(`app.workspace.activeLeaf.view.file?.path==='${card}' && ${q('.workspace-leaf.mod-active .tc-book-banner')}?.dataset.path==='${card}'`, 'opened card');
    await shelf();
  });
  await run('opening-cold-book-card-defers-ebook', async () => {
    await menu(remote,'查看书卡');
    await wait(`app.workspace.activeLeaf.view.file?.path==='${remote}' && ${q('.workspace-leaf.mod-active .tc-book-banner')}?.dataset.path==='${remote}'`, 'cold card open');
    // Wait for the same serialized file-open pipeline before asserting absence of requests.
    await evaluate(`app.plugins.plugins['team-core'].coordinator.ensureAttachmentsForFile(app.workspace.getActiveFile())`);
    assert.deepEqual(requests, [['GET', hash(png)]]);
    await shelf();
  });
  await run('read-pdf-downloads-only-on-demand', async () => {
    assert.equal(exists(pdfPath), false);
    await click(`${target(remote)} .tc-book-cover`);
    await visible('.tc-reader.is-pdf .tc-pdf-page[data-ready] canvas');
    await click('.tc-reader [aria-label="用原生打开"]');
    await wait(`app.workspace.getActiveFile()?.path==='${pdfPath}' && app.workspace.activeLeaf.view.getViewType()==='pdf'`, 'native PDF view');
    const pdfView = 'app.workspace.activeLeaf.view.containerEl';
    try {
      await wait(`Boolean(${pdfView}.querySelector('[data-page-number="1"] canvas')?.width)`, 'first PDF page rendered');
    } finally {
      report.data.pdf = await evaluate(`({classes:[...new Set([...${pdfView}.querySelectorAll('div')].map(el=>el.className))].slice(-45),pages:${pdfView}.querySelectorAll('[data-page-number]').length})`);
    }
    assert.deepEqual(requests, [['GET', hash(png)], ['GET', hash(pdf)]]);
    assert.deepEqual(readFileSync(desktop.path(pdfPath)), pdf);
  });
  await run('explicit-body-embed-retains-file-open-download', async () => {
    const path = '正文嵌入.md';
    const text = `---\ntype: book\nebook: "[[${pdfPath}]]"\n---\n![[${pdfPath}#page=1]]\n`;
    await create(path, text);
    await evaluate(`app.workspace.getLeaf('tab').openFile(app.vault.getFileByPath('Start.md'))`);
    await evaluate(`app.vault.delete(app.vault.getFileByPath('${pdfPath}'))`);
    assert.equal(exists(pdfPath), false);
    await evaluate(`app.workspace.getLeaf('tab').openFile(app.vault.getFileByPath('${path}'))`);
    await until(() => exists(pdfPath), 'explicit PDF embed retrieved');
    assert.deepEqual(readFileSync(desktop.path(pdfPath)), pdf);
    assert.equal(requests.filter(([,key])=>key===hash(pdf)).length, 2);
  });
  await run('shelf-background-drop-pdf-and-epub-with-simulated-catalogue', async () => {
    await shelf();
    const bytes = logbook;
    const drop = async (name,data) => {
      await evaluate(`(()=>{const dt=new DataTransfer();dt.items.add(new File([Uint8Array.from(atob('${data.toString('base64')}'),c=>c.charCodeAt(0))],'${name}'));
        const el=${q('.tc-books-results')};for(const type of ['dragover','drop'])el.dispatchEvent(new DragEvent(type,{dataTransfer:dt,bubbles:true,cancelable:true}))})()`);
      await visible(form);
    };
    await drop('海图集_原书第2版（【美】李明）_高清扫描版_(z-library.sk).pdf',pdf);
    await wait(`${q(form+' [name=title]')}.value==='海图集 原书第2版' && ${q(form+' [name=author]')}.value==='李明'`,'PDF filename metadata');
    await wait(`${q('.tc-book-dropzone-thumb')}.naturalWidth===400 && ${q(form+' [name=pages]')}.value==='1'`,'PDF thumbnail and pages');
    await click(`${form} .team-core-book-actions button:first-child`);
    await drop('unrelated.pdf',blankPdf('<< /Title (Tidal_Charts_z-lib) /Author (Ada) /Keywords (ISBN: 978-0-306-40615-7) /Subject (Field study) >>'));
    await wait(`${q(form+' [name=title]')}.value==='Tidal Charts'`,'embedded PDF metadata');
    assert.deepEqual(await evaluate(`['author','isbn','pages','summary'].map(k=>${q(form)}.elements[k].value)`),['Ada','9780306406157','1','Field study']);
    assert.match(await evaluate(`${q('.tc-book-meta-hint')}.textContent`),/未找到：.*豆瓣评分/);
    await wait(`fixtureQueries.some(url=>url.endsWith('q=9780306406157'))`,'automatic ISBN lookup');
    await click(`${form} .team-core-book-actions button:first-child`);
    // Replace only this fixture's plugin-owned transport. No network or Obsidian API patching.
    await evaluate(`(()=>{const lookup=app.plugins.plugins['team-core'].books.lookup;
      globalThis.fixtureQueries=[];
      lookup.request=async url=>{
        fixtureQueries.push(url);
        if(fixtureQueries.length===1)await new Promise(resolve=>{globalThis.finishLookup=resolve});
        const json=url.startsWith('https://book.douban.com/') ? [{id:'123',title:'航海日志',author_name:'豆瓣作者',pic:'https://img1.doubanio.com/sample.png'}] :
          {docs:[{key:'/works/OL7W',title:'航海日志',subject:['旅行','随笔']}]};
        const text='<div id="info">出版社: 海洋出版社<br>出版年: 2021-03<br>ISBN: 9780306406157<br>页数: 168</div><strong class="rating_num">8.6</strong><div id="link-report"><div class="intro">随风远航</div></div>';
        return {status:200,json,text,headers:{'content-type':'image/png'},arrayBuffer:Uint8Array.from(atob('${journalArt}'),c=>c.charCodeAt(0)).buffer};
      };
    })()`);
    await drop('fixture.epub',bytes);
    await wait(`${q(form+' [name=title]')}.value==='航海日志' && !!globalThis.finishLookup && ${q('.tc-book-meta-hint')}.textContent.includes('正在自动联网补全')`,'EPUB automatic lookup');
    await field(`${form} [name=author]`,'手填作者');
    await evaluate('finishLookup()');
    await wait(`${q('.tc-book-dropzone-thumb')}.naturalWidth===400`,'catalogue cover preview');
    await wait(`${q('.tc-book-meta-hint')}.textContent.includes('未找到：无')`,'complete metadata');
    assert.ok(!(await desktop.notices()).some(text=>text.includes('已补全：')),'automatic completion is silent');
    await capture('v020-shelf-lookup');
    report.data.queries=await evaluate('fixtureQueries');
    assert.deepEqual(report.data.queries.map(url=>new URL(url).hostname),['book.douban.com','book.douban.com','img1.doubanio.com','openlibrary.org']);
    const path='私人笔记/书库/《航海日志》.md';
    await click(`${form} .mod-cta`);
    await visible(target(path));
    const fm=await metadata(path);
    assert.equal(fm.author,'手填作者');
    assert.deepEqual(fm.category,['旅行','随笔']);
    assert.equal(fm.source_url,'https://book.douban.com/subject/123/');
    assert.deepEqual([fm.isbn,fm.publisher,fm.pubdate,fm.pages,fm.summary,fm.rating],['9780306406157','海洋出版社','2021-03','168','随风远航',8.6]);
    assert.equal(fm.cover,`[[私人笔记/${journalCover}]]`);
    assert.ok(!exists(journalCover) && exists('私人笔记/'+journalCover));
    assert.equal(fm.ebook,`[[私人笔记/${asset(bytes,'epub')}]]`);
    assert.ok(!exists(asset(bytes,'epub')) && exists('私人笔记/'+asset(bytes,'epub')));
    assert.equal(await evaluate(`${q(target(path)+' .tc-book-rating')}.textContent`),'★ 8.6');
    await menu(path,'查看书卡');
    await wait(`${q('.workspace-leaf.mod-active .tc-book-resume')}?.textContent==='开始阅读'`,'unread banner');
    await click('.workspace-leaf.mod-active .tc-book-resume');
    await wait(`${q('.tc-reader-viewport h1')}?.textContent==='海岸'`,'reader opened from banner');
    await click('.tc-reader:not(.is-pdf) [aria-label="关闭阅读"]');
    await wait(`!${q('.tc-reader-viewport h1')}`,'EPUB closed');
  });
  await run('shelf-scope-filter-publish-and-retract',async()=>{
    const pub='书库/《航海日志》.md',personal='私人笔记/'+pub, binding=asset(logbook,'epub');
    await shelf();
    await click('.tc-book-scopes [aria-label="公共书架"]');assert.ok(!(await items()).includes(personal));
    await click('.tc-book-scopes [aria-label="私人书架"]');
    await visible(target(personal)); // Closing the reader can re-index the private card.
    assert.deepEqual(await items(),[personal]);
    await capture('v020-shelf-private');
    await click('.tc-book-scopes [aria-label="全部"]');
    await menu(personal,'共享到公共书架');await click('.modal .mod-cta');
    await until(()=>exists(pub)&&!exists(personal)&&exists(binding)&&!read(pub).includes('私人笔记/'),'public attachments');
    assert.doesNotMatch(read(pub),/^reading_/m);
    await visible(target(pub)+' .tc-book-format');
    assert.ok(exists(journalCover) && read(pub).includes(`[[${journalCover}]]`));
    assert.equal(hash(readFileSync(desktop.path(binding))),hash(logbook));
    await click('.tc-book-scopes [aria-label="公共书架"]');
    await wait(`${q(target(pub)+' img')}?.naturalWidth===400`,'published cover');
    await capture('v020-shelf-public');
    await click('.tc-book-scopes [aria-label="全部"]');
    await menu(pub,'撤回私人书架');await click('.modal .mod-cta');
    await until(()=>exists(personal)&&!exists(pub)&&exists('私人笔记/'+binding)&&read(personal).includes('私人笔记/'+binding),'private attachments');
    await visible(target(personal)+' .tc-book-format');
    await until(()=>exists('私人笔记/'+journalCover)&&!exists(journalCover)&&!exists(binding),'exclusive public assets removed');
    assert.equal(readFileSync(desktop.path('私人笔记/'+journalCover)).toString('base64'),journalArt);
    assert.ok(exists(cover),'shared cover remains available');
    await capture('v020-shelf-all');
    await click(`${target(personal)} .tc-book-title`);
    await wait(`app.workspace.activeLeaf.view.getState().card==='${personal}' && app.workspace.activeLeaf.view.containerEl.querySelector('.tc-reader-viewport h1')?.textContent==='海岸'`,'direct reading');
    await shelf();await click(`${target(personal)} .tc-book-cover`);
    await wait(`app.workspace.activeLeaf.view.getState().card==='${personal}' && app.workspace.getLeavesOfType('team-core-book-reader').filter(l=>l.view.getState().card==='${personal}').length===1`,'reuse existing reader');
  });
  await run('private-book-joint-share-from-shelf-and-retract-from-annotation-banner',async()=>{
    const pub='书库/《航海日志》.md',personal='私人笔记/'+pub;
    const priv='私人笔记/读书批注/《航海日志》- Reader.md',shared='书库/批注/《航海日志》- Reader.md';
    await click('.tc-reader:not(.is-pdf) [aria-label="关闭阅读"]');await shelf();
    await evaluate(`app.vault.createFolder('私人笔记/读书批注').then(()=>null)`);
    await create(priv,'---\ntype: book-annotation\nauthor: Reader\nbook: "[[私人笔记/书库/《航海日志》]]"\n---\n海岸笔记');
    await wait(`${q(target(personal)+' .tc-book-counts')}.textContent.includes('私人 1')`,'private annotation linked');
    await menu(personal,'共享我的批注到团队共读');await visible('.team-core-confirm-description');
    assert.match(await evaluate(`${q('.team-core-confirm-description')}.textContent`),/电子书和封面/);
    await click('.team-core-confirm-actions button:first-child');
    assert.ok(exists(priv)&&exists(personal)&&!exists(pub)&&!exists(shared));
    await menu(personal,'共享我的批注到团队共读',true);await click('.team-core-confirm-modal .mod-cta');
    await until(()=>exists(pub)&&exists(shared)&&!exists(personal)&&!exists(priv),'joint publication');
    assert.ok(exists(journalCover)&&exists(asset(logbook,'epub')));
    assert.doesNotMatch(read(shared)+read(pub),/私人笔记\//);
    await wait(`${q(target(pub)+' .tc-book-counts')}?.textContent.includes('共读 1')`,'public annotation linked');
    await menu(pub,'打开我的批注');
    const banner=q('.workspace-leaf.mod-active .tc-book-banner');
    await wait(`${banner}?.textContent.includes('撤回为私密') && ${banner}.dataset.path==='${pub}'`,'annotation banner');
    await evaluate(`[...${banner}.querySelectorAll('button')].find(b=>b.textContent==='撤回为私密').click()`);
    await click('.team-core-confirm-modal .mod-cta');
    await until(()=>exists(priv)&&!exists(shared)&&read(priv).includes('海岸笔记'),'banner retraction');
    await wait(`${banner}?.textContent.includes('共享到团队共读')`,'private banner');
    assert.ok(exists(pub)&&exists(journalCover));
  });
  await run('delete-book-cancel-and-preserve-shared-assets',async()=>{
    const pub='书库/《航海日志》.md',priv='私人笔记/读书批注/《航海日志》- Reader.md',binding=asset(logbook,'epub');
    const sibling='书库/共同阅读.md',article='书库/海岸书评.md';
    await create(sibling,`---\ntype: book\nebook: "[[${binding}]]"\n---\n`);
    await create(article,'[[书库/《航海日志》]]\n阅读感想');
    await shelf();await click(`${target(pub)} .tc-book-title`);
    await wait(`app.workspace.activeLeaf.view.getState().card==='${pub}' && app.workspace.activeLeaf.view.containerEl.querySelector('.tc-reader-viewport h1')?.textContent==='海岸'`,'reader opened');
    await shelf();await menu(pub,'删除书籍');await visible('.tc-book-cleanup input');
    assert.ok(await evaluate(`${q('.tc-book-cleanup input')}.checked`));
    assert.match(await evaluate(`${q('.team-core-confirm-description')}.textContent`),/公共书架.*航海日志/);
    await desktop.screenshot('desktop-v030-delete-book');
    await click('.team-core-confirm-actions button:first-child');assert.ok(exists(pub));
    await wait(`!${q('.team-core-confirm-modal')}`,'delete cancelled');
    await shelf();await click('.tc-books-layout button[aria-label="表格"]');await visible('tbody '+target(pub));
    await menu(pub,'删除书籍',true);await click('.team-core-confirm-modal .mod-cta');
    await until(()=>!exists(pub)&&!exists(journalCover),'only unreferenced cover deleted');
    await wait(`!${q(target(pub))} && !app.workspace.getLeavesOfType('team-core-book-reader').some(l=>l.getViewState().state.card==='${pub}')`,'removed card and reader');
    assert.ok(exists(binding)&&exists(sibling)&&read(priv).includes('海岸笔记')&&read(article).includes('阅读感想'));
    await menu(sibling,'删除书籍');await click('.tc-book-cleanup input');await click('.team-core-confirm-modal .mod-cta');
    await until(()=>!exists(sibling),'card only');assert.ok(exists(binding));
  });
  await run('live-roundtrip-rebind-import-and-conflict',async()=>{
    const automatic=await evaluate(`app.vault.getConfig('alwaysUpdateLinks')`);
    try {
      await evaluate(`app.vault.setConfig('alwaysUpdateLinks',false)`);
      assert.equal(await evaluate(`app.vault.getConfig('alwaysUpdateLinks')`),false);
      report.data.boundaries=await bookBoundaries(evaluate);
      assert.equal(report.data.boundaries.skippedLinkUpdates,3);
    } finally {await evaluate(`app.vault.setConfig('alwaysUpdateLinks',${JSON.stringify(automatic)})`)}
  });
  assert.deepEqual(desktop.consoleMessages, []);
} catch (error) { report.error(error); }
finally {
  await report.finish(desktop);
  server.closeAllConnections();
  server.close();
}
