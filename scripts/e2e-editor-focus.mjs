import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { createDesktop, createReport, desktopOptions, until } from './e2e/desktop.mjs';

const {values: options} = parseArgs({options: desktopOptions});
const desktop = createDesktop(options,'editor-focus');
const report = createReport('editor-focus',options);
const trace = report.data.focus = [];
const prompt = '.team-core-ai-prompt .cm-content';
const boardEditor = '.team-core-kanban-native-editor .cm-content';
const note = `app.workspace.getLeavesOfType('markdown').find(l=>l.view.file?.path==='Start.md').view`;

try {
  desktop.put('Start.md','alpha beta gamma delta\n\ncontext\n');
  desktop.put('Board.md','---\nkanban-plugin: board\n---\n\n## Test\n\n- [ ] example\n');
  const {send,evaluate} = await desktop.start({aiBridgeEnabled:true,aiClientMode:'mcp'});
  const settle = () => evaluate('new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(true))))');
  const snapshot = async stage => {
    await settle();
    const data = await evaluate(`(()=>{
      const main=${note}, active=app.workspace.activeEditor, el=document.activeElement;
      const input=document.querySelector('${prompt}');
      const describe=v=>v && ({type:typeof v,ctor:v.constructor.name,main:v===main,sameEditor:v.editor===main.editor,
        loaded:v.editMode?._loaded,connected:v.containerEl?.isConnected,destroyed:v.destroyed});
      return {active:describe(active),main:describe(main),liveMain:!main.destroyed && main.containerEl.isConnected && main.editMode?._loaded!==false && app.workspace.getLeavesOfType('markdown').some(l=>l.view===main),
        element:el.tagName+'.'+el.className,focus:el===input?'inline':el===main.editor.cm.contentDOM?'main':el.closest('.team-core-kanban-native-editor')?'board':'other',
        mainText:main.editor.getLine(0),selection:main.editor.getSelection(),draft:input?window.focusTestDraft?.getValue():undefined,activeText:active?.editor?.getValue()?.split('\\n')[0]};
    })()`);
    trace.push({stage,...data});
    console.log(stage,JSON.stringify(data));
    return data;
  };
  const click = async (x,y) => {
    for(const type of ['mousePressed','mouseReleased']) await send('Input.dispatchMouseEvent',{type,x,y,button:'left',clickCount:1});
    await settle();
  };
  const key = async (key,code,virtual,modifiers=0) => {
    for(const type of ['rawKeyDown','keyUp']) await send('Input.dispatchKeyEvent',{type,key,code,windowsVirtualKeyCode:virtual,modifiers});
    await settle();
  };
  const bold = () => key('b','KeyB',66,2);
  const escape = () => key('Escape','Escape',27);
  const selectMain = async word => {
    const ch=await evaluate(`${note}.editor.getLine(0).indexOf('${word}')`);
    assert.ok(ch>=0);
    const {left,top,bottom}=await evaluate(`(()=>{const {left,top,bottom}=${note}.editor.cm.coordsAtPos(${ch+1});return {left,top,bottom}})()`);
    await click(left,(top+bottom)/2);
    await evaluate(`${note}.editor.setSelection({line:0,ch:${ch}},{line:0,ch:${ch+word.length}})`);
    return snapshot('select '+word);
  };
  const clickEditor = async selector => {
    const {x,y}=await evaluate(`(()=>{const r=document.querySelector('${selector}').getBoundingClientRect();return {x:r.left+8,y:r.top+r.height/2}})()`);
    await click(x,y);
  };
  const command = async () => {
    const ok=await evaluate(`app.commands.executeCommandById('editor:toggle-bold')`);
    return snapshot('editor:toggle-bold '+ok);
  };
  await until(()=>evaluate(`!!${note}?.editor?.cm`),'main editor');
  await report.test('main-before-inline',async()=>{
    await selectMain('alpha');
    await bold();
    assert.equal((await snapshot('Ctrl+B alpha')).mainText,'**alpha** beta gamma delta');
  });
  await report.test('main-with-inline-open',async()=>{
    await evaluate(`${note}.editor.setSelection({line:2,ch:0},{line:2,ch:7})`);
    assert.ok(await evaluate(`app.commands.executeCommandById('team-core:send-to-ai')`));
    await until(()=>evaluate(`document.activeElement.matches('${prompt}')`),'inline focus');
    await evaluate(`window.focusTestDraft=app.workspace.activeEditor.editor;true`);
    await send('Input.insertText',{text:'**draft**'});
    const inline=await snapshot('inline focused');
    assert.equal(inline.draft,'**draft**');
    const selected=await selectMain('beta');
    await bold();
    const after=await snapshot('Ctrl+B beta');
    await selectMain('beta');
    const off=await command();
    await selectMain('beta');
    const on=await command();
    assert.equal(selected.focus,'main');
    assert.equal(selected.active.main,true);
    assert.equal(after.mainText,'**alpha** **beta** gamma delta');
    assert.equal(after.draft,'**draft**');
    assert.equal(off.mainText,'**alpha** beta gamma delta');
    assert.equal(off.draft,after.draft);
    assert.equal(on.mainText,after.mainText);
    assert.equal(on.draft,after.draft);
  });
  await report.test('inline-and-escape',async()=>{
    await clickEditor(prompt);
    await evaluate(`window.focusTestDraft.setSelection({line:0,ch:2},{line:0,ch:7})`);
    const before=await snapshot('inline reselected');
    await bold();
    const after=await snapshot('Ctrl+B draft');
    await evaluate(`window.focusTestDraft.setSelection({line:0,ch:0},{line:0,ch:5})`);
    await bold();
    const restored=await snapshot('Ctrl+B restore draft');
    await escape();
    await until(()=>evaluate(`!document.querySelector('${prompt}')`),'inline closed');
    const esc=await snapshot('Esc');
    await evaluate('delete window.focusTestDraft');
    await selectMain('gamma');
    await bold();
    const closed=await snapshot('Ctrl+B gamma');
    assert.ok(closed.mainText.includes('**gamma**'));
    assert.equal(esc.active?.main,true);
    assert.equal(before.focus,'inline');
    assert.equal(after.mainText,before.mainText);
    assert.equal(after.draft,'draft');
    assert.equal(restored.draft,'**draft**');
    assert.equal(restored.mainText,before.mainText);
  });
  await report.test('main-after-kanban-dialog',async()=>{
    await evaluate(`(async()=>{const leaf=app.workspace.getLeaf('tab');await leaf.setViewState({type:'team-core-kanban',active:true,state:{file:'Board.md'}});return true})()`);
    await until(()=>evaluate(`!!document.querySelector('.team-core-kanban-card')`),'board card');
    await evaluate(`document.querySelector('.team-core-kanban-card').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
    await until(()=>evaluate(`!!document.querySelector('${boardEditor}')`),'board editor');
    await clickEditor(boardEditor);
    assert.equal((await snapshot('board')).focus,'board');
    await escape();
    await until(()=>evaluate(`!document.querySelector('${boardEditor}')`),'board closed');
    await evaluate(`(async()=>{await app.workspace.revealLeaf(${note}.leaf);return true})()`);
    await settle();
    await selectMain('delta');
    await bold();
    assert.ok((await snapshot('Ctrl+B delta')).mainText.includes('**delta**'));
  });
} catch(error) { report.error(error); }
finally { await report.finish(desktop); }
