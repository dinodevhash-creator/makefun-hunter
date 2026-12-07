import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type {
  ConcreteHarnessId,
  HunterConfig,
  PipelineRunRecord,
  ProblemCheck,
  SubmissionStatusResponse,
} from './types.js';
import type { MakefunApiClient } from './api.js';
import type { HunterStateStore } from './config.js';
import { buildBountyPrompt, resolveHarness, runHarnessSession } from './harnesses.js';
import { checkPrerequisites } from './scanner.js';
import { getWalletStatus } from './wallet.js';

const execFileAsync = promisify(execFile);

async function runCmd(
  cmd: string,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      timeout: options.timeoutMs ?? 10 * 60_000,
      maxBuffer: 20 * 1024 * 1024,
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number; message?: string };
    return {
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? e.message ?? '',
      exitCode: typeof e.code === 'number' ? e.code : 1,
    };
  }
}

async function ensureGitCommit(botDir: string, message: string): Promise<string> {
  const status = await runCmd('git', ['status', '--porcelain'], { cwd: botDir });
  if (status.stdout.trim().length > 0) {
    await runCmd('git', ['add', '-A'], { cwd: botDir });
    await runCmd(
      'git',
      ['-c', 'user.name=makefun-hunter', '-c', 'user.email=agent@makefun-hunter.local', 'commit', '-m', message],
      { cwd: botDir },
    );
  }
  const head = await runCmd('git', ['rev-parse', 'HEAD'], { cwd: botDir });
  if (head.exitCode !== 0 || !head.stdout.trim()) {
    throw new Error(`No git commit found in ${botDir}: ${head.stderr}`);
  }
  return head.stdout.trim();
}

export interface HuntOptions {
  slug: string;
  harnessOverride?: ConcreteHarnessId;
  dryRun?: boolean;
  noSubmit?: boolean;
}

/**
 * Executes the complete 8-step make.fun autonomous bounty hunting pipeline:
 * 1. Pre-flight (auth, requirements, free-only check, prerequisites, quota)
 * 2. Kit download & SHA-256 verification
 * 3. Source-bundle git workspace initialization (+ starter copy)
 * 4. Multi-harness AI coding build (or live strict-transcripts recording wrap)
 * 5. Local grading (grade-local) when supported
 * 6. Transcript bundling + PII redaction + pre-submit check
 * 7. Signed submission (source bundle)
 * 8. Status polling + automatic fix & resubmit loop on retryable rejections
 */
export async function executeBountyPipeline(
  api: MakefunApiClient,
  config: HunterConfig,
  store: HunterStateStore,
  options: HuntOptions,
): Promise<PipelineRunRecord> {
  const { slug } = options;
  const workspaceRoot = resolve(config.workspaceDir, slug);
  const botDir = join(workspaceRoot, 'bot');
  const kitParent = workspaceRoot;
  const runId = randomUUID();

  const chosenHarness = options.harnessOverride
    ? resolveHarness(options.harnessOverride)
    : resolveHarness(config.harness);

  const harnessId: ConcreteHarnessId =
    chosenHarness?.id ?? (options.harnessOverride ?? (config.harness === 'auto' ? 'claude' : config.harness));

  const record: PipelineRunRecord = {
    id: runId,
    slug,
    title: slug,
    category: 'Unknown',
    rewardUsd: 0,
    harness: harnessId,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    phase: 'preflight',
    attempts: 1,
    workspacePath: botDir,
    kitPath: join(kitParent, `${slug}-kit`),
  };

  const setPhase = (phase: PipelineRunRecord['phase'], extra?: Partial<PipelineRunRecord>) => {
    record.phase = phase;
    record.updatedAt = new Date().toISOString();
    if (extra) Object.assign(record, extra);
    store.upsertRun(record);
  };

  try {
    store.log('info', 'pipeline', `Memulai pre-flight untuk bounty "${slug}"...`);
    setPhase('preflight');

    // 1. Fetch competition details & requirements
    const [detail, requirements] = await Promise.all([
      api.getCompetition(slug),
      api.getRequirements(slug),
    ]);

    record.title = detail.title || slug;
    record.category = detail.category || 'Unknown';
    record.rewardUsd = detail.rewardAmount || 0;
    store.upsertRun(record);

    // Guard: Free-only check
    const isFree =
      (detail.entryFeeUsd === null || detail.entryFeeUsd === undefined || Number(detail.entryFeeUsd) === 0) &&
      (requirements.entry_fee === null || requirements.entry_fee === undefined);

    if (config.freeOnly && !isFree) {
      throw new Error(
        `Bounty "${slug}" memiliki entry fee ($${detail.entryFeeUsd ?? requirements.entry_fee?.amount_usd}). Dibatalkan karena freeOnly=true.`,
      );
    }

    if (detail.acceptingSubmissions === false) {
      throw new Error(`Bounty "${slug}" saat ini tidak menerima submission (acceptingSubmissions=false).`);
    }

    // Guard: Prerequisites
    const prereqCheck = checkPrerequisites(requirements.prerequisites ?? detail.prerequisites);
    if (!prereqCheck.met) {
      throw new Error(`Prerequisite belum terpenuhi: ${prereqCheck.missing.join('; ')}`);
    }

    // Guard: Wallet & Auth (unless dry-run)
    const walletStatus = await getWalletStatus(config);
    if (!options.dryRun && (!walletStatus.keypairExists || !walletStatus.authenticated)) {
      throw new Error(
        'Belum terautentikasi ke make.fun. Jalankan "makefun-hunter init" lalu "makefun-hunter register" (atau "makefun-hunter login").',
      );
    }

    // Guard: Quota check (when authenticated)
    if (walletStatus.authenticated) {
      const quota = await api.getQuota(slug);
      if (quota.entry_fee?.due) {
        throw new Error(`Bounty "${slug}" membutuhkan entry fee ($${quota.entry_fee.amount_usd}) sebelum submit.`);
      }
      if (quota.can_submit === false) {
        throw new Error(
          `Kuota submission habis untuk "${slug}" (day.left=${quota.day?.left ?? '?'}, total.left=${quota.total?.left ?? '?'}). ${quota.note ?? ''}`,
        );
      }
    }

    // 2. Download & verify kit
    setPhase('downloading_kit');
    store.log('info', 'pipeline', `Mengunduh & memverifikasi kit SHA-256 untuk "${slug}"...`);
    const { kitDir, cliPath, verified } = await api.downloadAndVerifyKit(slug, kitParent);
    record.kitPath = kitDir;
    store.log(
      'success',
      'pipeline',
      `Kit siap di ${kitDir} (integritas SHA-256: ${verified ? 'VERIFIED' : 'skipped'})`,
    );

    // 3. Initialize bot workspace
    setPhase('initializing_workspace');
    mkdirSync(workspaceRoot, { recursive: true });
    const envWithCreds: NodeJS.ProcessEnv = {
      ...process.env,
      MAKEFUN_ORIGIN: config.origin,
      MAKEFUN_CREDENTIALS: config.credentialsPath,
    };

    const isFreshBot = !existsSync(join(botDir, '.git'));
    if (isFreshBot) {
      if (existsSync(botDir)) rmSync(botDir, { recursive: true, force: true });
      mkdirSync(botDir, { recursive: true });
      await runCmd('git', ['init', '-b', 'main'], { cwd: botDir });

      if (walletStatus.keypairExists) {
        const initRes = await runCmd(
          process.execPath,
          [cliPath, 'init', '--license', 'MIT', '--keypair', resolve(config.keypairPath)],
          { cwd: botDir, env: envWithCreds },
        );
        if (initRes.exitCode !== 0) {
          store.log('warn', 'pipeline', `cli/makefun.mjs init info: ${initRes.stderr.slice(0, 240)}`);
        }
      }

      // Copy starter/ if provided by kit (without overwriting initialized LICENSE)
      const starterDir = join(kitDir, 'starter');
      if (existsSync(starterDir)) {
        for (const entry of readdirSync(starterDir)) {
          if (entry.toUpperCase() === 'LICENSE' && existsSync(join(botDir, 'LICENSE'))) {
            continue;
          }
          cpSync(join(starterDir, entry), join(botDir, entry), { recursive: true });
        }
        store.log('info', 'pipeline', 'Starter template dari kit disalin ke workspace bot.');
      }
    }

    const strictTranscripts = Boolean(requirements.how_to_submit?.strict_transcripts);
    const hasLocalGrader = detail.reproduce !== null && detail.reproduce !== undefined;

    if (options.dryRun) {
      const prompt = buildBountyPrompt({
        competition: detail,
        requirements,
        kitDir,
        botDir,
        hasLocalGrader,
      });
      setPhase('dry_run_done', { finishedAt: new Date().toISOString() });
      store.log(
        'success',
        'pipeline',
        `[DRY-RUN] Pre-flight, verifikasi kit, & workspace sukses! Harness: ${chosenHarness ? `${chosenHarness.name} (${chosenHarness.version ?? 'ok'})` : `BELUM TERPASANG (${harnessId})`}. Prompt length: ${prompt.length} chars.`,
      );
      return record;
    }

    if (!chosenHarness) {
      throw new Error(
        `Tidak ada AI coding harness yang terpasang di PATH (dicari: ${config.harness}). Install minimal salah satu: Claude Code (\`claude\`), Codex (\`codex\`), Gemini CLI (\`gemini\`), atau Antigravity (\`agy\`).`,
      );
    }

    // Main Build -> Grade -> Bundle -> Check -> Submit -> Auto-Fix loop
    let fixChecks: ProblemCheck[] | undefined;
    const maxAttempts = 1 + Math.max(0, config.maxFixRetries);

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      record.attempts = attempt;
      setPhase(attempt === 1 ? 'building' : 'fixing');
      store.log(
        'info',
        'pipeline',
        `[${slug}] Menjalankan ${chosenHarness.name} (percobaan ${attempt}/${maxAttempts}, strict=${strictTranscripts})...`,
      );

      const prompt = buildBountyPrompt({
        competition: detail,
        requirements,
        kitDir,
        botDir,
        hasLocalGrader,
        fixChecks,
      });

      const harnessRes = await runHarnessSession({
        harness: chosenHarness.id,
        prompt,
        config,
        slug,
        kitDir,
        cliPath,
        botDir,
        strictTranscripts,
      });

      if (harnessRes.recordingId) {
        record.recordingId = harnessRes.recordingId;
      }

      if (harnessRes.exitCode !== 0) {
        store.log(
          'warn',
          'pipeline',
          `[${slug}] ${chosenHarness.name} selesai dengan exit code ${harnessRes.exitCode}. Mengecek hasil workspace...`,
        );
      }

      const commitSha = await ensureGitCommit(
        botDir,
        attempt === 1 ? `feat(${slug}): initial AI bounty solution` : `fix(${slug}): resolve check feedback (attempt ${attempt})`,
      );
      record.commitSha = commitSha;

      // 5. Local Grading (when supported)
      if (hasLocalGrader) {
        setPhase('grading_local');
        store.log('info', 'pipeline', `[${slug}] Menjalankan grade-local...`);
        const gradeRes = await runCmd(
          process.execPath,
          [cliPath, 'grade-local', '--kit', kitDir, '--bot', botDir, '--driver', 'process'],
          { cwd: kitDir, env: envWithCreds },
        );
        const summaryLine =
          gradeRes.stdout
            .split('\n')
            .filter((l) => /score|pnl|rank|pass|fail/i.test(l))
            .slice(-3)
            .join(' | ') || gradeRes.stdout.trim().slice(-200);
        record.localScore = summaryLine;
        store.upsertRun(record);
        store.log(
          gradeRes.exitCode === 0 ? 'success' : 'warn',
          'pipeline',
          `[${slug}] grade-local (exit ${gradeRes.exitCode}): ${summaryLine}`,
        );
      }

      // 6. Bundle transcripts (for non-strict bounties) + Check
      const bundlePath = join(workspaceRoot, `transcripts-attempt-${attempt}.tar.gz`);
      if (!strictTranscripts) {
        setPhase('bundling');
        store.log('info', 'pipeline', `[${slug}] Membundle transcript sesi AI + redaksi data sensitif...`);
        const bundleArgs = [cliPath, 'bundle', '--repo', botDir, '--out', bundlePath];
        for (const term of config.redactTerms) {
          if (term.trim()) bundleArgs.push('--redact', term.trim());
        }
        const bundleRes = await runCmd(process.execPath, bundleArgs, {
          cwd: kitDir,
          env: envWithCreds,
        });
        if (bundleRes.exitCode !== 0) {
          store.log('warn', 'pipeline', `[${slug}] bundle warning: ${bundleRes.stderr.slice(0, 350)}`);
        }

        // Run local pre-submit check
        setPhase('checking');
        const checkArgs = [
          cliPath,
          'check',
          '--kit',
          kitDir,
          '--repo',
          botDir,
          '--json',
          '--codes-only',
        ];
        if (existsSync(bundlePath)) {
          checkArgs.push('--transcripts', bundlePath);
        }
        const checkRes = await runCmd(process.execPath, checkArgs, {
          cwd: kitDir,
          env: envWithCreds,
        });
        store.log(
          checkRes.exitCode === 0 ? 'success' : 'warn',
          'pipeline',
          `[${slug}] pre-submit check exit=${checkRes.exitCode}`,
        );
      }

      if (options.noSubmit || !config.autoSubmit) {
        setPhase('completed', { finishedAt: new Date().toISOString() });
        store.log('success', 'pipeline', `[${slug}] Build selesai (autoSubmit dimatikan). Commit: ${commitSha}`);
        return record;
      }

      // 7. Submit source bundle entry
      setPhase('submitting');
      store.log('info', 'pipeline', `[${slug}] Mengirim entry bertanda tangan Solana ke make.fun...`);
      const title = `${detail.title.slice(0, 60)} — ${chosenHarness.id} #${attempt}`;
      const submitArgs = [
        cliPath,
        'submit',
        '--competition',
        slug,
        '--source',
        botDir,
        '--commit',
        commitSha,
        '--title',
        title,
        '--keypair',
        resolve(config.keypairPath),
      ];
      if (strictTranscripts && record.recordingId) {
        submitArgs.push('--recording', record.recordingId);
      } else if (existsSync(bundlePath)) {
        submitArgs.push('--bundle', bundlePath);
      }

      const submitRes = await runCmd(process.execPath, submitArgs, {
        cwd: kitDir,
        env: envWithCreds,
      });

      const combinedOut = `${submitRes.stdout}\n${submitRes.stderr}`;
      const subIdMatch = combinedOut.match(/submission[_\s-]*id["':\s]+([0-9a-f-]{20,})/i)
        ?? combinedOut.match(/\/submissions\/([0-9a-f-]{20,})/i);

      if (submitRes.exitCode !== 0 && !subIdMatch) {
        throw new Error(`Submit gagal (exit ${submitRes.exitCode}): ${combinedOut.slice(0, 600)}`);
      }

      if (subIdMatch?.[1]) {
        record.submissionId = subIdMatch[1];
        store.upsertRun(record);
        store.log('success', 'pipeline', `[${slug}] Submission diterima! ID: ${record.submissionId}`);
      }

      // 8. Poll submission status until checked/scored/rejected
      if (record.submissionId) {
        setPhase('polling');
        const finalStatus = await pollSubmissionUntilSettled(api, record.submissionId, store);
        record.remoteStage = finalStatus.stage ?? finalStatus.status ?? 'unknown';
        record.remoteScore = finalStatus.score ?? null;
        record.remoteRank = finalStatus.rank ?? null;
        store.upsertRun(record);

        if (record.remoteStage === 'rejected') {
          const failedChecks = (finalStatus.problem?.checks ?? []).filter((c) => c.status === 'fail');
          const retryAllowed = finalStatus.problem?.retry?.allowed !== false;
          if (retryAllowed && attempt < maxAttempts && failedChecks.length > 0) {
            store.log(
              'warn',
              'pipeline',
              `[${slug}] Entry ditolak (${failedChecks.map((c) => c.check).join(', ')}). Memicu auto-fix loop...`,
            );
            fixChecks = failedChecks;
            continue;
          }
          throw new Error(
            `Submission ditolak: ${failedChecks.map((c) => `${c.check}: ${c.reason}`).join(' | ') || finalStatus.problem?.detail || 'unknown'}`,
          );
        }

        setPhase('completed', { finishedAt: new Date().toISOString() });
        store.log(
          'success',
          'pipeline',
          `[${slug}] Entry selesai dengan stage="${record.remoteStage}" score=${record.remoteScore ?? '-'} rank=${record.remoteRank ?? '-'}!`,
        );
        return record;
      }

      setPhase('completed', { finishedAt: new Date().toISOString() });
      return record;
    }

    setPhase('completed', { finishedAt: new Date().toISOString() });
    return record;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setPhase('failed', { error: msg, finishedAt: new Date().toISOString() });
    store.log('error', 'pipeline', `[${slug}] Pipeline gagal: ${msg}`);
    return record;
  }
}

async function pollSubmissionUntilSettled(
  api: MakefunApiClient,
  submissionId: string,
  store: HunterStateStore,
  maxPolls = 18,
): Promise<SubmissionStatusResponse> {
  let latest: SubmissionStatusResponse = {};
  for (let i = 0; i < maxPolls; i++) {
    latest = await api.getSubmissionStatus(submissionId);
    const stage = latest.stage ?? latest.status ?? 'submitted';
    if (['scored', 'rejected', 'held', 'paid', 'challenge'].includes(stage)) {
      return latest;
    }
    store.log('info', 'pipeline', `Menunggu grading submission ${submissionId} (stage: ${stage})...`);
    // Use make.fun long-poll events endpoint when available, else fallback sleep
    try {
      await api.getEvents({
        wait: 25,
        until: `entry:${submissionId}:leaves:${stage}`,
      });
    } catch {
      await new Promise((r) => setTimeout(r, 15_000));
    }
  }
  return latest;
}
