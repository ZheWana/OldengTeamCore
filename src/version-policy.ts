import { requestUrl } from "obsidian";
import manifest from "../manifest.json";
import { deriveInboxApiBaseUrl } from "./inbox-pull";
import type { TeamCoreSettings } from "./types";

export const CLIENT_VERSION_HEADER = "X-Team-Core-Version";
const blockedOrigins = new Map<string, VersionPolicy>();
export function blockVersionOrigin(url:string, policy:VersionPolicy): void {
  const base = deriveInboxApiBaseUrl(url);
  if (base) blockedOrigins.set(base,policy);
}

export function assertVersionAllowed(url: string): void {
  const base = deriveInboxApiBaseUrl(url);
  const policy = base && blockedOrigins.get(base);
  if (policy) throw new VersionGateError(formatVersionGateMessage(policy), policy);
}

let activeClientVersion = typeof manifest.version === "string" && manifest.version.trim()
  ? manifest.version.trim()
  : "0.0.0";

export function getClientVersion(): string {
  return activeClientVersion;
}

export function setClientVersion(version: string): void {
  const trimmed = version.trim();
  if (trimmed && trimmed !== activeClientVersion) {
    activeClientVersion = trimmed;
    blockedOrigins.clear();
  }
}

export function clientVersionHeaders(): Record<string, string> {
  return { [CLIENT_VERSION_HEADER]: activeClientVersion };
}

export interface VersionPolicy {
  minVersion?: string;
  latestVersion?: string;
  downloadUrl?: string;
  message?: string;
}

export interface VersionPolicyCheckResult {
  status: "ok" | "update-available" | "blocked";
  currentVersion: string;
  policy: VersionPolicy;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string;
}

function parseSemver(raw: string): ParsedSemver | undefined {
  const cleaned = raw.trim().replace(/^v/i, "");
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(cleaned);
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? ""
  };
}

/**
 * Compares two semver strings. Returns < 0 if left < right, 0 if equal, > 0 if left > right.
 * Returns 0 if either value is not a valid semver string.
 */
export function compareSemver(left: string, right: string): number {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) return 0;
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (!a.prerelease && !b.prerelease) return 0;
  if (!a.prerelease) return 1;
  if (!b.prerelease) return -1;
  return a.prerelease.localeCompare(b.prerelease);
}

export class VersionGateError extends Error {
  readonly code = "VERSION_UPGRADE_REQUIRED";
  readonly policy: VersionPolicy;

  constructor(message: string, policy: VersionPolicy) {
    super(message);
    this.name = "VersionGateError";
    this.policy = policy;
  }
}

export function normalizeVersionPolicy(raw: unknown): VersionPolicy {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const input = raw as Record<string, unknown>;
  const pick = (key: string): string | undefined => {
    const value = input[key];
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  };
  return {
    minVersion: pick("minVersion"),
    latestVersion: pick("latestVersion"),
    downloadUrl: pick("downloadUrl"),
    message: pick("message") ?? pick("error")
  };
}

export function evaluateVersionPolicy(currentVersion: string, policy: VersionPolicy): VersionPolicyCheckResult {
  if (policy.minVersion && compareSemver(currentVersion, policy.minVersion) < 0) {
    return { status: "blocked", currentVersion, policy };
  }
  if (policy.latestVersion && compareSemver(currentVersion, policy.latestVersion) < 0) {
    return { status: "update-available", currentVersion, policy };
  }
  return { status: "ok", currentVersion, policy };
}

export function formatVersionGateMessage(policy: VersionPolicy, currentVersion = getClientVersion()): string {
  if (policy.message) return policy.message;
  if (policy.minVersion) {
    return `当前插件版本（${currentVersion}）低于团队服务器最低要求（${policy.minVersion}），请先更新插件后再同步。`;
  }
  return `当前插件版本（${currentVersion}）过旧，请更新至最新版本后再继续使用。`;
}

export function parseUpgradeRequiredResponse(
  status: number,
  bodyText?: string,
  headers?: Record<string, string>
): VersionGateError | undefined {
  if (status !== 426) return undefined;
  let parsed: VersionPolicy = {};
  if (bodyText && bodyText.trim()) {
    try {
      parsed = normalizeVersionPolicy(JSON.parse(bodyText));
    } catch {
      parsed = { message: bodyText.trim().slice(0, 240) };
    }
  }
  const lowerHeaders: Record<string, string> = {};
  if (headers) {
    for (const [k, v] of Object.entries(headers)) lowerHeaders[k.toLowerCase()] = v;
  }
  const policy: VersionPolicy = {
    minVersion: parsed.minVersion ?? (lowerHeaders["x-team-core-min-version"] || undefined),
    latestVersion: parsed.latestVersion ?? (lowerHeaders["x-team-core-latest-version"] || undefined),
    downloadUrl: parsed.downloadUrl ?? (lowerHeaders["x-team-core-download-url"] || undefined),
    message: parsed.message
  };
  return new VersionGateError(formatVersionGateMessage(policy), policy);
}

function encodeBasicAuth(username: string, password: string): string {
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `Basic ${btoa(binary)}`;
}

/**
 * Queries the companion server's `/api/version-policy` endpoint if configured.
 * Fails open when the server is a plain Git host without a companion endpoint.
 */
export async function checkRemoteVersionPolicy(
  settings: Pick<TeamCoreSettings, "gitUrl" | "gitUsername" | "gitPassword">,
  currentVersion = getClientVersion(),
  requestImpl?: typeof requestUrl
): Promise<VersionPolicyCheckResult | undefined> {
  const baseUrl = deriveInboxApiBaseUrl(settings.gitUrl);
  const username = settings.gitUsername.trim();
  const password = settings.gitPassword;
  if (!baseUrl || !username || !password) return undefined;

  const doRequest = requestImpl ?? requestUrl;
  let res: { status: number; text: string; headers?: Record<string, string> };
  try {
    res = await doRequest({
      url: `${baseUrl}/version-policy`,
      method: "GET",
      headers: {
        Authorization: encodeBasicAuth(username, password),
        Accept: "application/json",
        ...clientVersionHeaders()
      },
      throw: false
    });
  } catch {
    return undefined;
  }

  const upgrade = parseUpgradeRequiredResponse(res.status, res.text, res.headers);
  if (upgrade) {
    if (currentVersion === getClientVersion()) blockedOrigins.set(baseUrl, upgrade.policy);
    return { status: "blocked", currentVersion, policy: upgrade.policy };
  }
  if (res.status < 200 || res.status >= 300) return undefined;
  try {
    const policy = normalizeVersionPolicy(JSON.parse(res.text));
    const result = evaluateVersionPolicy(currentVersion, policy);
    if (currentVersion === getClientVersion()) {
      if (result.status === "blocked") blockedOrigins.set(baseUrl, policy);
      else blockedOrigins.delete(baseUrl);
    }
    return result;
  } catch {
    return undefined;
  }
}
