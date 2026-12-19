// From repo root: node scripts/bench-attachments.cjs release|current webdav,rclone,s3 3 TEMP_ROOT ASSETS --allow-desktop
const fs = require("node:fs"),
  path = require("node:path"),
  http = require("node:http"),
  { createHash } = require("node:crypto"),
  assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
assert.equal(process.argv[7], "--allow-desktop");
assert.ok(["release", "current"].includes(process.argv[2]));
const root = path.resolve(process.argv[5]);
const deps = require("node:module").createRequire(
  path.join(root, "package.json"),
);
const S3rver = deps("s3rver"),
  dav = deps("webdav-server").v2;
const chunk = 8388608;
const sha = (b) => createHash("sha256").update(b).digest("hex");
const files = fs
  .readdirSync(process.argv[6], { recursive: true, withFileTypes: true })
  .filter((f) => f.isFile())
  .map((f) => {
    const b = fs.readFileSync(path.join(f.parentPath, f.name));
    return { data: Uint8Array.from(b).buffer, hash: sha(b), size: b.length };
  });
assert.equal(new Set(files.map((f) => f.hash)).size, files.length);
const sweep = process.argv[8] === '--sweep' ? require('./e2e/concurrency-sweep.cjs') : null;
const note = process.argv[8] === '--note';
if (note) assert.equal(process.argv[2], 'current');
const png = f => Buffer.from(f.data).subarray(0,8).toString('hex') === '89504e470d0a1a0a';
sweep?.prepare();
const build = process.argv[2] === "release" ? path.join(root, "baseline") : process.cwd();
const digest = sha(fs.readFileSync(path.join(build, "dist/main.js")));
if (process.argv[2] === "release")
  assert.equal(
    digest,
    "26a5cedb3baf4a52c3e3061dc1095c287f647a7f89917491513db0e57e12c89b",
  );
console.log({
  files: files.length,
  bytes: files.reduce((acc, f) => acc + f.size, 0),
  large: files.filter((f) => f.size > chunk).length,
  chunk,
  digest,
});
async function bench(provider) {
  assert.ok(["s3", "webdav", "rclone"].includes(provider));
  const dir = fs.mkdtempSync(path.join(root, "data-"));
  const s3 = provider === "s3";
  let handler,
    counts = {},
    child;
  if (s3) {
    const app = new S3rver({
      directory: dir,
      silent: true,
      configureBuckets: [{ name: "fixture" }],
    });
    await app.configureBuckets();
    handler = app.callback();
  } else if (provider === "rclone") {
    child = require("node:child_process").spawn(
      path.join(root, "rclone-v1.76.1-windows-amd64/rclone.exe"),
      [
        "serve",
        "webdav",
        dir,
        "--config",
        path.join(root, "empty.conf"),
        "--addr",
        "127.0.0.1:0",
      ],
      {
        env: { SystemRoot: process.env.SystemRoot, TEMP: root, TMP: root },
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    const addr = await new Promise((r, reject) => {
      child.stderr.on("data", (d) => {
        const m = /http:\/\/127\.0\.0\.1:(\d+)/.exec(String(d));
        if (m) r(Number(m[1]));
        else if (!String(d).includes("Config file")) console.log(String(d));
      });
      child.on("exit", () => reject(Error("rclone exited")));
      child.on("error", reject);
    });
    handler = (req, res) => {
      const next = http.request(
        {
          hostname: "127.0.0.1",
          port: addr,
          path: req.url,
          method: req.method,
          headers: req.headers,
        },
        (r) => {
          res.writeHead(r.statusCode, r.headers);
          r.pipe(res);
        },
      );
      req.pipe(next);
    };
  } else {
    const app = new dav.WebDAVServer();
    assert.ok(
      await app.setFileSystemAsync("/", new dav.PhysicalFileSystem(dir), true),
    );
    handler = (req, res) => app.executeRequest(req, res);
  }
  let slow = false,
    startSlow;
  let cut = false,
    ranges = [];
  const meter = (note ? require('./e2e/concurrency-sweep.cjs') : sweep)?.meter();
  const server = http.createServer((req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (meter?.active) return meter.serve(req,res,handler);
    counts[req.method] = (counts[req.method] || 0) + 1;
    if (req.headers.range) {
      ranges.push(req.headers.range);
      if (cut && req.headers.range.startsWith("bytes=41943040-")) {
        res.writeHead(404);
        res.end();
        return;
      }
    }
    if (slow && req.method === "GET") {
      startSlow();
      setTimeout(() => handler(req, res), 600);
    } else handler(req, res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const settings = {
    attachmentStorageProvider: s3 ? "s3" : "webdav",
    attachmentWebdavUrl: endpoint,
    attachmentWebdavUsername: "",
    attachmentWebdavPassword: "",
    s3Endpoint: endpoint,
    s3Prefix: "bench",
    s3AccessKey: "S3RVER",
    s3SecretKey: "S3RVER",
    s3Region: "us-east-1",
    s3Bucket: "fixture",
  };
  try {
    const { createDesktop, until } = await import(
      require("url").pathToFileURL(path.join(build, "scripts/e2e/desktop.mjs"))
    );
    const desktop = createDesktop(
      { "allow-desktop": true, "temp-root": root },
      "assetcheck",
    );
    const byPath = (f) => "assets/tc-sha256-" + f.hash + (note && png(f) ? '.png' : '.bin');
    try {
      desktop.put("Start.md", "# Fixture");
      const pictures = note ? files.filter(f=>png(f) && f.size < chunk).slice(0,12) : [];
      if (note) {
        assert.equal(pictures.length,12);
        desktop.put('Pictures.md',pictures.map(f=>`![[${byPath(f)}]]`).join('\n'));
      }
      for (const f of files) desktop.put(byPath(f), Buffer.from(f.data));
      const { evaluate } = await desktop.start({
        ...settings,
        gitUsername: "fixture",
        aiBridgeEnabled: false,
        lazyAttachments: true,
      });
      const c = `app.plugins.plugins['team-core'].coordinator`;
      const action = async (expression) => {
        await evaluate(
          `(()=>{window.__done=null;(${expression}).then(()=>window.__done='ok',e=>window.__done=String(e));})()`,
        );
        const result = await until(
          () => evaluate("window.__done"),
          "desktop fixture",
          60000,
        );
        if (result !== "ok") throw Error(result);
      };
      await action(
        `${c}.runExclusive(()=>${c}.attachments.prepareAttachments(new Set(),new Set(),true))`,
      );
      const manifest = JSON.parse(
        fs.readFileSync(desktop.path(".team/assets-manifest.json")),
      );
      assert.equal(Object.keys(manifest.files).length, files.length);
      console.log("Desktop upload", provider, counts);
      counts = {};
      await action(`${c}.migratePublicAttachmentsToConfiguredStore()`);
      assert.ok(!counts.PUT);
      console.log("Desktop verified migration", provider, counts);
      if (note) {
        const paths = JSON.stringify(pictures.map(byPath));
        for (let round=0; round<=Number(process.argv[4]); round++) {
          const ms = round ? 60 : 0;
          await action(`(async()=>{for(const p of ${paths})await app.vault.adapter.remove(p)})()`);
          await delay(450);
          meter.begin(ms);
          const sample = await evaluate(`(async()=>{
            const service=${c}.attachments, record=service.rememberSettledRemoteAttachmentWrite;
            const file=app.vault.getFileByPath('Pictures.md');
            const times=[];
            service.rememberSettledRemoteAttachmentWrite=function(...args){times.push(performance.now()-start);return record.apply(this,args)};
            const start=performance.now();
            try{await service.ensureAttachmentsForFile(file);return times}
            finally{service.rememberSettledRemoteAttachmentWrite=record}
          })()`);
          meter.active=false;
          assert.equal(sample.length,12);
          assert.equal(meter.get,12);
          assert.equal(meter.errors+desktop.runtimeExceptions.length,0);
          for (const f of pictures) assert.ok(fs.readFileSync(desktop.path(byPath(f))).equals(Buffer.from(f.data)));
          console.log('note',provider,round,ms,'first/all ms',Math.round(sample[0]),Math.round(sample.at(-1)),'peak',meter.peakGet);
        }
        return;
      }
      if (sweep) return await sweep.run({provider,desktop,evaluate,action,c,files,byPath,meter,digest});
      await action(
        `(async()=>{for(const p of ${JSON.stringify(files.map(byPath))})await app.vault.adapter.remove(p)})()`,
      );
      await delay(450);
      counts = {};
      const began = Date.now();
      await action(`${c}.downloadAllAttachments()`);
      console.log("download ms", Date.now() - began);
      for (const f of files)
        assert.ok(
          fs.readFileSync(desktop.path(byPath(f))).equals(Buffer.from(f.data)),
        );
      console.log(
        "Desktop byte-for-byte download",
        provider,
        files.length,
        counts,
        "exceptions",
        desktop.runtimeExceptions.length,
      );
      assert.equal(desktop.runtimeExceptions.length, 0);
      const f = files.find((f) => f.size > 1000 && f.size < 500000),
        p = byPath(f);
      await action(`app.vault.adapter.remove('${p}')`);
      await delay(450);
      counts = {};
      slow = true;
      const started = new Promise((resolve) => (startSlow = resolve));
      await evaluate(
        `(()=>{window.__pull=null;Promise.all(Array.from({length:20},()=>${c}.ensurePublicAsset('${p}'))).then(()=>window.__pull='ok',e=>window.__pull=String(e))})()`,
      );
      await Promise.race([
        started,
        delay(10000, undefined, { ref: false }).then(() => {
          throw Error("GET not started");
        }),
      ]);
      await evaluate(
        `(()=>{const t=performance.now();window.__queued=[];for(let i=0;i<20;i++)${c}.runExclusive(async()=>{window.__queued.push(performance.now()-t)})})()`,
      );
      const wait = await until(
        () => evaluate("window.__queued.length===20?window.__queued:null"),
        "queue",
        20000,
      );
      assert.equal(
        await until(() => evaluate("window.__pull"), "20 consumers", 20000),
        "ok",
      );
      assert.equal(counts.GET, 1);
      console.log(
        "20 requests, delayed GETs",
        counts.GET,
        "queue wait ms first/p95",
        wait[0],
        wait[18],
      );
      assert.ok(fs.readFileSync(desktop.path(p)).equals(Buffer.from(f.data)));
      slow = false;
      const big = files.reduce((a, b) => (a.size > b.size ? a : b)),
        bp = byPath(big);
      await action(`app.vault.adapter.remove('${bp}')`);
      await delay(450);
      cut = true;
      ranges = [];
      await assert.rejects(() => action(`${c}.ensurePublicAsset('${bp}')`));
      assert.equal(fs.existsSync(desktop.path(bp)), false);
      cut = false;
      console.log("Interrupted", big.size, "ranges", ranges.length);
      ranges = [];
      await action(
        `app.plugins.disablePlugin('team-core').then(()=>app.plugins.enablePlugin('team-core'))`,
      );
      await action(`${c}.ensurePublicAsset('${bp}')`);
      assert.ok(
        fs.readFileSync(desktop.path(bp)).equals(Buffer.from(big.data)),
      );
      assert.equal(Number(ranges[0].slice(6).split('-')[0]), process.argv[2] === 'release' ? 0 : 41943040);
      console.log(
        "After plugin reload",
        provider,
        "first",
        ranges[0],
        "requests",
        ranges.length,
        "bytes",
        ranges.reduce((s, r) => {
          const [start, end] = r.slice(6).split("-").map(Number);
          return s + end - start + 1;
        }, 0),
        "exceptions",
        desktop.runtimeExceptions.length,
      );
      await action(`app.vault.adapter.remove('${p}')`);
      await delay(350);
      const loadDelayed = async () => {
        slow = true;
        const start = new Promise((r) => (startSlow = r));
        await evaluate(
          `(()=>{window.__old=null;${c}.ensurePublicAsset('${p}').then(()=>window.__old='delivered',e=>window.__old='blocked')})()`,
        );
        await Promise.race([
          start,
          delay(8000, undefined, { ref: false }).then(() => {
            throw Error("no request");
          }),
        ]);
      };
      await loadDelayed();
      await action(`app.vault.adapter.write('${p}','user-edit')`);
      const edit = await until(() => evaluate("window.__old"), "race", 15000);
      assert.equal(fs.readFileSync(desktop.path(p), "utf8"), "user-edit");
      await action(`app.vault.adapter.remove('${p}')`);
      await delay(350);
      await loadDelayed();
      await action(
        `(async()=>{const v=app.vault.adapter;const name='.team/assets-manifest.json';const m=JSON.parse(await v.read(name));delete m.files['${p}'];await v.write(name,JSON.stringify(m))})()`,
      );
      const revoked = await until(
        () => evaluate("window.__old"),
        "revocation",
        15000,
      );
      console.log(
        "edit",
        edit,
        "manifest revocation",
        revoked,
        "obsolete file written",
        fs.existsSync(desktop.path(p)),
        "exceptions",
        desktop.runtimeExceptions.length,
      );
      if (process.argv[2] !== "release") {
        assert.equal(revoked, "blocked");
        assert.ok(!fs.existsSync(desktop.path(p)));
      }
      slow = false;
      const sample = files.filter(file => file !== f && file.size > 0 && file.size < 100000).slice(0, 8);
      assert.equal(sample.length, 8);
      const paths = sample.map(byPath);
      const lookup = await evaluate(`(async()=>{
        const v=app.vault.adapter, name='.team/assets-manifest.json', m=JSON.parse(await v.read(name));
        m.files['${p}']=${JSON.stringify(manifest.files[p])};
        const entry=Object.values(m.files)[0];
        for(let i=Object.keys(m.files).length;i<10000;i++){
          const sha256=i.toString(16).padStart(64,'0');
          m.files['assets/tc-sha256-'+sha256+'.bin']={...entry,sha256};
        }
        await v.write(name, JSON.stringify(m));
        const paths=${JSON.stringify(paths)};
        for(const path of paths)if(await v.exists(path))await v.remove(path);
        await new Promise(resolve=>setTimeout(resolve,450));
        const samples=[];
        for(const path of paths){const start=performance.now();await ${c}.ensurePublicAsset(path);samples.push(performance.now()-start)}
        return samples;
      })()`);
      for (const file of sample) assert.ok(fs.readFileSync(desktop.path(byPath(file))).equals(Buffer.from(file.data)));
      console.log('10k manifest cold/hot median ms',lookup[0],lookup.slice(1).sort((a,b)=>a-b)[3]);
      assert.equal(desktop.runtimeExceptions.length, 0);
    } catch (e) {
      console.log(
        "Traffic",
        counts,
        "exceptions",
        desktop.runtimeExceptions.length,
      );
      throw e;
    } finally {
      await desktop.close();
    }
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    if (child) child.kill();
    fs.rmSync(dir, { force: true, recursive: true, maxRetries: 3 });
  }
}
(async () => {
  for (const p of (process.argv[3] || "webdav,s3").split(","))
    for (let i = 0; i < (sweep || note ? 1 : Number(process.argv[4] || 1)); i++)
      try {
        await bench(p);
      } catch (e) {
        console.error(p, String(e).replace(/[0-9a-f]{64}/gi, "HASH"));
        process.exitCode = 1;
        break;
      }
})();
