import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createDesktop, createReport, desktopOptions, until } from './e2e/desktop.mjs';
import { fixtureEpub } from './e2e/epub-fixture.mjs';
import { fixturePdf } from './e2e/pdf-fixture.mjs';

const { values: options } = parseArgs({options: desktopOptions});
const desktop = createDesktop(options,'reading-ledger');
const report = createReport('reading-ledger',options);
const ledger = '私人笔记/阅读记录.md';
const book = '书库/群岛航行记.md';
const block = source => '```team-core-reading\n'+source+'\n```\n';
const stamp = (day,hour,minute) => new Date(2026,11,day,hour,minute).getTime();
const records = {
  'assets/islands.epub': {card:'书库/旧书名.md',title:'旧书名',spineIndex:1,spineCount:2,ratio:.42,minutes:135,updatedAt:stamp(20,19,40)},
  '建筑的永恒之道.pdf': {page:128,pageCount:304,ratio:.4,minutes:216,updatedAt:stamp(19,21,15)},
  '私人笔记/草木手记.epub': {spineIndex:4,spineCount:18,ratio:.5,minutes:48,updatedAt:stamp(18,8,9)},
  '海洋图志.pdf': {page:11,pageCount:12,ratio:.2,minutes:104,updatedAt:stamp(16,16,32)}
};
const original = '---\ntype: reading-ledger\n---\n\n'+block(JSON.stringify(records))+'\n';
try {
  desktop.put('Start.md','# Start');
  desktop.put('assets/islands.epub',fixtureEpub());
  desktop.put('海洋图志.pdf',fixturePdf());
  desktop.put(book,'---\ntype: book\ntitle: 群岛航行记\nebook: "[[assets/islands.epub]]"\n---\n');
  desktop.put(ledger,original);
  desktop.put('损坏.md',block('{bad')+block(JSON.stringify({'bad.pdf':{minutes:1,title:'<img src=x onerror=alert(1)>'}})));
  const {evaluate} = await desktop.start({aiBridgeEnabled:false,readingPreferences:{mode:'scrolled'}});
  const wait=(expr,label)=>until(()=>evaluate(expr),label,8500);
  const active='.workspace-leaf.mod-active';
  const q=selector=>`document.querySelector(${JSON.stringify(active+' '+selector)})`;
  const open=async(file,mode)=>{
    await evaluate(`(async()=>{const leaf=app.workspace.getLeaf('tab');await leaf.openFile(app.vault.getFileByPath(${JSON.stringify(file)}),{state:{mode:'${mode}',source:false}});app.workspace.setActiveLeaf(leaf);return true})()`);
    await wait(`app.workspace.getActiveFile()?.path===${JSON.stringify(file)}`,'open '+file);
  };
  const check=async selector=>{
    await wait(`${q(selector+' button.tc-ledger-title')}?.textContent==='群岛航行记'`,'render '+selector);
    const text=await evaluate(`${q(selector)}.innerText`);
    assert.doesNotMatch(text,/team-core-reading|spineIndex|updatedAt|assets\/|pageCount/);
    for(const fragment of ['共 4 本','累计 8 小时 23 分','第 128/304 页','42%','第 5/18 章','25%','2 小时 15 分','2026-12-20 19:40']) assert.ok(text.includes(fragment),fragment);
  };
  await report.test('reading-mode-cards-and-sort',async()=>{
    await open(ledger,'preview');
    await check('.markdown-preview-view');
    await desktop.screenshot('desktop-v034-reading-ledger-cards');
    for(const [index,title] of [[2,'海洋图志'],[3,'建筑的永恒之道'],[1,'群岛航行记']]){
      await evaluate(`${q('.tc-ledger-sort button:nth-child('+index+')')}.click()`);
      assert.equal(await evaluate(`${q('.tc-ledger-title')}.textContent`),title);
    }
    assert.equal(readFileSync(desktop.path(ledger),'utf8'),original);
    await evaluate(`${q('button.tc-ledger-title')}.click()`);
    await wait(`app.workspace.getActiveFile()?.path==='${book}'`,'linked book card');
  });
  await report.test('live-preview-narrow-layout-and-resume',async()=>{
    await open(ledger,'source');
    await check('.is-live-preview');
    const dark=await evaluate(`document.body.classList.contains('theme-dark')`);
    await evaluate(`document.body.classList.replace('${dark?'theme-dark':'theme-light'}','${dark?'theme-light':'theme-dark'}')`);
    await desktop.screenshot('desktop-v034-reading-ledger-live');
    const root=q('.is-live-preview .tc-ledger');
    assert.ok(await evaluate(`(()=>{const el=${root};el.style.width='290px';return el.scrollWidth<=el.clientWidth+1 && el.querySelectorAll('.tc-ledger-card')[1].offsetTop>el.querySelector('.tc-ledger-card').offsetTop})()`));
    await evaluate(`${q('.is-live-preview .tc-ledger-resume')}.click()`);
    await wait(`app.workspace.activeLeaf.getViewState().state?.card==='${book}' && ${q('.tc-reader article[data-spine="1"] h1')}?.textContent==='远航'`,'resume second chapter');
    await wait(`(()=>{const v=${q('.tc-reader-viewport')},a=v?.querySelector('article[data-spine="1"]');return !!a && Math.abs((v.scrollTop-a.offsetTop)/(a.offsetHeight-v.clientHeight)-.42)<.015})()`,'resume chapter offset');
  },()=>evaluate(`({path:app.workspace.getActiveFile()?.path,state:app.workspace.activeLeaf.getViewState(),text:${q('.view-content')}?.innerText.slice(0,600)})`));
  await report.test('standalone-pdf-resumes-without-card',async()=>{
    await open(ledger,'preview');
    await wait(`!!${q('.tc-ledger-card')}`,'PDF ledger');
    await evaluate(`[...${q('.tc-ledger')}.querySelectorAll('.tc-ledger-card')].find(el=>el.innerText.includes('海洋图志')).querySelector('.tc-ledger-resume').click()`);
    await wait(`app.workspace.activeLeaf.getViewState().state?.card==='' && ${q('.tc-pdf-page[data-page="11"][data-ready="true"] canvas')} && ${q('.tc-reader-bottom span')}?.textContent.startsWith('11 / 12')`,'resume PDF on page 11');
  });
  await report.test('damaged-data-message-and-literal-title',async()=>{
    await open('损坏.md','preview');
    await wait(`${q('.tc-ledger-message')}?.innerText.includes('源码模式') && !!${q('.tc-ledger-title')}`,'friendly warning');
    assert.equal(await evaluate(`${q('.tc-ledger-title')}.textContent`),'<img src=x onerror=alert(1)>');
    assert.equal(await evaluate(`!!${q('.tc-ledger img')}`),false);
  });
  assert.deepEqual(desktop.consoleMessages,[]);
} catch(error) { report.error(error); }
finally { await report.finish(desktop); }
