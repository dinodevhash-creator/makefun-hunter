import type { HunterConfig, OpportunityScore } from './types.js';
import type { MakefunApiClient } from './api.js';
import type { HunterStateStore } from './config.js';
import { claimAllRewards } from './claimer.js';
import { checkAndSubmitDeskWaves } from './desk-watcher.js';
import { executeBountyPipeline } from './pipeline.js';
import { scanOpportunities } from './scanner.js';
import { getWalletStatus } from './wallet.js';

export interface DaemonOptions {
  dryRun?: boolean;
  maxCycles?: number;
  signal?: AbortSignal;
}

export class AutonomousHunterDaemon {
  private readonly api: MakefunApiClient;
  private readonly config: HunterConfig;
  private readonly store: HunterStateStore;
  private running = false;
  private activeBuilds = 0;
  private abortController: AbortController | null = null;
  private latestOpportunities: OpportunityScore[] = [];

  constructor(api: MakefunApiClient, config: HunterConfig, store: HunterStateStore) {
    this.api = api;
    this.config = config;
    this.store = store;
  }

  public isRunning(): boolean {
    return this.running;
  }

  public getLatestOpportunities(): OpportunityScore[] {
    return this.latestOpportunities;
  }

  public stop(): void {
    if (!this.running) return;
    this.running = false;
    this.abortController?.abort();
    this.store.update({ daemonRunning: false });
    this.store.log('info', 'daemon', 'Autonomous hunter daemon dihentikan.');
  }

  public async runSingleCycle(options: { dryRun?: boolean } = {}): Promise<{
    opportunities: OpportunityScore[];
    huntedSlug: string | null;
    claimsProcessed: number;
    deskSubmitted: string[];
  }> {
    this.store.log('info', 'daemon', 'Memulai siklus otonom: heartbeat -> desk-watch -> scan -> claim -> hunt...');

    // 1. Check heartbeat.md version/hash drift
    try {
      const hb = await this.api.fetchHeartbeatMeta();
      const prev = this.store.getState();
      if (prev.skillVersion && hb.version && prev.skillVersion !== hb.version) {
        this.store.log(
          'warn',
          'daemon',
          `Perubahan versi make.fun/skill.md terdeteksi: ${prev.skillVersion} -> ${hb.version}. Periksa aturan baru bila perlu.`,
        );
      }
      this.store.update({
        lastHeartbeatAt: new Date().toISOString(),
        skillVersion: hb.version,
        skillSha256: hb.skillSha256,
      });
    } catch (err) {
      this.store.log('warn', 'daemon', `Gagal mengecek heartbeat.md: ${err instanceof Error ? err.message : String(err)}`);
    }

    // 1.5 Check desk campaigns (e.g. spec-rego Wave 2 auto-submitter)
    let deskSubmitted: string[] = [];
    try {
      const deskRes = await checkAndSubmitDeskWaves(this.config, this.store, {
        dryRun: options.dryRun,
      });
      deskSubmitted = deskRes.submittedLeaves;
    } catch (err) {
      this.store.log('warn', 'daemon', `Desk watcher error: ${err instanceof Error ? err.message : String(err)}`);
    }

    // 2. Scan live open free bounties
    const opportunities = await scanOpportunities(this.api, this.config, {
      enrichTopN: 10,
      includeIneligible: false,
    });
    this.latestOpportunities = opportunities;
    this.store.update({ lastScanAt: new Date().toISOString() });

    const huntable = opportunities.filter((o) => o.recommendedAction === 'hunt');
    this.store.log(
      'info',
      'daemon',
      `Scan selesai: ${opportunities.length} bounty gratis eligible (${huntable.length} siap dikerjakan sekarang).`,
    );

    // 3. Auto-claim any settled USDC rewards first!
    let claimsProcessed = 0;
    const walletStatus = await getWalletStatus(this.config);
    if (walletStatus.authenticated && this.config.autoClaim) {
      try {
        const claims = await claimAllRewards(this.api, this.config, this.store, {
          dryRun: options.dryRun,
        });
        claimsProcessed = claims.length;
      } catch (err) {
        this.store.log('warn', 'daemon', `Gagal memeriksa klaim: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 4. Pick top-ROI bounty we haven't exhausted attempts on
    let huntedSlug: string | null = null;
    if (this.activeBuilds < this.config.maxConcurrentBuilds && huntable.length > 0) {
      const attempted = this.store.getState().attemptedSlugs;
      const candidate = huntable.find((opp) => {
        const prev = attempted[opp.competition.slug];
        if (!prev) return true;
        return prev.attempts < this.config.maxSubmissionsPerCompetition;
      });

      if (candidate) {
        huntedSlug = candidate.competition.slug;
        this.store.log(
          'info',
          'daemon',
          `Memilih target terbaik: "${candidate.competition.title}" (Skor ROI ${candidate.score}/100, Pool $${candidate.competition.rewardAmount} USDC, ${candidate.competition.paidPlaces} pemenang).`,
        );

        this.activeBuilds++;
        try {
          await executeBountyPipeline(this.api, this.config, this.store, {
            slug: huntedSlug,
            dryRun: options.dryRun,
          });
        } finally {
          this.activeBuilds--;
        }
      } else {
        this.store.log('info', 'daemon', 'Semua bounty terbuka terbaik sudah pernah dicoba sesuai batas percobaan.');
      }
    }

    return { opportunities, huntedSlug, claimsProcessed, deskSubmitted };
  }

  public async start(options: DaemonOptions = {}): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.abortController = new AbortController();
    this.store.update({ daemonRunning: true });
    this.store.log(
      'success',
      'daemon',
      `Autonomous Hunter Daemon AKTIF (interval ${this.config.pollIntervalSeconds}s, freeOnly=${this.config.freeOnly}, autoClaim=${this.config.autoClaim}).`,
    );

    const combinedSignal = options.signal;
    let cycle = 0;

    try {
      while (this.running && !this.abortController.signal.aborted && !combinedSignal?.aborted) {
        cycle++;
        try {
          await this.runSingleCycle({ dryRun: options.dryRun });
        } catch (err) {
          this.store.log(
            'error',
            'daemon',
            `Error pada siklus #${cycle}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }

        if (options.maxCycles && cycle >= options.maxCycles) {
          break;
        }

        // Wait cleanly between cycles (use event long-poll if authenticated, else sleep)
        await this.waitUntilNextCycle(combinedSignal);
      }
    } finally {
      this.running = false;
      this.store.update({ daemonRunning: false });
    }
  }

  private async waitUntilNextCycle(externalSignal?: AbortSignal): Promise<void> {
    const totalWaitMs = Math.max(15, this.config.pollIntervalSeconds) * 1000;
    const deadline = Date.now() + totalWaitMs;
    const wallet = await getWalletStatus(this.config);

    while (
      Date.now() < deadline &&
      this.running &&
      !this.abortController?.signal.aborted &&
      !externalSignal?.aborted
    ) {
      if (wallet.authenticated) {
        try {
          const remainingSec = Math.max(5, Math.min(45, Math.floor((deadline - Date.now()) / 1000)));
          const ev = await this.api.getEvents({
            cursor: this.store.getState().eventsCursor,
            wait: remainingSec,
          });
          if (ev.cursor) {
            this.store.update({ eventsCursor: ev.cursor });
          }
          if (ev.events && ev.events.length > 0) {
            this.store.log('info', 'daemon', `Menerima ${ev.events.length} event baru dari make.fun — memicu siklus segera.`);
            return;
          }
          continue;
        } catch {
          // Fallback to regular timer sleep
        }
      }

      const slice = Math.min(5000, Math.max(200, deadline - Date.now()));
      await new Promise((r) => setTimeout(r, slice));
    }
  }
}
