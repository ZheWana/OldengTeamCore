import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { parseArgs, promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { createDesktop, createReport, desktopOptions, startMcp, until } from './e2e/desktop.mjs';

const { values: options } = parseArgs({ options: desktopOptions });
if (options.help) {
  console.log('npm run e2e:mcp -- --allow-desktop [--obsidian EXE] [--temp-root DIR] [--keep] [--report NEW_JSON]');
  process.exit(0);
}

const report = createReport('mcp', options);
const desktop = createDesktop(options, 'mcp');
const original = '# Public fixture\n\n' + '保留公开正文。'.repeat(120) + '\n';
const longNote = 'Public/Long.md';
const privateNote = '私人笔记/Drafts/Long.md';
const privateText = '# Private fixture\n\n' + 'fixture-private-marker '.repeat(30) + '\n';
const collision = 'Public/Existing.md';
const published = 'Public/Published.md';
const blocked = 'Public/Must not be created.md';
const moveSource = 'Public/Move fixture.md';
const moveTarget = 'Public/Moved/Move fixture.md';
const trashTarget = 'Public/Trash fixture.md';
const modeTarget = 'Public/Write modes.md';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMXsAAAAASUVORK5CYII=', 'base64');
const hash = createHash('sha256').update(png).digest('hex');
const asset = `私人笔记/assets/tc-sha256-${hash}.png`;
const readText = path => existsSync(desktop.path(path)) ? readFileSync(desktop.path(path), 'utf8') : null;
const calls = [];
let mcp;

async function tool(name, args, expectedError) {
  const record = { name, path: args.path ?? args.source_path ?? null, target: args.target_path ?? null };
  calls.push(record);
  const response = await mcp.call(name, args);
  assert.equal(response.error, undefined);
  assert.equal(response.result?.content?.[0]?.type, 'text');
  const text = response.result.content[0].text;
  record.isError = response.result.isError === true;
  if (expectedError) {
    assert.ok(record.isError, `Expected ${name} to be rejected`);
    record.message = text;
    assert.match(text, expectedError);
    assert.doesNotMatch(text, /fixture-private-marker/);
  } else {
    assert.equal(record.isError, false, text);
    return JSON.parse(text);
  }
}

async function run(id, action, paths = []) {
  const start = calls.length;
  await report.test(id, action, () => ({
    calls: calls.slice(start),
    files: Object.fromEntries(paths.map(path => [path, readText(path)])),
  }));
}

try {
  desktop.put('Start.md', '# Fixture\n');
  desktop.put(longNote, original);
  desktop.put(privateNote, privateText);
  desktop.put(collision, '# Existing public note\n');
  desktop.put('References.md', '# References\n\n#fixturePromptTag\n');
  const { evaluate, send } = await desktop.start({ gitUsername:'fixture-member',authorDisplayMappings:{'fixture-member':'测试成员'},aiBridgeAllowWrite: false, aiBridgeAllowPrivateNotes: false });
  const authorHeader = '---\nauthors: ["测试成员"]\n---\n';
  const settings = `app.plugins.plugins['team-core'].teamCoreSettings`;
  mcp = await startMcp(desktop);
  await run('external-ai-prompt-command-gating-and-clipboard', async () => {
    const result = await evaluate(`(async()=>{
      const config=${settings};
      const command=app.commands.commands['team-core:copy-external-ai-prompt'];
      const clipboard=navigator.clipboard;
      const original=Object.getOwnPropertyDescriptor(clipboard,'writeText');
      const enabled=config.aiBridgeEnabled;
      const writes=[];
      Object.defineProperty(clipboard,'writeText',{configurable:true,value:async text=>{writes.push(text)}});
      try {
        config.aiBridgeEnabled=false;
        const hidden=command.checkCallback(true)===false;
        command.checkCallback(false);
        config.aiBridgeEnabled=true;
        const visible=command.checkCallback(true)===true;
        app.commands.executeCommandById(command.id);
        await Promise.resolve();
        return {hidden,visible,writes,name:app.vault.getName(),title:command.name};
      } finally {
        config.aiBridgeEnabled=enabled;
        if(original) Object.defineProperty(clipboard,'writeText',original);
        else delete clipboard.writeText;
      }
    })()`);
    assert.ok(result.hidden && result.visible);
    assert.ok(result.title.includes('复制外部 AI 协作启动词'));
    assert.equal(result.writes.length,1);
    assert.ok(result.writes[0].includes(result.name));
    assert.match(result.writes[0],/poll_obsidian_events.*watch_obsidian_events.*AGENTS\.md/);
  });
  await report.test('http-bridge-auth-jsonrpc-cors-and-body-boundaries', async () => {
    const state = JSON.parse(readText('.obsidian/plugins/team-core/ai-bridge.json'));
    const base = `http://127.0.0.1:${state.port}`;
    const rows = [];
    const request = async (method, path, { token, origin, body, headers = {} } = {}) => {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(origin ? { Origin: origin } : {}),
          ...headers,
        },
        body,
      });
      const text = await response.text();
      rows.push({ method, path, status: response.status, allowOrigin: response.headers.get('access-control-allow-origin') });
      return { response, text };
    };
    const health = await request('GET', '/health');
    assert.equal(health.response.status, 200);
    assert.equal(JSON.parse(health.text).ok, true);
    assert.equal((await request('POST', '/mcp', { body: '{}' })).response.status, 401);
    assert.equal((await request('POST', '/mcp', { token: 'wrong', body: '{}' })).response.status, 401);
    assert.equal((await request('GET', '/mcp', { token: state.token })).response.status, 404);
    const malformed = await request('POST', '/mcp', { token: state.token, body: '{' });
    assert.equal(malformed.response.status, 400);
    assert.equal(JSON.parse(malformed.text).error.code, -32700);
    const notification = await request('POST', '/mcp', {
      token: state.token,
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(notification.response.status, 204);
    assert.equal(notification.text, '');
    const invalidRequest = await request('POST', '/mcp', {
      token: state.token,
      body: JSON.stringify({ jsonrpc: '1.0', id: 'bad', method: 'ping' }),
    });
    assert.equal(invalidRequest.response.status, 200);
    assert.equal(JSON.parse(invalidRequest.text).error.code, -32600);
    const unknownMethod = await request('POST', '/mcp', {
      token: state.token,
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'missing/method' }),
    });
    assert.equal(JSON.parse(unknownMethod.text).error.code, -32601);
    const untrustedPreflight = await request('OPTIONS', '/clip/context', { origin: 'https://example.invalid' });
    assert.equal(untrustedPreflight.response.status, 403);
    const extensionOrigin = 'chrome-extension://fixtureextension123';
    const trustedPreflight = await request('OPTIONS', '/clip/context', { origin: extensionOrigin });
    assert.equal(trustedPreflight.response.status, 204);
    assert.equal(trustedPreflight.response.headers.get('access-control-allow-origin'), extensionOrigin);
    const untrustedClip = await request('GET', '/clip/context', { origin: 'https://example.invalid' });
    assert.equal(untrustedClip.response.status, 401);
    const oversized = await request('POST', '/mcp', {
      token: state.token,
      headers: { 'content-type': 'application/json' },
      body: ' '.repeat(2 * 1024 * 1024 + 1),
    });
    assert.equal(oversized.response.status, 400);
    report.data.httpRequests = rows;
  });
  await run('stdio-handshake-and-tool-contract', async () => {
    const names = mcp.tools.map(tool => tool.name);
    assert.equal(names.length, 25);
    assert.equal(new Set(names).size, 25);
    assert.ok(mcp.tools.every(t => typeof t.annotations?.readOnlyHint === 'boolean'));
    for (const [name, required] of [
      ['move_note', ['source_path', 'target_path']],
      ['reply_to_event', ['event_id', 'message', 'visual_type']],
      ['publish_private_note', ['source_path', 'target_path']],
      ['write_private_note', ['path', 'content']],
      ['write_note', ['path', 'content']],
    ]) assert.deepEqual(mcp.tools.find(tool => tool.name === name)?.inputSchema.required, required);
    report.data.tools = names;
  });

  await run('read-only-and-private-permission-keeps-content-local', async () => {
    const overview = await tool('get_vault_overview', {});
    assert.deepEqual(overview.permissions, { allow_write: false, allow_private_notes: false });
    assert.equal(overview.private_notes_count, null);
    assert.equal((await tool('read_note', { path: longNote })).content, original);
    assert.deepEqual((await tool('search_notes', { content_query: 'fixture-private-marker' })).notes, []);
    await tool('read_private_note', { path: privateNote }, /未授权/);
    await tool('read_note', { path: privateNote }, /请使用 read_private_note/);
    await tool('search_notes', { scope: 'all', content_query: 'fixture-private-marker' }, /未授权/);
    await tool('move_note', { source_path: privateNote, target_path: 'Public/Leaked draft.md' }, /只读模式/);
    await tool('trash_note', { path: privateNote }, /只读模式/);
    await tool('import_attachment', { base64_data: png.toString('base64'), filename: 'private.png', scope: 'private' }, /只读模式/);
    await tool('write_note', { path: blocked, content: '# Rejected\n' }, /只读/);
    assert.equal(readText(blocked), null);
    assert.equal(readText(privateNote), privateText);
  }, [blocked, privateNote]);

  await run('remaining-read-tools-and-private-sync-denials', async () => {
    const overview = await tool('get_vault_overview', {});
    assert.equal(overview.permissions.allow_write, false);
    const changes = await tool('list_local_changes', {});
    assert.ok(Array.isArray(changes.public_changes));
    assert.deepEqual(changes.private_changes, []);
    const info = await tool('get_note_info', { path: longNote });
    assert.equal(info.path, longNote);
    assert.ok(Array.isArray(info.headings));
    const search = await tool('search_notes', { query: 'Long', content_query: 'fixture', limit: 1 });
    assert.equal(search.total_returned, 1);
    assert.equal(search.notes[0].path, longNote);
    assert.ok(search.notes[0].matches[0].snippet.includes('fixture'));
    assert.ok(Array.isArray((await tool('list_folders', {})).folders));
    assert.ok(Array.isArray((await tool('list_unclaimed_notes', { limit: 10 })).notes));
    await tool('get_note_info', { path: privateNote }, /未授权/);
    await tool('list_private_notes', {}, /未授权/);
    await tool('trigger_sync', { target: 'private' }, /只读模式/);
    await tool('trigger_sync', { target: 'public' }, /只读模式/);
    await tool('trigger_sync', { target: 'both' }, /只读模式/);
    assert.equal(readText(privateNote), privateText);
  }, [longNote, privateNote]);

  // Opt in for this fixture process only. No settings change is persisted by the runner.
  await evaluate(`${settings}.aiBridgeAllowWrite=true;${settings}.aiBridgeAllowPrivateNotes=true;null`);
  await run('public-content-guards-preserve-files', async () => {
    await tool('write_note', { path: longNote, content: 'short' }, /防截断/);
    await tool('write_note', { path: blocked, content: '![[cover.png]]\n' }, /内容寻址附件/);
    assert.equal(readText(longNote), original);
    assert.equal(readText(blocked), null);
  }, [longNote, blocked]);

  const seed = 'Public/Burst.md';
  await run('public-burst-limit-keeps-last-successful-content', async () => {
    // The two rejected public writes above count toward the 15-operation window.
    for (let i = 1; i <= 13; i++) {
      assert.equal((await tool('write_note', { path: seed, content: `# Write ${i}\n` })).path, seed);
    }
    await tool('write_note', { path: seed, content: '# Blocked\n' }, /防暴走熔断/);
    assert.equal(readText(seed), authorHeader+'# Write 13\n');
  }, [seed]);

  const shortDraft = '# 短草稿\n';
  await run('private-draft-write-and-attachment-survive-public-burst', async () => {
    assert.equal((await tool('read_private_note', { path: privateNote })).content, privateText);
    assert.deepEqual(await tool('write_private_note', { path: privateNote, content: shortDraft }), { path: privateNote, action: 'updated', pending_sync: true });
    assert.equal(readText(privateNote), shortDraft);
    const args = { base64_data: png.toString('base64'), filename: 'fixture.png', scope: 'private' };
    for (const deduplicated of [false, true]) {
      const result = await tool('import_attachment', args);
      assert.equal(result.path, asset);
      assert.equal(result.sha256, hash);
      assert.equal(result.size, png.length);
      assert.equal(result.deduplicated, deduplicated);
    }
    assert.deepEqual(readFileSync(desktop.path(asset)), png);
    assert.equal(existsSync(desktop.path(`assets/tc-sha256-${hash}.png`)), false);
    report.data.privateAttachment = { path: asset, sha256: hash, bytes: png.length };
  }, [privateNote]);

  await run('publish-conflict-keeps-both-notes-and-retry-succeeds', async () => {
    await tool('publish_private_note', { source_path: privateNote, target_path: collision }, /目标公共路径已存在/);
    assert.equal(readText(privateNote), shortDraft);
    assert.equal(readText(collision), '# Existing public note\n');
    const result = await tool('publish_private_note', { source_path: privateNote, target_path: published });
    assert.equal(result.published_from, privateNote);
    assert.equal(result.published_to, published);
    assert.equal(readText(privateNote), null);
    assert.deepEqual(result.authors,['测试成员']);
    assert.equal(readText(published), authorHeader+shortDraft);
    assert.equal((await tool('read_note', { path: published })).content, authorHeader+shortDraft);
    assert.equal((await tool('get_vault_overview', {})).last_sync_at, null);
  }, [privateNote, collision, published]);

  // The preceding burst test intentionally exhausts this server context's
  // public mutation budget. A plugin reload creates a fresh bridge context so
  // the remaining tools can be exercised without waiting for the 60 s window.
  await mcp.close();
  await evaluate(`(async()=>{await app.plugins.disablePlugin('team-core');await app.plugins.enablePlugin('team-core');return true})()`);
  mcp = await startMcp(desktop);
  await evaluate(`${settings}.aiBridgeAllowWrite=true;${settings}.aiBridgeAllowPrivateNotes=true;null`);

  await run('remaining-write-tools-and-path-guards', async () => {
    const syncCalls = await evaluate(`(()=>{
      const plugin=app.plugins.plugins['team-core'];
      globalThis.__e2eMcpSyncCalls=[];
      plugin.coordinator.runBridgeSync=async target=>{globalThis.__e2eMcpSyncCalls.push(target);return plugin.coordinator.snapshot()};
      plugin.teamCoreSettings.privateSyncEnabled=true;
      return true;
    })()`);
    assert.equal(syncCalls, true);
    for (const target of ['public', 'private', 'both']) {
      const result = await tool('trigger_sync', { target });
      assert.equal(result.synced, target);
      assert.equal(typeof result.state, 'string');
    }
    assert.deepEqual(await evaluate('globalThis.__e2eMcpSyncCalls'), ['public', 'private', 'both']);
    await evaluate(`app.plugins.plugins['team-core'].teamCoreSettings.privateSyncEnabled=false`);
    await tool('trigger_sync', { target: 'private' }, /未启用私人笔记多端同步/);
    await evaluate(`app.plugins.plugins['team-core'].teamCoreSettings.privateSyncEnabled=true`);

    const created = await tool('write_note', { path: modeTarget, content: '# 初始\n', mode: 'create_only', authors: ['Fixture Author'] });
    assert.equal(created.action, 'created');
    assert.deepEqual(created.authors, ['Fixture Author']);
    assert.equal((await tool('write_note', { path: modeTarget, content: '追加\n', mode: 'append' })).action, 'appended');
    assert.equal((await tool('write_note', { path: modeTarget, content: '# 更新\n' })).action, 'updated');
    assert.equal(readText(modeTarget), '---\nauthors: ["Fixture Author"]\n---\n# 更新\n');
    const info = await tool('get_note_info', { path: modeTarget });
    assert.deepEqual(info.authors, ['Fixture Author']);
    assert.deepEqual(await tool('clear_note_authors', { paths: [modeTarget] }), { cleared_paths: [modeTarget] });
    assert.equal(readText(modeTarget), '# 更新\n');
    assert.deepEqual(await tool('set_note_authors', { paths: [modeTarget], authors: ['Fixture Author'] }), {
      updated_paths: [modeTarget], authors: ['Fixture Author'],
    });
    await tool('write_note', { path: modeTarget, content: '# Duplicate\n', mode: 'create_only' }, /已存在/);

    await tool('write_note', { path: moveSource, content: '# Move me\n', mode: 'create_only' });
    assert.deepEqual(await tool('move_note', { source_path: moveSource, target_path: moveTarget }), {
      moved_from: moveSource, moved_to: moveTarget, affected_backlinks: 0,
    });
    assert.equal(readText(moveSource), null);
    assert.equal(readText(moveTarget), authorHeader+'# Move me\n');

    await tool('write_note', { path: trashTarget, content: '# Trash me\n', mode: 'create_only' });
    const trash = await tool('trash_note', { path: trashTarget });
    assert.equal(trash.trashed_path, trashTarget);
    assert.ok(['system','.trash','permanent'].includes(trash.destination), JSON.stringify(trash));
    assert.equal(trash.recoverable, trash.destination !== 'permanent');
    assert.equal(readText(trashTarget), null);

    const publicAttachment = await tool('import_attachment', {
      base64_data: png.toString('base64'), filename: 'fixture.png', scope: 'public',
    });
    assert.equal(publicAttachment.scope, 'public');
    assert.equal(publicAttachment.path, `assets/tc-sha256-${hash}.png`);
    assert.equal(publicAttachment.deduplicated, false);
    assert.deepEqual(readFileSync(desktop.path(publicAttachment.path)), png);
    assert.equal((await tool('import_attachment', {
      base64_data: png.toString('base64'), filename: 'fixture.png', scope: 'public',
    })).deduplicated, true);

    await mcp.close();
    await evaluate(`(async()=>{await app.plugins.disablePlugin('team-core');await app.plugins.enablePlugin('team-core');return true})()`);
    await evaluate(`${settings}.aiBridgeAllowWrite=true;${settings}.aiBridgeAllowPrivateNotes=true;null`);
    mcp = await startMcp(desktop);

    await tool('write_note', { path: 'Public/../Traversal.md', content: '# blocked\n' }, /上级目录跳转/);
    await tool('move_note', { source_path: modeTarget, target_path: 'Public/../Escape.md' }, /上级目录跳转/);
    await tool('move_note', { source_path: privateNote, target_path: 'Public/Leaked draft.md' }, /使用 publish_private_note/);
    await tool('move_note', { source_path: moveTarget, target_path: collision }, /目标路径已存在/);
    await tool('write_note', { path: 'Public/Bad image.md', content: '![[assets/tc-sha256-missing.png]]\n' }, /附件不存在/);
    await evaluate(`app.plugins.plugins['team-core'].teamCoreSettings.privateSyncEnabled=false`);
    await tool('trigger_sync', { target: 'private' }, /未启用私人笔记多端同步/);
    assert.equal(readText('Public/Traversal.md'), null);
    assert.equal(readText('Public/Escape.md'), null);
  }, [modeTarget, moveSource, moveTarget, trashTarget, 'assets/tc-sha256-' + hash + '.png']);
  const editor = '.team-core-ai-prompt .cm-editor .cm-content[contenteditable=true]';
  const focused = async () => {
    try { await until(() => evaluate(`document.activeElement.matches('${editor}')`), 'native AI editor autofocus'); }
    catch (e) {
      console.error('focus diagnostic',await evaluate(`(()=>{const leaf=app.workspace.activeLeaf, v=leaf.view;return {file:v.file?.path,active:document.activeElement?.className,stage:document.querySelector('.tc-ai-card')?.dataset.stage,notice:document.querySelector('.notice-container')?.innerText,editor:app.workspace.activeEditor?.editor===v.editor,cards:app.plugins.plugins['team-core'].inlineAi.cards.size,focused:v.editor.hasFocus()}})()`));
      throw e;
    }
  };
  const enter = async (shift = false) => {
    const key = { key:'Enter', code:'Enter', windowsVirtualKeyCode:13, nativeVirtualKeyCode:13, modifiers:shift ? 8 : 0 };
    await send('Input.dispatchKeyEvent', { type:'rawKeyDown', ...key });
    await send('Input.dispatchKeyEvent', { type:'keyUp', ...key });
  };
  const note = '正弦函数.md';
  const waveText = authorHeader+'# 正弦函数与周期\n\n在振幅固定时，频率决定了单位区间内的振荡次数。\n\n频率越高，波形就越密。\n\n## 观察与思考\n\n保持振幅不变，比较不同频率下的波峰间距。\n';
  const selected = '频率越高，波形就越密。';
  const replacement = '频率越高，周期就越短。\n例如，频率加倍时，相邻波峰的距离减半。';
  const settled = () => until(()=>evaluate(`!!document.querySelector('.workspace-leaf.mod-active .tc-ai-card:not(.is-entering):not(.is-closing)')`),'card entrance finished');
  const dismissed = () => until(()=>evaluate(`!document.querySelector('.workspace-leaf.mod-active .tc-ai-card') && !app.plugins.plugins['team-core'].inlineAi.cards.has(app.workspace.activeLeaf.view.editor.cm)`),'card and decorations cleared');
  const dragCurve = async () => {
    try {
      await until(()=>evaluate(`window.tcCurve?.w>50 && tcFrame.clientHeight>tcCurve.y+8 && tcFrame.style.getPropertyValue('--tc-frame-height')`),'iframe resize covers slider');
    } catch (error) {
      console.error('iframe diagnostic',await evaluate(`[...document.querySelectorAll('.tc-ai-frame')].map(f=>({curve:window.tcCurve,height:f.clientHeight,style:f.style.cssText,parent:f.parentElement.className,src:f.srcdoc.slice(-180)}))`));
      throw error;
    }
    // Reading mode can replace the iframe or restore its scroll position after
    // first paint. Sample the final hit target before sending pointer events.
    let previous, stableSince;
    await until(async()=>{
      const position=await evaluate(`(()=>{
        if (!window.tcCurve || !window.tcFrame) return null;
        tcFrame.scrollIntoView({block:'center',behavior:'instant'});
        const r=tcFrame.getBoundingClientRect();
        return [r.left,r.top,r.width,r.height,tcCurve.x,tcCurve.y,tcCurve.w];
      })()`);
      const key=JSON.stringify(position);
      if (!position || previous!==key) {previous=key;stableSince=performance.now();return false;}
      return performance.now()-stableSince>=200;
    },'stable slider geometry');
    const point=await evaluate(`(()=>{const r=tcFrame.getBoundingClientRect();return {...tcCurve,left:r.left,top:r.top,sandbox:tcFrame.getAttribute('sandbox')}})()`);
    assert.equal(point.sandbox,'allow-scripts');
    assert.equal(point.k,2,'freshly rendered curve');
    assert.ok(await evaluate(`(()=>{const r=tcFrame.getBoundingClientRect();return document.elementFromPoint(r.x+tcCurve.x+tcCurve.w/2,r.y+tcCurve.y)===tcFrame})()`), JSON.stringify(point));
    assert.ok(point.w>50 && point.top+point.y>0);
    const mouse=async(type,fraction,buttons)=>send('Input.dispatchMouseEvent',{type,button:'left',buttons,x:point.left+point.x+fraction*point.w,y:point.top+point.y,clickCount:1});
    await mouse('mouseMoved',.21,0);
    await mouse('mousePressed',.21,1);
    for(const fraction of [.28,.39,.47,.56,.62]) await mouse('mouseMoved',fraction,1);
    await mouse('mouseReleased',.62,0);
    await until(()=>evaluate(`tcCurve.k>3 && tcCurve.sample!==${JSON.stringify(point.sample)}`),'slider updates SVG');
    return {before:point.k,after:await evaluate('tcCurve.k'),sandbox:point.sandbox};
  };
  let widgetHtml;
  await run('inline-ai-editor-sse-reply-diff-and-optimistic-lock', async () => {
    const plugin = `app.plugins.plugins['team-core']`;
    await evaluate(`(async()=>{await app.vault.create(${JSON.stringify(note)},${JSON.stringify(waveText)});return true})()`);
    const { command } = await tool('watch_obsidian_events', {});
    const script = /^node "(.+watch-events\.mjs)" --timeout 0$/.exec(command)?.[1];
    assert.ok(script && existsSync(script));
    const wake = promisify(execFile)(process.execPath, [script, '--timeout', '10'], {timeout: 12000}).catch(e=>({error:e.message}));
    await until(()=>evaluate(`${plugin}.aiBridge.streams.size===1`),'authenticated event stream');
    await evaluate(`(async()=>{const leaf=app.workspace.getLeaf(true);await leaf.openFile(app.vault.getAbstractFileByPath(${JSON.stringify(note)}),{state:{mode:'source'}});leaf.view.editor.setSelection({line:7,ch:0},{line:7,ch:${selected.length}});return app.commands.executeCommandById('team-core:send-to-ai')})()`);
    await focused();
    await send('Input.insertText', { text:'**解释频率**' });
    await until(()=>evaluate(`!!document.querySelector('${editor} .cm-strong')`),'Markdown emphasis highlighted');
    await enter(true);
    await send('Input.insertText', { text:'画一条可调节的曲线' });
    await evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true,cancelable:true}))`);
    assert.equal((await tool('poll_obsidian_events',{mark_consumed:false})).count,0);
    await focused();
    const start = performance.now();
    await enter();
    const result=await wake;
    report.data.wakeMs=Math.round(performance.now()-start);
    assert.ok(result.stdout,result.error);
    const event=JSON.parse(result.stdout);
    assert.equal(event.prompt,'**解释频率**\n画一条可调节的曲线');
    assert.equal(event.selection.text,selected);
    assert.equal((await tool('poll_obsidian_events',{})).events[0].id,event.id);
    assert.equal((await tool('poll_obsidian_events',{})).count,0);
    assert.ok(await evaluate(`!!document.querySelector('.cm-content > .tc-ai-card[data-stage=waiting]')`));
    const html = `<style>main{padding:16px;border:1px solid var(--border);border-radius:10px}header,label{display:flex;align-items:center;gap:12px;justify-content:space-between}label{color:var(--muted)}input{flex:1}output{color:var(--accent);font-weight:bold}svg{width:100%;height:175px;display:block}</style>
      <main><header><b>正弦波 · 振幅与频率</b><output></output></header>
      <svg viewBox="0 0 560 176"><defs><pattern id="grid" width="35" height="22" patternUnits="userSpaceOnUse"><path d="M35 0H0V22" stroke="var(--border)" fill="none"/></pattern></defs><rect width="560" height="176" fill="url(#grid)"/><path d="M0 88H560" stroke="var(--muted)"/><path id="curve" fill="none" stroke="var(--accent)" stroke-width="3"/></svg>
      <label>频率 k<input type="range" min="1" max="6" step="0.1" value="2"></label></main>
      <script>const input=document.querySelector('input');function draw(){const k=Number(input.value);const d=Array.from({length:561},(_,x)=>(x?'L':'M')+x+' '+(88-68*Math.sin(k*x*Math.PI/280))).join(' ');document.querySelector('#curve').setAttribute('d',d);document.querySelector('output').textContent='k = '+k.toFixed(1);const r=input.getBoundingClientRect();parent.postMessage({type:'fixture-curve',k,y:r.y+r.height/2,x:r.x,w:r.width,sample:d.slice(0,100)},'*')}input.oninput=draw;new ResizeObserver(draw).observe(input);draw()</script>`;
    widgetHtml = html;
    // Obsidian keeps a hidden Live Preview DOM when switching to reading mode.
    await evaluate(`(()=>{
      const curves=new WeakMap();
      Object.defineProperty(window,'tcFrame',{get:()=>[...document.querySelectorAll('.workspace-leaf.mod-active .tc-ai-frame')].find(f=>f.clientHeight>0)});
      Object.defineProperty(window,'tcCurve',{get:()=>curves.get(window.tcFrame)});
      window.addEventListener('message',e=>{
        if(e.data?.type!=='fixture-curve')return;
        const frame=[...document.querySelectorAll('.tc-ai-frame')].find(f=>e.source===f.contentWindow);
        if(frame)curves.set(frame,e.data);
      });
      return true;
    })()`);
    const answer = {event_id:event.id,message:'**频率如何改变波形？** 拖动滑块，观察同一区间内的波峰数量。'};
    await tool('reply_to_event',answer,/visual_type/);
    const chart = {...answer,visual_type:'interactive_chart'};
    await tool('reply_to_event',chart,/必须提供自包含的 widget_html/);
    await tool('reply_to_event',{...chart,widget_html:'<script src="//cdn.example.invalid/chart.js"></script>'},/禁止加载外部/);
    assert.ok(await evaluate(`!!document.querySelector('.tc-ai-card[data-stage=waiting]') && !window.tcFrame`));
    await tool('reply_to_event',{...chart,widget_title:'频率演示',widget_html:html});
    await until(()=>evaluate(`!!window.tcCurve && !!document.querySelector('.tc-ai-answer strong')`),'interactive response');
    await settled();
    report.data.curve=await dragCurve();
    if(options.screenshots) await until(()=>evaluate(`!document.querySelector('.notice')`),'startup notice dismissed');
    await desktop.screenshot('desktop-v030-inline-widget');
    const askAgain = () => evaluate(`[...document.querySelectorAll('.tc-ai-actions button')].find(b=>b.textContent==='继续追问').click();true`);
    const switchTurn = index => evaluate(`document.querySelectorAll('.tc-ai-head .tc-ai-turns button')[${index-1}].click();true`);
    await askAgain();
    await focused();
    assert.equal(await evaluate(`document.querySelector('.tc-ai-history-pane iframe')===tcFrame && tcCurve.k`),report.data.curve.after);
    await send('Input.insertText',{text:'用三个要点概括频率和周期的关系'});
    await enter();
    const [second]=(await tool('poll_obsidian_events',{})).events;
    await tool('reply_to_event',{event_id:second.id,visual_type:'none',message:'**频率与周期**\n\n1. 频率是单位时间内的振荡次数。\n2. 周期是完成一次振荡所用的时间。\n3. 频率加倍，周期减半。'});
    await until(()=>evaluate(`document.querySelectorAll('.tc-ai-answer li').length===3 && document.querySelector('.tc-ai-turns .is-active')?.textContent==='2'`),'second answer selected');
    await switchTurn(1);
    await until(()=>evaluate(`!!window.tcCurve && document.querySelector('.tc-ai-id').textContent==='#${event.id}'`),'restore first turn and live widget');
    await switchTurn(2);
    await until(()=>evaluate(`!window.tcFrame && document.querySelectorAll('.tc-ai-answer li').length===3`),'restore second answer');
    await askAgain();
    await focused();
    await send('Input.insertText',{text:'请把选中的句子改写成具体的例子'});
    await evaluate(`window.tcDraftEditor=document.activeElement;true`);
    await switchTurn(1);
    await until(()=>evaluate(`!!document.querySelector('.tc-ai-history-pane iframe') && !!window.tcCurve`),'compare earlier widget while composing');
    await switchTurn(2);
    await until(()=>evaluate(`document.querySelectorAll('.tc-ai-history-pane li').length===3 && !document.querySelector('.tc-ai-card.is-morphing')`),'compare second answer while composing');
    const toggle = () => evaluate(`document.querySelector('.tc-ai-history-toggle').click();document.querySelector('.tc-ai-history-pane').hidden`);
    assert.equal(await toggle(),true);
    assert.equal(await toggle(),false);
    report.data.followUp=await evaluate(`(()=>{const card=document.querySelector('.tc-ai-card');return {turns:[...card.querySelectorAll('.tc-ai-turns button')].map(el=>el.textContent),active:card.querySelector('.tc-ai-turns .is-active').textContent,sameEditor:document.activeElement===window.tcDraftEditor,draft:window.tcDraftEditor.textContent,referenceItems:card.querySelectorAll('.tc-ai-history-pane li').length}})()`);
    assert.deepEqual(report.data.followUp,{turns:['1','2'],active:'2',sameEditor:true,draft:'请把选中的句子改写成具体的例子',referenceItems:3});
    if(options.screenshots) {
      await until(()=>evaluate(`!document.querySelector('.tc-ai-card.is-morphing')`),'reference expanded');
      await evaluate(`document.querySelector('.tc-ai-card').scrollIntoView({block:'center',behavior:'instant'});true`);
      await desktop.screenshot('desktop-v030-inline-history');
    }
    await send('Input.insertText',{text:'。'});
    await enter();
    const follow=(await tool('poll_obsidian_events',{})).events[0];
    assert.equal(follow.prompt,'请把选中的句子改写成具体的例子。');
    assert.equal(follow.selection.text,selected);
    assert.notEqual(follow.id,event.id);
    const {sha256}=await tool('read_note',{path:note,start_line:1,end_line:1});
    for (const decision of ['拒绝','接受']) {
      const pending=tool('propose_note_edit',{event_id:follow.id,replacement,summary:'用频率加倍的例子说明周期与波峰间距的变化。',expected_sha256:sha256});
      const button=`document.querySelector('.tc-ai-${decision==='拒绝'?'reject':'accept'}')`;
      await until(()=>evaluate(`Boolean(${button})`),'AI diff '+decision);
      assert.equal(readText(note),waveText);
      await settled();
      const diff = await evaluate(`(()=>{const values=s=>[...document.querySelectorAll(s)].map(el=>el.textContent);return {stats:values('.tc-ai-count'),removed:values('.tc-ai-row.is-removed .tc-ai-code'),added:values('.tc-ai-row.is-added .tc-ai-code'),signs:values('.tc-ai-row:is(.is-removed,.is-added) .tc-ai-sign'),changes:values('.tc-ai-change'),selected:app.workspace.activeLeaf.view.editor.getSelection(),marked:!!document.querySelector('.tc-ai-removed') && !document.querySelector('.modal')}})()`);
      assert.deepEqual(diff.stats,['+2','-1']);
      assert.deepEqual(diff.signs,['-','+','+']);
      assert.deepEqual(diff.removed,[selected]);
      assert.equal(diff.added.join('\n'),replacement);
      assert.ok(diff.marked && !diff.selected && diff.changes.includes('周期'));
      report.data.diff=diff;
      if(decision==='接受') await desktop.screenshot('desktop-v030-inline-diff');
      await evaluate(`${button}.click();true`);
      assert.equal((await pending).accepted,decision==='接受');
      await dismissed();
    }
    await tool('write_note',{path:note,content:'stale',expected_sha256:sha256},/conflict/);
    assert.equal(readText(note),waveText.replace(selected,replacement));
    await until(()=>evaluate(`app.workspace.activeLeaf.view.editor.getValue()===${JSON.stringify(waveText.replace(selected,replacement))}`),'editor received accepted edit');
    await evaluate(`app.workspace.activeLeaf.view.editor.setCursor({line:0,ch:0});true`);
    assert.equal(await evaluate(`app.commands.executeCommandById('team-core:send-to-ai')`),true,'repeat send after accepting a proposal');
    await focused();
    await send('Input.insertText', { text:'整篇修改' });
    await enter();
    await until(()=>evaluate(`Array.from(document.querySelectorAll('.tc-ai-head button')).some(el=>el.textContent==='复制指令')`),'queued prompt pointer');
    const queued=await tool('poll_obsidian_events',{mark_consumed:false});
    assert.equal(queued.count,1);
    assert.equal(queued.events[0].type,'note_prompt');
    assert.equal(queued.events[0].prompt,'整篇修改');
    await evaluate(`app.commands.executeCommandById('team-core:clear-ai-queue')`);
    assert.equal((await tool('poll_obsidian_events',{unread_only:false})).count,0);
    await dismissed();
  }, [note]);
  await run('interactive-html-insert-live-preview-reading-and-reopen',async()=>{
    // The previous case leaves the cursor at the title. Place it at EOF
    // explicitly before checking the persisted trailing fence and blank line.
    const before=readText(note);
    await evaluate(`(()=>{const e=app.workspace.activeLeaf.view.editor;e.setCursor(e.offsetToPos(e.getValue().length));return true})()`);
    await evaluate(`app.commands.executeCommandById('team-core:send-to-ai')`);
    await focused();
    await settled();
    const reopened = await evaluate(`(()=>{const old=document.querySelector('.tc-ai-card');[...old.querySelectorAll('button')].find(b=>b.textContent==='关闭').click();const closing=old.matches('.is-closing')||matchMedia('(prefers-reduced-motion: reduce)').matches;app.commands.executeCommandById('team-core:send-to-ai');return closing&&!old.isConnected&&document.querySelectorAll('.tc-ai-card').length===1})()`);
    assert.ok(reopened,'reopen during close preempts the old card');
    await focused();
    await send('Input.insertText',{text:'画一条可以调节频率的正弦曲线'});
    await enter();
    const [event]=(await tool('poll_obsidian_events',{})).events;
    await tool('reply_to_event',{event_id:event.id,visual_type:'interactive_chart',message:'**交互实验** · 拖动下方滑块，观察频率与周期的关系。',widget_html:widgetHtml});
    await settled();
    await evaluate(`[...document.querySelectorAll('.tc-ai-actions button')].find(b=>b.textContent==='插入到下方').click();true`);
    await dismissed();
    await until(()=>evaluate(`!!document.querySelector('.is-live-preview iframe.tc-ai-frame')`),'Live Preview iframe');
    assert.ok(await evaluate(`(()=>{const e=app.workspace.activeLeaf.view.editor;return !e.getLine(e.getCursor().line)&&e.getLine(e.getCursor().line-1)==='\`\`\`' && e.hasFocus()})()`),'cursor after fence');
    report.data.livePreview=await dragCurve();
    if(options.screenshots) {
      await send('Input.dispatchMouseEvent',{type:'mouseMoved',x:300,y:180,buttons:0});
      await until(()=>evaluate(`!document.querySelector('.notice')`),'clear queue notice dismissed');
    }
    await desktop.screenshot('desktop-v030-note-rendered-html');
    const expected=before.trimEnd()+'\n\n**交互实验** · 拖动下方滑块，观察频率与周期的关系。\n\n```interactive-html\n'+widgetHtml+'\n```\n\n';
    await until(()=>readText(note)===expected,'clean fences and original note persisted');
    await evaluate(`(async()=>{const leaf=app.workspace.activeLeaf;await leaf.setViewState({type:'markdown',state:{file:${JSON.stringify(note)},mode:'preview'}});return true})()`);
    await until(()=>evaluate(`!!window.tcFrame?.closest('.markdown-preview-view')`),'reading iframe');
    report.data.reading=await dragCurve();
  },[note]);
  await run('native-ai-editor-link-and-tag-completion', async () => {
    await evaluate(`(async()=>{const leaf=app.workspace.getLeaf(true);await leaf.openFile(app.vault.getFileByPath('Start.md'),{state:{mode:'source'}});return true})()`);
    await evaluate(`app.commands.executeCommandById('team-core:send-to-ai')`);
    await focused();
    for (const [prefix, expected] of [['[[Referen','References'], [' #fixturePro','fixturePromptTag']]) {
      await send('Input.insertText', {text:prefix});
      await until(()=>evaluate(`Array.from(document.querySelectorAll('.suggestion-container')).some(el=>el.offsetHeight && el.innerText.includes('${expected}'))`), `native completion ${expected}`);
      await enter();
      await until(()=>evaluate(`document.querySelector('${editor}')?.textContent.includes('${expected}')`),`accepted ${expected} without sending`);
    }
    assert.equal((await tool('poll_obsidian_events',{})).count,0);
    await enter();
    await until(()=>evaluate(`!document.querySelector('${editor}')`),'native editor dismissed');
    const { events }=await tool('poll_obsidian_events',{});
    assert.equal(events.length,1);
    assert.match(events[0].prompt,/\[\[References\]\]\s+#fixturePromptTag/);
    assert.equal(readText('Start.md'),'# Fixture\n');
    await evaluate(`[...document.querySelectorAll('.workspace-leaf.mod-active .tc-ai-head button')].find(b=>b.textContent==='取消').click();true`);
    await tool('reply_to_event',{event_id:events[0].id,visual_type:'none',message:'late'},/not_found|已取消/);
  }, ['Start.md']);
  await run('inline-ai-closed-note-and-concurrent-editor-conflict',async()=>{
    const path='References.md';
    const saved=readText(path);
    const pending=tool('propose_note_edit',{path,replacement:'新版说明'}, /conflict|变更|未保存/).then(()=>null,e=>e);
    await until(()=>evaluate(`app.workspace.activeLeaf.view.file?.path==='References.md' && !!document.querySelector('.workspace-leaf.mod-active .tc-ai-accept')`),'unopened target auto-open');
    await evaluate(`(()=>{const e=app.workspace.activeLeaf.view.editor;e.replaceRange('保留用户修改\\n',{line:0,ch:0});document.querySelector('.workspace-leaf.mod-active .tc-ai-accept').click();return true})()`);
    const failure=await pending;
    if(failure)throw failure;
    await until(()=>readText(path)==='保留用户修改\n'+saved,'user edit persisted');
  }, ['References.md']);
  await run('local-cli-stream-history-widget-cancel-and-error',async()=>{
    const script='.obsidian/plugins/team-core/fixture-cli.cjs';
    desktop.put(script,`let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',s=>input+=s);
      process.stdin.on('end',()=>{
        const data=JSON.parse(input.trim().split('\\n').at(-1));
        const emit=(type,text)=>console.log(JSON.stringify({type,text}));
        if(data.path!=='References.md')process.exit(4);
        if(data.question==='停止测试'){emit('text','等待停止 '+process.pid);setInterval(()=>{},1000);return;}
        if(data.history.length){emit('text',data.history[0].answer.includes('频率')?'第二轮：间距减半。':'缺少上下文');return;}
        emit('thinking','对照选区与波形示例');
        console.log(JSON.stringify({type:'tool_use',name:'read_note'}));
        emit('delta','**频率** 与周期');
        setTimeout(()=>emit('delta','互为倒数。'),450);
        setTimeout(()=>{emit('text','\\n\\n'+String.fromCharCode(96).repeat(3)+'interactive-html\\n<div>波形示意</div>\\n'+String.fromCharCode(96).repeat(3));emit('done','');},2800);
      });`);
    const card=`document.querySelector('.workspace-leaf.mod-active .tc-ai-card')`;
    const click=label=>evaluate(`[...${card}.querySelectorAll('button')].find(b=>b.textContent===${JSON.stringify(label)}).click();true`);
    const wait=(expr,label)=>until(()=>evaluate(expr),label,10000);
    const ask=async text=>{await focused();await send('Input.insertText',{text});await enter();};
    const open=()=>evaluate(`app.commands.executeCommandById('team-core:send-to-ai')`);
    const options={aiClientMode:'cli',aiCliProvider:'custom',aiCliCommand:process.execPath,aiCliExtraArgs:script};
    await evaluate(`Object.assign(${settings},${JSON.stringify(options)});true`);
    try {
      await open();await ask('解释波形');
      await wait(`${card}?.querySelector('.tc-ai-answer strong')?.textContent==='频率'`,'first streamed Markdown');
      assert.equal(await evaluate(`${card}.querySelector('.tc-ai-trace').open`),false);
      await evaluate(`${card}.querySelector('.tc-ai-trace summary').click();true`);
      await wait(`${card}?.querySelector('.tc-ai-trace[open] .tc-ai-trace-log')?.textContent.includes('read_note') && ${card}.innerText.includes('互为倒数')`,'stream delta and tool');
      assert.ok(await evaluate(`${card}.innerText.includes('对照选区') && ${card}.innerText.includes('停止') && !${card}.hasAttribute('aria-label')`));
      await desktop.screenshot('desktop-v040-cli-stream');
      await wait(`${card}?.dataset.stage==='replied' && !!${card}.querySelector('iframe.tc-ai-frame')`,'interactive reply');
      await click('继续追问');await ask('加倍后呢？');
      await wait(`${card}?.querySelector('.tc-ai-turns .is-active')?.textContent==='2' && ${card}.innerText.includes('间距减半')`,'second CLI response');
      await click('1');await wait(`!!${card}?.querySelector('iframe.tc-ai-frame')`,'restore widget');
      await click('继续追问');await ask('停止测试');
      await wait(`${card}?.querySelector('.tc-ai-answer')?.textContent.includes('等待停止')`,'running CLI');
      const pid=Number((await evaluate(`${card}.querySelector('.tc-ai-answer').textContent`)).trim().split(' ').at(-1));
      assert.ok(pid>0);await click('停止');await focused();
      await until(()=>{try{process.kill(pid,0);return false;}catch{return true;}},'CLI exited');
      assert.ok(await evaluate(`${card}.innerText.includes('停止测试')`));
      await evaluate(`${settings}.aiCliCommand='team-core-fixture-missing-cli';true`);
      await click('发送');await wait(`${card}?.querySelector('.tc-ai-cli-error')?.textContent.includes('MCP')`,'missing CLI guidance');
      await click('关闭');await dismissed();
      report.data.cli={streamed:true,trace:true,turns:2,widget:true,stopped:true,missingCommand:true};
    } finally { await evaluate(`${settings}.aiClientMode='mcp';true`); }
  });
} catch (error) {
  report.error(error);
} finally {
  try { await mcp?.close(); }
  catch (error) { report.error(error); }
  report.data.calls = calls;
  await report.finish(desktop);
}
