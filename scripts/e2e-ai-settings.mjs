import assert from 'node:assert/strict';
import { readFileSync,writeFileSync,mkdirSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createDesktop,createReport,desktopOptions,pluginDir,until } from './e2e/desktop.mjs';

const {values:options}=parseArgs({options:desktopOptions});
const desktop=createDesktop(options,'ai-settings');
const report=createReport('ai-settings',options);
try {
  desktop.put('Start.md',[
    '# 海边观察手记','清晨的潮水刚刚退去，礁石间留下许多浅浅的水洼。',
    '走近一些，能看见小虾沿着石缝慢慢游动。','','## 今天的记录',
    '- 潮汐：上午八点，低潮','- 天气：微风，薄云','- 发现：寄居蟹和海葵','',
    '把每次观察的时间和潮位记下来，下一次就能比较同一片海岸的变化。',
    '```js','const observations = ["寄居蟹", "海葵"];','console.log(observations.length);','```','',
    '> [!note] 提醒','> 观察结束后，把翻动过的石头放回原处。',''
  ].join('\n'));
  const {evaluate}=await desktop.start({aiBridgeEnabled:true,aiClientMode:'mcp',aiCliProvider:'claude'});
  const doc=`(app.setting.activeTab.containerEl.ownerDocument)`;
  const row=`${doc}.querySelector('.tc-client-setting')`;
  const capture=async (name,selector='.tc-client-setting')=>{
    if(!options.screenshots)return;
    if(await evaluate(`${doc}===document`))return desktop.screenshot(name);
    const targets=await desktop.listPages();
    // Obsidian can host Settings in a separate window with an about:blank URL.
    // desktop.attach restricts us to the isolated test instance.
    for(const target of targets.filter(t=>t.type==='page')){
      const cdp=await desktop.attach(target);
      try {
        if(!await cdp.evaluate(`!!document.querySelector(${JSON.stringify(selector)})`))continue;
        await cdp.evaluate(`document.fonts.ready.then(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true)))))`);
        const {data}=await cdp.send('Page.captureScreenshot',{format:'png',fromSurface:true});
        mkdirSync('.e2e-reports/screenshots',{recursive:true});
        writeFileSync(`.e2e-reports/screenshots/${name}.png`,Buffer.from(data,'base64'));return;
      } finally {cdp.close();}
    }
    throw Error('Settings page not found: '+targets.map(t=>t.type+':'+t.title).join(','));
  };
  const saved=()=>JSON.parse(readFileSync(desktop.path(`${pluginDir}/data.json`),'utf8'));
  const settle=()=>evaluate(`new Promise(resolve=>{const win=${doc}.defaultView;win.requestAnimationFrame(()=>win.requestAnimationFrame(()=>resolve(true)))})`);
  const click=async key=>{
    await evaluate(`${row}.querySelector('[data-choice="${key}"]').click()`);
    await settle();
    assert.equal(await evaluate(`${row}.querySelector('[data-choice="${key}"]').getAttribute('aria-pressed')`),'true');
  };
  const measure=()=>evaluate(`(()=>{const row=${row},doc=${doc};if(!row)return {active:app.setting.activeTab.id,html:app.setting.activeTab.containerEl.outerHTML.slice(0,250),items:[...doc.querySelectorAll('.setting-item-name')].slice(-12).map(el=>el.textContent)};
    const rect=row.getBoundingClientRect();return {count:doc.querySelectorAll('.tc-client-setting').length,y:rect.y,width:rect.width,height:rect.height,buttons:[...row.querySelectorAll('button')].map(b=>[b.textContent,b.clientWidth,b.scrollWidth]),panel:!!row.querySelector('.tc-client-panel'),clipped:row.scrollWidth>row.clientWidth+1,icons:[...row.querySelectorAll('.tc-client-panel svg')].map(i=>[i.clientWidth,i.clientHeight]),text:row.innerText}})()`);
  await report.test('mode-and-provider-switch-in-place',async()=>{
    await evaluate(`(async()=>{await app.setting.open();await app.setting.openTabById('team-core');return true})()`);
    await until(()=>evaluate(`!!${row}?.offsetWidth`),'AI settings');
    await evaluate(`(()=>{const el=${row};el.scrollIntoView({block:'start',behavior:'instant'});for(let p=el.parentElement;p;p=p.parentElement)if(p.scrollTop>0){p.scrollTop-=65;break}return true})()`);
    await settle();
    const initial=await measure();
    assert.equal(initial.count,1);assert.equal(initial.panel,false);
    assert.equal(initial.buttons.length,2);
    await capture('desktop-v040-ai-mcp');
    await click('cli');
    const cli=await measure();
    report.data.layout={initial,cli};
    await capture('desktop-v040-ai-cli');
    assert.equal(cli.count,1);assert.equal(cli.clipped,false);
    assert.ok(Math.abs(cli.y-initial.y)<2,'mode switch preserves scroll position');
    assert.deepEqual(cli.icons,Array(4).fill([16,16]));
    assert.ok(cli.buttons.every(([,w,s])=>w>0&&s<=w+1));
    assert.equal(await evaluate(`${row}.querySelector('details').open`),false);
    for(const provider of ['opencode','codex','claude']){
      await click(provider);
      assert.equal(await evaluate(`${row}.querySelector('code').textContent`),provider);
      assert.ok(Math.abs((await measure()).y-cli.y)<2);
    }
    await click('custom');
    assert.ok(await evaluate(`!${row}.querySelector('details') && ${row}.querySelector('input').required && ${row}.querySelector('.tc-client-check button').disabled`));
    await evaluate(`[...${row}.querySelectorAll('input')].forEach((el,i)=>{el.value=i?'--example':'demo';el.dispatchEvent(new el.ownerDocument.defaultView.Event('input',{bubbles:true}))})`);
    await until(()=>saved().aiCliCommand==='demo' && saved().aiCliExtraArgs==='--example','saved CLI fields');
    await click('codex');await click('mcp');
    assert.equal((await measure()).panel,false);
    await until(()=>saved().aiClientMode==='mcp' && saved().aiCliProvider==='codex','saved choices');
    await click('cli');
    assert.ok(await evaluate(`${row}.querySelector('details').open && ${row}.querySelector('input').value==='demo'`));
    await until(()=>saved().aiClientMode==='cli','saved direct mode');
  },measure);
  await report.test('settings-search-and-legacy-render',async()=>{
    const info=await evaluate(`(()=>{const tab=app.setting.activeTab, groups=tab.getSettingDefinitions();
      const entries=groups.flatMap(g=>g.items??g.settings??[g]).filter(item=>item.name==='AI 客户端模式');
      const root=tab.containerEl.ownerDocument.createElement('div');tab.renderAiBridgeSettings(root);
      if(!root.querySelector('.tc-client-panel'))root.querySelector('[data-choice="cli"]').click();
      return {keys:Object.keys(groups[0]),aliases:entries.map(e=>e.aliases),rows:root.querySelectorAll('.tc-client-setting').length,providers:root.querySelectorAll('.tc-client-panel svg').length}})()`);
    report.data.search=info;
    assert.equal(info.rows,1);assert.equal(info.providers,4);
    assert.equal(info.aliases.length,1);
    for(const key of ['附加参数','可执行文件路径','检测本机 CLI','OpenCode','Codex'])assert.ok(info.aliases[0].includes(key));
  },measure);
  await report.test('paragraph-spacing-live-preview-and-reading',async()=>{
    const selector='.tc-spacing-setting',control=`${doc}.querySelector('${selector}')`;
    const content='.workspace-leaf-content[data-type="markdown"] .markdown-source-view.mod-cm6 .cm-content';
    const metrics=()=>evaluate(`(()=>{
      const content=document.querySelector('${content}');
      const lines=[...content.querySelectorAll(':scope > .cm-line')];
      const sizes=lines.map(el=>[el.className,el.textContent.slice(0,7),Number((parseFloat(getComputedStyle(el).paddingBottom)/parseFloat(getComputedStyle(el).fontSize)).toFixed(3))]);
      return {parents:(()=>{const a=[];for(let p=content;p && a.length<10;p=p.parentElement)a.push(p.className);return a})(),sizes,classes:[...document.body.classList].filter(c=>c.startsWith('tc-spacing-'))};
    })()`);
    const change=async mode=>{
      await evaluate(`${control}.querySelector('[data-choice="${mode}"]').click()`);
      await until(()=>saved().editorParagraphSpacing===mode,'persisted '+mode);
      await settle();
      assert.equal(await evaluate(`${control}.querySelector('[aria-pressed=true]').dataset.choice`),mode);
    };
    await until(()=>evaluate(`!!${control}?.offsetWidth && !!document.querySelector('${content} .cm-line')`),'note and spacing controls');
    await evaluate(`${control}.scrollIntoView({block:'center',behavior:'instant'});true`);
    await settle();
    const result=report.data.spacing={initial:await metrics()};
    await capture('desktop-v040-spacing-settings',selector);
    await desktop.screenshot('desktop-v040-spacing-comfortable');
    for(const mode of ['default','relaxed','comfortable']){
      await change(mode);result[mode]=await metrics();
      assert.deepEqual(result[mode].classes,mode==='default'?[]:['tc-spacing-'+mode]);
    }
    assert.deepEqual(result.initial.classes,['tc-spacing-comfortable']);
    await evaluate(`(async()=>{const leaf=app.workspace.getLeavesOfType('markdown').find(l=>l.view.file?.path==='Start.md');const state=leaf.getViewState();state.state.mode='preview';await leaf.setViewState(state);return true})()`);
    const preview='.workspace-leaf-content[data-type="markdown"] .markdown-reading-view .markdown-preview-view';
    await until(()=>evaluate(`!!document.querySelector('${preview} p')`),'reading view');
    result.reading={};
    for(const mode of ['default','relaxed','comfortable']){
      await change(mode);
      result.reading[mode]=await evaluate(`getComputedStyle(document.querySelector('${preview}')).getPropertyValue('--p-spacing').trim()`);
    }
    assert.equal(result.reading.comfortable,'1.35em');assert.equal(result.reading.relaxed,'1.75em');
    for(const [mode,gap] of [['comfortable',.45],['relaxed',.75]]){
      const lines=result[mode].sizes;
      const prose=lines.filter(([,text])=>/^(清晨|走近|把每次)/.test(text));
      assert.ok(prose.length>=2 && prose.every(([, ,n])=>Math.abs(n-gap)<.01),JSON.stringify(lines));
      const special=rows=>rows.filter(([cls,text])=>!text||/HyperMD-(header|list-line|codeblock|quote)/.test(cls));
      assert.deepEqual(special(lines),special(result.default.sizes));
    }
    await evaluate('app.setting.close();true');
    await evaluate(`(async()=>{await app.plugins.disablePlugin('team-core');return true})()`);
    assert.equal(await evaluate(`document.body.matches('.tc-spacing-relaxed,.tc-spacing-comfortable')`),false);
  });
} catch(error){report.error(error);}
finally {await report.finish(desktop);}
