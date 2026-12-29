import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { parseArgs } from 'node:util';
import { createDesktop, createReport, desktopOptions, listenLocal, until } from './e2e/desktop.mjs';

const { values: options } = parseArgs({ options: desktopOptions });
if (options.help) {
  console.log('npm run e2e:inbox -- --allow-desktop [--obsidian EXE] [--temp-root DIR] [--keep] [--report NEW_JSON]');
  process.exit(0);
}

const report = createReport('inbox', options);
const desktop = createDesktop(options, 'inbox');
const board = '私人笔记/测试 看板.md';
const note = '私人笔记/测试 灵感.md';
const alternateNote = '私人笔记/测试 新目标.md';
const boardStart = '---\nteam-core-board: true\n---\n\n## 灵感\n\n- [ ] 现有卡片\n\n## 反馈\n\n- [x] 已处理\n';
const noteStart = '# 标题\n\n## 收集\n\n保留正文\n\n## 其他\n\n不应插在这里\n';
const requests = [];
const api = '/team-core-inbox/api/inbox';
const user = 'fixture-inbox-user';
const password = 'fixture-inbox-password';
const auth = `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
const read = path => readFileSync(desktop.path(path), 'utf8');
const receipts = () => JSON.parse(read('.obsidian/plugins/team-core/local-state.json')).inboxReceipts;
const route = () => JSON.parse(read(board).split('%% kanban:settings\n```\n')[1].split('\n')[0])['team-core-inbox'];
let migratedBoard;
let active = null;
const server = createServer(async (req, res) => {
  if (req.url === '/team-core-inbox/api/version-policy' && req.method === 'GET' && req.headers.authorization === auth && req.headers['x-team-core-version'] === '0.4.0') return res.writeHead(200).end('{"minVersion":"0.4.0"}');
  const request = { method: req.method, path: req.url, status: null };
  requests.push(request);
  res.on('finish', () => { request.status = res.statusCode; });
  const reply = (status, body = '') => res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' }).end(body);
  if (![api, `${api}/ack`].includes(req.url)) return reply(404);
  if (req.headers.authorization !== auth) return reply(401);
  if (req.method === 'GET' && req.url === api) {
    const scenario = active;
    if (!scenario) return reply(200, '{"items":[]}');
    if (scenario.hold) await scenario.hold;
    if (!res.destroyed) reply(scenario.status ?? 200, scenario.body ?? JSON.stringify({ items: scenario.items ?? [] }));
  } else if (req.method === 'POST' && req.url === `${api}/ack`) {
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 8192) return reply(413);
        chunks.push(chunk);
      }
      request.ids = JSON.parse(Buffer.concat(chunks).toString()).ids;
      const path = active?.path;
      request.fileAtAck = path && existsSync(desktop.path(path)) ? read(path) : null;
      const local = receipts();
      request.pendingAtAck = request.ids.every(id => local.pending.includes(createHash('sha256')
        .update(JSON.stringify([`http://${req.headers.host}/team-core-inbox/api`, user, id])).digest('hex')));
      if (active?.dropAck) {
        request.status = 'disconnected';
        return res.destroy();
      }
      reply(active?.ackStatus ?? 200, '{}');
    } catch {
      if (!res.destroyed) reply(400);
    }
  } else reply(405);
});

try {
  desktop.put('Start.md', '# Fixture\n');
  desktop.put(board, boardStart);
  desktop.put(note, noteStart);
  const endpoint = await listenLocal(server);
  const { evaluate, send } = await desktop.start({ gitUrl: `${endpoint}/fixture.git`, gitUsername: user, gitPassword: password, inboxTargetNotePath: board });
  const plugin = `app.plugins.plugins['team-core']`;
  const idle = () => evaluate(`!${plugin}.pullingQqInbox`);
  await report.test('startup-pull-with-empty-inbox', async () => {
    await until(() => requests.length && requests[0].status === 200, 'startup inbox GET');
    await until(idle, 'startup pull completed');
    assert.deepEqual(requests.map(row => [row.method, row.path, row.status]), [['GET', api, 200]]);
    migratedBoard = read(board);
    assert.equal(migratedBoard.split('%% kanban:settings')[0], boardStart);
    assert.equal(route().section,'');
  }, () => ({ requests: requests.slice(), files: { [board]: read(board) } }));

  const command = `app.commands.executeCommandById('team-core:pull-qq-inbox')`;
  await report.test('manual-empty-pull-posts-notice', async () => {
    // Verify the interactive command and the renderer's notice host are ready
    // before checking any particular error notification.
    await until(async () => {
      assert.equal(await evaluate(command), true);
      await until(idle, 'manual empty pull completed');
      return (await desktop.notices()).includes('当前没有新的灵感');
    }, 'empty inbox notice');
    assert.equal(read(board), migratedBoard);
  });
  async function run(id, scenario, action) {
    const offset = requests.length;
    const noticeOffset = (await desktop.notices()).length;
    active = scenario;
    const rows = () => requests.slice(offset);
    const trigger = async () => { assert.equal(await evaluate(command), true); };
    const result = async () => {
      await until(() => rows().length > 0 && rows().every(row => row.status !== null), `HTTP response for ${id}`);
      await until(idle, `inbox idle after ${id}`);
      return rows();
    };
    await report.test(id, async () => {
      try { await action({ trigger, result, rows }); }
      finally { scenario.release?.(); }
    }, async () => ({ requests: rows(), notices: (await desktop.notices()).slice(noticeOffset), files: Object.fromEntries([scenario.path, ...(scenario.otherPaths ?? [])].map(path => [path, existsSync(desktop.path(path)) ? read(path) : null])) }));
    await until(idle, `clean up ${id}`);
    active = null;
  }

  await evaluate(`${plugin}.teamCoreSettings.inboxTargetSection='灵感';${plugin}.teamCoreSettings.inboxFeedbackSection='反馈';${plugin}.refreshInboxRoute(true)`);
  await run('route-mixed-items-and-ack-after-write', { path: board, items: [
    { id: 'idea-1', text: '多行灵感\n第二行', tags: ['回归测试'] },
    { id: 'feedback-1', text: '反馈内容', kind: 'feedback', sender: '测试用户' },
    { id: 'invalid', text: '  ' },
  ] }, async ({ trigger, result }) => {
    await trigger();
    const rows = await result();
    assert.deepEqual(rows.map(row => [row.method, row.status]), [['GET', 200], ['POST', 200]]);
    assert.deepEqual(rows[1].ids, ['idea-1', 'feedback-1']);
    assert.equal(rows[1].pendingAtAck, true);
    assert.equal(receipts().pending.length, 0);
    assert.equal(receipts().confirmed.length, 2);
    const text = read(board);
    assert.equal(rows[1].fileAtAck, text);
    const [ideas, feedback] = text.split('## 反馈');
    assert.match(ideas, /现有卡片[\s\S]*多行灵感<br>第二行/);
    assert.doesNotMatch(ideas, /反馈内容/);
    assert.match(feedback, /已处理[\s\S]*【反馈 · 测试用户】反馈内容/);
  });

  await evaluate(`${plugin}.teamCoreSettings.inboxTargetNotePath=${JSON.stringify(note)};${plugin}.teamCoreSettings.inboxTargetSection='收集';${plugin}.teamCoreSettings.inboxFeedbackSection='';${plugin}.refreshInboxRoute(true)`);
  const targetBefore = read(note);
  for (const [id, fault] of [
    ['permission-denied-keeps-original', { status: 403, notice: 'HTTP 403' }],
    ['malformed-response-keeps-original', { body: '{bad', notice: '无效的 JSON' }],
    ['server-unavailable-keeps-original', { status: 503, notice: 'HTTP 503' }],
  ]) {
    await run(id, { path: note, ...fault }, async ({ trigger, result }) => {
      await trigger();
      assert.deepEqual((await result()).map(row => [row.method, row.status]), [['GET', fault.status ?? 200]]);
      assert.equal(read(note), targetBefore);
      await until(async () => (await desktop.notices()).some(text => text.includes(fault.notice)), `notice: ${fault.notice}`);
    });
  }

  const delayed = { path: note, items: [{ id: 'retry-1', text: '重试后成功', source: 'qq-feedback', sender: '测试成员' }] };
  delayed.hold = new Promise(resolve => { delayed.release = resolve; });
  await run('recover-and-coalesce-overlapping-pulls', delayed, async ({ trigger, result, rows }) => {
    await trigger();
    await until(() => rows().length, 'held GET received');
    assert.equal(read(note), targetBefore);
    await trigger();
    // A second command while the first GET is held must not enqueue another pull.
    assert.equal(await evaluate(`${plugin}.pullingQqInbox`), true);
    delayed.release();
    const traffic = await result();
    assert.deepEqual(traffic.map(row => [row.method, row.status]), [['GET', 200], ['POST', 200]]);
    assert.deepEqual(traffic[1].ids, ['retry-1']);
    const text = read(note);
    assert.equal(traffic[1].fileAtAck, text);
    assert.match(text, /## 收集[\s\S]*保留正文[\s\S]*> \[!tip\] 反馈[\s\S]*重试后成功[\s\S]*## 其他\n\n不应插在这里/);
    assert.equal(text.match(/重试后成功/g).length, 1);
  });

  const replay = { path: note, ackStatus: 503, items: [
    { id: 'ack-replay-1', text: 'ACK 重投样本' },
    { id: 'ack-replay-1', text: '重复 ID 的后续正文' },
    { id: 'ack-replay-2', text: 'ACK 重投样本' }
  ] };
  await run('ack-failure-and-replay-do-not-duplicate-a-note-item', replay, async ({ trigger, result, rows }) => {
    const noticesBefore = (await desktop.notices()).length;
    await trigger();
    const first = await result();
    assert.deepEqual(first.map(row => [row.method, row.status]), [['GET', 200], ['POST', 503]]);
    assert.deepEqual(first[1].ids, ['ack-replay-1', 'ack-replay-2']);
    const saved = read(note);
    assert.equal(first[1].fileAtAck, saved);
    assert.equal(saved.match(/ACK 重投样本/g)?.length, 2);
    assert.equal(first[1].pendingAtAck, true);
    assert.doesNotMatch(saved, /team-core-inbox-receipts/);
    assert.doesNotMatch(saved, /重复 ID 的后续正文/);
    const noticesAfterFailure = (await desktop.notices()).slice(noticesBefore);
    assert.ok(noticesAfterFailure.some(text => /消息已保存在 .+服务器确认失败.*HTTP 503/.test(text)), JSON.stringify(noticesAfterFailure));
    assert.ok(noticesAfterFailure.every(text => !text.startsWith('已拉取')), JSON.stringify(noticesAfterFailure));

    await evaluate(`(async()=>{await ${plugin}.saveSettings();return true})()`);
    replay.ackStatus = 204;
    await evaluate(`(async()=>{await app.plugins.disablePlugin('team-core');await app.plugins.enablePlugin('team-core');return true})()`);
    await until(() => rows().length >= 4, 'startup replay after plugin reload');
    const traffic = await result();
    assert.deepEqual(traffic.slice(2).map(row => [row.method, row.status]), [['GET', 200], ['POST', 204]]);
    assert.deepEqual(traffic[3].ids, first[1].ids);
    assert.equal(traffic[3].pendingAtAck, true);
    assert.equal(receipts().pending.length, 0);
    assert.equal(traffic[3].fileAtAck, saved);
    assert.equal(read(note), saved);
  });

  const disconnect = { path: board, dropAck: true, items: [{ id: 'disconnect-1', text: '断线确认样本' }] };
  await evaluate(`${plugin}.teamCoreSettings.inboxTargetNotePath=${JSON.stringify(board)};${plugin}.teamCoreSettings.inboxTargetSection='灵感';${plugin}.refreshInboxRoute(true)`);
  await run('ack-disconnect-retries-existing-board-card', disconnect, async ({ trigger, result, rows }) => {
    const noticesBefore = (await desktop.notices()).length;
    await trigger();
    const first = await result();
    assert.deepEqual([first[0].method, first[0].status], ['GET', 200]);
    // Obsidian's HTTP client can resend after the socket closes.
    const dropped = first.slice(1);
    assert.ok(dropped.length > 0);
    const saved = read(board);
    for (const row of dropped) {
      assert.deepEqual([row.method, row.status, row.ids], ['POST', 'disconnected', ['disconnect-1']]);
      assert.equal(row.fileAtAck, saved);
    }
    assert.equal(saved.match(/断线确认样本/g)?.length, 1);
    assert.match(saved, /## 灵感[\s\S]*- \[ \] 断线确认样本[\s\S]*## 反馈/);
    const noticesAfterFailure = (await desktop.notices()).slice(noticesBefore);
    assert.ok(noticesAfterFailure.some(text => /服务器确认失败.*网络请求失败/.test(text)), JSON.stringify(noticesAfterFailure));
    assert.ok(noticesAfterFailure.every(text => !text.startsWith('已拉取')), JSON.stringify(noticesAfterFailure));
    disconnect.dropAck = false;
    await trigger();
    await until(() => rows().length >= first.length + 2, 'board retry reached the server');
    const traffic = await result();
    const retry = traffic.slice(first.length);
    assert.deepEqual(retry.map(row => [row.method, row.status]), [['GET', 200], ['POST', 200]]);
    assert.deepEqual(retry[1].ids, ['disconnect-1']);
    assert.equal(retry[1].fileAtAck, saved);
    assert.equal(read(board), saved);
    await until(async () => (await desktop.notices()).includes('已向服务器确认 1 条本地已有消息'), 'interactive replay confirmation');
  });

  await run('failed-note-write-does-not-ack', { path: board, items: [{ id: 'unsaved-1', text: '落盘失败样本' }] }, async ({ trigger, result }) => {
    const before = read(board);
    await evaluate(`(()=>{
      const original=app.vault.process;
      globalThis.__restoreInboxProcess=()=>{app.vault.process=original;delete globalThis.__restoreInboxProcess};
      app.vault.process=function(file,...args){
        if(file.path===${JSON.stringify(board)})return Promise.reject(new Error('fixture: 无法写入目标笔记'));
        return original.call(this,file,...args);
      };
    })()`);
    try {
      await trigger();
      assert.deepEqual((await result()).map(row => [row.method, row.status]), [['GET', 200]]);
      assert.equal(read(board), before);
      await until(async () => (await desktop.notices()).includes('fixture: 无法写入目标笔记'), 'failed note write notice');
    } finally {
      await evaluate('globalThis.__restoreInboxProcess()');
    }
  });
  const afterBoardEdit = { path: board, ackStatus: 503, items: [{ id: 'board-edit-replay', text: '编辑后重投原始卡片' }] };
  await run('ack-replay-preserves-native-board-edit', afterBoardEdit, async ({ trigger, result, rows }) => {
    await trigger();
    const first = await result();
    assert.deepEqual(first.map(row => [row.method, row.status]), [['GET', 200], ['POST', 503]]);
    assert.deepEqual(first[1].ids, ['board-edit-replay']);
    const saved = read(board);
    assert.equal(first[1].fileAtAck, saved);

    const state = { type: 'team-core-kanban', active: true, state: { file: board } };
    await evaluate(`(async()=>{const leaf=app.workspace.getLeaf(false);await leaf.setViewState(${JSON.stringify(state)});app.workspace.setActiveLeaf(leaf,{focus:true})})()`);
    const card = `.team-core-kanban-card`;
    const editor = '.team-core-kanban-native-editor .cm-content[contenteditable=true]';
    assert.equal(await until(() => evaluate(`(()=>{
      const card=[...document.querySelectorAll('${card}')].find(el=>el.textContent.includes('编辑后重投原始卡片'));
      if(!card)return false;
      card.dispatchEvent(new MouseEvent('dblclick',{bubbles:true}));
      return true;
    })()`), 'open delivered card in native editor'), true);
    await until(() => evaluate(`document.querySelector('${editor}')===document.activeElement`), 'focus delivered card editor');
    await send('Input.insertText', { text: '已保存编辑' });
    const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...enter });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...enter });
    await until(() => read(board).includes('编辑后重投原始卡片已保存编辑'), 'save delivered card edit');

    const edited = read(board);
    assert.equal(first[1].pendingAtAck, true);
    assert.equal(receipts().pending.length, 1);
    assert.doesNotMatch(saved + edited, /team-core-inbox-receipts/);
    afterBoardEdit.ackStatus = 204;
    await trigger();
    await until(() => rows().length >= 4, 'edited card replay reached server');
    const retry = (await result()).slice(2);
    assert.deepEqual(retry.map(row => [row.method, row.status]), [['GET', 200], ['POST', 204]]);
    assert.deepEqual(retry[1].ids, first[1].ids);
    assert.equal(retry[1].fileAtAck, edited);
    assert.equal(read(board), edited);
    assert.equal(edited.match(/编辑后重投原始卡片/g)?.length, 1);
  });

  const switchTarget = { path: note, otherPaths: [alternateNote], ackStatus: 503, items: [{ id: 'switch-target-replay', text: '跨目标重投样本' }] };
  await evaluate(`${plugin}.teamCoreSettings.inboxTargetNotePath=${JSON.stringify(note)};${plugin}.teamCoreSettings.inboxTargetSection='收集';${plugin}.refreshInboxRoute(true)`);
  await run('ack-replay-after-target-change-and-plugin-reload', switchTarget, async ({ trigger, result, rows }) => {
    await trigger();
    const first = await result();
    assert.deepEqual(first.map(row => [row.method, row.status]), [['GET', 200], ['POST', 503]]);
    assert.deepEqual(first[1].ids, ['switch-target-replay']);
    const saved = read(note);
    assert.equal(first[1].fileAtAck, saved);
    assert.equal(saved.match(/跨目标重投样本/g)?.length, 1);

    await evaluate(`(async()=>{
      const plugin=${plugin};
      plugin.teamCoreSettings.inboxTargetNotePath=${JSON.stringify(alternateNote)};
      await plugin.saveSettings();
    })()`);
    switchTarget.ackStatus = 204;
    const noticeOffset = (await desktop.notices()).length;
    await evaluate(`(async()=>{await app.plugins.disablePlugin('team-core');await app.plugins.enablePlugin('team-core')})()`);
    await until(() => rows().length >= 4, 'cross-target replay reached server');
    const retry = (await result()).slice(2);
    assert.deepEqual(retry.map(row => [row.method, row.status]), [['GET', 200], ['POST', 204]]);
    assert.deepEqual(retry[1].ids, first[1].ids);
    assert.equal(retry[1].fileAtAck, saved);
    assert.equal(read(note), saved);
    assert.equal(existsSync(desktop.path(alternateNote)), false, 'ACK-only replay must not create the new target');
    assert.ok((await desktop.notices()).slice(noticeOffset).every(text => !text.startsWith('已拉取')));
  });

  const automaticOffset = requests.length;
  const automaticScenario = {
    path: alternateNote,
    items: [{ id: 'automatic-interval-id', text: '可见窗口轮询样本' }],
  };
  let automaticEvidence;
  await report.test('visible-interval-focus-and-sync-triggers-respect-throttle', async () => {
    await evaluate(`(()=>{
      globalThis.__e2eOriginalSetInterval=window.setInterval;
      globalThis.__e2eInboxIntervals=[];
      window.setInterval=function(callback,ms,...args){
        if(ms===300000)globalThis.__e2eInboxIntervals.push(callback);
        return globalThis.__e2eOriginalSetInterval.call(this,callback,ms,...args);
      };
    })()`);
    await evaluate(`(async()=>{await app.plugins.disablePlugin('team-core');await app.plugins.enablePlugin('team-core');return true})()`);
    await evaluate('window.setInterval=globalThis.__e2eOriginalSetInterval');
    const intervalCount = await evaluate('globalThis.__e2eInboxIntervals.length');
    assert.equal(intervalCount, 1, 'plugin registers one five-minute Inbox interval');
    await until(() => requests.length > automaticOffset && requests.slice(automaticOffset).every(row => row.status !== null) && idle(), 'reload startup inbox pull settled');

    const before = requests.length;
    active = automaticScenario;
    await evaluate(`Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});globalThis.__e2eInboxIntervals[0]()`);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(requests.length, before, 'hidden-window interval does not pull');

    await evaluate(`delete document.visibilityState;app.plugins.plugins['team-core'].lastQqInboxPullAt=0;globalThis.__e2eInboxIntervals[0]()`);
    await until(() => requests.slice(before).length >= 2 && requests.slice(before).every(row => row.status !== null) && idle(), 'visible-window interval pull and ACK');
    assert.deepEqual(requests.slice(before).map(row => [row.method, row.status]), [['GET', 200], ['POST', 200]]);
    assert.deepEqual(requests[before + 1].ids, ['automatic-interval-id']);
    const saved = read(alternateNote);
    assert.match(saved, /可见窗口轮询样本/);
    assert.equal(requests[before + 1].fileAtAck, saved);

    const throttledCount = requests.length;
    await evaluate(`(()=>{
      window.dispatchEvent(new Event('focus'));
      globalThis.__e2eInboxIntervals[0]();
    })()`);
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(requests.length, throttledCount, 'focus and interval triggers within 15 seconds are coalesced');

    active = { path: alternateNote, items: [{ id: 'focus-trigger-id', text: '窗口焦点拉取样本' }] };
    await evaluate(`(()=>{app.plugins.plugins['team-core'].lastQqInboxPullAt=0;window.dispatchEvent(new Event('focus'))})()`);
    await until(() => requests.slice(throttledCount).length >= 2 && requests.slice(throttledCount).every(row => row.status !== null) && idle(), 'focus-triggered Inbox pull and ACK');
    assert.deepEqual(requests.slice(throttledCount).map(row => [row.method, row.status]), [['GET', 200], ['POST', 200]]);
    assert.deepEqual(requests[throttledCount + 1].ids, ['focus-trigger-id']);

    const focusCount = requests.length;
    active = { path: alternateNote, items: [{ id: 'sync-trigger-id', text: '同步状态栏触发样本' }] };
    await evaluate(`(()=>{
      const plugin=app.plugins.plugins['team-core'];
      plugin.lastQqInboxPullAt=0;
      plugin.coordinator.runManual=async()=>{};
      document.querySelector('.team-core-status').click();
    })()`);
    await until(() => requests.slice(focusCount).length >= 2 && requests.slice(focusCount).every(row => row.status !== null) && idle(), 'sync-status trigger Inbox pull and ACK');
    assert.deepEqual(requests.slice(focusCount).map(row => [row.method, row.status]), [['GET', 200], ['POST', 200]]);
    assert.deepEqual(requests[focusCount + 1].ids, ['sync-trigger-id']);
    automaticEvidence = { requests: requests.slice(automaticOffset), files: { [alternateNote]: read(alternateNote) } };
  }, () => automaticEvidence ?? ({ requests: requests.slice(automaticOffset), files: { [alternateNote]: existsSync(desktop.path(alternateNote)) ? read(alternateNote) : null } }));
  active = null;

  let settingsEvidence;
  await report.test('settings-inbox-target-scanning-selection-and-private-path-guard', async () => {
    await evaluate(`(async()=>{await app.setting.open();await app.setting.openTabById('team-core');return true})()`);
    const settingsDoc = '(app.setting.activeTab.containerEl.ownerDocument)';
    const targetInput = `${settingsDoc}.querySelector('input[placeholder="输入关键词筛选私人笔记…"]')`;
    const targetRow = `${settingsDoc}.querySelectorAll('.setting-item')`;
    await until(() => evaluate(`Boolean(${targetInput})`), 'Inbox target setting input');
    await evaluate(`(()=>{const input=${targetInput};input.value='测试 看板';input.dispatchEvent(new Event('change',{bubbles:true}))})()`);
    await until(async () => evaluate(`${plugin}.teamCoreSettings.inboxTargetNotePath===${JSON.stringify(board)} && ${plugin}.teamCoreSettings.inboxTargetSection==='灵感'`), 'board target selected and detected');
    await until(async () => {
      const selected = await evaluate(`(()=>{
        const rows=[...${targetRow}];
        const row=rows.find(el=>el.querySelector('.setting-item-name')?.textContent.includes('插入位置（看板列 / 标题）'));
        return row?.querySelector('select')?.value??null;
      })()`);
      return selected === '灵感';
    }, 'board section selector populated');

    const controlValues = await evaluate(`(()=>{
      const rows=[...${targetRow}];
      const find=label=>rows.find(el=>el.querySelector('.setting-item-name')?.textContent.includes(label));
      const section=find('插入位置（看板列 / 标题）')?.querySelector('select');
      const feedback=find('反馈插入位置（管理员）')?.querySelector('select');
      return {sections:[...section.options].map(option=>[option.value,option.textContent]),feedback:[...feedback.options].map(option=>[option.value,option.textContent])};
    })()`);
    assert.deepEqual(controlValues.sections.map(row=>row[0]), ['灵感','反馈']);
    assert.deepEqual(controlValues.feedback.map(row=>row[0]), ['','灵感','反馈']);

    await evaluate(`(()=>{
      const rows=[...${targetRow}];
      const row=rows.find(el=>el.querySelector('.setting-item-name')?.textContent.includes('插入位置（看板列 / 标题）'));
      const select=row.querySelector('select');select.value='反馈';select.dispatchEvent(new Event('change',{bubbles:true}));
      const feedback=rows.find(el=>el.querySelector('.setting-item-name')?.textContent.includes('反馈插入位置（管理员）')).querySelector('select');
      feedback.value='灵感';feedback.dispatchEvent(new Event('change',{bubbles:true}));
    })()`);
    await until(async () => evaluate(`${plugin}.teamCoreSettings.inboxTargetSection==='反馈' && ${plugin}.teamCoreSettings.inboxFeedbackSection==='灵感'`), 'selected board and feedback columns persisted in settings');
    await until(() => {
      const data = JSON.parse(readFileSync(desktop.path('.obsidian/plugins/team-core/data.json'), 'utf8'));
      return data.inboxTargetNotePath === board && !('inboxTargetSection' in data) && !('inboxFeedbackSection' in data) && route().section === '反馈' && route().feedback === '灵感';
    }, 'Inbox target and sections saved to the board');

    await evaluate(`(()=>{const input=${targetInput};input.value='../../Public/Outside.md';input.dispatchEvent(new Event('change',{bubbles:true}))})()`);
    await until(async () => evaluate(`${plugin}.teamCoreSettings.inboxTargetNotePath==='私人笔记/灵感收件箱.md' && ${plugin}.teamCoreSettings.inboxTargetSection===''`), 'non-private setting path falls back to safe default');
    settingsEvidence = {
      board,
      detectedColumns: controlValues.sections,
      detectedFeedbackColumns: controlValues.feedback,
      persisted: JSON.parse(readFileSync(desktop.path('.obsidian/plugins/team-core/data.json'), 'utf8')),
      afterRejectedPath: await evaluate(`({path:${plugin}.teamCoreSettings.inboxTargetNotePath,section:${plugin}.teamCoreSettings.inboxTargetSection})`),
    };
  }, () => settingsEvidence ?? ({ settings: readFileSync(desktop.path('.obsidian/plugins/team-core/data.json'), 'utf8') }));
  assert.ok(requests.every(row => row.path === api || row.path === `${api}/ack`), 'Only Inbox requests are allowed in this suite');
} catch (error) {
  report.error(error);
} finally {
  server.close();
  server.closeAllConnections();
  report.data.requests = requests;
  await report.finish(desktop);
}
