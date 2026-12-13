import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import type {
  HunterConfig,
  HunterLogEntry,
  HunterPersistentState,
  PipelineRunRecord,
  ClaimAttemptRecord,
} from './types.js';

export const DEFAULT_CONFIG_FILENAME = 'makefun-hunter.config.json';

export function getDefaultConfig(baseDir = process.cwd()): HunterConfig {
  return {
    origin: process.env.MAKEFUN_ORIGIN?.trim() || 'https://make.fun',
    keypairPath: process.env.MAKEFUN_KEYPAIR?.trim() || resolve(baseDir, 'makefun-keypair.json'),
    credentialsPath:
      process.env.MAKEFUN_CREDENTIALS?.trim() || resolve(homedir(), '.makefun', 'credentials'),
    workspaceDir: resolve(baseDir, 'workspaces'),
    harness: 'auto',
    harnessArgs: {},
    harnessModels: {},
    freeOnly: true,
    categories: ['Code', 'Games', 'Trading', 'Forecasting', 'Security', 'Automation'],
    minRewardUsd: 2,
    minHoursLeft: 0.75,
    maxSubmissionCount: 5000,
    geminiFallbackModels: ['gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'],
    maxSubmissionsPerCompetition: 3,
    maxFixRetries: 2,
    maxConcurrentBuilds: 1,
    harnessTimeoutMinutes: 25,
    pollIntervalSeconds: 180,
    autoSubmit: true,
    autoClaim: true,
    usPerson: false,
    solFromPrize: true,
    maxSolCostUsd: 5,
    dashboardPort: Number(process.env.MAKEFUN_DASHBOARD_PORT || 4310),
    redactTerms: [],
    agentName: 'makefun-hunter',
  };
}

export function loadConfig(configPath?: string, baseDir = process.cwd()): HunterConfig {
  const defaults = getDefaultConfig(baseDir);
  const target = configPath ? resolve(configPath) : resolve(baseDir, DEFAULT_CONFIG_FILENAME);
  if (!existsSync(target)) {
    return defaults;
  }
  const raw = JSON.parse(readFileSync(target, 'utf8')) as Partial<HunterConfig>;
  return {
    ...defaults,
    ...raw,
    harnessArgs: { ...defaults.harnessArgs, ...(raw.harnessArgs ?? {}) },
    harnessModels: { ...defaults.harnessModels, ...(raw.harnessModels ?? {}) },
    categories: Array.isArray(raw.categories) && raw.categories.length > 0 ? raw.categories : defaults.categories,
    redactTerms: Array.isArray(raw.redactTerms) ? raw.redactTerms : defaults.redactTerms,
    keypairPath: raw.keypairPath ? resolve(dirname(target), raw.keypairPath) : defaults.keypairPath,
    workspaceDir: raw.workspaceDir ? resolve(dirname(target), raw.workspaceDir) : defaults.workspaceDir,
  };
}

export function saveConfig(config: HunterConfig, configPath?: string, baseDir = process.cwd()): string {
  const target = configPath ? resolve(configPath) : resolve(baseDir, DEFAULT_CONFIG_FILENAME);
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  renameSync(tmp, target);
  return target;
}

const MAX_RECENT_LOGS = 200;

export class HunterStateStore extends EventEmitter {
  private readonly statePath: string;
  private state: HunterPersistentState;

  constructor(baseDir = process.cwd()) {
    super();
    this.statePath = resolve(baseDir, '.makefun-hunter', 'state.json');
    this.state = this.load();
  }

  private emptyState(): HunterPersistentState {
    return {
      version: 1,
      lastScanAt: null,
      lastHeartbeatAt: null,
      eventsCursor: null,
      skillVersion: null,
      skillSha256: null,
      daemonRunning: false,
      runs: [],
      claims: [],
      attemptedSlugs: {},
      recentLogs: [],
    };
  }

  private load(): HunterPersistentState {
    if (!existsSync(this.statePath)) {
      return this.emptyState();
    }
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, 'utf8')) as Partial<HunterPersistentState>;
      return {
        ...this.emptyState(),
        ...parsed,
        runs: Array.isArray(parsed.runs) ? parsed.runs : [],
        claims: Array.isArray(parsed.claims) ? parsed.claims : [],
        attemptedSlugs: parsed.attemptedSlugs ?? {},
        recentLogs: Array.isArray(parsed.recentLogs) ? parsed.recentLogs.slice(-MAX_RECENT_LOGS) : [],
      };
    } catch {
      return this.emptyState();
    }
  }

  public save(): void {
    mkdirSync(dirname(this.statePath), { recursive: true });
    const tmp = `${this.statePath}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, 'utf8');
    renameSync(tmp, this.statePath);
  }

  public getState(): HunterPersistentState {
    return this.state;
  }

  public update(patch: Partial<HunterPersistentState>): void {
    this.state = { ...this.state, ...patch };
    this.save();
    this.emit('state', this.state);
  }

  public upsertRun(run: PipelineRunRecord): void {
    const idx = this.state.runs.findIndex((r) => r.id === run.id);
    if (idx === -1) {
      this.state.runs.unshift(run);
      this.state.runs = this.state.runs.slice(0, 100);
    } else {
      this.state.runs[idx] = run;
    }
    const prev = this.state.attemptedSlugs[run.slug] ?? {
      attempts: 0,
      lastAttemptAt: run.updatedAt,
    };
    this.state.attemptedSlugs[run.slug] = {
      attempts: Math.max(prev.attempts, run.attempts),
      lastAttemptAt: run.updatedAt,
      lastSubmissionId: run.submissionId ?? prev.lastSubmissionId,
      lastStatus: run.remoteStage ?? run.phase,
    };
    this.save();
    this.emit('run', run);
    this.emit('state', this.state);
  }

  public addClaim(record: ClaimAttemptRecord): void {
    this.state.claims.unshift(record);
    this.state.claims = this.state.claims.slice(0, 100);
    this.save();
    this.emit('claim', record);
    this.emit('state', this.state);
  }

  public log(
    level: HunterLogEntry['level'],
    module: string,
    message: string,
    meta?: Record<string, unknown>,
  ): HunterLogEntry {
    // Defense-in-depth: never let an API key slip into logs
    const sanitized = message.replace(/af_[A-Za-z0-9]{20,}/g, 'af_[REDACTED]');
    const entry: HunterLogEntry = {
      timestamp: new Date().toISOString(),
      level,
      module,
      message: sanitized,
      ...(meta ? { meta } : {}),
    };
    this.state.recentLogs.push(entry);
    if (this.state.recentLogs.length > MAX_RECENT_LOGS) {
      this.state.recentLogs = this.state.recentLogs.slice(-MAX_RECENT_LOGS);
    }
    this.save();
    this.emit('log', entry);
    return entry;
  }
}
