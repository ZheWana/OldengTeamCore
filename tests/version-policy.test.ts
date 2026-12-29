import { describe, expect, it, vi } from "vitest";
import * as obsidian from 'obsidian';
import { GitRepository } from '../src/git';
import { PluginLogger } from '../src/logger';
import { DEFAULT_SETTINGS } from '../src/types';
import type {BinaryVault} from '../src/vault';
import {
  CLIENT_VERSION_HEADER,
  assertVersionAllowed,
  VersionGateError,
  checkRemoteVersionPolicy,
  clientVersionHeaders,
  compareSemver,
  evaluateVersionPolicy,
  parseUpgradeRequiredResponse,
  setClientVersion
} from "../src/version-policy";

describe("version policy and upgrade gate", () => {
  it('blocks subsequent Git requests to the same origin after HTTP 426',async()=>{
    const gitUrl='https://gate.example.org/git/team.git';
    const repo=new GitRepository({} as BinaryVault,{...DEFAULT_SETTINGS,gitUrl},new PluginLogger(),'.obsidian');
    const request=vi.spyOn(obsidian,'requestUrl').mockResolvedValue({status:426,headers:{},arrayBuffer:new TextEncoder().encode('{"minVersion":"1.0.0"}').buffer} as obsidian.RequestUrlResponse);
    try {
      await expect(repo.remoteInfo()).rejects.toBeInstanceOf(VersionGateError);
      await expect(repo.remoteInfo()).rejects.toBeInstanceOf(VersionGateError);
      expect(request).toHaveBeenCalledTimes(1);
    } finally {request.mockRestore();}
  });
  it("compares semantic versions including multi-digit segments and prereleases", () => {
    expect(compareSemver("0.3.6", "0.4.0")).toBeLessThan(0);
    expect(compareSemver("0.10.0", "0.4.0")).toBeGreaterThan(0);
    expect(compareSemver("0.4.0", "0.4.0")).toBe(0);
    expect(compareSemver("0.4.0-beta.1", "0.4.0")).toBeLessThan(0);
    expect(compareSemver("v0.4.1", "0.4.0")).toBeGreaterThan(0);
  });

  it("evaluates blocked, update-available, and ok states cleanly", () => {
    expect(evaluateVersionPolicy("0.3.6", { minVersion: "0.4.0", latestVersion: "0.4.0" }).status).toBe("blocked");
    expect(evaluateVersionPolicy("0.4.0", { minVersion: "0.4.0", latestVersion: "0.4.1" }).status).toBe("update-available");
    expect(evaluateVersionPolicy("0.4.1", { minVersion: "0.4.0", latestVersion: "0.4.1" }).status).toBe("ok");
  });

  it("parses HTTP 426 JSON and header fallbacks into VersionGateError", () => {
    const fromJson = parseUpgradeRequiredResponse(426, JSON.stringify({
      error: "请升级至 0.4.0",
      minVersion: "0.4.0",
      downloadUrl: "https://github.com/ZheWana/OldengTeamCore/releases/latest"
    }));
    expect(fromJson).toBeInstanceOf(VersionGateError);
    expect(fromJson?.message).toBe("请升级至 0.4.0");
    expect(fromJson?.policy.minVersion).toBe("0.4.0");

    const fromHeaders = parseUpgradeRequiredResponse(426, "", {
      "X-Team-Core-Min-Version": "0.4.0",
      "X-Team-Core-Download-Url": "https://example.com/releases"
    });
    expect(fromHeaders).toBeInstanceOf(VersionGateError);
    expect(fromHeaders?.policy.minVersion).toBe("0.4.0");
    expect(fromHeaders?.policy.downloadUrl).toBe("https://example.com/releases");
    expect(parseUpgradeRequiredResponse(403, "forbidden")).toBeUndefined();
  });

  it("sends X-Team-Core-Version header and fails open when server has no version-policy route", async () => {
    setClientVersion("0.4.0");
    expect(clientVersionHeaders()).toEqual({ [CLIENT_VERSION_HEADER]: "0.4.0" });

    const request = vi.fn(async () => ({ status: 404, text: "Not found", headers: {} }));
    const res404 = await checkRemoteVersionPolicy(
      { gitUrl: "https://notes.example.org/git/team.git", gitUsername: "alice", gitPassword: "pw" },
      "0.4.0",
      request as never
    );
    expect(res404).toBeUndefined();
    expect(request).toHaveBeenCalledWith(expect.objectContaining({
      url: "https://notes.example.org/team-core-inbox/api/version-policy",
      headers: expect.objectContaining({ [CLIENT_VERSION_HEADER]: "0.4.0" })
    }));

    const blockedRequest = vi.fn(async () => ({
      status: 200,
      text: JSON.stringify({ minVersion: "0.5.0", latestVersion: "0.5.1", downloadUrl: "https://example.com/dl" }),
      headers: {}
    }));
    const blocked = await checkRemoteVersionPolicy(
      { gitUrl: "https://notes.example.org/git/team.git", gitUsername: "alice", gitPassword: "pw" },
      "0.4.0",
      blockedRequest as never
    );
    expect(blocked?.status).toBe("blocked");
    expect(blocked?.policy.latestVersion).toBe("0.5.1");
    expect(() => assertVersionAllowed('https://notes.example.org/git/team.git/info/refs')).toThrow(VersionGateError);
    expect(() => assertVersionAllowed('https://other.example.org/git/team.git')).not.toThrow();
  });
});
