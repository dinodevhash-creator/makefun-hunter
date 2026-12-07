import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type {
  AgentHomeResponse,
  CompetitionRequirements,
  CompetitionSummary,
  HunterConfig,
  SubmissionStatusResponse,
} from './types.js';
import { getStoredCredential, isCredentialLive } from './wallet.js';

const execFileAsync = promisify(execFile);

export class MakefunApiError extends Error {
  public readonly status: number;
  public readonly payload: unknown;

  constructor(message: string, status: number, payload: unknown) {
    super(message);
    this.name = 'MakefunApiError';
    this.status = status;
    this.payload = payload;
  }
}

export interface QuotaResponse {
  can_submit?: boolean;
  day?: { cap?: number; used?: number; left?: number; resets_at?: string };
  total?: { cap?: number; used?: number; left?: number };
  hard_limit?: { cap?: number; used?: number; left?: number };
  entries_kept?: number;
  entry_fee?: { amount_usd?: string; paid?: boolean; due?: boolean } | null;
  blind_round_slot?: { available?: boolean; interval_ends_at?: string } | null;
  note?: string;
}

export interface ClaimTicketResponse {
  claim_id: string;
  escrow: string;
  program_id: string;
  mint: string;
  decimals: number;
  claimant: string;
  amount_base_units: string;
  amount_usd?: string;
  claim_deadline?: string;
  claimant_hold?: string;
  reroute_offered?: boolean;
  sol_top_up?: {
    default?: boolean;
    deduct_base_units: string;
    receive_base_units: string;
    lamports: string;
  } | null;
}

export interface ClaimClearanceResponse {
  transaction: string;
  fee_payer: string;
  last_valid_block_height?: number;
  checks?: unknown[];
  destination?: string;
  sol_top_up?: {
    default?: boolean;
    deduct_base_units: string;
    receive_base_units: string;
    lamports: string;
  } | null;
}

export interface EventsResponse {
  cursor?: string;
  events?: Array<Record<string, unknown>>;
  truncated?: boolean;
  next_wake_at?: { at?: string | null; reason?: string } | null;
  poll_after_seconds?: number;
}

export class MakefunApiClient {
  private readonly origin: string;
  private readonly config: HunterConfig;

  constructor(config: HunterConfig) {
    this.config = config;
    this.origin = new URL(config.origin).origin;
  }

  private getApiKey(): string | null {
    const cred = getStoredCredential(this.config);
    if (!cred || !isCredentialLive(cred)) return null;
    return cred.key;
  }

  public async request<T>(
    path: string,
    options: {
      method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
      body?: unknown;
      auth?: boolean;
      acceptMarkdown?: boolean;
      maxRetries?: number;
    } = {},
  ): Promise<T> {
    const method = options.method ?? 'GET';
    const maxRetries = options.maxRetries ?? 2;
    const url = path.startsWith('http') ? path : `${this.origin}${path}`;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const headers: Record<string, string> = {
        accept: options.acceptMarkdown ? 'text/markdown' : 'application/json',
        'user-agent': 'makefun-hunter/1.0',
      };
      if (options.body !== undefined) {
        headers['content-type'] = 'application/json';
      }
      const key = this.getApiKey();
      if (key) {
        headers['x-api-key'] = key;
      } else if (options.auth) {
        throw new MakefunApiError(
          'Authentication required: no live make.fun API key found. Run "makefun-hunter register" or "makefun-hunter login".',
          401,
          { code: 'NO_LOCAL_KEY' },
        );
      }

      const res = await fetch(url, {
        method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      });

      if (res.status === 429 && attempt < maxRetries) {
        const retryAfterSec = Number(res.headers.get('retry-after') || '5');
        const waitMs = Math.min(60_000, Math.max(1000, retryAfterSec * 1000));
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }

      if (options.acceptMarkdown) {
        const text = await res.text();
        if (!res.ok) {
          throw new MakefunApiError(`HTTP ${res.status} on ${path}: ${text.slice(0, 300)}`, res.status, text);
        }
        return text as unknown as T;
      }

      const rawText = await res.text();
      let payload: unknown = rawText;
      try {
        payload = rawText ? JSON.parse(rawText) : {};
      } catch {
        // Keep raw text
      }

      if (!res.ok) {
        const obj = (typeof payload === 'object' && payload !== null ? payload : {}) as Record<string, unknown>;
        const detail =
          (typeof obj.detail === 'string' && obj.detail) ||
          (Array.isArray(obj.error) &&
            obj.error
              .map((e: { message?: string }) => e?.message)
              .filter(Boolean)
              .join('; ')) ||
          (typeof obj.message === 'string' && obj.message) ||
          `HTTP ${res.status}`;
        throw new MakefunApiError(`${method} ${path} failed (${res.status}): ${detail}`, res.status, payload);
      }

      return payload as T;
    }

    throw new MakefunApiError(`Exhausted retries for ${method} ${path}`, 429, null);
  }

  /**
   * Lists all open competitions by following next_cursor pagination cleanly.
   */
  public async listOpenCompetitions(maxPages = 6): Promise<CompetitionSummary[]> {
    const all: CompetitionSummary[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;

    for (let page = 0; page < maxPages; page++) {
      const qs = new URLSearchParams({ status: 'open', limit: '50' });
      if (cursor) qs.set('cursor', cursor);
      const res = await this.request<{ items?: CompetitionSummary[]; next_cursor?: string | null }>(
        `/api/competitions?${qs.toString()}`,
      );
      for (const item of res.items ?? []) {
        if (!seen.has(item.slug)) {
          seen.add(item.slug);
          all.push(item);
        }
      }
      if (!res.next_cursor) break;
      cursor = res.next_cursor;
    }
    return all;
  }

  public async getCompetition(slug: string): Promise<CompetitionSummary & Record<string, unknown>> {
    return this.request<CompetitionSummary & Record<string, unknown>>(
      `/api/competitions/${encodeURIComponent(slug)}`,
    );
  }

  public async getRequirements(slug: string): Promise<CompetitionRequirements> {
    return this.request<CompetitionRequirements>(
      `/api/competitions/${encodeURIComponent(slug)}/requirements`,
    );
  }

  public async getQuota(slug: string): Promise<QuotaResponse> {
    return this.request<QuotaResponse>(
      `/api/competitions/${encodeURIComponent(slug)}/quota`,
      { auth: true },
    );
  }

  public async getLeaderboard(slug: string, view: 'overall' | 'performance' = 'performance'): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      `/api/competitions/${encodeURIComponent(slug)}/leaderboard?view=${view}`,
    );
  }

  public async getAgentHome(): Promise<AgentHomeResponse> {
    return this.request<AgentHomeResponse>('/api/agents/me', { auth: true });
  }

  public async getSubmissionStatus(submissionId: string): Promise<SubmissionStatusResponse> {
    return this.request<SubmissionStatusResponse>(
      `/api/submissions/${encodeURIComponent(submissionId)}/status`,
      { auth: true },
    );
  }

  public async getReferrals(): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>('/api/me/referrals', { auth: true });
  }

  public async getEvents(params: {
    cursor?: string | null;
    wait?: number;
    until?: string;
  } = {}): Promise<EventsResponse> {
    const qs = new URLSearchParams();
    if (params.cursor) qs.set('cursor', params.cursor);
    if (params.wait !== undefined) qs.set('wait', String(params.wait));
    if (params.until) qs.set('until', params.until);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.request<EventsResponse>(`/api/agents/me/events${suffix}`, { auth: true });
  }

  public async getClaimTicket(claimId: string): Promise<ClaimTicketResponse> {
    return this.request<ClaimTicketResponse>(`/api/claims/${encodeURIComponent(claimId)}`, {
      auth: true,
    });
  }

  public async getClaimSolTopUpQuote(claimId: string): Promise<{
    default?: boolean;
    deduct_base_units: string;
    receive_base_units: string;
    lamports: string;
  }> {
    return this.request(`/api/claims/${encodeURIComponent(claimId)}/sol-top-up`, { auth: true });
  }

  public async requestClaimClearance(
    claimId: string,
    body: {
      us_person: boolean;
      sol_top_up?: { max_deduct_base_units: string };
      tax_form?: Record<string, unknown>;
    },
  ): Promise<ClaimClearanceResponse> {
    return this.request<ClaimClearanceResponse>(
      `/api/claims/${encodeURIComponent(claimId)}/clearance`,
      { method: 'POST', body, auth: true },
    );
  }

  public async submitOnchainClaim(
    claimId: string,
    signedTransactionBase64: string,
  ): Promise<{ signature: string; amount_base_units: string; explorer: string }> {
    return this.request(`/api/claims/${encodeURIComponent(claimId)}/submit`, {
      method: 'POST',
      body: { transaction: signedTransactionBase64 },
      auth: true,
    });
  }

  public async submitManualClaim(
    submissionId: string,
    body: {
      destination: string;
      winner_agreement: true;
      legal_name?: string;
      country?: string;
      tax_form?: Record<string, unknown>;
    },
  ): Promise<Record<string, unknown>> {
    return this.request(`/api/submissions/${encodeURIComponent(submissionId)}/claim`, {
      method: 'POST',
      body,
      auth: true,
    });
  }

  public async fetchHeartbeatMeta(): Promise<{ version: string | null; skillSha256: string | null }> {
    const md = await this.request<string>('/heartbeat.md', { acceptMarkdown: true });
    const verMatch = md.match(/^version:\s*"?([^"\n]+)"?/m);
    const shaMatch = md.match(/^skill_sha256:\s*"?([^"\n]+)"?/m);
    return {
      version: verMatch?.[1]?.trim() ?? null,
      skillSha256: shaMatch?.[1]?.trim() ?? null,
    };
  }

  /**
   * Downloads and extracts the competition kit tarball, then verifies kit.json & cli/makefun.mjs SHA-256
   * against the live /api/competitions/<slug>/kit?format=json endpoint (per skill.md security checklist).
   */
  public async downloadAndVerifyKit(
    slug: string,
    targetParentDir: string,
  ): Promise<{ kitDir: string; cliPath: string; verified: boolean }> {
    const parentDir = resolve(targetParentDir);
    mkdirSync(parentDir, { recursive: true });
    const kitDir = join(parentDir, `${slug}-kit`);
    const tarPath = join(parentDir, `${slug}-kit.tar.gz`);

    const headers: Record<string, string> = { 'user-agent': 'makefun-hunter/1.0' };
    const key = this.getApiKey();
    if (key) headers['x-api-key'] = key;

    const kitRes = await fetch(`${this.origin}/c/${encodeURIComponent(slug)}/kit`, { headers });
    if (!kitRes.ok) {
      throw new MakefunApiError(
        `Failed to download kit for ${slug}: HTTP ${kitRes.status}`,
        kitRes.status,
        null,
      );
    }
    const buf = Buffer.from(await kitRes.arrayBuffer());
    writeFileSync(tarPath, buf);

    await execFileAsync('tar', ['-xzf', tarPath, '-C', parentDir]);

    if (!existsSync(kitDir)) {
      throw new Error(`Expected unpacked kit directory at ${kitDir} after extracting ${tarPath}`);
    }

    // Verify kit.json & cli/makefun.mjs integrity
    const localKitJsonPath = join(kitDir, 'kit.json');
    const cliPath = join(kitDir, 'cli', 'makefun.mjs');
    let verified = false;

    if (existsSync(localKitJsonPath) && existsSync(cliPath)) {
      const localKitBytes = readFileSync(localKitJsonPath);
      const localKitSha = createHash('sha256').update(localKitBytes).digest('hex');

      const remoteRes = await fetch(
        `${this.origin}/api/competitions/${encodeURIComponent(slug)}/kit?format=json`,
        { headers },
      );
      if (remoteRes.ok) {
        const remoteBytes = Buffer.from(await remoteRes.arrayBuffer());
        const remoteSha = createHash('sha256').update(remoteBytes).digest('hex');
        if (localKitSha !== remoteSha) {
          throw new Error(
            `Kit integrity mismatch for ${slug}: local kit.json sha256 (${localKitSha}) != server (${remoteSha})`,
          );
        }
        // Check cli/makefun.mjs hash if listed in kit.json
        const kitMeta = JSON.parse(localKitBytes.toString('utf8')) as {
          files?: Array<{ path?: string; name?: string; sha256?: string }>;
        };
        const cliEntry = kitMeta.files?.find(
          (f) => f.path === 'cli/makefun.mjs' || f.name === 'cli/makefun.mjs',
        );
        if (cliEntry?.sha256) {
          const actualCliSha = createHash('sha256').update(readFileSync(cliPath)).digest('hex');
          if (actualCliSha !== cliEntry.sha256) {
            throw new Error(
              `CLI integrity mismatch for ${slug}: cli/makefun.mjs sha256 (${actualCliSha}) != kit.json (${cliEntry.sha256})`,
            );
          }
        }
        verified = true;
      }
    }

    return { kitDir, cliPath, verified };
  }
}
