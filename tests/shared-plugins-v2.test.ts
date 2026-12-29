import { describe, expect, it } from "vitest";
import {
  createEmptySharedPluginManifestV2,
  mergeSharedPluginManifestV2,
  packLocalPlugin,
  parseSharedPluginManifestV2,
  publishPluginToManifestV2,
  serializeSharedPluginManifestV2,
  syncSharedPluginsV2FromRemote,
  type SharedPluginObjectStore
} from "../src/shared-plugins-v2";
import type { BinaryVault } from "../src/vault";

class MemoryBinaryVault implements BinaryVault {
  readonly files = new Map<string, Uint8Array>();

  async exists(path: string): Promise<boolean> {
    if (this.files.has(path)) return true;
    const prefix = `${path}/`;
    for (const key of this.files.keys()) if (key.startsWith(prefix)) return true;
    return false;
  }

  async read(path: string): Promise<ArrayBuffer> {
    const bytes = this.files.get(path);
    if (!bytes) throw new Error(`ENOENT: ${path}`);
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }

  async write(path: string, data: ArrayBuffer): Promise<void> {
    this.files.set(path, new Uint8Array(data.slice(0)));
  }

  async append(path: string, data: ArrayBuffer): Promise<void> {
    const prev = this.files.get(path) ?? new Uint8Array(0);
    const add = new Uint8Array(data);
    const merged = new Uint8Array(prev.length + add.length);
    merged.set(prev, 0);
    merged.set(add, prev.length);
    this.files.set(path, merged);
  }

  async remove(path: string): Promise<void> { this.files.delete(path); }
  async rename(from: string, to: string): Promise<void> {
    const bytes = this.files.get(from);
    if (bytes) { this.files.set(to, bytes); this.files.delete(from); }
  }
  async mkdir(): Promise<void> {}
  async stat(path: string) {
    const bytes = this.files.get(path);
    if (bytes) return { type: "file" as const, size: bytes.byteLength, ctime: 1, mtime: 1 };
    if (await this.exists(path)) return { type: "folder" as const, size: 0, ctime: 1, mtime: 1 };
    return null;
  }
  async list(dir: string) {
    const prefix = dir ? `${dir}/` : "";
    const files: string[] = [];
    const folders = new Set<string>();
    for (const key of this.files.keys()) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      const slash = rest.indexOf("/");
      if (slash === -1) files.push(key);
      else folders.add(`${prefix}${rest.slice(0, slash)}`);
    }
    return { files, folders: [...folders] };
  }

  setText(path: string, text: string): void {
    this.files.set(path, new TextEncoder().encode(text));
  }

  getText(path: string): string {
    const bytes = this.files.get(path);
    if (!bytes) throw new Error(`Missing ${path}`);
    return new TextDecoder().decode(bytes);
  }
}

function createMemoryStore(): SharedPluginObjectStore & { bundles: Map<string, ArrayBuffer>; configs: Map<string, ArrayBuffer> } {
  const bundles = new Map<string, ArrayBuffer>();
  const configs = new Map<string, ArrayBuffer>();
  return {
    bundles,
    configs,
    enabled: () => true,
    async uploadBundle(sha256, data) { bundles.set(sha256, data.slice(0)); },
    async downloadBundle(sha256) {
      const data = bundles.get(sha256);
      if (!data) throw new Error(`Missing bundle ${sha256}`);
      return data.slice(0);
    },
    async uploadConfig(sha256, data) { configs.set(sha256, data.slice(0)); },
    async downloadConfig(sha256) {
      const data = configs.get(sha256);
      if (!data) throw new Error(`Missing config ${sha256}`);
      return data.slice(0);
    }
  };
}

describe("shared plugins v2 (S3/WebDAV one-way pull-only distribution)", () => {
  it('rolls back partial writes and resumes without applying another plugin’s forced revision twice', async () => {
    const source = new MemoryBinaryVault(), member = new MemoryBinaryVault(), store = createMemoryStore();
    let doc = createEmptySharedPluginManifestV2();
    for (const id of ['alpha','beta']) {
      const dir = `.obsidian/plugins/${id}/`;
      source.setText(dir+'manifest.json', JSON.stringify({id,name:id,version:'1.0.0'}));
      source.setText(dir+'main.js', 'new');
      source.setText(dir+'data.json','{"reset":true}');
      member.setText(dir+'main.js','old');
      doc = await publishPluginToManifestV2(source,'.obsidian',doc,id,store,{updatedBy:'admin',enabled:true,forceConfigOverride:true});
    }
    const write=member.write.bind(member);
    let fail=true, saved={};
    member.write=async(path,bytes)=>{
      await write(path,bytes);
      if(fail && path.endsWith('beta/manifest.json')) {fail=false; throw new Error('disk full');}
    };
    await expect(syncSharedPluginsV2FromRemote(member,'.obsidian',doc,store,{}, {checkpoint: async state=>{saved=structuredClone(state);}})).rejects.toThrow('disk full');
    expect(member.getText('.obsidian/plugins/beta/main.js')).toBe('old');
    expect(await member.exists('.obsidian/plugins/beta/manifest.json')).toBe(false);
    expect(Object.keys(saved)).toEqual(['alpha']);
    member.setText('.obsidian/plugins/alpha/data.json','{"my":1}');
    const result=await syncSharedPluginsV2FromRemote(member,'.obsidian',doc,store,saved);
    expect(result.updatedPlugins).toEqual(['beta']);
    expect(member.getText('.obsidian/plugins/alpha/data.json')).toBe('{"my":1}');
    expect(member.getText('.obsidian/plugins/beta/main.js')).toBe('new');
  });
  it("packs plugins excluding data.json, installs init-once config, preserves member config on upgrade, and supports opt-in force override", async () => {
    const adminVault = new MemoryBinaryVault();
    adminVault.setText(".obsidian/plugins/excalidraw/manifest.json", JSON.stringify({ id: "excalidraw", name: "Excalidraw", version: "2.0.0" }));
    adminVault.setText(".obsidian/plugins/excalidraw/main.js", "console.log('v2.0.0');");
    adminVault.setText(".obsidian/plugins/excalidraw/styles.css", ".ex { color: red; }");
    adminVault.setText(".obsidian/plugins/excalidraw/data.json", JSON.stringify({ theme: "dark", teamDefault: true }));

    const store = createMemoryStore();
    const packed = await packLocalPlugin(adminVault, ".obsidian", "excalidraw");
    expect(packed.version).toBe("2.0.0");
    expect(packed.configSha256).toBeTruthy();

    // Admin publishes v2.0.0 (configRevision = 0: init-once)
    const manifest1 = await publishPluginToManifestV2(
      adminVault, ".obsidian", createEmptySharedPluginManifestV2(), "excalidraw", store,
      { enabled: true, forceConfigOverride: false, updatedBy: "wangzhe" }
    );
    expect(manifest1.plugins.excalidraw.configRevision).toBe(0);
    const roundTripped = parseSharedPluginManifestV2(serializeSharedPluginManifestV2(manifest1));
    expect(roundTripped).toEqual(manifest1);

    // Member joins with personal plugin already enabled
    const memberVault = new MemoryBinaryVault();
    memberVault.setText(".obsidian/community-plugins.json", JSON.stringify(["personal-theme"]));

    const sync1 = await syncSharedPluginsV2FromRemote(memberVault, ".obsidian", manifest1, store, {});
    expect(sync1.changed).toBe(true);
    expect(sync1.updatedPlugins).toEqual(["excalidraw"]);
    expect(memberVault.getText(".obsidian/plugins/excalidraw/main.js")).toBe("console.log('v2.0.0');");
    expect(JSON.parse(memberVault.getText(".obsidian/plugins/excalidraw/data.json"))).toEqual({ theme: "dark", teamDefault: true });
    expect(JSON.parse(memberVault.getText(".obsidian/community-plugins.json"))).toEqual(["personal-theme", "excalidraw"]);

    // Member customizes local data.json
    memberVault.setText(".obsidian/plugins/excalidraw/data.json", JSON.stringify({ theme: "light", personalZoom: 1.5 }));

    // Admin upgrades plugin to v2.1.0 WITHOUT forceConfigOverride
    adminVault.setText(".obsidian/plugins/excalidraw/manifest.json", JSON.stringify({ id: "excalidraw", name: "Excalidraw", version: "2.1.0" }));
    adminVault.setText(".obsidian/plugins/excalidraw/main.js", "console.log('v2.1.0');");
    adminVault.setText(".obsidian/plugins/excalidraw/data.json", JSON.stringify({ theme: "dark", adminTweaked: true }));
    const manifest2 = await publishPluginToManifestV2(
      adminVault, ".obsidian", manifest1, "excalidraw", store,
      { enabled: true, forceConfigOverride: false, updatedBy: "wangzhe" }
    );
    expect(manifest2.plugins.excalidraw.configRevision).toBe(0);

    const sync2 = await syncSharedPluginsV2FromRemote(memberVault, ".obsidian", manifest2, store, sync1.nextApplied);
    expect(sync2.changed).toBe(true);
    expect(memberVault.getText(".obsidian/plugins/excalidraw/main.js")).toBe("console.log('v2.1.0');");
    // Member's personal data.json is strictly preserved!
    expect(JSON.parse(memberVault.getText(".obsidian/plugins/excalidraw/data.json"))).toEqual({ theme: "light", personalZoom: 1.5 });

    // Admin explicitly opts into forceConfigOverride -> configRevision bumps to 1
    const manifest3 = await publishPluginToManifestV2(
      adminVault, ".obsidian", manifest2, "excalidraw", store,
      { enabled: true, forceConfigOverride: true, updatedBy: "wangzhe" }
    );
    expect(manifest3.plugins.excalidraw.configRevision).toBe(1);

    const sync3 = await syncSharedPluginsV2FromRemote(memberVault, ".obsidian", manifest3, store, sync2.nextApplied);
    expect(sync3.changed).toBe(true);
    expect(JSON.parse(memberVault.getText(".obsidian/plugins/excalidraw/data.json"))).toEqual({ theme: "dark", adminTweaked: true });

    // Subsequent member edit stays local because applied revision is now 1
    memberVault.setText(".obsidian/plugins/excalidraw/data.json", JSON.stringify({ theme: "sepia" }));
    const sync4 = await syncSharedPluginsV2FromRemote(memberVault, ".obsidian", manifest3, store, sync3.nextApplied);
    expect(sync4.changed).toBe(false);
    const personal = memberVault.getText('.obsidian/plugins/excalidraw/data.json');
    await syncSharedPluginsV2FromRemote(memberVault,'.obsidian',manifest3,store,sync4.nextApplied,{forcePluginId:'excalidraw'});
    expect(memberVault.getText('.obsidian/plugins/excalidraw/data.json')).toBe(personal);
    expect(JSON.parse(memberVault.getText(".obsidian/plugins/excalidraw/data.json"))).toEqual({ theme: "sepia" });
  });

  it("three-way merges independent plugin entries in v2 manifests", () => {
    const entryA = {
      version: "1.0.0", enabled: true,
      bundleSha256: "a".repeat(64), bundleSize: 100, configRevision: 0,
      updatedAt: "2026-12-27T00:00:00.000Z", updatedBy: "wangzhe"
    };
    const entryB = {
      version: "2.0.0", enabled: true,
      bundleSha256: "b".repeat(64), bundleSize: 200, configRevision: 0,
      updatedAt: "2026-12-27T00:00:00.000Z", updatedBy: "wangzhe"
    };
    const base = { version: 2 as const, plugins: {} };
    const ours = { version: 2 as const, plugins: { a: entryA } };
    const theirs = { version: 2 as const, plugins: { b: entryB } };
    const merged = mergeSharedPluginManifestV2(base, ours, theirs);
    expect(merged?.plugins).toEqual({ a: entryA, b: entryB });
  });
});
