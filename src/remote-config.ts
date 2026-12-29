import { requestUrl } from "obsidian";
import { exportSettings, importSettings } from "./config";
import { base64UrlDecodeBytes, base64UrlEncodeBytes, copyToArrayBuffer } from "./crypto";
import { clientVersionHeaders, parseUpgradeRequiredResponse } from "./version-policy";
import type { TeamCoreSettings } from "./types";

export const ENCRYPTED_CONFIG_FORMAT = "tc-enc-v1" as const;
export const ENCRYPTED_CONFIG_KDF = "PBKDF2-SHA256" as const;
const DEFAULT_PBKDF2_ITERATIONS = 210_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface EncryptedTeamConfigEnvelope {
  version: 1;
  format: typeof ENCRYPTED_CONFIG_FORMAT;
  kdf: typeof ENCRYPTED_CONFIG_KDF;
  iterations: number;
  salt: string;
  iv: string;
  ciphertext: string;
  updatedAt?: string;
  updatedBy?: string;
  etag?: string;
}

export interface RemoteTeamConfigMeta {
  updatedAt?: string;
  updatedBy?: string;
  etag?: string;
}

export interface RemoteTeamConfigFetchResult extends RemoteTeamConfigMeta {
  settings: TeamCoreSettings;
}

function validatePassphrase(passphrase: string): string {
  const value = passphrase.trim();
  if (value.length < 4) throw new Error("团队口令至少需要 4 个字符");
  return value;
}

function validateRemoteConfigUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) throw new Error("请先填写服务器配置地址");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("服务器配置地址格式无效");
  }
  if (parsed.protocol !== "https:" && parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
    throw new Error("服务器配置地址必须使用 HTTPS（本机测试除外）");
  }
  return parsed.toString();
}

function basicAuthHeader(username: string, password: string): string {
  const user = username.trim();
  if (!user || !password) throw new Error("请先在上方填写个人 username 和团队密码");
  const bytes = encoder.encode(`${user}:${password}`);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `Basic ${btoa(binary)}`;
}

async function deriveAesKey(passphrase: string, salt: Uint8Array, iterations: number, usage: KeyUsage): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    "raw",
    copyToArrayBuffer(encoder.encode(passphrase)),
    "PBKDF2",
    false,
    ["deriveKey"]
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt: copyToArrayBuffer(salt), iterations },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    [usage]
  );
}

export async function encryptTeamConfig(
  settings: TeamCoreSettings,
  passphrase: string,
  iterations = DEFAULT_PBKDF2_ITERATIONS
): Promise<EncryptedTeamConfigEnvelope> {
  const secret = validatePassphrase(passphrase);
  const encodedSettings = exportSettings(settings);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAesKey(secret, salt, iterations, "encrypt");
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: copyToArrayBuffer(iv) },
    key,
    copyToArrayBuffer(encoder.encode(encodedSettings))
  );
  return {
    version: 1,
    format: ENCRYPTED_CONFIG_FORMAT,
    kdf: ENCRYPTED_CONFIG_KDF,
    iterations,
    salt: base64UrlEncodeBytes(salt),
    iv: base64UrlEncodeBytes(iv),
    ciphertext: base64UrlEncodeBytes(new Uint8Array(encrypted))
  };
}

export function validateEncryptedEnvelope(raw: unknown): EncryptedTeamConfigEnvelope {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("服务器返回的配置格式无效");
  }
  const candidate = raw as Partial<EncryptedTeamConfigEnvelope>;
  if (candidate.version !== 1 || candidate.format !== ENCRYPTED_CONFIG_FORMAT || candidate.kdf !== ENCRYPTED_CONFIG_KDF) {
    throw new Error("不支持的服务器加密配置版本");
  }
  if (!Number.isInteger(candidate.iterations) || (candidate.iterations ?? 0) < 100_000 || (candidate.iterations ?? 0) > 2_000_000) {
    throw new Error("服务器加密配置参数无效");
  }
  if (typeof candidate.salt !== "string" || typeof candidate.iv !== "string" || typeof candidate.ciphertext !== "string") {
    throw new Error("服务器加密配置缺少密文字段");
  }
  return {
    version: 1,
    format: ENCRYPTED_CONFIG_FORMAT,
    kdf: ENCRYPTED_CONFIG_KDF,
    iterations: candidate.iterations as number,
    salt: candidate.salt,
    iv: candidate.iv,
    ciphertext: candidate.ciphertext,
    updatedAt: typeof candidate.updatedAt === "string" ? candidate.updatedAt : undefined,
    updatedBy: typeof candidate.updatedBy === "string" ? candidate.updatedBy : undefined,
    etag: typeof candidate.etag === "string" ? candidate.etag : undefined
  };
}

export async function decryptTeamConfig(
  rawEnvelope: unknown,
  passphrase: string,
  current: TeamCoreSettings
): Promise<TeamCoreSettings> {
  const secret = validatePassphrase(passphrase);
  const envelope = validateEncryptedEnvelope(rawEnvelope);
  const salt = base64UrlDecodeBytes(envelope.salt);
  const iv = base64UrlDecodeBytes(envelope.iv);
  const ciphertext = base64UrlDecodeBytes(envelope.ciphertext);
  let plaintext: string;
  try {
    const key = await deriveAesKey(secret, salt, envelope.iterations, "decrypt");
    const decrypted = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: copyToArrayBuffer(iv) },
      key,
      copyToArrayBuffer(ciphertext)
    );
    plaintext = decoder.decode(decrypted);
  } catch {
    throw new Error("解密失败：团队口令错误或服务器配置已损坏");
  }
  return importSettings(plaintext, current);
}

function parseServerError(status: number, text: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: unknown };
    if (typeof parsed.error === "string" && parsed.error.trim()) return parsed.error.trim();
  } catch {
    // Plain text error
  }
  if (status === 401) return "认证失败，请检查个人 username 与团队密码";
  if (status === 403) return "权限不足，仅管理员可推送服务器配置";
  if (status === 404) return "服务器尚未托管团队配置";
  return `HTTP ${status}`;
}

export async function fetchRemoteTeamConfig(
  rawUrl: string,
  username: string,
  password: string,
  passphrase: string,
  current: TeamCoreSettings
): Promise<RemoteTeamConfigFetchResult> {
  const url = validateRemoteConfigUrl(rawUrl);
  const auth = basicAuthHeader(username, password);
  const response = await requestUrl({
    url,
    method: "GET",
    headers: { Authorization: auth, Accept: "application/json", ...clientVersionHeaders() },
    throw: false
  });
  const upgrade = parseUpgradeRequiredResponse(response.status, response.text, response.headers);
  if (upgrade) throw upgrade;
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`拉取服务器配置失败：${parseServerError(response.status, response.text)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(response.text) as unknown;
  } catch {
    throw new Error("服务器返回的不是有效的 JSON 配置");
  }
  const envelope = validateEncryptedEnvelope(parsed);
  const nextSettings = await decryptTeamConfig(envelope, passphrase, { ...current, remoteConfigUrl: url });
  return {
    settings: { ...nextSettings, remoteConfigUrl: url },
    updatedAt: envelope.updatedAt,
    updatedBy: envelope.updatedBy,
    etag: envelope.etag
  };
}

export async function pushRemoteTeamConfig(
  rawUrl: string,
  username: string,
  password: string,
  passphrase: string,
  settings: TeamCoreSettings
): Promise<RemoteTeamConfigMeta> {
  const url = validateRemoteConfigUrl(rawUrl);
  const auth = basicAuthHeader(username, password);
  const envelope = await encryptTeamConfig(settings, passphrase);
  const response = await requestUrl({
    url,
    method: "PUT",
    headers: {
      Authorization: auth,
      "Content-Type": "application/json",
      Accept: "application/json",
      ...clientVersionHeaders()
    },
    body: JSON.stringify(envelope),
    throw: false
  });
  const upgrade = parseUpgradeRequiredResponse(response.status, response.text, response.headers);
  if (upgrade) throw upgrade;
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`推送服务器配置失败：${parseServerError(response.status, response.text)}`);
  }
  try {
    const data = JSON.parse(response.text) as RemoteTeamConfigMeta;
    return {
      updatedAt: typeof data.updatedAt === "string" ? data.updatedAt : undefined,
      updatedBy: typeof data.updatedBy === "string" ? data.updatedBy : undefined,
      etag: typeof data.etag === "string" ? data.etag : undefined
    };
  } catch {
    return {};
  }
}
