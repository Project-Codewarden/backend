import crypto from "node:crypto";
import { secretsConfig } from "../config/env.js";

const SECRET_VERSION = "v1";
const STATE_TTL_MS = 10 * 60_000;

function encryptionKey(): Buffer {
  const raw = secretsConfig.encryptionKey;
  if (!raw) throw new Error("CODEWARDEN_TOKEN_ENCRYPTION_KEY is not configured");
  return crypto.createHash("sha256").update(raw).digest();
}

function stateKey(): Buffer {
  const raw = secretsConfig.stateSecret;
  if (!raw) throw new Error("CODEWARDEN_OAUTH_STATE_SECRET is not configured");
  return Buffer.from(raw);
}

export function hasEncryptionKey(): boolean {
  return Boolean(secretsConfig.encryptionKey);
}

export function hasStateSecret(): boolean {
  return Boolean(secretsConfig.stateSecret);
}

/** Encrypt a secret (for example a Jira refresh token) with AES-256-GCM. */
export function encryptSecret(plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    SECRET_VERSION,
    iv.toString("base64url"),
    tag.toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

/** Decrypt a value produced by {@link encryptSecret}. */
export function decryptSecret(value: string): string {
  const [version, ivPart, tagPart, ciphertextPart] = String(value ?? "").split(".");
  if (version !== SECRET_VERSION || !ivPart || !tagPart || !ciphertextPart) {
    throw new Error("Stored secret is malformed");
  }
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    encryptionKey(),
    Buffer.from(ivPart, "base64url"),
  );
  decipher.setAuthTag(Buffer.from(tagPart, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertextPart, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

export interface OAuthState {
  uid: string;
  workspaceId: string;
  /** The exact redirect URI used for the authorization request. */
  redirectUri: string;
  /** Optional site the UI asked to prefer. */
  siteUrl?: string;
  /** Where to send the browser when the flow completes. */
  returnTo?: string;
  exp: number;
}

export type OAuthStateInput = Omit<OAuthState, "exp"> & { exp?: number };

function sign(body: string): string {
  return crypto.createHmac("sha256", stateKey()).update(body).digest("base64url");
}

/** Create a signed, expiring OAuth state token. */
export function signOAuthState(input: OAuthStateInput): string {
  const payload: OAuthState = {
    ...input,
    exp: input.exp ?? Date.now() + STATE_TTL_MS,
  };
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${body}.${sign(body)}`;
}

/** Verify an OAuth state token. Returns null when it is invalid or expired. */
export function verifyOAuthState(token: string | undefined): OAuthState | null {
  if (!token) return null;
  const separator = token.lastIndexOf(".");
  if (separator <= 0) return null;
  const body = token.slice(0, separator);
  const signature = token.slice(separator + 1);
  if (!body || !signature) return null;

  const expected = sign(body);
  const actual = Buffer.from(signature);
  const wanted = Buffer.from(expected);
  if (actual.length !== wanted.length || !crypto.timingSafeEqual(actual, wanted)) return null;

  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as OAuthState;
    if (!payload.uid || !payload.workspaceId || !payload.redirectUri) return null;
    if (typeof payload.exp !== "number" || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}
