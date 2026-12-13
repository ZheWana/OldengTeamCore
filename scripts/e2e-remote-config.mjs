import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, pbkdf2Sync, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { parseArgs } from 'node:util';
import { gzipSync, unzipSync } from 'node:zlib';
import { createDesktop, createReport, desktopOptions, listenLocal, pluginDir, until } from './e2e/desktop.mjs';

const { values: options } = parseArgs({ options: desktopOptions });
if (options.help) {
  console.log('npm run e2e:remote-config -- --allow-desktop [--obsidian EXE] [--temp-root DIR] [--keep] [--report NEW_JSON]');
  process.exit(0);
}

const user = '配置测试成员';
const password = 'fixture-http-password';
const passphrase = 'fixture-encryption-passphrase';
const auth = `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
const api = '/fixture/team-config';
const mappings = { fixture: '测试作者' };
const shared = { gitUrl: '', s3Bucket: 'fixture-imported-bucket', authorDisplayMappings: mappings };
const envelope = (() => {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const iterations = 100_000;
  const cipher = createCipheriv('aes-256-gcm', pbkdf2Sync(passphrase, salt, iterations, 32, 'sha256'), iv);
  const text = `tc1.${gzipSync(JSON.stringify({ version: 1, settings: shared })).toString('base64url')}`;
  const ciphertext = Buffer.concat([cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return { version: 1, format: 'tc-enc-v1', kdf: 'PBKDF2-SHA256', iterations, salt: salt.toString('base64url'),
    iv: iv.toString('base64url'), ciphertext: ciphertext.toString('base64url'), updatedBy: 'fixture-admin' };
})();

function decodePush(body) {
  const data = JSON.parse(body);
  assert.deepEqual(Object.keys(data).sort(), ['ciphertext', 'format', 'iterations', 'iv', 'kdf', 'salt', 'version']);
  assert.equal(data.version, 1);
  assert.equal(data.format, 'tc-enc-v1');
  assert.equal(data.kdf, 'PBKDF2-SHA256');
  assert.ok(Number.isInteger(data.iterations) && data.iterations >= 100_000 && data.iterations <= 2_000_000);
  const nonce = Buffer.from(data.iv, 'base64url');
  const salt = Buffer.from(data.salt, 'base64url');
  assert.equal(nonce.length, 12);
  assert.equal(salt.length, 16);
  const bytes = Buffer.from(data.ciphertext, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', pbkdf2Sync(passphrase, salt, data.iterations, 32, 'sha256'), nonce);
  decipher.setAuthTag(bytes.subarray(-16));
  const text = Buffer.concat([decipher.update(bytes.subarray(0, -16)), decipher.final()]).toString('utf8');
  assert.ok(text.startsWith('tc1.'));
  const decoded = JSON.parse(unzipSync(Buffer.from(text.slice(4), 'base64url')).toString('utf8'));
  assert.equal(decoded.version, 1);
  return { data, settings: decoded.settings };
}

let response = { status: 200, body: JSON.stringify(envelope) };
let pushed = null;
const requests = [];
const server = createServer(async (req, res) => {
  const record = { method: req.method, path: req.url, status: null, authenticated: req.headers.authorization === auth };
  requests.push(record);
  res.on('finish', () => { record.status = res.statusCode; });
  const reply = (status, body = '{}') => res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(body);
  if (req.url !== api) return reply(404);
  if (!record.authenticated) return reply(401);
  if (req.method === 'GET') return reply(response.status, response.body);
  if (req.method !== 'PUT') return reply(405);
  const configured = response;
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 128 * 1024) return reply(413);
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks).toString('utf8');
    record.bytes = size;
    record.containsFixturePlaintext = [password, passphrase, shared.s3Bucket, '测试作者'].some(value => body.includes(value));
    if (configured.status !== 200) return reply(configured.status, configured.body);
    pushed = decodePush(body);
    reply(200, '{"etag":"fixture-config-v2"}');
  } catch (error) {
    record.fixtureRejectedBody = error.name;
    if (!res.destroyed) reply(400);
  }
});

const report = createReport('remote-config', options);
const desktop = createDesktop(options, 'remote-config');
const configFile = desktop.path(`${pluginDir}/data.json`);
const persisted = () => JSON.parse(readFileSync(configFile, 'utf8'));
function persistedWithoutLogs() {
  const { diagnosticLogs, ...config } = persisted();
  return config;
}
const localState = value => ({ gitUsername: value.gitUsername, autoSync: value.autoSync, aiBridgeEnabled: value.aiBridgeEnabled,
  inboxTargetNotePath: value.inboxTargetNotePath, s3Bucket: value.s3Bucket, authorDisplayMappings: value.authorDisplayMappings });

try {
  desktop.put('Start.md', '# Fixture\n');
  const url = `${await listenLocal(server)}${api}`;
  const { evaluate } = await desktop.start({ gitUsername: user, gitPassword: password, remoteConfigUrl: url,
    aiBridgeEnabled: false, inboxTargetNotePath: '私人笔记/本地目标.md', s3Bucket: 'fixture-original-bucket' });
  const plugin = `app.plugins.plugins['team-core']`;
  const state = () => evaluate(`${plugin}.teamCoreSettings`);
  const settingsDoc = `(app.setting.activeTab.containerEl.ownerDocument)`;
  const btn = (doc, text) => `[...${doc}.querySelectorAll('button')].find(b=>b.textContent.trim()===${JSON.stringify(text)})`;
  const pull = '从服务器拉取';
  const push = '加密推送到服务器';
  await evaluate(`(async()=>{await app.setting.open();await app.setting.openTabById('team-core');return null})()`);
  await until(() => evaluate(`Boolean(${btn(settingsDoc, pull)})`), 'Team Core settings tab');
  const uiHistory = [];
  // Notices appear in the active Settings document, which may be a popout.
  await evaluate(`(()=>{const doc=${settingsDoc};const seen=globalThis.__teamCoreE2eConfigNotices=[];
    const observer=new doc.defaultView.MutationObserver(records=>{
      for(const mutation of records)for(const node of mutation.addedNodes){
        const elements=node.nodeType===1?(node.matches('.notice')?[node]:node.querySelectorAll('.notice')):[];
        for(const el of elements)if(el.textContent)seen.push(el.textContent);
      }
    });
    observer.observe(doc.body,{childList:true,subtree:true});
  })()`);
  const notices = () => evaluate('globalThis.__teamCoreE2eConfigNotices');
  const clickTransfer = (label, secret) => evaluate(`(()=>{
    const b=${btn(settingsDoc, label)};
    if(!b || b.disabled)return false;
    const input=b.parentElement.querySelector('input[type=password]');
    if(!input)return false;
    input.value=${JSON.stringify(secret)};b.click();return true;
  })()`);
  const waitReady = label => until(() => evaluate(`Boolean(${btn(settingsDoc, label)} && !(${btn(settingsDoc, label)}).disabled)`), `control ready: ${label}`);
  async function run(id, action) {
    const start = requests.length;
    const noticeStart = (await notices()).length;
    await report.test(id, () => action(() => requests.slice(start)), async () => {
      const observed = (await notices()).slice(noticeStart);
      uiHistory.push(...observed);
      return { requests: requests.slice(start), notices: observed, persisted: localState(persisted()) };
    });
  }
  async function transfer(label, secret, wanted, status, traffic) {
    const offset = (await notices()).length;
    await evaluate(`${settingsDoc}.querySelectorAll('.notice').forEach(el=>el.click());null`);
    assert.equal(await clickTransfer(label, secret), true);
    await until(async () => (await notices()).slice(offset).some(msg => msg.includes(wanted)), `notice: ${wanted}`);
    await waitReady(label);
    assert.deepEqual(traffic().map(row => [row.method, row.status, row.authenticated]), [[label === pull ? 'GET' : 'PUT', status, true]]);
  }
  const original = await state();
  const originalFile = persistedWithoutLogs();
  await run('quick-setup-is-pull-only', async traffic => {
    assert.equal(await evaluate(`Boolean(${btn(settingsDoc, push)})`), false);
    assert.equal(await evaluate(`${settingsDoc}.querySelector('.team-core-remote-url-input').value`), url);
    assert.deepEqual(traffic(), []);
  });
  for (const [id, secret, data, wanted] of [
    ['wrong-passphrase-keeps-config', 'fixture-wrong-passphrase', envelope, '解密失败'],
    ['corrupt-ciphertext-keeps-config', passphrase, { ...envelope, ciphertext: 'Y29ycnVwdA' }, '团队口令错误或服务器配置已损坏'],
    ['malformed-json-keeps-config', passphrase, null, '不是有效的 JSON'],
  ]) {
    await run(id, async traffic => {
      response = { status: 200, body: data ? JSON.stringify(data) : '{fixture-malformed' };
      await transfer(pull, secret, wanted, 200, traffic);
      assert.deepEqual(await state(), original);
      assert.deepEqual(persistedWithoutLogs(), originalFile);
    });
  }
  await run('pull-decrypt-and-preserve-local-fields', async traffic => {
    response = { status: 200, body: JSON.stringify(envelope) };
    await transfer(pull, passphrase, '已从服务器解密并导入团队配置（由 fixture-admin 更新）', 200, traffic);
    assert.deepEqual(localState(persisted()), { ...localState(original), s3Bucket: shared.s3Bucket, authorDisplayMappings: mappings });
    assert.deepEqual(localState(await state()), localState(persisted()));
    assert.equal(persisted().remoteConfigUrl, url);
    assert.equal(persisted().gitUrl, '');
    assert.ok(!readFileSync(configFile, 'utf8').includes(passphrase), 'encryption passphrase was not persisted');
  });

  assert.equal(await evaluate(`(()=>{const b=${settingsDoc}.querySelector('.team-core-advanced-toggle-row button');b?.click();return Boolean(b)})()`), true);
  await waitReady(push);
  const importedFile = persistedWithoutLogs();
  await run('forbidden-push-keeps-config', async traffic => {
    response = { status: 403, body: '{}' };
    await transfer(push, passphrase, '权限不足，仅管理员可推送服务器配置', 403, traffic);
    assert.deepEqual(persistedWithoutLogs(), importedFile);
    assert.equal(pushed, null);
    assert.equal(traffic()[0].containsFixturePlaintext, false);
  });
  await run('push-is-authenticated-encrypted-and-portable', async traffic => {
    response = { status: 200, body: '{}' };
    await transfer(push, passphrase, '版本 fixture-config-v2', 200, traffic);
    assert.equal(traffic()[0].containsFixturePlaintext, false);
    assert.equal(pushed.settings.s3Bucket, shared.s3Bucket);
    assert.deepEqual(pushed.settings.authorDisplayMappings, mappings);
    assert.equal(pushed.settings.gitUrl, '');
    assert.equal('gitUsername' in pushed.settings, false);
    assert.equal('autoSync' in pushed.settings, false);
    assert.equal('inboxTargetNotePath' in pushed.settings, false);
    assert.deepEqual(persistedWithoutLogs(), importedFile);
  });
  assert.ok(requests.every(row => row.path === api), 'Only fixture configuration traffic is permitted');
  report.data.settingsNotices = uiHistory;
} catch (error) {
  report.error(error);
} finally {
  server.close();
  server.closeAllConnections();
  report.data.requests = requests;
  await report.finish(desktop);
}
