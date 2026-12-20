import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createDesktop, createReport, desktopOptions, until } from './e2e/desktop.mjs';

const { values: options } = parseArgs({ options: desktopOptions });
if (options.help) {
  console.log('npm run e2e:views -- --allow-desktop [--obsidian EXE] [--temp-root DIR] [--keep] [--report NEW_JSON]');
  process.exit(0);
}

const report = createReport('views', options);
const desktop = createDesktop(options, 'views');
const board = 'Board.md';
const outline = 'Outline.md';
const emptyOutline = 'Empty outline.md';
const publicPath = 'Samples/公开Fixture节点.md';
const privatePath = '私人笔记/私有Fixture节点.md';
const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJvoAAAAASUVORK5CYII=';
const boardText = '---\nkanban-plugin: board\n---\n\n## 待办\n\n- [ ] 原始卡片\n\n## 完成\n\n- [x] 保留卡片\n';
const outlineText = '---\nfixture: preserved\n---\n\n# 标题甲\n\n原始正文。\n\n## 子标题\n\n子节点正文。\n\n# 标题乙\n\n相邻节点正文。\n';
const read = file => readFileSync(desktop.path(file), 'utf8').replace(/\r\n/g, '\n');
const evidence = (...paths) => () => ({ files: Object.fromEntries(paths.map(path => [path, read(path)])) });

try {
  desktop.put('Start.md', '# Views Fixture\n');
  desktop.put(board, boardText);
  const broken = boardText+'\n%% kanban:settings\n```\n{broken}\n```\n%%\n';
  desktop.put('Broken.md',broken);
  desktop.put(outline, outlineText);
  desktop.put(emptyOutline, '正文没有标题。\n');
  desktop.put(publicPath, '# Public node\n');
  desktop.put(privatePath, '# Private node\n');
  desktop.put('Books/航海.md','---\ntype: book\nebook: "[[assets/sea.epub]]"\n---\n');
  desktop.put('Reading.md','---\nkanban-plugin: board\n---\n\n## 在读\n\n- [ ] [[Books/航海]]\n- [ ] [[Outline]]\n\n## 读完\n');
  const { evaluate, send } = await desktop.start({ aiBridgeEnabled: false,readingProgress:{'assets/sea.epub':{spineIndex:1,spineCount:4,ratio:.52,updatedAt:1}} });
  const q = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const visible = (selector, label = selector) => until(() => evaluate(`Boolean(${q(selector)}?.getClientRects().length)`), label);
  const click = async selector => {
    await visible(selector);
    assert.equal(await evaluate(`(()=>{const el=${q(selector)};if(!el)return false;el.click();return true})()`), true, selector);
  };
  const command = async id => assert.equal(await evaluate(`app.commands.executeCommandById(${JSON.stringify(`team-core:${id}`)})`), true, id);
  const openNote = async (path, expectedType = 'markdown') => {
    const state = JSON.stringify({ type: 'markdown', active: true, state: { file: path, mode: 'source' } });
    await evaluate(`(async()=>{const leaf=app.workspace.getLeaf(false);await leaf.setViewState(${state});app.workspace.setActiveLeaf(leaf,{focus:true});return null})()`);
    await until(() => evaluate(`app.workspace.getActiveFile()?.path===${JSON.stringify(path)} && ${expectedType ? `app.workspace.activeLeaf?.view.getViewType()===${JSON.stringify(expectedType)}` : 'true'}`), `open ${path}`);
  };
  const enter = async () => {
    const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
  };
  const escape = async () => {
    const key = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 };
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
  };
  const editorFocus = selector => until(() => evaluate(`${q(selector)}===document.activeElement`), `focus ${selector}`);
  const dblclick = async selector => {
    await visible(selector);
    await evaluate(`${q(selector)}.dispatchEvent(new MouseEvent('dblclick',{ bubbles:true }));null`);
  };

  await report.test('tools-menu-fuzzy-search-renders-matching-actions', async () => {
    await command('open-tools-menu');
    const input = '.modal-container .prompt-input';
    await visible(input, 'tools menu search input');
    const allItems = () => evaluate(`[...document.querySelectorAll('.modal-container .suggestion-item')].map(el=>el.textContent.trim())`);
    const before = await allItems();
    assert.ok(before.some(text => text.includes('生成知识库 AI 规范与目录级配置')));
    assert.ok(before.some(text => text.includes('重置私人笔记并重新同步')));
    await evaluate(`(()=>{const input=${q(input)};input.value='diagnostics';input.dispatchEvent(new Event('input',{bubbles:true}))})()`);
    await until(async () => (await allItems()).some(text => text.includes('导出诊断日志')), 'fuzzy-matched diagnostic actions');
    const matching = await allItems();
    assert.ok(matching.every(text => /诊断|diagnostics/i.test(text)));
    assert.ok(matching.some(text => text.includes('复制诊断信息')));
    await escape();
    await until(() => evaluate(`!document.querySelector('.modal-container')`), 'tools menu closed');
  });

  await report.test('kanban-invalid-footer-reverts-layout-and-allows-source-repair',async()=>{
    await openNote('Broken.md',null);
    await click('.workspace-leaf.mod-active .team-core-kanban-collapse-btn');
    assert.equal(await evaluate(`document.querySelectorAll('.team-core-kanban-lane.is-collapsed').length`),0);
    await click('.workspace-leaf.mod-active [aria-label="以 Markdown 原文打开"]');
    await visible('.workspace-leaf.mod-active .markdown-source-view');
    await evaluate(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(null))))`);
    assert.equal(await evaluate(`app.workspace.activeLeaf.view.getViewType()`),'markdown');
    assert.equal(read('Broken.md'),broken);
  },evidence('Broken.md'));

  await report.test('kanban-board-list-table-persist', async () => {
    // Board frontmatter can make Obsidian open the Kanban view automatically.
    await openNote(board, null);
    await command('open-kanban');
    await visible('.team-core-kanban-body.mode-board');
    for (const [mode, label] of [['list', '列表视图'], ['table', '表格视图'], ['board', '看板视图']]) {
      const toggle = '.workspace-leaf.mod-active [aria-label^="切换视图形态"]';
      await click(toggle);
      await until(() => evaluate(`(()=>{const item=[...document.querySelectorAll('.menu-item')].find(el=>el.querySelector('.menu-item-title')?.textContent.trim()===${JSON.stringify(label)});if(!item)return false;item.click();return true})()`), `Kanban menu ${label}`);
      await visible(`.team-core-kanban-body.mode-${mode}`);
      await until(() => read(board).includes(`kanban-plugin: ${mode}\n`), `persist Kanban ${mode}`);
      assert.match(read(board), /## 待办\s+- \[ \] 原始卡片\s+## 完成\s+- \[x\] 保留卡片/);
    }
  }, evidence(board));

  await report.test('kanban-open-mode-round-trip-in-markdown',async()=>{
    await click('.workspace-leaf.mod-active [aria-label="以 Markdown 原文打开"]');
    await visible('.workspace-leaf.mod-active .team-core-switch-kanban-action');
    assert.match(read(board),/"team-core-open-mode":"markdown"/);
    await openNote('Start.md');await openNote(board);
    await click('.workspace-leaf.mod-active [aria-label="切换为看板视图"]');
    await visible('.team-core-kanban-body.mode-board');
    assert.match(read(board),/"team-core-open-mode":"kanban"/);
  },evidence(board));

  await report.test('kanban-native-card-editor-and-cross-lane-drop', async () => {
    const card = '.team-core-kanban-lane:first-child .team-core-kanban-card';
    const editor = '.team-core-kanban-native-editor .cm-content[contenteditable=true]';
    await dblclick(card);
    await editorFocus(editor);
    await send('Input.insertText', { text: '已编辑' });
    await enter();
    await until(() => read(board).includes('原始卡片已编辑'), 'persist native card edit');
    await visible(card);
    assert.equal(await evaluate(`(()=>{
      const card=${q(card)};
      const lane=${q('.team-core-kanban-lane:nth-child(2) .team-core-kanban-cards')};
      if(!card || !lane)return false;
      const dataTransfer=new DataTransfer();
      const init={bubbles:true,cancelable:true,dataTransfer};
      card.dispatchEvent(new DragEvent('dragstart',init));
      lane.dispatchEvent(new DragEvent('dragover',init));
      lane.dispatchEvent(new DragEvent('drop',init));
      card.dispatchEvent(new DragEvent('dragend',init));
      return true;
    })()`), true);
    await until(() => /## 待办\s+## 完成\s+- \[x\] 保留卡片\s+- \[ \] 原始卡片已编辑/.test(read(board)), 'persist cross-lane drop');
    assert.equal(await evaluate(`document.querySelectorAll('.team-core-kanban-lane:nth-child(2) .team-core-kanban-card').length`), 2);
  }, evidence(board));

  const list = lane => `.team-core-kanban-lane:nth-child(${lane}) .team-core-kanban-cards`;
  const point = (selector, fx = 0.4, fy = 0.5) => evaluate(`(()=>{const r=${q(selector)}.getBoundingClientRect();return {x:r.left+r.width*${fx},y:r.top+r.height*${fy}}})()`);
  const mouse = (type, point) => send('Input.dispatchMouseEvent', { type, ...point, button:'left', buttons:type==='mouseReleased'?0:1, clickCount:1 });
  const slot = '.team-core-kanban-card-placeholder';
  const floating = 'body > .team-core-kanban-card.is-card-floating';
  await report.test('kanban-pointer-threshold-flip-escape-and-drop-at-end', async () => {
    const before = read(board);
    const start = await point(`${list(2)} > :first-child`);
    const end = await point(`${list(2)} > :last-child`, 0.4, 0.9);
    await mouse('mousePressed',start);
    await mouse('mouseMoved',{x:start.x+4,y:start.y});
    assert.equal(await evaluate(`!!${q(floating)}`),false);
    await mouse('mouseMoved',end);
    await visible(floating);
    await visible(`${list(2)} > ${slot}:last-child`);
    assert.equal(await evaluate(`${q(list(2)+' > :first-child')}.getAnimations().some(a=>a.effect.getTiming().duration===200)`),true);
    await escape();
    await mouse('mouseReleased',end);
    assert.equal(await evaluate(`!!${q(floating+','+slot)}`),false);
    assert.equal(await evaluate(`${q(list(2)+' > :first-child')}.textContent.includes('保留卡片')`),true);
    assert.equal(read(board),before);
    await mouse('mousePressed',start);
    await mouse('mouseMoved',end);
    await mouse('mouseReleased',end);
    await until(()=>/## 完成\s+- \[ \] 原始卡片已编辑\s+- \[x\] 保留卡片/.test(read(board)), 'pointer drop into final gap');
  },evidence(board));
  await report.test('kanban-pointer-cross-lane-into-empty-column', async () => {
    const start = await point(`${list(2)} > :first-child`);
    const end = await point(list(1));
    await mouse('mousePressed',start);
    await mouse('mouseMoved',end);
    await visible(`${list(1)} > ${slot}`);
    await mouse('mouseReleased',end);
    await until(()=>/## 待办\s+- \[ \] 原始卡片已编辑\s+## 完成\s+- \[x\] 保留卡片/.test(read(board)), 'pointer cross-lane persisted');
    assert.equal(await evaluate(`!!${q(floating+','+slot)}`),false);
  },evidence(board));
  await report.test('kanban-pointer-autoscroll-while-held-at-edges', async () => {
    const rows = Array.from({length:30},(_,i)=>`- [ ] 任务 ${i}`).join('\n');
    const content = '---\nkanban-plugin: board\n---\n\n'+Array.from({length:6},(_,i)=>`## 列${i}\n\n${rows}\n`).join('\n');
    await evaluate(`app.vault.create('Scroll.md',${JSON.stringify(content)}).then(()=>null)`);
    await openNote('Scroll.md',null);
    await command('open-kanban');
    await visible(`${list(1)} > :nth-child(30)`);
    const body = '.team-core-kanban-body.mode-board';
    const start = await point(`${list(1)} > :first-child`);
    const bottom = await point(list(1),0.4,0.98);
    const right = await point(body,0.99);
    await mouse('mousePressed',start);
    try {
      await mouse('mouseMoved',bottom);
      await until(()=>evaluate(`${q(list(1))}.scrollTop>35`),'vertical autoscroll');
      await mouse('mouseMoved',right);
      await until(()=>evaluate(`${q(body)}.scrollLeft>35`),'horizontal autoscroll');
    } finally {
      await escape();
      await mouse('mouseReleased',right);
    }
    assert.equal(read('Scroll.md'),content);
  });

  await report.test('kanban-book-progress-and-stripe-dot-color-picker', async () => {
    await openNote('Reading.md',null);
    await command('open-kanban');
    await visible('.tc-kanban-reading');
    assert.deepEqual(await evaluate(`[...document.querySelectorAll('.tc-kanban-reading')].map(el=>el.textContent)`),['📖 38%']);
    const readingBar='.team-core-kanban-note-tracker.is-book .team-core-kanban-progress-bar';
    await visible(readingBar);
    const bar=await evaluate(`(()=>{const b=${q(readingBar)},f=b.querySelector('.team-core-kanban-progress-fill');return {width:b.getBoundingClientRect().width,fill:f.getBoundingClientRect().width,percent:b.getAttribute('aria-valuenow')}})()`);
    assert.equal(bar.percent,'38');
    assert.ok(bar.width>0 && Math.abs(bar.fill/bar.width-.38)<.005,JSON.stringify(bar));
    await desktop.screenshot('v020-kanban-book-progress');
    await desktop.screenshot('m5-kanban');
    for (const [selector,color] of [['.team-core-kanban-color-stripe','#3b82f6'],['.team-core-kanban-color-button','#ec4899']]) {
      const p=await point(selector);
      await mouse('mousePressed',p);await mouse('mouseReleased',p);
      await click(`.team-core-kanban-color-picker:popover-open [aria-label="${color}"]`);
      await until(()=>read('Reading.md').includes(color),'persist lane color');
      assert.equal(await evaluate(`!!document.querySelector('.is-lane-floating')`),false);
      assert.ok(read('Reading.md').includes('[[Books/航海]]'));
      assert.doesNotMatch(read('Reading.md'),/38%/);
    }
  },evidence('Reading.md'));

  await report.test('vault-mindmap-search-and-private-visibility', async () => {
    await command('open-mindmap');
    const input = '.team-core-mindmap-search';
    const matched = '.team-core-mindmap-node.is-matched .team-core-mindmap-label';
    const all = '.team-core-mindmap-node .team-core-mindmap-label';
    const labels = selector => evaluate(`[...document.querySelectorAll(${JSON.stringify(selector)})].map(el=>el.textContent)`);
    const search = value => evaluate(`(()=>{const input=${q(input)};input.focus();input.value=${JSON.stringify(value)};input.dispatchEvent(new Event('input',{bubbles:true}));return null})()`);
    await visible(input);
    const expand = '.team-core-mindmap-btn[aria-label="全部展开"]';
    const toggle = '.team-core-mindmap-btn[aria-label*="显示私人笔记"]';
    await click(expand);
    assert.ok((await labels(all)).includes('公开Fixture节点'));
    assert.ok(!(await labels(all)).includes('私有Fixture节点'));
    await search('公开Fixture节点');
    assert.deepEqual(await labels(matched), ['公开Fixture节点']);
    const transform = () => evaluate(`${q('.team-core-mindmap-layer')}.getAttribute('transform')`);
    const before = await transform();
    await enter();
    assert.notEqual(await transform(), before, 'Enter centers the search result');
    await search('私有Fixture节点');
    assert.deepEqual(await labels(matched), []);
    await click(toggle);
    assert.deepEqual(await labels(matched), ['私有Fixture节点']);
    await click(toggle);
    assert.deepEqual(await labels(matched), []);
    assert.ok(!(await labels(all)).includes('私有Fixture节点'));
    assert.equal(read(publicPath), '# Public node\n');
    assert.equal(read(privatePath), '# Private node\n');
  }, evidence(publicPath, privatePath));

  await report.test('outline-markdown-round-trip-and-native-heading-edit', async () => {
    await openNote(outline);
    await command('toggle-outline-mindmap');
    const switcher = '.team-core-om-switch-btn';
    const title = '.team-core-om-heading-title';
    const editor = '.team-core-om-inline-editor .cm-content[contenteditable=true]';
    await visible(switcher);
    const headings = () => evaluate(`[...document.querySelectorAll('${title}')].map(el=>el.textContent)`);
    const expectedHeadings = ['标题甲', '子标题', '标题乙'];
    await until(async () => (await headings()).join('\n') === expectedHeadings.join('\n'), 'outline headings rendered');
    await click(switcher);
    const markdown = () => until(() => evaluate(`app.workspace.activeLeaf?.view.getViewType()==='markdown' && app.workspace.activeLeaf.view.file?.path===${JSON.stringify(outline)} && app.workspace.activeLeaf.view.editor?.getValue().includes('相邻节点正文。') && !${q(switcher)}`), 'outline switched back to Markdown');
    await markdown();
    assert.equal(read(outline), outlineText);
    await command('toggle-outline-mindmap');
    await until(async () => (await headings()).join('\n') === expectedHeadings.join('\n'), 'outline headings after reopening');
    assert.equal(await evaluate(`(()=>{
      const heading=[...document.querySelectorAll('${title}')].find(el=>el.textContent==='标题乙');
      if(!heading)return false;
      heading.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));
      return true;
    })()`), true);
    await editorFocus(editor);
    await send('Input.insertText', { text: '新增内容。' });
    await enter();
    await until(() => read(outline).includes('相邻节点正文。新增内容。'), 'persist native outline edit');
    await click(switcher);
    await markdown();
    assert.equal(read(outline), outlineText.replace('相邻节点正文。', '相邻节点正文。新增内容。'));
  }, evidence(outline));

  const exportButton = '.team-core-om-tool-btn[aria-label="导出大纲导图为高清 SVG"]';
  const captureExport = (attemptWhileLoading = false) => evaluate(`(async()=>{
      const original=HTMLAnchorElement.prototype.click;
      let captured;
      HTMLAnchorElement.prototype.click=function(){
        if(this.download?.endsWith('.svg') && this.href.startsWith('blob:')){
          const filename=this.download;
          captured=fetch(this.href).then(async r=>({filename,mime:r.headers.get('content-type'),svg:await r.text()}));
        }
      };
      const button=${q(exportButton)};
      try {
        button.click();
        if (${attemptWhileLoading}) button.dispatchEvent(new MouseEvent('click',{bubbles:true}));
      } finally { HTMLAnchorElement.prototype.click=original; }
      const result=await captured;
      if(!result)return null;
      const xml=new DOMParser().parseFromString(result.svg,'image/svg+xml');
      return {...result,valid:xml.documentElement.localName==='svg'&&!xml.querySelector('parsererror'),edges:xml.querySelectorAll('path').length};
    })()`);
  async function pauseOutlineRead(path) {
    await evaluate(`(()=>{
      const vault=app.vault;
      const methods=['read','cachedRead'];
      const originals=methods.map(method=>vault[method]);
      let release;
      const gate=new Promise(resolve=>{release=resolve});
      const hold={started:false,restore:()=>{
        methods.forEach((method,index)=>{vault[method]=originals[index]});
        delete globalThis.__outlineRead;
        release();
      }};
      globalThis.__outlineRead=hold;
      methods.forEach((method,index)=>{
        vault[method]=async function(file,...args){
          if(file.path===${JSON.stringify(path)}){hold.started=true;await gate;}
          return originals[index].call(this,file,...args);
        };
      });
    })()`);
    return {
      started: () => until(() => evaluate('globalThis.__outlineRead.started'), `held read of ${path}`),
      release: () => evaluate('globalThis.__outlineRead?.restore()')
    };
  }
  async function holdOutlineRead(path, open) {
    const read = await pauseOutlineRead(path);
    try {
      await open();
      await read.started();
      await visible(exportButton);
      const blocked = { disabled: await evaluate(`${q(exportButton)}.disabled`), export: await captureExport(true) };
      return blocked;
    } finally {
      await read.release();
    }
  }

  let earlyExport;
  let exportResult;
  await report.test('outline-export-produces-valid-svg', async () => {
    await openNote(outline);
    earlyExport = await holdOutlineRead(outline, () => command('toggle-outline-mindmap'));
    assert.deepEqual(earlyExport, { disabled: true, export: null });
    await until(() => evaluate(`${q(exportButton)}?.disabled===false`), 'outline export enabled after load');
    exportResult = await captureExport();
    assert.ok(exportResult?.valid);
    assert.equal(exportResult.filename, 'Outline-导图.svg');
    assert.match(exportResult.mime, /^image\/svg\+xml/);
    assert.ok(exportResult.edges >= 3);
    for (const heading of ['标题甲', '子标题', '标题乙']) assert.ok(exportResult.svg.includes(heading));
  }, () => ({ duringLoad: earlyExport, export: exportResult }));

  let asset;
  await report.test('outline-image-paste-persists-bytes-and-markdown-embed', async () => {
    const canvas = '.team-core-om-viewport';
    await visible(canvas);
    assert.equal(await evaluate(`(()=>{
      const canvas=${q(canvas)};
      canvas.focus();
      const clipboardData=new DataTransfer();
      clipboardData.items.add(new File([Uint8Array.from(atob(${JSON.stringify(pixel)}),c=>c.charCodeAt(0))],'outline-fixture.png',{type:'image/png'}));
      return !canvas.dispatchEvent(new ClipboardEvent('paste',{clipboardData,bubbles:true,cancelable:true}));
    })()`), true);
    asset = await until(() => read(outline).match(/!\[\[(assets\/[^\]]+\.png)\]\]/)?.[1], 'persist pasted image link');
    assert.deepEqual(readFileSync(desktop.path(asset)), Buffer.from(pixel, 'base64'));
    await click('.team-core-om-switch-btn');
    await until(() => evaluate(`app.workspace.activeLeaf?.view.getViewType()==='markdown' && app.workspace.getActiveFile()?.path===${JSON.stringify(outline)}`), 'pasted image stays in Markdown');
    assert.ok(read(outline).includes(`![[${asset}]]`));
    assert.ok(read(outline).includes('相邻节点正文。新增内容。'));
  }, () => ({ asset, markdown: read(outline) }));

  let switchExport;
  let emptyExport;
  await report.test('outline-export-waits-for-file-switch-and-supports-empty-outlines', async () => {
    await openNote(outline);
    await command('toggle-outline-mindmap');
    await until(() => evaluate(`${q(exportButton)}?.disabled===false`), 'initial outline loaded');
    const state = { type: 'team-core-outline-mindmap', active: true, state: { file: emptyOutline } };
    switchExport = await holdOutlineRead(emptyOutline, () => evaluate(`(()=>{
      const leaf=app.workspace.activeLeaf;
      globalThis.__outlineSwitch=leaf.setViewState(${JSON.stringify(state)}).then(()=>null,error=>String(error));
    })()`));
    assert.deepEqual(switchExport, { disabled: true, export: null });
    assert.equal(await evaluate('globalThis.__outlineSwitch'), null);
    await until(() => evaluate(`${q(exportButton)}?.disabled===false`), 'empty outline export enabled after load');
    emptyExport = await captureExport();
    assert.ok(emptyExport?.valid);
    assert.equal(emptyExport.filename, 'Empty outline-导图.svg');
    assert.equal(emptyExport.edges, 0);
    assert.match(emptyExport.svg, />Empty outline<\/text>/);
    assert.doesNotMatch(emptyExport.svg, /标题甲|子标题|标题乙/);
  }, () => ({ duringSwitch: switchExport, export: emptyExport }));
  const outlineState = file => JSON.stringify({ type: 'team-core-outline-mindmap', active: true, state: { file } });
  let outOfOrderExport;
  let outOfOrderDocument;
  await report.test('outline-ignores-read-finishing-after-newer-file-load', async () => {
    const initial = read(outline);
    const current = read(emptyOutline);
    const gate = await pauseOutlineRead(outline);
    try {
      await evaluate(`(()=>{
        globalThis.__outlineLeaf=app.workspace.activeLeaf;
        globalThis.__outlineView=globalThis.__outlineLeaf.view;
        globalThis.__lateOutlineSwitch=globalThis.__outlineView.loadFile(app.vault.getFileByPath(${JSON.stringify(outline)})).then(()=>true,error=>String(error));
        return null;
      })()`);
      await gate.started();
      await evaluate(`globalThis.__newerOutlineLoad=globalThis.__outlineView.loadFile(app.vault.getFileByPath(${JSON.stringify(emptyOutline)})).then(()=>true,error=>String(error))`);
      await until(() => evaluate('globalThis.__newerOutlineLoad'), 'newer outline loaded first');
      await until(() => evaluate(`${q(exportButton)}?.disabled===false`), 'newer outline loaded first');
    } finally {
      await gate.release();
    }
    assert.equal(await evaluate('globalThis.__lateOutlineSwitch'), true);
    outOfOrderExport = await captureExport();
    outOfOrderDocument = await evaluate('globalThis.__outlineLeaf.view.getViewData()');
    await openNote(emptyOutline);
    assert.equal(read(outline), initial);
    assert.equal(read(emptyOutline), current, 'unloading the newer outline must not write stale content');
    assert.equal(outOfOrderDocument, current);
    assert.ok(outOfOrderExport?.valid);
    assert.equal(outOfOrderExport.filename, 'Empty outline-导图.svg');
    assert.equal(outOfOrderExport.edges, 0);
    assert.doesNotMatch(outOfOrderExport.svg, /标题甲|子标题|标题乙/);
  }, () => ({ export: outOfOrderExport, document: outOfOrderDocument, files: { [outline]: read(outline), [emptyOutline]: read(emptyOutline) } }));

  let closedState;
  await report.test('outline-ignores-read-finishing-after-close', async () => {
    const initial = read(outline);
    await openNote(emptyOutline);
    await command('toggle-outline-mindmap');
    await until(() => evaluate(`${q(exportButton)}?.disabled===false`), 'outline loaded before close test');
    const gate = await pauseOutlineRead(outline);
    try {
      await evaluate(`(()=>{
        globalThis.__closedOutline=app.workspace.activeLeaf.view;
        globalThis.__lateClosedSwitch=globalThis.__closedOutline.loadFile(app.vault.getFileByPath(${JSON.stringify(outline)})).then(()=>true,error=>String(error));
        return null;
      })()`);
      await gate.started();
      await evaluate(`(()=>{
        const view=globalThis.__closedOutline;
        const setViewData=view.setViewData;
        globalThis.__closedOutlineUpdates=0;
        view.setViewData=function(...args){
          globalThis.__closedOutlineUpdates++;
          return setViewData.apply(this,args);
        };
        globalThis.__closeOutline=globalThis.__closedOutline.onClose().then(()=>true,error=>String(error));
      })()`);
      await until(() => evaluate('globalThis.__closeOutline'), 'close outline while reading');
    } finally {
      await gate.release();
    }
    assert.equal(await evaluate('globalThis.__lateClosedSwitch'), true);
    closedState = await evaluate(`({
      updates:globalThis.__closedOutlineUpdates,
      document:globalThis.__closedOutline.getViewData(),
      currentFile:globalThis.__closedOutline.file?.path ?? null
    })`);
    assert.equal(read(outline), initial);
    assert.equal(closedState.updates, 0);
    assert.equal(closedState.document, read(emptyOutline));
    assert.equal(closedState.currentFile, null);
  }, () => ({ closed: closedState, files: { [outline]: read(outline), [emptyOutline]: read(emptyOutline) } }));
  assert.deepEqual(desktop.consoleMessages, []);
} catch (error) {
  report.error(error);
} finally {
  await report.finish(desktop);
}
