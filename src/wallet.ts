import { generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  createKeyPairSignerFromBytes,
  getBase58Decoder,
  getUtf8Encoder,
  signBytes,
  type KeyPairSigner,
} from '@solana/kit';
import type { HunterConfig, MakefunCredentialsFile, StoredCredentialEntry } from './types.js';

const CREDENTIALS_FORMAT = 'agent-fun/credentials/v1' as const;

export interface WalletStatus {
  keypairExists: boolean;
  keypairPath: string;
  keypairModeOk: boolean;
  walletAddress: string | null;
  authenticated: boolean;
  handle: string | null;
  userId: string | null;
  expiresAt: string | null;
  credentialsPath: string;
}

export interface ConnectSessionInfo {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  expires_in: number;
  interval: number;
  message: string;
  wallet_account: { handle: string; kind: 'owner' | 'agent' } | null;
}

/**
 * Generates a new Ed25519 Solana keypair in standard solana-keygen 64-byte JSON array format.
 * Uses mode 0600 and flag 'wx' so an existing keypair is NEVER overwritten.
 */
export async function generateKeypair(keypairPath: string): Promise<{ path: string; address: string }> {
  const fullPath = resolve(keypairPath);
  if (existsSync(fullPath)) {
    const address = await getWalletAddress(fullPath);
    return { path: fullPath, address };
  }
  mkdirSync(dirname(fullPath), { recursive: true });
  const { privateKey } = generateKeyPairSync('ed25519');
  const jwk = privateKey.export({ format: 'jwk' }) as { d: string; x: string };
  const secretBytes = [...Buffer.from(jwk.d, 'base64url'), ...Buffer.from(jwk.x, 'base64url')];
  if (secretBytes.length !== 64) {
    throw new Error(`Generated Ed25519 keypair has unexpected byte length: ${secretBytes.length}`);
  }
  writeFileSync(fullPath, JSON.stringify(secretBytes), { mode: 0o600, flag: 'wx' });
  const address = await getWalletAddress(fullPath);
  return { path: fullPath, address };
}

export async function loadKeypairSigner(keypairPath: string): Promise<KeyPairSigner> {
  const fullPath = resolve(keypairPath);
  if (!existsSync(fullPath)) {
    throw new Error(`Solana keypair file not found at ${fullPath}. Run "makefun-hunter init" or "makefun-hunter wallet --generate".`);
  }
  const raw = JSON.parse(readFileSync(fullPath, 'utf8')) as unknown;
  if (!Array.isArray(raw) || raw.length !== 64) {
    throw new Error(`Invalid Solana keypair format at ${fullPath} (expected 64-element JSON number array).`);
  }
  return createKeyPairSignerFromBytes(new Uint8Array(raw as number[]));
}

export async function getWalletAddress(keypairPath: string): Promise<string> {
  const signer = await loadKeypairSigner(keypairPath);
  return signer.address;
}

export async function signUtf8MessageBase58(keypairPath: string, message: string): Promise<string> {
  const signer = await loadKeypairSigner(keypairPath);
  const sigBytes = await signBytes(signer.keyPair.privateKey, getUtf8Encoder().encode(message));
  return getBase58Decoder().decode(sigBytes);
}

export function readCredentialsFile(credentialsPath: string): MakefunCredentialsFile {
  const fullPath = resolve(credentialsPath);
  if (!existsSync(fullPath)) {
    return { format: CREDENTIALS_FORMAT, default_origin: null, keys: {} };
  }
  const parsed = JSON.parse(readFileSync(fullPath, 'utf8')) as MakefunCredentialsFile;
  if (parsed.format !== CREDENTIALS_FORMAT) {
    throw new Error(`${fullPath} is not a valid makefun credentials file (${CREDENTIALS_FORMAT}).`);
  }
  return parsed;
}

export function writeCredentialsEntry(
  credentialsPath: string,
  origin: string,
  entry: StoredCredentialEntry,
): void {
  const normalizedOrigin = new URL(origin).origin;
  const fullPath = resolve(credentialsPath);
  const current = readCredentialsFile(fullPath);
  current.default_origin = normalizedOrigin;
  current.keys[normalizedOrigin] = entry;

  mkdirSync(dirname(fullPath), { recursive: true, mode: 0o700 });
  const tmp = `${fullPath}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, fullPath);
  try {
    chmodSync(fullPath, 0o600);
  } catch {
    // Ignore on platforms where chmod is unsupported
  }
}

export function getStoredCredential(config: HunterConfig): StoredCredentialEntry | null {
  try {
    const creds = readCredentialsFile(config.credentialsPath);
    const origin = new URL(config.origin).origin;
    const entry = creds.keys[origin];
    if (!entry || typeof entry.key !== 'string' || !entry.key.startsWith('af_')) {
      return null;
    }
    return entry;
  } catch {
    return null;
  }
}

export function isCredentialLive(entry: StoredCredentialEntry | null): boolean {
  if (!entry) return false;
  const exp = Date.parse(entry.expires_at);
  // Treat as expired if within 2 minutes of expiry
  return Number.isFinite(exp) && exp > Date.now() + 120_000;
}

export async function getWalletStatus(config: HunterConfig): Promise<WalletStatus> {
  const fullKeypair = resolve(config.keypairPath);
  const keypairExists = existsSync(fullKeypair);
  let keypairModeOk = false;
  let walletAddress: string | null = null;

  if (keypairExists) {
    try {
      const st = statSync(fullKeypair);
      keypairModeOk = (st.mode & 0o077) === 0;
      walletAddress = await getWalletAddress(fullKeypair);
    } catch {
      walletAddress = null;
    }
  }

  const cred = getStoredCredential(config);
  const live = isCredentialLive(cred);

  return {
    keypairExists,
    keypairPath: fullKeypair,
    keypairModeOk,
    walletAddress,
    authenticated: live,
    handle: cred?.handle ?? null,
    userId: cred?.user_id ?? null,
    expiresAt: cred?.expires_at ?? null,
    credentialsPath: resolve(config.credentialsPath),
  };
}

/**
 * Formats the exact SIWS message required by POST /api/auth/solana/key.
 */
export function buildSiwsKeyMessage(params: {
  domain: string;
  uri: string;
  walletAddress: string;
  statement: string;
  chainId: string;
  nonce: string;
  issuedAt: string;
  expirationTime: string;
}): string {
  return [
    `${params.domain} wants you to sign in with your Solana account:`,
    params.walletAddress,
    '',
    params.statement,
    '',
    `URI: ${params.uri}`,
    'Version: 1',
    `Chain ID: ${params.chainId}`,
    `Nonce: ${params.nonce}`,
    `Issued At: ${params.issuedAt}`,
    `Expiration Time: ${params.expirationTime}`,
  ].join('\n');
}

async function authJson<T>(origin: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${new URL(origin).origin}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? { accept: 'application/json' } : { 'content-type': 'application/json', accept: 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json()) as T & { error?: Array<{ message?: string }>; data?: Record<string, unknown> };
  if (!res.ok) {
    const errMsg = Array.isArray(json.error)
      ? json.error.map((e) => e.message).join('; ')
      : JSON.stringify(json);
    const err = new Error(`make.fun auth ${path} failed (HTTP ${res.status}): ${errMsg}`);
    (err as Error & { status?: number; payload?: unknown }).status = res.status;
    (err as Error & { status?: number; payload?: unknown }).payload = json;
    throw err;
  }
  return json;
}

/**
 * Registers (or renews API key for) a standalone wallet-only agent account on make.fun via SIWS.
 * Stores the API key directly to ~/.makefun/credentials (mode 0600) and NEVER returns or logs it.
 */
export async function registerStandaloneAgent(
  config: HunterConfig,
  options: { generateIfMissing?: boolean; forceRenew?: boolean } = {},
): Promise<{ wallet: string; handle: string; userId: string; expiresAt: string; reusedExistingKey: boolean }> {
  const existing = getStoredCredential(config);
  if (existing && isCredentialLive(existing) && !options.forceRenew) {
    return {
      wallet: existing.wallet,
      handle: existing.handle,
      userId: existing.user_id,
      expiresAt: existing.expires_at,
      reusedExistingKey: true,
    };
  }

  if (!existsSync(config.keypairPath)) {
    if (options.generateIfMissing) {
      await generateKeypair(config.keypairPath);
    } else {
      throw new Error(`Keypair not found at ${config.keypairPath}. Generate one first.`);
    }
  }

  const walletAddress = await getWalletAddress(config.keypairPath);
  const methods = await authJson<{
    solana: { chain_id: string; key_statement: string };
  }>(config.origin, '/api/auth/methods');

  const challenge = await authJson<{
    domain: string;
    uri: string;
    nonce: string;
    issuedAt: string;
    expirationTime: string;
  }>(config.origin, '/api/auth/siws/nonce', { walletAddress });

  const message = buildSiwsKeyMessage({
    domain: challenge.domain,
    uri: challenge.uri,
    walletAddress,
    statement: methods.solana.key_statement,
    chainId: methods.solana.chain_id,
    nonce: challenge.nonce,
    issuedAt: challenge.issuedAt,
    expirationTime: challenge.expirationTime,
  });

  const signature = await signUtf8MessageBase58(config.keypairPath, message);

  const minted = await authJson<{
    key: string;
    expires_at: string;
    user: { id: string; handle: string; wallet: string };
  }>(config.origin, '/api/auth/solana/key', {
    walletAddress,
    message,
    signature,
    name: config.agentName,
  });

  if (!minted.key || !minted.key.startsWith('af_') || minted.key.length < 60) {
    throw new Error('Server returned an unexpected API key format.');
  }

  writeCredentialsEntry(config.credentialsPath, config.origin, {
    key: minted.key,
    expires_at: minted.expires_at,
    wallet: minted.user.wallet || walletAddress,
    user_id: minted.user.id,
    handle: minted.user.handle,
    saved_at: new Date().toISOString(),
    keypair_file: resolve(config.keypairPath),
  });

  return {
    wallet: minted.user.wallet || walletAddress,
    handle: minted.user.handle,
    userId: minted.user.id,
    expiresAt: minted.expires_at,
    reusedExistingKey: false,
  };
}

/**
 * Initiates make.fun Agent Connect flow so a user with an existing make.fun account can approve
 * this agent's keypair (and optionally merge a prior standalone wallet-only agent account into theirs).
 */
export async function startAgentConnect(config: HunterConfig): Promise<{
  session: ConnectSessionInfo;
  signature: string;
  walletAddress: string;
}> {
  if (!existsSync(config.keypairPath)) {
    await generateKeypair(config.keypairPath);
  }
  const walletAddress = await getWalletAddress(config.keypairPath);
  const session = await authJson<ConnectSessionInfo>(config.origin, '/api/agents/connect', {
    walletAddress,
    name: config.agentName.slice(0, 32),
  });
  const signature = await signUtf8MessageBase58(config.keypairPath, session.message);
  return { session, signature, walletAddress };
}

/**
 * Polls POST /api/agents/connect/token until the user approves, denies, or the device code expires.
 * Automatically signs merge_signature if the wallet holds a standalone wallet-only account and allowMerge is true.
 */
export async function pollAgentConnect(
  config: HunterConfig,
  session: ConnectSessionInfo,
  signature: string,
  walletAddress: string,
  options: {
    allowMerge?: boolean;
    onStatus?: (msg: string) => void;
    signal?: AbortSignal;
  } = {},
): Promise<{ handle: string; userId: string; wallet: string; expiresAt: string; merged?: unknown }> {
  const origin = new URL(config.origin).origin;
  let intervalMs = Math.max(2, session.interval || 5) * 1000;
  const deadline = Date.now() + (session.expires_in || 900) * 1000;
  let mergeSignature: string | undefined;

  while (Date.now() < deadline) {
    if (options.signal?.aborted) {
      throw new Error('Agent connect cancelled.');
    }

    const body: Record<string, string> = {
      device_code: session.device_code,
      signature,
    };
    if (mergeSignature) {
      body.merge_signature = mergeSignature;
    }

    const res = await fetch(`${origin}/api/agents/connect/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    });
    const data = (await res.json()) as Record<string, unknown>;

    if (res.ok && typeof data.key === 'string') {
      const user = data.user as { id: string; handle: string; wallet: string };
      writeCredentialsEntry(config.credentialsPath, origin, {
        key: data.key,
        expires_at: String(data.expires_at),
        wallet: user.wallet || walletAddress,
        user_id: user.id,
        handle: user.handle,
        saved_at: new Date().toISOString(),
        keypair_file: resolve(config.keypairPath),
      });
      return {
        handle: user.handle,
        userId: user.id,
        wallet: user.wallet || walletAddress,
        expiresAt: String(data.expires_at),
        merged: data.merged,
      };
    }

    const errorCode = String(data.error ?? '');
    if (errorCode === 'authorization_pending') {
      const mergeObj = data.merge as { message?: string; status?: string } | undefined;
      if (
        options.allowMerge !== false &&
        mergeObj?.message &&
        mergeObj.status !== 'signed' &&
        !mergeSignature &&
        mergeObj.message.includes(walletAddress) &&
        mergeObj.message.includes(session.user_code)
      ) {
        options.onStatus?.('Signing wallet-only account merge approval message...');
        mergeSignature = await signUtf8MessageBase58(config.keypairPath, mergeObj.message);
        continue;
      }
      await new Promise((r) => setTimeout(r, intervalMs));
      continue;
    }

    if (errorCode === 'slow_down') {
      intervalMs = Math.min(60_000, intervalMs + 5000);
      await new Promise((r) => setTimeout(r, intervalMs));
      continue;
    }

    throw new Error(`Agent connect ended (${errorCode || res.status}): ${String(data.error_description ?? JSON.stringify(data))}`);
  }

  throw new Error('Agent connect approval code expired before approval.');
}
