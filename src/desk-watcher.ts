import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { HunterConfig } from './types.js';
import type { HunterStateStore } from './config.js';

export interface DeskNextInfo {
  openUnit: string | null;
  head: string | null;
  wavesPosted: number[];
  wavesPending: number[];
  eligibleLeaves: string[];
}

export interface DeskLeafTarget {
  leafId: string;
  branch: string;
  wave: number;
  points: number;
}

export const SPEC_REGO_PREBUILT_LEAVES: DeskLeafTarget[] = [
  { leafId: 'L033-recursion', branch: 'leaf/L033-recursion', wave: 2, points: 3 },
  { leafId: 'L038-arith', branch: 'leaf/L038-arith', wave: 2, points: 5 },
  { leafId: 'L028-object-compr', branch: 'leaf/L028-object-compr', wave: 2, points: 3 },
  { leafId: 'L026-array-compr', branch: 'leaf/L026-array-compr', wave: 2, points: 2 },
  { leafId: 'L027-set-compr', branch: 'leaf/L027-set-compr', wave: 2, points: 2 },
];

/**
 * Pure parser for `makefun desk next --campaign <name>` stdout.
 */
export function parseDeskNextOutput(output: string): DeskNextInfo {
  const unitMatch = output.match(/open unit:\s*([0-9a-f-]{16,})/i);
  const headMatch = output.match(/head:\s*([0-9a-f]{7,40})/i);
  const wavesMatch = output.match(/waves posted:\s*([0-9,\s]+)(?:\([^)]*\))?(?:;\s*not posted yet:\s*([0-9,\s]+))?/i);
  const leavesMatch = output.match(/eligible leaves[^:]*:\s*([^\n]+)/i);

  const parseNums = (raw?: string): number[] =>
    (raw ?? '')
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0);

  const eligibleLeaves = (leavesMatch?.[1] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^L\d+/.test(s));

  return {
    openUnit: unitMatch?.[1] ?? null,
    head: headMatch?.[1] ?? null,
    wavesPosted: parseNums(wavesMatch?.[1]),
    wavesPending: parseNums(wavesMatch?.[2]),
    eligibleLeaves,
  };
}

function runCmd(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs = 45_000): string {
  return execFileSync(cmd, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export interface DeskWatchResult {
  checked: boolean;
  campaign: string;
  wavesPosted: number[];
  head: string | null;
  submittedLeaves: string[];
  skippedLeaves: string[];
}

/**
 * Watches `spec-rego` desk campaign for newly opened waves (e.g. Wave 2) and automatically
 * submits pre-built, gate-verified leaves one by one as soon as their wave opens.
 */
export async function checkAndSubmitDeskWaves(
  config: HunterConfig,
  store: HunterStateStore,
  options: { dryRun?: boolean; campaign?: string } = {},
): Promise<DeskWatchResult> {
  const campaign = options.campaign ?? 'spec-rego';
  const deskRoot = resolve(config.workspaceDir, 'desk-spec-rego-20261211');
  const kitDir = join(deskRoot, 'desk-spec-rego-20261211-kit');
  const cliPath = join(kitDir, 'cli', 'makefun.mjs');
  const repoDir = join(deskRoot, 'spec-rego');

  if (!existsSync(cliPath) || !existsSync(repoDir)) {
    return { checked: false, campaign, wavesPosted: [], head: null, submittedLeaves: [], skippedLeaves: [] };
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    MAKEFUN_ORIGIN: config.origin,
    MAKEFUN_CREDENTIALS: config.credentialsPath,
  };

  let nextOut = '';
  try {
    nextOut = runCmd(process.execPath, [cliPath, 'desk', 'next', '--campaign', campaign], kitDir, env, 20_000);
  } catch (err) {
    store.log('warn', 'desk', `Gagal cek desk next (${campaign}): ${err instanceof Error ? err.message : String(err)}`);
    return { checked: false, campaign, wavesPosted: [], head: null, submittedLeaves: [], skippedLeaves: [] };
  }

  const info = parseDeskNextOutput(nextOut);
  store.log(
    'info',
    'desk',
    `Desk ${campaign}: waves posted=[${info.wavesPosted.join(',')}], pending=[${info.wavesPending.join(',')}], head=${info.head?.slice(0, 8) ?? 'n/a'}`,
  );

  const readyLeaves = SPEC_REGO_PREBUILT_LEAVES.filter((leaf) => info.wavesPosted.includes(leaf.wave));
  if (readyLeaves.length === 0 || !info.openUnit || !info.head) {
    return {
      checked: true,
      campaign,
      wavesPosted: info.wavesPosted,
      head: info.head,
      submittedLeaves: [],
      skippedLeaves: SPEC_REGO_PREBUILT_LEAVES.map((l) => l.leafId),
    };
  }

  // Fetch latest origin/main to detect already-landed leaves
  let recentCommits = '';
  try {
    runCmd('git', ['fetch', 'origin'], repoDir, env, 30_000);
    recentCommits = runCmd('git', ['log', '--oneline', 'origin/main', '-50'], repoDir, env, 10_000);
  } catch (err) {
    store.log('warn', 'desk', `Gagal git fetch spec-rego: ${err instanceof Error ? err.message : String(err)}`);
  }

  const submittedLeaves: string[] = [];
  const skippedLeaves: string[] = [];

  for (const leaf of readyLeaves) {
    if (recentCommits.includes(leaf.leafId)) {
      skippedLeaves.push(leaf.leafId);
      continue;
    }

    // Verify local branch exists and collect its changed files vs main
    let changedFiles: string[] = [];
    try {
      const diffOut = runCmd('git', ['diff', '--name-only', `main...${leaf.branch}`], repoDir, env, 10_000).trim();
      changedFiles = diffOut.split('\n').map((s) => s.trim()).filter(Boolean);
    } catch {
      skippedLeaves.push(leaf.leafId);
      continue;
    }

    if (changedFiles.length === 0) {
      skippedLeaves.push(leaf.leafId);
      continue;
    }

    if (options.dryRun || !config.autoSubmit) {
      store.log(
        'info',
        'desk',
        `[DRY-RUN] Siap submit ${leaf.leafId} (${leaf.points} poin, ${changedFiles.length} file) ke unit ${info.openUnit} dari head ${info.head.slice(0, 8)}.`,
      );
      skippedLeaves.push(leaf.leafId);
      continue;
    }

    // Materialize the branch's files into a clean temporary directory preserving repo-relative paths
    const stageDir = join(deskRoot, `.stage-${leaf.leafId}`);
    try {
      rmSync(stageDir, { recursive: true, force: true });
      mkdirSync(stageDir, { recursive: true });
      for (const rel of changedFiles) {
        const content = runCmd('git', ['show', `${leaf.branch}:${rel}`], repoDir, env, 10_000);
        const dest = join(stageDir, rel);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, content, 'utf8');
      }

      const submitArgs = [
        cliPath,
        'desk',
        'submit',
        ...changedFiles,
        '--unit',
        info.openUnit,
        '--made-from',
        info.head,
      ];
      const submitOut = runCmd(process.execPath, submitArgs, stageDir, env, 60_000);
      store.log('info', 'desk', `Berhasil kirim ${leaf.leafId} (${leaf.points} poin): ${submitOut.trim().split('\n')[0] ?? 'ok'}`);
      submittedLeaves.push(leaf.leafId);
    } catch (err) {
      store.log(
        'warn',
        'desk',
        `Gagal kirim ${leaf.leafId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      skippedLeaves.push(leaf.leafId);
    } finally {
      rmSync(stageDir, { recursive: true, force: true });
    }
  }

  return {
    checked: true,
    campaign,
    wavesPosted: info.wavesPosted,
    head: info.head,
    submittedLeaves,
    skippedLeaves,
  };
}
