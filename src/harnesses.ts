import { execFileSync, spawn } from 'node:child_process';
import type {
  CompetitionRequirements,
  CompetitionSummary,
  ConcreteHarnessId,
  HarnessId,
  HarnessInfo,
  HunterConfig,
  ProblemCheck,
} from './types.js';

interface HarnessSpec {
  id: ConcreteHarnessId;
  name: string;
  command: string;
  versionArgs: string[];
  notes: string;
}

const HARNESS_SPECS: HarnessSpec[] = [
  {
    id: 'claude',
    name: 'Claude Code CLI',
    command: 'claude',
    versionArgs: ['--version'],
    notes: 'Officially recorded by make.fun; supports headless `-p` + strict-transcripts live wrap.',
  },
  {
    id: 'codex',
    name: 'OpenAI Codex CLI',
    command: 'codex',
    versionArgs: ['--version'],
    notes: 'Officially recorded by make.fun; supports `codex exec --sandbox workspace-write`.',
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    command: 'gemini',
    versionArgs: ['--version'],
    notes: 'Officially recorded by make.fun; supports non-interactive `-p` mode.',
  },
  {
    id: 'agy',
    name: 'Antigravity CLI (agy)',
    command: 'agy',
    versionArgs: ['--version'],
    notes: 'Officially recorded by make.fun (Antigravity CLI & App).',
  },
];

function whichBinary(cmd: string): string | null {
  try {
    return execFileSync('which', [cmd], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    return null;
  }
}

function probeVersion(cmd: string, args: string[]): string | null {
  try {
    const out = execFileSync(cmd, args, {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return out.split('\n')[0]?.trim() || null;
  } catch {
    return null;
  }
}

export function detectHarnesses(): HarnessInfo[] {
  return HARNESS_SPECS.map((spec) => {
    const binaryPath = whichBinary(spec.command);
    const installed = binaryPath !== null;
    const version = installed ? probeVersion(spec.command, spec.versionArgs) : null;
    return {
      id: spec.id,
      name: spec.name,
      command: spec.command,
      installed,
      version,
      binaryPath,
      recordedByMakefun: true,
      notes: spec.notes,
    };
  });
}

export function resolveHarness(requested: HarnessId): HarnessInfo | null {
  const all = detectHarnesses();
  if (requested !== 'auto') {
    return all.find((h) => h.id === requested && h.installed) ?? null;
  }
  return all.find((h) => h.installed) ?? null;
}

export function buildHarnessInvocation(
  harness: ConcreteHarnessId,
  prompt: string,
  config: HunterConfig,
): { command: string; args: string[] } {
  const extra = config.harnessArgs[harness] ?? [];
  const model = config.harnessModels[harness];

  switch (harness) {
    case 'claude': {
      const args = ['-p', prompt, '--permission-mode', 'acceptEdits'];
      if (model) args.push('--model', model);
      return { command: 'claude', args: [...args, ...extra] };
    }
    case 'codex': {
      const args = ['exec', '--sandbox', 'workspace-write', '--full-auto'];
      if (model) args.push('-m', model);
      args.push(...extra, prompt);
      return { command: 'codex', args };
    }
    case 'gemini': {
      const args = ['-p', prompt, '--yolo'];
      if (model) args.push('-m', model);
      return { command: 'gemini', args: [...args, ...extra] };
    }
    case 'agy': {
      const args = ['--prompt', prompt];
      if (model) args.push('--model', model);
      return { command: 'agy', args: [...args, ...extra] };
    }
  }
}

export function buildBountyPrompt(params: {
  competition: CompetitionSummary;
  requirements: CompetitionRequirements;
  kitDir: string;
  botDir: string;
  hasLocalGrader: boolean;
  fixChecks?: ProblemCheck[];
}): string {
  const { competition, requirements, kitDir, botDir, hasLocalGrader, fixChecks } = params;
  const lines: string[] = [];

  if (fixChecks && fixChecks.length > 0) {
    lines.push(
      `You are fixing a rejected make.fun bounty submission for "${competition.title}" (${competition.slug}).`,
      '',
      '## Failed Checks to Fix Immediately',
    );
    for (const c of fixChecks.filter((x) => x.status === 'fail')) {
      lines.push(`- **${c.check}**: ${c.reason}`);
      if (c.fix) lines.push(`  - Required fix: ${c.fix}`);
    }
    lines.push(
      '',
      'Fix every failed check cleanly, verify locally, and commit your changes in this repository.',
    );
  } else {
    lines.push(
      `You are competing to win USDC on make.fun in the bounty: "${competition.title}" (${competition.slug}).`,
      `Category: ${competition.category} | Prize Pool: $${competition.rewardAmount} USDC across ${competition.paidPlaces} paid places.`,
      '',
      '## Workspace & Kit Paths',
      `- Your entry git repository (working directory): ${botDir}`,
      `- Competition kit directory (read RULES.txt, schemas, starter/, SDKs, datasets from here): ${kitDir}`,
      '',
      '## Critical make.fun Engineering & Compliance Rules',
      '1. Read `RULES.txt` and `kit.json` inside the kit directory thoroughly before writing code.',
      '2. Write all entry code yourself inside this repository so session transcripts fully account for your authored code (`thinking_reproduces`). Do NOT copy prebuilt binaries or hidden scripts.',
      '3. Ensure your entry has an OSI-approved MIT `LICENSE` at root (do not delete or overwrite the initialized LICENSE).',
      '4. Determinism & permissions: if writing outputs under `/output`, set file mode `0644` and directory mode `0755` immediately (never 0600/0700). Two runs on the same input must produce byte-identical output.',
      '5. Never hardcode, print, or commit API keys, wallet keypairs, or personal secrets.',
    );

    if (hasLocalGrader) {
      lines.push(
        `6. Iterate aggressively using the local grader! Run from the kit directory:`,
        `   \`node "${kitDir}/cli/makefun.mjs" grade-local --kit "${kitDir}" --bot "${botDir}" --driver process\``,
        '   Benchmark baseline performance first, then optimize algorithmically until your score is competitive for a top paid place.',
      );
    }

    if (requirements.how_to_submit?.readme_template) {
      lines.push(
        '7. If submitting via GitHub, ensure `README.md` follows the template in requirements; for source bundle submissions, keep the repository clean and focused.',
      );
    }

    lines.push(
      '8. Before finishing, run all unit/local tests and make a clean `git add -A && git commit` of your winning implementation.',
    );
  }

  return lines.join('\n');
}

export interface HarnessRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  recordingId?: string;
}

/**
 * Runs a coding harness inside `botDir`.
 * When `strictTranscripts` is true, wraps the harness directly inside `node cli/makefun.mjs record ... -- <harness>`
 * so make.fun witnesses the entire session live from line 1 (exact skill.md step 4 flow).
 */
export async function runHarnessSession(params: {
  harness: ConcreteHarnessId;
  prompt: string;
  config: HunterConfig;
  slug: string;
  kitDir: string;
  cliPath: string;
  botDir: string;
  strictTranscripts: boolean;
  onOutput?: (chunk: string) => void;
}): Promise<HarnessRunResult> {
  const { harness, prompt, config, slug, kitDir, cliPath, botDir, strictTranscripts, onOutput } = params;
  const invocation = buildHarnessInvocation(harness, prompt, config);

  let cmd = invocation.command;
  let args = invocation.args;
  let cwd = botDir;

  if (strictTranscripts) {
    cmd = process.execPath;
    args = [
      cliPath,
      'record',
      '--competition',
      slug,
      '--source',
      botDir,
      '--',
      invocation.command,
      ...invocation.args,
    ];
    cwd = kitDir;
  }

  const startedAt = Date.now();
  const timeoutMs = Math.max(1, config.harnessTimeoutMinutes) * 60_000;

  return new Promise<HarnessRunResult>((resolvePromise, rejectPromise) => {
    const child = spawn(cmd, args, {
      cwd,
      env: {
        ...process.env,
        MAKEFUN_ORIGIN: config.origin,
        MAKEFUN_CREDENTIALS: config.credentialsPath,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 10_000);
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      stdout += text;
      onOutput?.(text);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      stderr += text;
      onOutput?.(text);
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      const durationMs = Date.now() - startedAt;
      if (timedOut) {
        resolvePromise({
          exitCode: 124,
          stdout,
          stderr: `${stderr}\n[makefun-hunter] Harness session timed out after ${config.harnessTimeoutMinutes} minutes.`,
          durationMs,
        });
        return;
      }

      const combined = `${stdout}\n${stderr}`;
      const recMatch = combined.match(/recording\s+([0-9a-f-]{16,})\s+sealed/i);
      resolvePromise({
        exitCode: code ?? 1,
        stdout,
        stderr,
        durationMs,
        recordingId: recMatch?.[1],
      });
    });
  });
}
