import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createDesktop, createReport, desktopOptions, until } from './e2e/desktop.mjs';
import { readingRecord } from './e2e/reading-record.mjs';
import { fixtureEpub } from './e2e/epub-fixture.mjs';

const { values: options } = parseArgs({ options: desktopOptions });
if (options.help) {
  console.log('npm run e2e:annotations -- --allow-desktop [--report NEW_JSON]');
  process.exit(0);
}
const report = createReport('annotations',options);
const desktop = createDesktop(options,'annotations');
const card = '书库/《航海》.md';
const front = '---\ntype: book\ntitle: 航海\nebook: "[[assets/sea.epub]]"\n---\n';
const priv = '私人笔记/读书批注/《航海》- Alice.md';
const pub = '书库/批注/《航海》- Alice.md';
const peer = '书库/批注/《航海》- Bob.md';
// The chapter preserves a newline and six indentation spaces after the heading.
const teammate = `---\ntype: book-annotation\nbook: "[[书库/《航海》]]"\nauthor: Bob\n---\n## 海岸\n> 海岸\n<!-- team-core-loc: {"id":"peer","spine":0,"start":0,"end":2,"color":"pink","created":"2026-12-14"} -->\n队友想法\n<!-- team-core-end -->\n\n> 清洁文本\n<!-- team-core-loc: {"id":"quiet","spine":0,"start":9,"end":13,"color":"blue"} -->\n<!-- team-core-end -->\n`;
const exists = name => existsSync(desktop.path(name));
const read = name => readFileSync(desktop.path(name),'utf8');
try {
  const large=fixtureEpub({padding:9*1024*1024});
  const asset=`assets/tc-sha256-${createHash('sha256').update(large).digest('hex')}.epub`;
  const island='书库/《群岛》.md';
  desktop.put('私人笔记/'+asset,large);
  desktop.put('私人笔记/'+island,`---\ntype: book\ntitle: 群岛\nebook: "[[私人笔记/${asset}]]"\n---\n`);
  desktop.put('Start.md','# Start\n#海洋');desktop.put(card,front);desktop.put('assets/sea.epub',fixtureEpub());desktop.put(peer,teammate);
  const {evaluate,send} = await desktop.start({gitUsername:'Alice',aiBridgeEnabled:false,lazyAttachments:true});
  assert.equal(await desktop.version(),'1.15.1');
  const q = s=>`document.querySelector(${JSON.stringify(s)})`;
  const v = q('.tc-reader-viewport'), root = q('.tc-reader'), drawer = q('.tc-thoughts');
  const wait = (expr,label)=>until(()=>evaluate(expr),label,6000);
  const click = async s=>{await wait(`Boolean(${q(s)}?.getClientRects().length)`,s);await evaluate(`${q(s)}.click()`);};
  const btn = label=>click(`.tc-reader button[aria-label="${label}"]`);
  const chapter = text=>wait(`${v}?.querySelector('h1')?.textContent==='${text}'`,text);
  const open = async()=>{
    await evaluate(`app.commands.executeCommandById('team-core:open-bookshelf')`);
    await click(`.tc-book[data-path="${card}"] .tc-book-title`);
  };
  const select = async (start,end,whole=false)=>{
    const value = await evaluate(`(()=>{const a=${v}.querySelector('article');const p=[...a.querySelectorAll('p')].filter(p=>p.textContent.includes('章正文'));const r=document.createRange();
      if(${whole}){r.selectNodeContents(p[${start}]);r.setStart(p[${start}].firstChild,p[${start}].textContent.indexOf('岸边'));r.setEndAfter(p[${end}].lastChild)}
      else{r.setStart(p[${start}].firstChild,1);r.setEnd(p[${end}].lastChild,8)}
      const s=getSelection();s.removeAllRanges();s.addRange(r);return r.toString()})()`);
    await wait(`!${q('.tc-selection')}.hidden`,'selection tools');
    return value;
  };
  const key=async (key,code,modifiers=0)=>{for(const type of ['rawKeyDown','keyUp'])await send('Input.dispatchKeyEvent',{type,key,code:key,windowsVirtualKeyCode:code,modifiers});};
  const editorLayout=()=>evaluate(`(()=>{
    const d=${drawer}, rect=s=>d.querySelector(s).getBoundingClientRect(), panel=d.getBoundingClientRect();
    const box=rect('.tc-compose'), quote=rect('blockquote'), save=rect('.mod-cta'), hint=rect('.tc-compose-hint');
    const style=getComputedStyle(d.querySelector('.cm-line'));
    return {width:panel.width, height:panel.height, editor:box.height, scroller:rect('.cm-scroller').height,
      font:parseFloat(style.fontSize), line:parseFloat(style.lineHeight), quote:quote.height, indent:quote.left-box.left,
      gap:hint.top-box.bottom, bottom:panel.bottom-save.bottom, right:box.right-save.right, overflow:d.scrollWidth>d.clientWidth};
  })()`);
  const save = async text=>{
    await wait(`!!${drawer}.querySelector('.cm-content')`,'thought field');
    await evaluate(`${drawer}.querySelector('.cm-content').focus()`);
    if(text==='想法一'){
      await send('Input.insertText',{text:'- **海岸观察**'});await key('Enter',13,8);
      await send('Input.insertText',{text:'参考 [['});await wait(`!!${drawer}.querySelector('.tc-completions button')`,'links');
      assert.ok(await evaluate(`${drawer}.querySelector('.cm-content').innerText.includes('- 参考')`));
      await desktop.screenshot('v020-thought-editor');await key('Enter',13);
      await wait(`${drawer}.querySelector('.cm-content').innerText.includes(']]')`,'completion accepted');
      await send('Input.insertText',{text:' #海'});await wait(`${drawer}.querySelector('.tc-completions')?.textContent.includes('#海洋')`,'tag completion');
      await key('Enter',13);await wait(`${drawer}.querySelector('.cm-content')?.innerText.includes('#海洋')`,'tag accepted');
      await evaluate(`${drawer}.querySelector('.cm-content').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true,cancelable:true}))`);
      assert.ok(await evaluate(`!!${drawer}.querySelector('.cm-content')`));
    }
    await key('a',65,2);await send('Input.insertText',{text});
    await key('Enter',13);
    await wait(`!${drawer}.querySelector('.cm-content') && ${drawer}.textContent.includes(${JSON.stringify(text)})`,'saved thought');
  };
  const evidence = async()=>({private:exists(priv),public:exists(pub),notices:await desktop.notices(),reader:await evaluate(`(()=>{const v=${v},d=${drawer};return {chapter:v?.querySelector('h1')?.textContent,marks:v?.querySelectorAll('.tc-highlight').length,drawer:d?.textContent.slice(0,140),left:v?.scrollLeft}})()`)});
  const run = async (name,fn)=>{ await report.test(name,fn,evidence);if(!report.data.cases.at(-1).pass) throw new Error(`Prerequisite failed: ${name}`); };
  let excerpt;
  await run('cross-element-selection-defaults-to-private',async()=>{
    await evaluate('app.workspace.leftSplit.collapse();app.workspace.rightSplit.collapse()');
    await open();await chapter('海岸');
    const text = await evaluate(`${v}.querySelector('article').textContent`);
    excerpt = await select(0,1);
    await btn('绿色划线');
    await until(()=>exists(priv)&&read(priv).includes('team-core-loc:'),'private Markdown');
    assert.equal(exists(pub),false);
    assert.match(read(priv),/book: "\[\[书库\/《航海》\]\]"/);
    assert.match(read(priv),/author: "Alice"/);
    await wait(`${v}.querySelectorAll('mark.tc-ink-green').length===2`,'two text runs');
    assert.equal(await evaluate(`${v}.querySelector('article').textContent`),text);
    assert.equal(await evaluate(`[...${v}.querySelectorAll('mark')].map(m=>m.textContent).join('')`),excerpt);
    await click('.tc-highlight');
    assert.ok(await evaluate(`${drawer}.textContent.includes('🔒') && !${drawer}.textContent.includes('Bob')`));
    const rect=await evaluate(`${drawer}.getBoundingClientRect().toJSON()`);
    assert.ok(rect.width>=340 && rect.width<=360 && Math.abs(rect.right-await evaluate(`${root}.getBoundingClientRect().right`))<2);
    assert.ok(await evaluate(`${v}.getBoundingClientRect().right<=${drawer}.getBoundingClientRect().left`));
  });
  await run('focused-thought-editor-themes-fill-and-scroll',async()=>{
    await btn('关闭批注');await select(2,2,true);await btn('写想法');
    await wait(`${drawer}.querySelector('.cm-content')===document.activeElement`,'automatic editor focus');
    await send('Input.insertText',{text:'灯塔的光落在水面上，像是给小船画出了一条回家的路。'});
    await key('Enter',13,8);await key('Enter',13,8);
    await send('Input.insertText',{text:'再读这一段时，我注意到的是那道倒影。'});
    const layout=report.data.editor=await editorLayout();
    assert.ok(layout.editor>layout.height*.6 && layout.scroller>=layout.editor-3 && !layout.overflow,JSON.stringify(layout));
    assert.ok(layout.font>=14 && layout.font<=15 && Math.abs(layout.line/layout.font-1.65)<.05);
    assert.ok(Math.abs(layout.indent)<1 && layout.bottom<24 && Math.abs(layout.right)<2 && layout.gap<24);
    const theme=dark=>evaluate(`document.body.classList.replace('${dark?'theme-light':'theme-dark'}','${dark?'theme-dark':'theme-light'}')`);
    const original=await evaluate(`document.body.classList.contains('theme-dark')`);
    const colors=report.data.editorColors={};
    try {
      for(const mode of ['dark','light']){
        await theme(mode==='dark');
        await wait(`document.body.classList.contains('theme-${mode}') && ${drawer}.querySelector('.cm-focused .cm-cursor')?.offsetHeight>10 && getComputedStyle(${drawer}.querySelector('.cm-cursorLayer')).opacity==='1'`,'visible '+mode+' cursor');
        await desktop.screenshot(mode==='dark'?'v020-thought-editor-v2':'v020-thought-editor-light');
        const color=colors[mode]=await evaluate(`(()=>{const d=${drawer},c=getComputedStyle(d.querySelector('.cm-cursor'));return {caret:c.borderLeftColor,width:c.borderLeftWidth,background:getComputedStyle(d.querySelector('.tc-compose')).backgroundColor}})()`);
        assert.equal(color.width,'2px');
        const luminance=rgb=>rgb.match(/\d+/g).slice(0,3).map(n=>n/255).reduce((sum,c,i)=>sum+[.2126,.7152,.0722][i]*(c<=.04045?c/12.92:((c+.055)/1.055)**2.4),0);
        const [lo,hi]=[luminance(color.caret),luminance(color.background)].sort((a,b)=>a-b);
        assert.ok((hi+.05)/(lo+.05)>=3,JSON.stringify(color));
        await key('a',65,2);
        await wait(`!!${drawer}.querySelector('.cm-selectionBackground')`,'drawn selection');
        color.selection=await evaluate(`getComputedStyle(${drawer}.querySelector('.cm-selectionBackground')).backgroundColor`);
        assert.notEqual(color.selection,'rgba(0, 0, 0, 0)');
        await key('ArrowRight',39);
      }
    } finally { await theme(original); }
    assert.notEqual(colors.light.background,colors.dark.background);
    await send('Input.insertText',{text:'\n翻过这一页，海面又恢复了平静。'.repeat(48)});
    await wait(`${drawer}.querySelector('.cm-scroller').scrollTop>0`,'long thought scrolls inside CM6');
    assert.equal((await editorLayout()).bottom,layout.bottom);
    await btn('取消');await btn('关闭批注');await select(2,24,true);await btn('写想法');
    assert.ok(await evaluate(`(()=>{const b=${drawer}.querySelector('blockquote');return b.scrollHeight>b.clientHeight && b.clientHeight<=${drawer}.clientHeight*.28})()`));
    assert.ok((await editorLayout()).editor>=220);
    await btn('取消');assert.equal(read(priv).match(/team-core-loc:/g).length,1);
  });
  await run('edit-private-thought-and-overlay-public-team',async()=>{
    await btn('编辑想法');await save('想法一');
    await btn('编辑想法');await save('改后的想法');
    assert.ok(read(priv).includes('改后的想法')&&!read(priv).includes('想法一'));
    await btn('全队共读');
    await wait(`${drawer}.textContent.includes('队友想法') && ${v}.querySelector('h1 mark')?.getAttribute('aria-label')==='Bob'`,'public annotation');
    assert.equal(await evaluate(`${v}.querySelector('h1 mark').hasAttribute('title')`),false);
    assert.equal(await evaluate(`${drawer}.querySelectorAll('[aria-label="编辑想法"]').length`),1);
    assert.equal(await evaluate(`${v}.querySelector('.tc-peer-comment')?.textContent`),'海岸');
    assert.equal(await evaluate(`getComputedStyle(${v}.querySelector('.tc-peer-underline')).textDecorationLine`),'underline');
    assert.equal(await evaluate(`${drawer}.querySelectorAll('.tc-thought').length`),3);
    assert.ok(await evaluate(`${drawer}.getBoundingClientRect().bottom <= ${q('.tc-reader-bottom')}.getBoundingClientRect().top+1`),'drawer clears page controls');
    await desktop.screenshot('v020-team-reader');
    await btn('仅看带想法');
    assert.equal(await evaluate(`${drawer}.querySelectorAll('.tc-thought').length`),2);
    assert.equal(await evaluate(`!!${v}.querySelector('.tc-peer-comment.tc-peer-underline .tc-peer-bubble') && !${v}.querySelector('.tc-peer-underline:not(.tc-peer-comment)')`),true);
    await btn('仅看带想法');
    await btn('仅看自己');
    assert.equal(await evaluate(`${v}.querySelector('h1 mark')===null && !${drawer}.textContent.includes('Bob')`),true);
  });
  await run('share-and-append-public-thought-in-next-chapter',async()=>{
    await btn('共享我的批注到团队共读');await click('.team-core-confirm-modal .mod-cta');
    await until(()=>!exists(priv)&&exists(pub)&&read(pub).includes('改后的想法'),'public rename');
    await btn('关闭批注');await btn('目录');await click('.tc-reader-toc ol ol button');await chapter('远航');
    await select(73,73);await btn('写想法');await save('第二条');
    assert.ok(!exists(priv)&&read(pub).includes('第二条'));
    assert.deepEqual(read(pub).match(/^authors:.*$/gm),['authors: ["Alice"]']);
    assert.equal(read(pub).match(/team-core-loc:/g).length,2);
  });
  await run('drawer-jumps-between-chapters-and-retracts',async()=>{
    await btn('定位原文');await chapter('海岸');
    await wait(`!!${v}.querySelector('.tc-highlight')`,'restored highlight');
    await btn('批注');await btn('撤回私密');await click('.team-core-confirm-modal .mod-cta');
    await until(()=>exists(priv)&&!exists(pub)&&read(priv).includes('第二条'),'private rename');
    await btn('关闭批注');await btn('关闭阅读');
    await wait(`!${root}`,'closed reader');
  });
  await run('banner-resumes-chapter-counts-public-only-and-drafts-own-annotations',async()=>{
    await evaluate(`app.workspace.getLeaf('tab').openFile(app.vault.getFileByPath('${card}'))`);
    const banner='.workspace-leaf.mod-active .tc-book-banner';
    await wait(`${q(banner)}?.textContent.includes('共读 1 人 · 1 条想法')`,'public stats');
    assert.match(await evaluate(`${q(banner+' .tc-book-resume')}.textContent`),/^继续阅读（上次进度 \d+%）$/);
    await desktop.screenshot('v020-book-banner');
    await click(`${banner} [aria-label="写关联长文"]`);
    await click('.team-core-book-form .team-core-book-actions button:first-child');
    await click(`${banner} [aria-label="从批注起草长文"]`);
    assert.equal(await evaluate(`${q('.team-core-book-form [name=title]')}.value`),'《航海》读书笔记');
    await click('.team-core-book-form .team-core-book-actions button:first-child');
    await click(`${banner} .tc-book-resume`);
    await chapter('海岸');
    await btn('批注');await btn('从批注起草长文');
    await desktop.screenshot('v020-article-draft');
    const draft='书库/长文/《航海》读书笔记.md';
    await click('.team-core-book-form .mod-cta');
    // The active file changes before Obsidian installs the editor's history field.
    await wait(`app.workspace.getActiveFile()?.path==='${draft}' && app.workspace.activeLeaf.view.editor?.getValue().includes('第二条')`,'draft editor loaded');
    const text=read(draft);
    assert.ok(text.includes('book: "[[书库/《航海》]]"'));
    assert.match(text,/## 海岸\s+> [\s\S]*改后的想法\s+## 远航\s+> [\s\S]*第二条/);
    assert.doesNotMatch(text,/team-core-(loc|end)|队友想法|Bob/);
    assert.equal(read(card),front);assert.equal(read(peer),teammate);
    assert.equal(await evaluate(`!!${q(banner)}`),false);
    await evaluate(`app.workspace.activeLeaf.detach()`);
    await btn('关闭批注');await btn('关闭阅读');
    await wait(`!${root}`,'reader closed');
  });
  await run('markdown-editor-command-opens-book-and-focuses-range',async()=>{
    await evaluate(`app.workspace.getLeaf('tab').openFile(app.vault.getFileByPath('${priv}'),{state:{mode:'source'}})`);
    await wait(`app.workspace.activeLeaf.view.editor?.getValue().includes('第二条')`,'source editor');
    await evaluate(`(()=>{const ed=app.workspace.activeLeaf.view.editor;ed.setCursor(ed.offsetToPos(ed.getValue().indexOf('第二条')));app.commands.executeCommandById('team-core:jump-to-book-annotation')})()`);
    await chapter('远航');
    await wait(`(()=>{const v=${v},m=v.querySelector('mark.tc-highlight');if(!m)return false;const r=m.getBoundingClientRect(),b=v.getBoundingClientRect();return v.scrollLeft>0&&r.left>=b.left-1&&r.left<b.right})()`,'target on screen');
  });
  await run('mobile-full-notes-drawer-and-delete-one-record',async()=>{
    try {
      await send('Emulation.setDeviceMetricsOverride',{width:390,height:800,deviceScaleFactor:1,mobile:false});
      await wait(`innerWidth===390&&${v}.clientWidth>340 && ${root}.classList.contains('is-immersive')`,'narrow immersive view');
      await evaluate(`${v}.dispatchEvent(new MouseEvent('click',{clientX:195,clientY:400}))`);
      await wait(`!!${q('.tc-thumb [aria-label="批注"]')}?.offsetHeight`,'center tap exposes notes');
      await btn('批注');
      const layout=await evaluate(`(()=>{const d=${drawer},r=d.getBoundingClientRect();return {width:r.width,top:r.top,bottom:r.bottom,footer:${q('.tc-thumb')}.getBoundingClientRect().top,scrollWidth:d.scrollWidth,targets:[...d.querySelectorAll('button:not(.tc-quote)')].map(b=>[b.offsetWidth,b.offsetHeight]),tools:[...d.querySelectorAll('.tc-thought-tools button')].map(b=>b.offsetTop)}})()`);
      report.data.narrow=layout;
      await desktop.screenshot('v020-annotations-390');
      assert.ok(layout.width===390 && layout.top===0 && layout.bottom===layout.footer && layout.footer<800 && layout.scrollWidth<=390,JSON.stringify(layout));
      assert.equal(layout.tools.length,3);
      assert.equal(new Set(layout.tools).size,1);
      assert.deepEqual(await evaluate(`[...${drawer}.querySelectorAll('.tc-notes-chapter')].map(el=>el.textContent)`),['海岸 · 1','远航 · 1']);
      assert.ok(await evaluate(`${v}.clientWidth>340`));
      assert.ok(layout.targets.every(([w,h])=>w>=28&&h>=28),JSON.stringify(layout));
      await btn('编辑想法');
      const mobile=report.data.narrowEditor=await editorLayout();
      assert.ok(!mobile.overflow && mobile.editor>mobile.height*.4 && mobile.bottom<24 && mobile.right<2,JSON.stringify(mobile));
      await desktop.screenshot('v020-thought-editor-390');await btn('取消');
      await btn('共享我的批注到团队共读');
      await wait(`(()=>{const b=${q('.team-core-confirm-modal .mod-cta')};if(!b)return false;const r=b.getBoundingClientRect();return b.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))})()`,'share confirmation above narrow reader');
      await click('.team-core-confirm-actions button:first-child');
      await wait(`${drawer}.getClientRects().length>0`,'return after cancelling share');
      assert.ok(exists(priv)&&!exists(pub));
      await btn('从批注起草长文');
      await wait(`(()=>{const b=${q('.team-core-book-form .mod-cta')};if(!b)return false;const r=b.getBoundingClientRect();return b.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))})()`,'draft modal above narrow reader');
      await desktop.screenshot('v020-article-draft-390');
      await click('.team-core-book-form .team-core-book-actions button:first-child');
      await wait(`${drawer}.getClientRects().length>0`,'return to narrow drawer');
      await btn('删除批注');await btn('确认删除');
      await until(()=>{
        const snapshot=read(priv);
        return snapshot.includes('第二条') && !snapshot.includes('改后的想法') && (snapshot.match(/team-core-loc:/g)??[]).length===1;
      },'one record remains');
      assert.equal(read(card),front);assert.equal(read(peer),teammate);
    } finally {await send('Emulation.clearDeviceMetricsOverride');}
    await btn('关闭批注');await btn('关闭阅读');
  });
  await run('joint-share-retargets-open-reader-range-requests-and-progress',async()=>{
    const shared='书库/批注/《群岛》- Alice.md';
    await evaluate(`app.commands.executeCommandById('team-core:open-bookshelf')`);
    await click(`.tc-book[data-path="私人笔记/${island}"] .tc-book-title`);await chapter('海岸');
    await select(0,1);await btn('绿色划线');await btn('批注');
    await btn('共享我的批注到团队共读');await click('.team-core-confirm-modal .mod-cta');
    await until(()=>exists(shared)&&exists(asset)&&!exists('私人笔记/'+asset),'private EPUB moved');
    await wait(`app.workspace.activeLeaf.view.getState().path==='${asset}' && app.workspace.activeLeaf.view.getState().card==='${island}' && !!${drawer}.querySelector('[aria-label="撤回私密"]')`,'reader uses published binding');
    await btn('目录');await click('.tc-reader-toc ol ol button');await chapter('远航');
    await select(1,1);await btn('蓝色划线');
    await until(()=>read(shared).match(/team-core-loc:/g)?.length===2,'continue annotating published book');
    await btn('关闭阅读');
    await until(()=>readingRecord(desktop,asset)?.spineIndex===1,'published progress');
    assert.doesNotMatch(read(island),/^reading_/m);
    assert.doesNotMatch(read(shared),/私人笔记\//);
  });
  assert.deepEqual(desktop.consoleMessages,[]);
} catch(error) {report.error(error);}
finally {await report.finish(desktop);}
