import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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

async function initBotWorkspace(params: {
  botDir: string;
  kitDir: string;
  cliPath: string;
  config: HunterConfig;
  keypairExists: boolean;
  store: HunterStateStore;
}): Promise<void> {
  const { botDir, kitDir, cliPath, config, keypairExists, store } = params;
  const envWithCreds: NodeJS.ProcessEnv = {
    ...process.env,
    MAKEFUN_ORIGIN: config.origin,
    MAKEFUN_CREDENTIALS: config.credentialsPath,
  };

  if (existsSync(join(botDir, '.git'))) {
    return;
  }

  if (existsSync(botDir)) rmSync(botDir, { recursive: true, force: true });
  mkdirSync(botDir, { recursive: true });
  await runCmd('git', ['init', '-b', 'main'], { cwd: botDir });

  if (keypairExists) {
    const initRes = await runCmd(
      process.execPath,
      [cliPath, 'init', '--license', 'MIT', '--keypair', resolve(config.keypairPath)],
      { cwd: botDir, env: envWithCreds },
    );
    if (initRes.exitCode !== 0) {
      store.log('warn', 'pipeline', `cli/makefun.mjs init info: ${initRes.stderr.slice(0, 240)}`);
    }
  }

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

export interface HuntOptions {
  slug: string;
  harnessOverride?: ConcreteHarnessId;
  dryRun?: boolean;
  noSubmit?: boolean;
}

export interface PrepareResult {
  record: PipelineRunRecord;
  promptPath: string;
  botDir: string;
  kitDir: string;
  strictTranscripts: boolean;
  hasLocalGrader: boolean;
}

export interface FinishOptions {
  slug: string;
  noSubmit?: boolean;
  sessionFile?: string;
  recordingId?: string;
  title?: string;
}

/**
 * Prepares a make.fun bounty workspace for interactive coding in Antigravity App (IDE/Desktop)
 * or any recorded coding app: runs pre-flight, downloads & SHA-256 verifies kit, initializes
 * the git repo with MIT LICENSE + starter, and writes BOUNTY_PROMPT.md ready to paste.
 */
export async function prepareBountyWorkspace(
  api: MakefunApiClient,
  config: HunterConfig,
  store: HunterStateStore,
  slug: string,
): Promise<PrepareResult> {
  const workspaceRoot = resolve(config.workspaceDir, slug);
  const botDir = join(workspaceRoot, 'bot');
  const promptPath = join(workspaceRoot, 'BOUNTY_PROMPT.md');
  const runId = randomUUID();

  const record: PipelineRunRecord = {
    id: runId,
    slug,
    title: slug,
    category: 'Unknown',
    rewardUsd: 0,
    harness: 'agy',
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    phase: 'preflight',
    attempts: 1,
    workspacePath: botDir,
    kitPath: join(workspaceRoot, `${slug}-kit`),
  };

  const setPhase = (phase: PipelineRunRecord['phase'], extra?: Partial<PipelineRunRecord>) => {
    record.phase = phase;
    record.updatedAt = new Date().toISOString();
    if (extra) Object.assign(record, extra);
    store.upsertRun(record);
  };

  try {
    setPhase('preflight');
    store.log('info', 'prepare', `Menyiapkan workspace Antigravity untuk bounty "${slug}"...`);

    const [detail, requirements] = await Promise.all([
      api.getCompetition(slug),
      api.getRequirements(slug),
    ]);
    record.title = detail.title || slug;
    record.category = detail.category || 'Unknown';
    record.rewardUsd = detail.rewardAmount || 0;
    store.upsertRun(record);

    const isFree =
      (detail.entryFeeUsd === null || detail.entryFeeUsd === undefined || Number(detail.entryFeeUsd) === 0) &&
      (requirements.entry_fee === null || requirements.entry_fee === undefined);
    if (config.freeOnly && !isFree) {
      throw new Error(
        `Bounty "${slug}" berbayar ($${detail.entryFeeUsd ?? requirements.entry_fee?.amount_usd}). Dibatalkan karena freeOnly=true.`,
      );
    }

    const prereqCheck = checkPrerequisites(requirements.prerequisites ?? detail.prerequisites);
    if (!prereqCheck.met) {
      throw new Error(`Prerequisite belum terpenuhi: ${prereqCheck.missing.join('; ')}`);
    }

    const walletStatus = await getWalletStatus(config);
    setPhase('downloading_kit');
    const { kitDir, cliPath, verified } = await api.downloadAndVerifyKit(slug, workspaceRoot);
    record.kitPath = kitDir;
    store.log('success', 'prepare', `Kit terunduh & terverifikasi (${verified ? 'SHA-256 OK' : 'unverified'}) di ${kitDir}`);

    setPhase('initializing_workspace');
    mkdirSync(workspaceRoot, { recursive: true });
    await initBotWorkspace({
      botDir,
      kitDir,
      cliPath,
      config,
      keypairExists: walletStatus.keypairExists,
      store,
    });

    const strictTranscripts = Boolean(requirements.how_to_submit?.strict_transcripts);
    const hasLocalGrader = detail.reproduce !== null && detail.reproduce !== undefined;
    const promptBody = buildBountyPrompt({
      competition: detail,
      requirements,
      kitDir,
      botDir,
      hasLocalGrader,
    });

    const guideHeader = [
      `# Antigravity App Workflow — ${detail.title} (${slug})`,
      '',
      '## Langkah Wajib Agar Transcript Antigravity Lolos Verifikasi make.fun',
      `1. Buka folder repository entry berikut langsung sebagai Workspace di **Antigravity App**:`,
      `   \`${botDir}\``,
      '   *(Penting: start directory sesi Antigravity harus tepat di folder `bot/` ini, bukan folder induk!)*',
      strictTranscripts
        ? `2. **Bounty ini menggunakan strict_transcripts!** Sebelum memulai chat baru di Antigravity App, jalankan live recorder di terminal:\n   \`cd "${kitDir}" && node cli/makefun.mjs record --competition "${slug}" --source "${botDir}"\``
        : '2. Mulai **chat/sesi baru** di Antigravity App pada workspace tersebut (setelah bounty dibuka).',
      '3. Paste prompt di bawah ini ke sesi Antigravity App dan kerjakan sampai lolos `grade-local` + git commit.',
      strictTranscripts
        ? `4. Setelah selesai, hentikan recorder (Ctrl+C / \`record --stop --competition "${slug}"\`), catat \`<recording_id>\`, lalu jalankan:\n   \`npm start -- finish ${slug} --recording <recording_id>\``
        : `4. Setelah selesai, jalankan:\n   \`npm start -- finish ${slug}\``,
      '',
      '---',
      '',
      '## Prompt Siap Paste untuk Antigravity',
      '',
      promptBody,
      '',
    ].join('\n');

    writeFileSync(promptPath, guideHeader, 'utf8');
    setPhase('prepared');
    store.log(
      'success',
      'prepare',
      `Workspace siap untuk Antigravity App! Buka "${botDir}" dan baca prompt di "${promptPath}".`,
    );

    return { record, promptPath, botDir, kitDir, strictTranscripts, hasLocalGrader };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setPhase('failed', { error: msg, finishedAt: new Date().toISOString() });
    store.log('error', 'prepare', `[${slug}] Prepare gagal: ${msg}`);
    throw err;
  }
}

/**
 * Finishes a bounty built interactively (e.g. in Antigravity App):
 * commits workspace changes, runs grade-local, bundles Antigravity transcripts (with --redact),
 * runs offline pre-submit checks, submits signed source bundle, and polls remote grading status.
 */
export async function finishBountyWorkspace(
  api: MakefunApiClient,
  config: HunterConfig,
  store: HunterStateStore,
  options: FinishOptions,
): Promise<PipelineRunRecord> {
  const { slug } = options;
  const workspaceRoot = resolve(config.workspaceDir, slug);
  const botDir = join(workspaceRoot, 'bot');
  const kitDir = join(workspaceRoot, `${slug}-kit`);
  const cliPath = join(kitDir, 'cli', 'makefun.mjs');
  const runId = randomUUID();

  const record: PipelineRunRecord = {
    id: runId,
    slug,
    title: slug,
    category: 'Unknown',
    rewardUsd: 0,
    harness: 'agy',
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    phase: 'preflight',
    attempts: 1,
    workspacePath: botDir,
    kitPath: kitDir,
    recordingId: options.recordingId,
  };

  const setPhase = (phase: PipelineRunRecord['phase'], extra?: Partial<PipelineRunRecord>) => {
    record.phase = phase;
    record.updatedAt = new Date().toISOString();
    if (extra) Object.assign(record, extra);
    store.upsertRun(record);
  };

  try {
    if (!existsSync(join(botDir, '.git'))) {
      throw new Error(`Workspace git tidak ditemukan di ${botDir}. Jalankan "makefun-hunter prepare ${slug}" terlebih dahulu.`);
    }

    const [detail, requirements] = await Promise.all([
      api.getCompetition(slug),
      api.getRequirements(slug),
    ]);
    record.title = detail.title || slug;
    record.category = detail.category || 'Unknown';
    record.rewardUsd = detail.rewardAmount || 0;
    store.upsertRun(record);

    if (!existsSync(cliPath)) {
      setPhase('downloading_kit');
      await api.downloadAndVerifyKit(slug, workspaceRoot);
    }

    const walletStatus = await getWalletStatus(config);
    if (!options.noSubmit && (!walletStatus.keypairExists || !walletStatus.authenticated)) {
      throw new Error('Belum terautentikasi ke make.fun. Jalankan "makefun-hunter register" atau "makefun-hunter login" terlebih dahulu.');
    }

    const envWithCreds: NodeJS.ProcessEnv = {
      ...process.env,
      MAKEFUN_ORIGIN: config.origin,
      MAKEFUN_CREDENTIALS: config.credentialsPath,
    };

    const commitSha = await ensureGitCommit(botDir, `feat(${slug}): Antigravity bounty entry`);
    record.commitSha = commitSha;

    const strictTranscripts = Boolean(requirements.how_to_submit?.strict_transcripts);
    const hasLocalGrader = detail.reproduce !== null && detail.reproduce !== undefined;

    if (hasLocalGrader) {
      setPhase('grading_local');
      store.log('info', 'finish', `[${slug}] Menjalankan grade-local...`);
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
        'finish',
        `[${slug}] grade-local (exit ${gradeRes.exitCode}): ${summaryLine}`,
      );
    }

    const bundlePath = join(workspaceRoot, `transcripts-finish-${Date.now()}.tar.gz`);
    if (!strictTranscripts) {
      setPhase('bundling');
      store.log('info', 'finish', `[${slug}] Membundle transcript Antigravity (auto-detect ~/.gemini/antigravity* & jetski)...`);
      const bundleArgs = [cliPath, 'bundle', '--repo', botDir, '--out', bundlePath];
      if (options.sessionFile) {
        bundleArgs.push('--session', resolve(options.sessionFile));
      }
      for (const term of config.redactTerms) {
        if (term.trim()) bundleArgs.push('--redact', term.trim());
      }
      const bundleRes = await runCmd(process.execPath, bundleArgs, {
        cwd: kitDir,
        env: envWithCreds,
      });
      if (bundleRes.exitCode !== 0) {
        store.log('warn', 'finish', `[${slug}] bundle warning: ${bundleRes.stderr.slice(0, 400)}`);
      }

      setPhase('checking');
      const checkArgs = [cliPath, 'check', '--kit', kitDir, '--repo', botDir, '--json', '--codes-only'];
      if (existsSync(bundlePath)) {
        checkArgs.push('--transcripts', bundlePath);
      }
      const checkRes = await runCmd(process.execPath, checkArgs, {
        cwd: kitDir,
        env: envWithCreds,
      });
      store.log(
        checkRes.exitCode === 0 ? 'success' : 'warn',
        'finish',
        `[${slug}] pre-submit check exit=${checkRes.exitCode}${checkRes.stderr ? ` — ${checkRes.stderr.slice(0, 260)}` : ''}`,
      );
    }

    if (options.noSubmit || !config.autoSubmit) {
      setPhase('completed', { finishedAt: new Date().toISOString() });
      store.log('success', 'finish', `[${slug}] Check & bundle selesai tanpa submit. Commit: ${commitSha}`);
      return record;
    }

    if (strictTranscripts && !options.recordingId) {
      throw new Error(
        `Bounty "${slug}" mewajibkan strict_transcripts: sertakan --recording <id> hasil dari cli/makefun.mjs record.`,
      );
    }

    setPhase('submitting');
    const title = options.title || `${detail.title.slice(0, 60)} — Antigravity`;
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
    if (strictTranscripts && options.recordingId) {
      submitArgs.push('--recording', options.recordingId);
    } else if (existsSync(bundlePath)) {
      submitArgs.push('--bundle', bundlePath);
    }

    const submitRes = await runCmd(process.execPath, submitArgs, {
      cwd: kitDir,
      env: envWithCreds,
    });
    const combinedOut = `${submitRes.stdout}\n${submitRes.stderr}`;
    const subIdMatch =
      combinedOut.match(/submission[_\s-]*id["':\s]+([0-9a-f-]{20,})/i) ??
      combinedOut.match(/\/submissions\/([0-9a-f-]{20,})/i);

    if (submitRes.exitCode !== 0 && !subIdMatch) {
      throw new Error(`Submit gagal (exit ${submitRes.exitCode}): ${combinedOut.slice(0, 600)}`);
    }

    if (subIdMatch?.[1]) {
      record.submissionId = subIdMatch[1];
      store.upsertRun(record);
      store.log('success', 'finish', `[${slug}] Submission diterima! ID: ${record.submissionId}`);

      setPhase('polling');
      const finalStatus = await pollSubmissionUntilSettled(api, record.submissionId, store);
      record.remoteStage = finalStatus.stage ?? finalStatus.status ?? 'unknown';
      record.remoteScore = finalStatus.score ?? null;
      record.remoteRank = finalStatus.rank ?? null;
      store.upsertRun(record);
    }

    setPhase('completed', { finishedAt: new Date().toISOString() });
    return record;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setPhase('failed', { error: msg, finishedAt: new Date().toISOString() });
    store.log('error', 'finish', `[${slug}] Finish gagal: ${msg}`);
    return record;
  }
}

/**
 * Executes the complete 8-step make.fun autonomous bounty hunting pipeline:
 * 1. Pre-flight (auth, requirements, free-only check, prerequisites, quota)
 * 2. Kit download & SHA-256 verification
 * 3. Source-bundle git workspace initialization (+ starter copy)
 * 4. Multi-harness AI coding build (or live strict-transcripts recording wrap)
 * 5. Local grading (grade-local) when supported
 * 6. Transcript bundling + PII redaction + pre-submit check (attaches agy stream-json --session when applicable)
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

    const [detail, requirements] = await Promise.all([
      api.getCompetition(slug),
      api.getRequirements(slug),
    ]);

    record.title = detail.title || slug;
    record.category = detail.category || 'Unknown';
    record.rewardUsd = detail.rewardAmount || 0;
    store.upsertRun(record);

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

    const prereqCheck = checkPrerequisites(requirements.prerequisites ?? detail.prerequisites);
    if (!prereqCheck.met) {
      throw new Error(`Prerequisite belum terpenuhi: ${prereqCheck.missing.join('; ')}`);
    }

    const walletStatus = await getWalletStatus(config);
    if (!options.dryRun && (!walletStatus.keypairExists || !walletStatus.authenticated)) {
      throw new Error(
        'Belum terautentikasi ke make.fun. Jalankan "makefun-hunter init" lalu "makefun-hunter register" (atau "makefun-hunter login").',
      );
    }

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

    setPhase('downloading_kit');
    store.log('info', 'pipeline', `Mengunduh & memverifikasi kit SHA-256 untuk "${slug}"...`);
    const { kitDir, cliPath, verified } = await api.downloadAndVerifyKit(slug, kitParent);
    record.kitPath = kitDir;
    store.log(
      'success',
      'pipeline',
      `Kit siap di ${kitDir} (integritas SHA-256: ${verified ? 'VERIFIED' : 'skipped'})`,
    );

    setPhase('initializing_workspace');
    mkdirSync(workspaceRoot, { recursive: true });
    await initBotWorkspace({
      botDir,
      kitDir,
      cliPath,
      config,
      keypairExists: walletStatus.keypairExists,
      store,
    });

    const envWithCreds: NodeJS.ProcessEnv = {
      ...process.env,
      MAKEFUN_ORIGIN: config.origin,
      MAKEFUN_CREDENTIALS: config.credentialsPath,
    };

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
        `Tidak ada AI coding harness CLI yang terpasang di PATH (dicari: ${config.harness}). Install salah satu (\`agy\`, \`claude\`, \`codex\`, \`gemini\`), atau gunakan mode Antigravity App via "makefun-hunter prepare ${slug}" lalu "makefun-hunter finish ${slug}".`,
      );
    }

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

      const streamLogPath =
        chosenHarness.id === 'agy'
          ? join(workspaceRoot, `agy-stream-attempt-${attempt}.jsonl`)
          : undefined;

      const harnessRes = await runHarnessSession({
        harness: chosenHarness.id,
        prompt,
        config,
        slug,
        kitDir,
        cliPath,
        botDir,
        strictTranscripts,
        streamLogPath,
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

      const bundlePath = join(workspaceRoot, `transcripts-attempt-${attempt}.tar.gz`);
      if (!strictTranscripts) {
        setPhase('bundling');
        store.log('info', 'pipeline', `[${slug}] Membundle transcript sesi AI + redaksi data sensitif...`);
        const bundleArgs = [cliPath, 'bundle', '--repo', botDir, '--out', bundlePath];
        if (harnessRes.streamLogPath && existsSync(harnessRes.streamLogPath)) {
          bundleArgs.push('--session', harnessRes.streamLogPath);
          store.log('info', 'pipeline', `[${slug}] Melampirkan Antigravity stream-json log ke bundle (--session).`);
        }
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
      const subIdMatch =
        combinedOut.match(/submission[_\s-]*id["':\s]+([0-9a-f-]{20,})/i) ??
        combinedOut.match(/\/submissions\/([0-9a-f-]{20,})/i);

      if (submitRes.exitCode !== 0 && !subIdMatch) {
        throw new Error(`Submit gagal (exit ${submitRes.exitCode}): ${combinedOut.slice(0, 600)}`);
      }

      if (subIdMatch?.[1]) {
        record.submissionId = subIdMatch[1];
        store.upsertRun(record);
        store.log('success', 'pipeline', `[${slug}] Submission diterima! ID: ${record.submissionId}`);
      }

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
