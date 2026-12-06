import { describe, expect, it } from "vitest";
import { decryptTeamConfig, encryptTeamConfig, ENCRYPTED_CONFIG_FORMAT, ENCRYPTED_CONFIG_KDF } from "../src/remote-config";
import { mergeSettings } from "../src/config";
import { DEFAULT_SETTINGS, type TeamCoreSettings } from "../src/types";

describe("End-to-end encrypted remote team config", () => {
  it("encrypts and decrypts team settings while preserving local-only fields", async () => {
    const adminSettings: TeamCoreSettings = {
      ...DEFAULT_SETTINGS,
      gitUrl: "https://zhewana.cn/git/knowledge.git",
      gitUsername: "wangzhe",
      gitPassword: "admin-secret-password",
      s3Endpoint: "https://s3.example.com",
      s3Bucket: "team-bucket",
      s3AccessKey: "AKIA123456",
      s3SecretKey: "SECRET999999",
      authorDisplayMappings: { wangzhe: "王哲", fjc: "冯骥川" },
      autoSync: true,
      aiBridgeEnabled: true,
      aiBridgeAllowPrivateNotes: true
    };

    const envelope = await encryptTeamConfig(adminSettings, "team-pass-2026", 100_000);
    expect(envelope.version).toBe(1);
    expect(envelope.format).toBe(ENCRYPTED_CONFIG_FORMAT);
    expect(envelope.kdf).toBe(ENCRYPTED_CONFIG_KDF);
    // Ciphertext must never leak plaintext secrets
    const serialized = JSON.stringify(envelope);
    expect(serialized).not.toContain("SECRET999999");
    expect(serialized).not.toContain("admin-secret-password");
    expect(serialized).not.toContain("zhewana.cn");

    const memberCurrent: TeamCoreSettings = {
      ...DEFAULT_SETTINGS,
      gitUsername: "alice",
      autoSync: false,
      lazyAttachments: false,
      aiBridgeEnabled: false,
      aiBridgeAllowPrivateNotes: false,
      remoteConfigUrl: "https://zhewana.cn/team-core-inbox/api/team-config"
    };

    const imported = await decryptTeamConfig(envelope, "team-pass-2026", memberCurrent);
    expect(imported.gitUrl).toBe("https://zhewana.cn/git/knowledge.git");
    expect(imported.s3SecretKey).toBe("SECRET999999");
    expect(imported.authorDisplayMappings).toEqual({ wangzhe: "王哲", fjc: "冯骥川" });
    // Local-only member preferences are preserved
    expect(imported.gitUsername).toBe("alice");
    expect(imported.autoSync).toBe(false);
    expect(imported.lazyAttachments).toBe(false);
    expect(imported.aiBridgeEnabled).toBe(false);
    expect(imported.aiBridgeAllowPrivateNotes).toBe(false);
    expect(imported.remoteConfigUrl).toBe("https://zhewana.cn/team-core-inbox/api/team-config");
  });

  it("rejects wrong passphrase and tampered ciphertext", async () => {
    const envelope = await encryptTeamConfig({ ...DEFAULT_SETTINGS, gitUrl: "https://example.com/a.git" }, "correct-pass", 100_000);
    await expect(decryptTeamConfig(envelope, "wrong-pass", DEFAULT_SETTINGS)).rejects.toThrow("团队口令错误");

    const tampered = { ...envelope, ciphertext: `${envelope.ciphertext.slice(0, -2)}AA` };
    await expect(decryptTeamConfig(tampered, "correct-pass", DEFAULT_SETTINGS)).rejects.toThrow("团队口令错误");
  });

  it("persists remoteConfigUrl cleanly in mergeSettings", () => {
    expect(mergeSettings({ remoteConfigUrl: "  https://zhewana.cn/team-core-inbox/api/team-config  " }).remoteConfigUrl)
      .toBe("https://zhewana.cn/team-core-inbox/api/team-config");
  });
});
