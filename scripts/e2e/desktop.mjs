import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const pluginDir = '.obsidian/plugins/team-core';
const repo = fileURLToPath(new URL('../../', import.meta.url));

export const desktopOptions = {
  obsidian: { type: 'string' },
  'temp-root': { type: 'string' },
  report: { type: 'string' },
  screenshots: { type: 'boolean' },
  'allow-desktop': { type: 'boolean' },
  keep: { type: 'boolean' },
  help: { type: 'boolean' },
};

export function requireDesktopOptIn(options) {
  assert.ok(options['allow-desktop'], 'Desktop E2E paused. Use --allow-desktop only when Obsidian windows can open on the secondary display.');
}

export function secondaryDisplay() {
  assert.equal(process.platform, 'win32', 'The desktop E2E entry requires Windows');
  const json = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Windows.Forms
    $displays = @([System.Windows.Forms.Screen]::AllScreens | Where-Object { -not $_.Primary } | ForEach-Object {
      $area = $_.WorkingArea
      [pscustomobject]@{ device = $_.DeviceName; x = $area.X; y = $area.Y; width = $area.Width; height = $area.Height }
    })
    ConvertTo-Json -InputObject $displays -Compress
  `], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  const screens = JSON.parse(json);
  const display = screens.find(screen => [screen.x, screen.y, screen.width, screen.height].every(Number.isInteger)
    && screen.width >= 800 && screen.height >= 600);
  assert.ok(display, 'No usable secondary display detected; refusing to open Obsidian on the primary display.');
  const width = Math.min(1120, display.width - 32);
  const height = Math.min(850, display.height - 32);
  const bounds = { x: display.x + Math.floor((display.width - width) / 2),
    y: display.y + Math.floor((display.height - height) / 2), width, height };
  return { display, bounds };
}

function isWithinDisplay(bounds, display) {
  return bounds && [bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isInteger)
    && bounds.width > 0 && bounds.height > 0
    && bounds.x >= display.x && bounds.y >= display.y
    && bounds.x + bounds.width <= display.x + display.width
    && bounds.y + bounds.height <= display.y + display.height;
}

export async function until(probe, label, ms = 10000) {
  const deadline = Date.now() + ms;
  let last;
  while (Date.now() < deadline) {
    try { const value = await probe(); if (value) return value; } catch (error) { last = error; }
    await delay(50);
  }
  throw new Error(`${label} timed out${last ? `: ${last.message}` : ''}`);
}

export async function listenLocal(server, port = 0) {
  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => { server.off('error', fail); ok(); });
  });
  return `http://127.0.0.1:${server.address().port}`;
}

function childExit(child) {
  return new Promise(resolve => {
    child.once('exit', resolve);
    child.once('error', resolve);
  });
}

function bounded(promise, ms) {
  return Promise.race([promise, delay(ms, undefined, { ref: false })]);
}

export async function connectCdp(url, onEvent) {
  const socket = new WebSocket(url);
  const pending = new Map();
  let sequence = 0;
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) pending.get(message.id)?.(message);
    else onEvent(message);
  });
  socket.addEventListener('close', () => {
    for (const complete of pending.values()) complete({ error: { message: 'CDP disconnected' } });
  });
  await new Promise((ok, fail) => {
    const timer = setTimeout(() => { socket.close(); fail(new Error('CDP connection timed out')); }, 5000);
    socket.addEventListener('open', () => { clearTimeout(timer); ok(); }, { once: true });
    socket.addEventListener('error', () => { clearTimeout(timer); fail(new Error('CDP connection failed')); }, { once: true });
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) { reject(new Error('CDP disconnected')); return; }
    const id = ++sequence;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 12000);
    pending.set(id, message => {
      clearTimeout(timer);
      pending.delete(id);
      if (message.error) reject(new Error(`${method}: ${message.error.message}`));
      else resolve(message.result);
    });
    socket.send(JSON.stringify({ id, method, params }));
  });
  return {
    send,
    close: () => socket.close(),
    async evaluate(expression) {
      const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    },
  };
}

export function createDesktop(options, name) {
  requireDesktopOptIn(options);
  const placement = secondaryDisplay();
  const exe = resolve(options.obsidian ?? process.env.TEAM_CORE_OBSIDIAN_EXE ?? join(process.env.ProgramFiles ?? 'C:/Program Files', 'Obsidian', 'Obsidian.exe'));
  const artifacts = ['main.js', 'manifest.json', 'styles.css'].map(file => join(repo, 'dist', file));
  for (const file of [exe, ...artifacts]) assert.ok(existsSync(file), `Missing ${file}. Use --obsidian or run npm run build as applicable.`);
  const base = mkdtempSync(join(realpathSync(options['temp-root'] ?? tmpdir()), `team-core-${name}-`));
  const vault = join(base, 'TestVault');
  const profile = join(base, 'profile');
  const sockets = new Set();
  const runtimeExceptions = [];
  const consoleMessages = [];
  let child, exited, page, cdp, httpUrl;
  function path(name) {
    const target = resolve(vault, name);
    const fromVault = relative(vault, target);
    assert.ok(fromVault && fromVault !== '..' && !fromVault.startsWith('..\\') && !isAbsolute(fromVault), `Fixture path escapes vault: ${name}`);
    return target;
  }
  function put(name, data) {
    const target = path(name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
  }
  const json = (name, data) => put(name, JSON.stringify(data));
  const localGet = async pathname => {
    const response = await fetch(`${httpUrl}${pathname}`, { signal: AbortSignal.timeout(2000) });
    assert.ok(response.ok, `CDP ${pathname} returned ${response.status}`);
    return response.json();
  };
  async function attach(target, onEvent = () => {}) {
    const url = new URL(target.webSocketDebuggerUrl);
    assert.equal(url.origin.replace('ws:', 'http:'), httpUrl, 'CDP must belong to the spawned local process');
    const channel = await connectCdp(url, message => {
      const { method, params } = message;
      if (method === 'Runtime.exceptionThrown') {
        runtimeExceptions.push(params.exceptionDetails.exception?.description || params.exceptionDetails.text);
      }
      if (method === 'Runtime.consoleAPICalled' && ['warning', 'error', 'assert'].includes(params.type)) {
        consoleMessages.push({ level: params.type, text: params.args.map(arg => arg.value ?? arg.description ?? arg.type).join(' ') });
      }
      onEvent(message);
    });
    sockets.add(channel);
    await channel.send('Runtime.enable');
    return channel;
  }
  async function start(settings, onEvent) {
    for (const file of artifacts) {
      mkdirSync(path(pluginDir), { recursive: true });
      copyFileSync(file, join(path(pluginDir), file.split(/[\\/]/).at(-1)));
    }
    for (const [key, value] of Object.entries(settings)) {
      if (!/(?:url|endpoint)$/i.test(key) || !value) continue;
      assert.equal(new URL(value).hostname, '127.0.0.1', `${key} must point to a local fixture`);
    }
    json(`${pluginDir}/data.json`, { autoSync: false, privateSyncEnabled: false, gitUrl: '', aiBridgeEnabled: true, ...settings });
    json('.obsidian/community-plugins.json', ['team-core']);
    json('.obsidian/app.json', { alwaysUpdateLinks: true, newLinkFormat: 'relative' });
    mkdirSync(profile);
    const id = randomBytes(8).toString('hex');
    writeFileSync(join(profile, 'obsidian.json'), JSON.stringify({ vaults: { [id]: { path: vault, ts: Date.now(), open: true } } }));
    // Obsidian reads per-vault window geometry before creating the BrowserWindow.
    writeFileSync(join(profile, `${id}.json`), JSON.stringify({ ...placement.bounds, isMaximized: false, devTools: false }));
    const portFile = join(profile, 'DevToolsActivePort');
    console.log(`Starting fixture on secondary display ${placement.display.device}: ${JSON.stringify(placement.bounds)}`);
    child = spawn(exe, [`--user-data-dir=${profile}`, '--remote-debugging-port=0', '--no-first-run'], { stdio: 'ignore', windowsHide: true });
    exited = childExit(child);
    const port = await Promise.race([
      until(() => Number(readFileSync(portFile, 'utf8').split(/\r?\n/)[0]), 'isolated Obsidian CDP', 15000),
      exited.then(() => { throw new Error('Obsidian exited before opening its isolated CDP port'); }),
    ]);
    httpUrl = `http://127.0.0.1:${port}`;
    page = await until(async () => (await localGet('/json/list')).find(p => p.type === 'page' && p.url.startsWith('app://obsidian.md/') && p.title.includes('TestVault')), 'test vault window', 20000);
    cdp = await attach(page, onEvent);
    const evaluate = cdp.evaluate;
    const actual = await until(() => evaluate('app.vault.adapter.getBasePath()'), 'vault path');
    assert.equal(realpathSync(actual).toLowerCase(), realpathSync(vault).toLowerCase(), 'Obsidian must open the generated fixture vault');
    const actualBounds = await until(() => evaluate('window.electronWindow?.getBounds?.()'), 'fixture window bounds');
    assert.ok(isWithinDisplay(actualBounds, placement.display), `Fixture window is not fully on the secondary display: ${JSON.stringify(actualBounds)}`);
    await until(() => evaluate(`(()=>{
      const dialog=document.querySelector('.mod-trust-folder');
      if (dialog) {
        const buttons=dialog.querySelectorAll('button');
        if (buttons.length===2 && Object.keys(app.plugins.manifests).join(',')==='team-core' && !dialog.dataset.e2eAccepted) {
          dialog.dataset.e2eAccepted='yes';
          buttons[1].click();
        }
        return false;
      }
      return app.workspace.layoutReady && Boolean(app.plugins.plugins['team-core']?.coordinator);
    })()`), 'Team Core startup and fixture trust dialog closed', 15000);
    // Trust onboarding can open a separate Settings window. CDP's current
    // target is not necessarily Obsidian's active window for modals/notices.
    await until(() => evaluate(`(()=>{
      const settings = globalThis.activeDocument?.querySelector('.mod-settings')
        ?? document.querySelector('.mod-settings');
      if (settings) { app.setting.close(); return false; }
      return globalThis.activeDocument === document;
    })()`), 'fixture Settings closed and main document active');
    // A new profile starts with an empty workspace. Open a fixture note so
    // commands, focus and notices have the same active window as ordinary use.
    assert.equal(await evaluate(`(async()=>{
      const file=app.vault.getFileByPath('Start.md');
      const leaf=app.workspace.getLeaf(false);
      await leaf.openFile(file);
      app.workspace.setActiveLeaf(leaf);
      return leaf.view.file?.path;
    })()`), 'Start.md');
    await evaluate(`(()=>{
      const notices = globalThis.__teamCoreE2eNotices = [];
      const record = () => { for (const el of document.querySelectorAll('.notice')) {
        if (el.textContent && !notices.includes(el.textContent)) notices.push(el.textContent);
      } };
      new MutationObserver(record).observe(document.body, { childList:true, subtree:true, characterData:true });
      record();
    })()`);
    return cdp;
  }
  async function screenshot(name) {
    if (!options.screenshots) return;
    assert.match(name,/^[a-z0-9-]+$/);
    const dir = join(repo,'.e2e-reports','screenshots');
    mkdirSync(dir,{recursive:true});
    await cdp.evaluate(`document.fonts.ready.then(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true)))))`);
    const {data} = await cdp.send('Page.captureScreenshot',{format:'png',fromSurface:true});
    writeFileSync(join(dir,`${name}.png`),Buffer.from(data,'base64'));
  }
  async function close() {
    if (cdp) await bounded(cdp.send('Browser.close').catch(() => {}), 1000);
    for (const socket of sockets) socket.close();
    if (child && child.exitCode === null && child.signalCode === null) {
      await bounded(exited, 1500);
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await bounded(exited, 3000);
    }
    if (options.keep) console.log('Fixture directory:', base);
    else rmSync(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  }
  return {
    vault, path, put, json, start, attach, close, screenshot, runtimeExceptions, consoleMessages,
    listPages: () => localGet('/json/list'),
    version: () => cdp?.evaluate(`document.title.match(/\\bObsidian\\s+([\\d.]+)/i)?.[1] ?? null`),
    notices: () => cdp?.evaluate('globalThis.__teamCoreE2eNotices ?? []'),
  };
}

export async function startMcp(desktop) {
  await until(() => existsSync(desktop.path(`${pluginDir}/ai-bridge.json`)) && existsSync(desktop.path('.mcp.json')), 'fixture MCP configuration', 15000);
  const config = JSON.parse(readFileSync(desktop.path('.mcp.json'), 'utf8')).mcpServers['oldeng-team-core'];
  const child = spawn(config.command, config.args, { cwd: desktop.vault, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = childExit(child);
  const callbacks = new Map();
  let sequence = 0;
  let stderr = '';
  child.stderr.on('data', data => { stderr = (stderr + data.toString()).slice(-4000); });
  createInterface({ input: child.stdout }).on('line', line => {
    try { const response = JSON.parse(line); callbacks.get(response.id)?.(null, response); }
    catch (error) { for (const complete of callbacks.values()) complete(error); }
  });
  void exited.then(() => { for (const complete of callbacks.values()) complete(new Error(`MCP stdio exited: ${stderr}`)); });
  child.stdin.on('error', error => { for (const complete of callbacks.values()) complete(error); });
  const rpc = (method, params = {}) => {
    const id = ++sequence;
    const reply = new Promise((resolve, reject) => {
      const timer = setTimeout(() => callbacks.get(id)?.(new Error(`MCP timeout: ${method}`)), 15000);
      callbacks.set(id, (error, response) => {
        clearTimeout(timer);
        callbacks.delete(id);
        if (error) reject(error);
        else resolve(response);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
    // Cases can intentionally hold requests open while asserting intermediate state.
    void reply.catch(() => {});
    return reply;
  };
  const close = async () => {
    child.stdin.end();
    await bounded(exited, 1500);
    if (child.exitCode === null && child.signalCode === null) child.kill();
  };
  try {
    const hello = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'isolated-team-core-e2e', version: '1' } });
    assert.equal(hello.result?.serverInfo?.name, 'oldeng-team-core');
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const list = await rpc('tools/list');
    assert.ok(Array.isArray(list.result?.tools), 'MCP tools/list');
    return { rpc, close, tools: list.result.tools, call: (name, args) => rpc('tools/call', { name, arguments: args }) };
  } catch (error) {
    await close();
    throw error;
  }
}

export function createReport(name, options) {
  const data = { schemaVersion: 1, suite: name, startedAt: new Date().toISOString(), cases: [] };
  const errors = [];
  return {
    data,
    async test(id, action, evidence = async () => ({})) {
      const row = { id, pass: false };
      data.cases.push(row);
      const started = Date.now();
      try {
        await action();
        row.pass = true;
      } catch (error) {
        row.error = error.stack ?? String(error);
      } finally {
        try { row.evidence = await evidence(); }
        catch (error) { row.pass = false; row.evidenceError = error.message; }
        row.durationMs = Date.now() - started;
      }
      console.log(`${row.pass ? 'PASS' : 'FAIL'} ${id}${row.error ? `\n${row.error}` : ''}${row.evidenceError ? `\n${row.evidenceError}` : ''}`);
    },
    error(error) { errors.push(error.stack ?? String(error)); console.error(errors.at(-1)); },
    async finish(desktop) {
      if (desktop) {
        try { data.notices = await desktop.notices(); data.obsidianVersion = await desktop.version(); }
        catch (error) { errors.push(`Collect desktop diagnostics: ${error.message}`); }
        try { await desktop.close(); }
        catch (error) { errors.push(`Close desktop fixture: ${error.message}`); }
        data.runtimeExceptions = desktop.runtimeExceptions;
        data.consoleMessages = desktop.consoleMessages;
      }
      data.errors = errors;
      data.finishedAt = new Date().toISOString();
      console.log(`${name}: ${data.cases.filter(row => row.pass).length}/${data.cases.length} passed; ${data.runtimeExceptions?.length ?? 0} runtime exceptions`);
      if (errors.length || !data.cases.length || data.cases.some(row => !row.pass) || data.runtimeExceptions?.length) process.exitCode = 1;
      if (options.report) {
        const reportPath = resolve(options.report);
        mkdirSync(dirname(reportPath), { recursive: true });
        writeFileSync(reportPath, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
        console.log('Report:', reportPath);
      }
    },
  };
}
