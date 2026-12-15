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
  const { evaluate, send } = await desktop.start({ aiBridgeAllowWrite: false, aiBridgeAllowPrivateNotes: false });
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
    assert.match(result.writes[0],/poll_obsidian_events.*watch_obsidian_events.*propose_note_edit.*expected_sha256.*discard_local_change/);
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
    assert.equal(names.length, 24);
    assert.equal(new Set(names).size, 24);
    assert.ok(mcp.tools.every(t => typeof t.annotations?.readOnlyHint === 'boolean'));
    for (const [name, required] of [
      ['move_note', ['source_path', 'target_path']],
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
    assert.equal(readText(seed), '# Write 13\n');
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
    assert.equal(readText(published), shortDraft);
    assert.equal((await tool('read_note', { path: published })).content, shortDraft);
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
      plugin.coordinator.runManual=async()=>{globalThis.__e2eMcpSyncCalls.push('public')};
      plugin.coordinator.syncPrivateNotes=async()=>{globalThis.__e2eMcpSyncCalls.push('private')};
      plugin.teamCoreSettings.privateSyncEnabled=true;
      return true;
    })()`);
    assert.equal(syncCalls, true);
    for (const target of ['public', 'private', 'both']) {
      const result = await tool('trigger_sync', { target });
      assert.equal(result.synced, target);
      assert.equal(typeof result.state, 'string');
    }
    assert.deepEqual(await evaluate('globalThis.__e2eMcpSyncCalls'), ['public', 'private', 'public', 'private']);
    await evaluate(`app.plugins.plugins['team-core'].teamCoreSettings.privateSyncEnabled=false`);
    await tool('trigger_sync', { target: 'private' }, /未启用私人笔记多端同步/);
    await evaluate(`app.plugins.plugins['team-core'].teamCoreSettings.privateSyncEnabled=true`);

    const created = await tool('write_note', { path: modeTarget, content: '# 初始\n', mode: 'create_only', authors: ['Fixture Author'] });
    assert.equal(created.action, 'created');
    assert.deepEqual(created.authors, ['Fixture Author']);
    assert.equal((await tool('write_note', { path: modeTarget, content: '追加\n', mode: 'append' })).action, 'appended');
    assert.equal((await tool('write_note', { path: modeTarget, content: '# 更新\n' })).action, 'updated');
    assert.equal(readText(modeTarget), '# 更新\n');
    const info = await tool('get_note_info', { path: modeTarget });
    assert.deepEqual(info.authors, ['Fixture Author']);
    assert.deepEqual(await tool('clear_note_authors', { paths: [modeTarget] }), { cleared_paths: [modeTarget] });
    assert.deepEqual(await tool('set_note_authors', { paths: [modeTarget], authors: ['Fixture Author'] }), {
      updated_paths: [modeTarget], authors: ['Fixture Author'],
    });
    await tool('write_note', { path: modeTarget, content: '# Duplicate\n', mode: 'create_only' }, /已存在/);

    await tool('write_note', { path: moveSource, content: '# Move me\n', mode: 'create_only' });
    assert.deepEqual(await tool('move_note', { source_path: moveSource, target_path: moveTarget }), {
      moved_from: moveSource, moved_to: moveTarget, affected_backlinks: 0,
    });
    assert.equal(readText(moveSource), null);
    assert.equal(readText(moveTarget), '# Move me\n');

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
  const focused = () => until(() => evaluate(`document.activeElement.matches('${editor}')`), 'native AI editor autofocus');
  const enter = async (shift = false) => {
    const key = { key:'Enter', code:'Enter', windowsVirtualKeyCode:13, nativeVirtualKeyCode:13, modifiers:shift ? 8 : 0 };
    await send('Input.dispatchKeyEvent', { type:'rawKeyDown', ...key });
    await send('Input.dispatchKeyEvent', { type:'keyUp', ...key });
  };
  await run('mcp-2-editor-sse-replay-diff-and-optimistic-lock', async () => {
    const plugin = `app.plugins.plugins['team-core']`;
    const { command } = await tool('watch_obsidian_events', {});
    const script = /^node "(.+watch-events\.mjs)" --after-id 0 --timeout 0$/.exec(command)?.[1];
    assert.ok(script && existsSync(script));
    const wake = promisify(execFile)(process.execPath, [script, '--after-id', '0', '--timeout', '10'], {timeout: 12000}).catch(e=>({error:e.message}));
    await until(()=>evaluate(`${plugin}.aiBridge.streams.size===1`),'authenticated event stream');
    await evaluate(`(async()=>{const leaf=app.workspace.getLeaf(true);await leaf.openFile(app.vault.getAbstractFileByPath('Start.md'),{state:{mode:'source'}});leaf.view.editor.setSelection({line:0,ch:2},{line:0,ch:9});return app.commands.executeCommandById('team-core:send-to-ai')})()`);
    await focused();
    await send('Input.insertText', { text:'**改标题**' });
    await until(()=>evaluate(`!!document.querySelector('${editor} .cm-strong')`),'Markdown emphasis highlighted');
    await enter(true);
    await send('Input.insertText', { text:'保留正文' });
    await evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true,cancelable:true}))`);
    assert.equal((await tool('poll_obsidian_events',{mark_consumed:false})).count,0);
    await focused();
    const start = performance.now();
    await enter();
    const result=await wake;
    report.data.wakeMs=Math.round(performance.now()-start);
    assert.ok(result.stdout,result.error);
    const event=JSON.parse(result.stdout);
    assert.equal(event.prompt,'**改标题**\n保留正文');
    assert.equal(event.selection.text,'Fixture');
    assert.equal((await tool('poll_obsidian_events',{})).events[0].id,event.id);
    assert.equal((await tool('poll_obsidian_events',{})).count,0);
    const {sha256}=await tool('read_note',{path:'Start.md',start_line:1,end_line:1});
    for (const decision of ['拒绝','接受']) {
      const pending=tool('propose_note_edit',{event_id:event.id,replacement:'Changed',expected_sha256:sha256});
      const button=`[...document.querySelectorAll('.team-core-lc-preview-modal button')].find(el=>el.textContent==='${decision}')`;
      await until(()=>evaluate(`Boolean(${button})`),'AI diff '+decision);
      assert.equal(readText('Start.md'),'# Fixture\n');
      await evaluate(`${button}.click();true`);
      assert.equal((await pending).accepted,decision==='接受');
    }
    await tool('write_note',{path:'Start.md',content:'stale',expected_sha256:sha256},/conflict/);
    assert.equal(readText('Start.md'),'# Changed\n');
    await evaluate(`app.workspace.activeLeaf.view.editor.setCursor({line:0,ch:0});app.commands.executeCommandById('team-core:send-to-ai')`);
    await focused();
    await send('Input.insertText', { text:'整篇修改' });
    await enter();
    await until(()=>evaluate(`Array.from(document.querySelectorAll('.notice button')).some(el=>el.textContent==='复制指针')`),'queued prompt pointer');
    const queued=await tool('poll_obsidian_events',{mark_consumed:false});
    assert.equal(queued.count,1);
    assert.equal(queued.events[0].type,'note_prompt');
    assert.equal(queued.events[0].prompt,'整篇修改');
    await evaluate(`app.commands.executeCommandById('team-core:clear-ai-queue')`);
    assert.equal((await tool('poll_obsidian_events',{unread_only:false})).count,0);
  }, ['Start.md']);
  await run('native-ai-editor-link-and-tag-completion', async () => {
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
    assert.equal(readText('Start.md'),'# Changed\n');
  }, ['Start.md']);
} catch (error) {
  report.error(error);
} finally {
  try { await mcp?.close(); }
  catch (error) { report.error(error); }
  report.data.calls = calls;
  await report.finish(desktop);
}
