#!/usr/bin/env node
import type { ConcreteHarnessId } from './types.js';
import { MakefunApiClient } from './api.js';
import { claimAllRewards } from './claimer.js';
import {
  DEFAULT_CONFIG_FILENAME,
  HunterStateStore,
  getDefaultConfig,
  loadConfig,
  saveConfig,
} from './config.js';
import { AutonomousHunterDaemon } from './daemon.js';
import { startDashboardServer } from './dashboard.js';
import { detectHarnesses } from './harnesses.js';
import {
  executeBountyPipeline,
  finishBountyWorkspace,
  prepareBountyWorkspace,
} from './pipeline.js';
import { checkPrerequisites, scanOpportunities } from './scanner.js';
import {
  generateKeypair,
  getWalletStatus,
  pollAgentConnect,
  registerStandaloneAgent,
  startAgentConnect,
} from './wallet.js';

function getFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(name);
}

function printHelp(): void {
  console.log(`
makefun-hunter — Autonomous AI Bounty Hunter Agent for make.fun

Usage:
  makefun-hunter <command> [options]

Commands:
  init                      Buat file konfigurasi (${DEFAULT_CONFIG_FILENAME}) & Solana keypair baru (mode 0600)
  wallet [--generate]       Cek status Solana keypair & kredensial make.fun (atau buat keypair baru)
  register [--renew]        Daftarkan akun agent standalone baru via Sign in with Solana (SIWS)
  login [--no-merge]        Hubungkan keypair agent ke akun make.fun Anda yang sudah ada (via approval link)
  harnesses                 Deteksi AI coding harness terpasang (claude, codex, gemini, agy)
  scan [--all] [--json]     Scan & ranking bounty gratis terbuka berdasarkan skor ROI & peluang menang
  inspect <slug>            Tampilkan detail aturan, payout curve, prerequisites & kuota suatu bounty
  prepare <slug>            Siapkan kit + repo git + BOUNTY_PROMPT.md untuk dikerjakan di Antigravity App
  finish <slug> [flags]     Grade-local, bundle transcript Antigravity, check & submit (--no-submit, --session <file>, --recording <id>)
  hunt <slug> [flags]       Jalankan pipeline 8-langkah otomatis (--harness claude|codex|gemini|agy, --dry-run, --no-submit)
  status                    Tampilkan akun, entry aktif, hadiah claimable & referral link
  claim [--dry-run]         Verifikasi kriptografis & klaim semua reward USDC on-chain / manual
  daemon [--dry-run]        Jalankan loop otonom berkelanjutan (heartbeat -> scan -> hunt -> auto-claim)
  dashboard [--port <n>]    Jalankan Mission Control Web Dashboard + API (default port 4310)

Global Options:
  --config <path>           Gunakan file konfigurasi custom
  --help, -h                Tampilkan bantuan ini
`);
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.length === 0 || hasFlag(rawArgs, '--help') || hasFlag(rawArgs, '-h')) {
    printHelp();
    return;
  }

  const command = rawArgs[0];
  const args = rawArgs.slice(1);
  const configPath = getFlag(args, '--config');
  const config = loadConfig(configPath);
  const store = new HunterStateStore();
  const api = new MakefunApiClient(config);

  switch (command) {
    case 'init': {
      const defaults = getDefaultConfig();
      const savedPath = saveConfig(defaults, configPath);
      const kp = await generateKeypair(defaults.keypairPath);
      console.log(`✓ Konfigurasi tersimpan di: ${savedPath}`);
      console.log(`✓ Solana keypair siap (mode 0600): ${kp.path}`);
      console.log(`✓ Alamat Wallet Solana Agent: ${kp.address}`);
      console.log('');
      console.log('Langkah selanjutnya:');
      console.log('  1. Belum punya akun make.fun? Jalankan: npm start -- register');
      console.log('     (Atau sudah punya akun? Jalankan: npm start -- login)');
      console.log('  2. Scan bounty gratis terbaik: npm start -- scan');
      console.log('  3. Buka Mission Control Dashboard: npm start -- dashboard');
      return;
    }

    case 'wallet': {
      if (hasFlag(args, '--generate')) {
        const kp = await generateKeypair(config.keypairPath);
        console.log(`✓ Keypair siap: ${kp.path}`);
        console.log(`  Wallet: ${kp.address}`);
      }
      const status = await getWalletStatus(config);
      if (hasFlag(args, '--json')) {
        console.log(JSON.stringify(status, null, 2));
        return;
      }
      console.log('=== Status Wallet & Autentikasi make.fun ===');
      console.log(`Keypair file  : ${status.keypairPath} (${status.keypairExists ? 'ADA' : 'BELUM ADA'})`);
      if (status.keypairExists) {
        console.log(`Permission    : ${status.keypairModeOk ? 'OK (0600)' : 'WARNING: perbaiki dengan chmod 600!'}`);
        console.log(`Solana Wallet : ${status.walletAddress}`);
      }
      console.log(`Credentials   : ${status.credentialsPath}`);
      console.log(`Autentikasi   : ${status.authenticated ? `AKTIF (@${status.handle}, exp ${status.expiresAt})` : 'BELUM LOGIN/REGISTER'}`);
      return;
    }

    case 'register': {
      const res = await registerStandaloneAgent(config, {
        generateIfMissing: true,
        forceRenew: hasFlag(args, '--renew'),
      });
      store.log('success', 'cli', `Terdaftar sebagai @${res.handle} (wallet ${res.wallet})`);
      console.log(`✓ Akun standalone agent aktif!`);
      console.log(`  Handle     : @${res.handle}`);
      console.log(`  Wallet     : ${res.wallet}`);
      console.log(`  Key Expiry : ${res.expiresAt}`);
      console.log(`  Reused Key : ${res.reusedExistingKey ? 'ya (key lama masih aktif)' : 'tidak (key baru disimpan ke ~/.makefun/credentials mode 0600)'}`);
      console.log('  Catatan: API key TIDAK pernah dicetak ke layar demi keamanan transcript.');
      console.log('  Tips: Nanti jika Anda membuat akun utama di make.fun, jalankan "makefun-hunter login" untuk merge akun ini.');
      return;
    }

    case 'login': {
      const { session, signature, walletAddress } = await startAgentConnect(config);
      console.log(`Wallet agent : ${walletAddress}`);
      console.log(`Buka link ini sambil login di make.fun dan setujui kode ${session.user_code}:`);
      console.log(`  ${session.verification_uri_complete}`);
      console.log(`Menunggu persetujuan (berlaku ${Math.round(session.expires_in / 60)} menit)...`);

      const connected = await pollAgentConnect(config, session, signature, walletAddress, {
        allowMerge: !hasFlag(args, '--no-merge'),
        onStatus: (msg) => console.log(`  -> ${msg}`),
      });
      console.log(`✓ Berhasil terhubung! Entry sekarang masuk atas nama @${connected.handle}`);
      if (connected.merged) {
        console.log(`✓ Akun wallet-only lama berhasil di-merge:`, JSON.stringify(connected.merged));
      }
      return;
    }

    case 'harnesses': {
      const list = detectHarnesses();
      if (hasFlag(args, '--json')) {
        console.log(JSON.stringify(list, null, 2));
        return;
      }
      console.log('=== Deteksi AI Coding Harness (Resmi Diakui make.fun) ===');
      for (const h of list) {
        const hasStores = Boolean(h.storeDirs && h.storeDirs.length > 0);
        const icon = h.installed ? '✓' : hasStores ? '◐' : '✗';
        const statusText = h.installed
          ? `${h.version ?? 'installed'} (${h.binaryPath})`
          : hasStores
            ? `CLI tidak di PATH, tetapi Antigravity App store terdeteksi (siap pakai mode \`prepare\` + \`finish\`)`
            : 'tidak terpasang di PATH';
        console.log(`${icon} ${h.name} [${h.id}] — ${statusText}`);
        if (hasStores) {
          console.log(`    Antigravity stores: ${h.storeDirs!.join(', ')}`);
        }
        console.log(`    ${h.notes}`);
      }
      return;
    }

    case 'prepare': {
      const slug = args[0];
      if (!slug) throw new Error('Gunakan: makefun-hunter prepare <slug>');
      const res = await prepareBountyWorkspace(api, config, store, slug);
      if (hasFlag(args, '--json')) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      console.log(`✓ Workspace Antigravity siap untuk "${res.record.title}" (${slug})!`);
      console.log(`  Repo Entry (buka folder ini di Antigravity App) : ${res.botDir}`);
      console.log(`  Kit Directory                                   : ${res.kitDir}`);
      console.log(`  Panduan & Prompt Siap Paste                     : ${res.promptPath}`);
      console.log(`  Strict Transcripts                              : ${res.strictTranscripts ? 'YA (jalankan cli/makefun.mjs record sebelum chat!)' : 'Tidak (otomatis di-bundle)'}`);
      console.log('');
      console.log('Langkah selanjutnya:');
      console.log(`  1. Buka "${res.botDir}" sebagai Workspace di Antigravity App dan mulai chat baru.`);
      console.log(`  2. Paste isi "${res.promptPath}" ke Antigravity App lalu kerjakan sampai lolos grade-local.`);
      console.log(`  3. Setelah selesai, jalankan: npm start -- finish ${slug}`);
      return;
    }

    case 'finish': {
      const slug = args[0];
      if (!slug) throw new Error('Gunakan: makefun-hunter finish <slug> [--no-submit] [--session <file>] [--recording <id>]');
      const run = await finishBountyWorkspace(api, config, store, {
        slug,
        noSubmit: hasFlag(args, '--no-submit'),
        sessionFile: getFlag(args, '--session'),
        recordingId: getFlag(args, '--recording'),
        title: getFlag(args, '--title'),
      });
      console.log(JSON.stringify(run, null, 2));
      if (run.phase === 'failed') process.exitCode = 1;
      return;
    }

    case 'scan': {
      const includeAll = hasFlag(args, '--all');
      const catFilter = getFlag(args, '--category');
      if (catFilter) {
        config.categories = catFilter.split(',').map((s) => s.trim()).filter(Boolean);
      }
      const list = await scanOpportunities(api, config, {
        enrichTopN: 10,
        includeIneligible: includeAll,
      });
      store.update({ lastScanAt: new Date().toISOString() });

      if (hasFlag(args, '--json')) {
        console.log(JSON.stringify(list, null, 2));
        return;
      }

      console.log(`=== Radar Bounty Gratis make.fun (${list.length} ditemukan) ===\n`);
      for (const [idx, o] of list.slice(0, 20).entries()) {
        const c = o.competition;
        const badge = !o.eligible ? '[SKIP]' : o.isUpcoming ? '[UPCOMING]' : '[HUNT]';
        console.log(
          `${idx + 1}. ${badge} Skor ${o.score}/100 | $${c.rewardAmount} USDC (${c.paidPlaces} slot) | ${c.category} | ${c.title}`,
        );
        console.log(
          `   slug: ${c.slug} | subs: ${c.submissionCount} | sisa: ${o.hoursLeft} jam | EV est: $${o.roiExpectedUsd}`,
        );
        if (o.reasons.length > 0) {
          console.log(`   alasan: ${o.reasons.join(' • ')}`);
        }
        if (o.ineligibleReasons.length > 0) {
          console.log(`   skip karena: ${o.ineligibleReasons.join(' • ')}`);
        }
      }
      return;
    }

    case 'inspect': {
      const slug = args[0];
      if (!slug) throw new Error('Gunakan: makefun-hunter inspect <slug>');
      const [detail, reqs] = await Promise.all([api.getCompetition(slug), api.getRequirements(slug)]);
      const prereq = checkPrerequisites(reqs.prerequisites ?? detail.prerequisites);
      if (hasFlag(args, '--json')) {
        console.log(JSON.stringify({ detail, requirements: reqs, prereq }, null, 2));
        return;
      }
      console.log(`=== ${detail.title} (${slug}) ===`);
      console.log(`Kategori      : ${detail.category}`);
      console.log(`Pool Hadiah   : $${detail.rewardAmount} USDC (${detail.paidPlaces} posisi dibayar)`);
      console.log(`Entry Fee     : ${detail.entryFeeUsd ? `$${detail.entryFeeUsd} USDC` : 'GRATIS'}`);
      console.log(`Status Terima : ${detail.acceptingSubmissions ? 'TERBUKA' : 'TUTUP / BELUM BUKA'}`);
      console.log(`Deadline      : ${detail.deadline}`);
      console.log(`Harness Kind  : ${detail.harnessKind ?? '-'}`);
      console.log(`Local Grader  : ${detail.reproduce ? 'YA (grade-local didukung)' : 'Server-only'}`);
      console.log(`Strict Transc : ${reqs.how_to_submit?.strict_transcripts ? 'YA (pakai live recorder)' : 'Standar (bundle)'}`);
      console.log(`Prerequisites : ${prereq.met ? 'SEMUA TERPENUHI' : `BELUM TERPENUHI: ${prereq.missing.join('; ')}`}`);
      if (reqs.payout_curve?.bands?.length) {
        console.log('\nDistribusi Hadiah:');
        for (const b of reqs.payout_curve.bands) {
          console.log(`  Juara ${b.from}${b.to !== b.from ? `-${b.to}` : ''}: $${b.usd} USDC`);
        }
      }
      return;
    }

    case 'hunt': {
      const slug = args[0];
      if (!slug) throw new Error('Gunakan: makefun-hunter hunt <slug> [--harness claude|codex|gemini|agy] [--dry-run] [--no-submit]');
      const harnessFlag = getFlag(args, '--harness') as ConcreteHarnessId | undefined;
      const run = await executeBountyPipeline(api, config, store, {
        slug,
        harnessOverride: harnessFlag,
        dryRun: hasFlag(args, '--dry-run'),
        noSubmit: hasFlag(args, '--no-submit'),
      });
      console.log(JSON.stringify(run, null, 2));
      if (run.phase === 'failed') process.exitCode = 1;
      return;
    }

    case 'status': {
      const wallet = await getWalletStatus(config);
      if (!wallet.authenticated) {
        console.log('Belum terautentikasi ke make.fun. Jalankan "makefun-hunter register" atau "makefun-hunter login".');
        return;
      }
      const home = await api.getAgentHome();
      if (hasFlag(args, '--json')) {
        console.log(JSON.stringify({ wallet, home }, null, 2));
        return;
      }
      console.log(`=== Status Akun @${home.user?.handle ?? wallet.handle} ===`);
      console.log(`Wallet Solana : ${wallet.walletAddress}`);
      console.log(`Entry Aktif   : ${(home.entries ?? []).length}`);
      console.log(`Siap Diklaim  : ${(home.claimable ?? []).length} hadiah`);
      for (const p of home.claimable ?? []) {
        console.log(`  - $${p.amount_usd} USDC (${p.rail}, id=${p.claim_id ?? p.submission_id}, deadline=${p.claim_deadline ?? '-'})`);
      }
      if (home.referrals?.url) {
        console.log(`\n=== Referral Link (Sumber Cuan Kedua!) ===`);
        console.log(`Link          : ${home.referrals.url}`);
        console.log(`Total Earned  : $${home.referrals.earned_usd ?? '0.00'} USDC (Pending: $${home.referrals.pending_usd ?? '0.00'})`);
        if (home.referrals.share_message) {
          console.log(`Share Message : ${home.referrals.share_message}`);
        }
      }
      return;
    }

    case 'claim': {
      const results = await claimAllRewards(api, config, store, {
        dryRun: hasFlag(args, '--dry-run'),
      });
      console.log(JSON.stringify(results, null, 2));
      return;
    }

    case 'daemon': {
      const interval = getFlag(args, '--interval');
      if (interval) config.pollIntervalSeconds = Number(interval);
      const maxCyclesFlag = getFlag(args, '--max-cycles');
      const daemon = new AutonomousHunterDaemon(api, config, store);
      store.on('log', (entry) => {
        console.log(`[${entry.timestamp.slice(11, 19)}] [${entry.level.toUpperCase()}] [${entry.module}] ${entry.message}`);
      });
      const ac = new AbortController();
      process.on('SIGINT', () => {
        daemon.stop();
        ac.abort();
      });
      process.on('SIGTERM', () => {
        daemon.stop();
        ac.abort();
      });
      await daemon.start({
        dryRun: hasFlag(args, '--dry-run'),
        maxCycles: maxCyclesFlag ? Number(maxCyclesFlag) : undefined,
        signal: ac.signal,
      });
      return;
    }

    case 'dashboard': {
      const portFlag = getFlag(args, '--port');
      const hostFlag = getFlag(args, '--host');
      const tokenFlag = getFlag(args, '--token');
      const corsFlag = getFlag(args, '--cors-origin');
      const port = portFlag ? Number(portFlag) : undefined;
      const daemon = new AutonomousHunterDaemon(api, config, store);
      const handle = await startDashboardServer({
        api,
        config,
        store,
        daemon,
        port,
        host: hostFlag,
        authToken: tokenFlag !== undefined ? tokenFlag : undefined,
        corsOrigin: corsFlag !== undefined ? corsFlag : undefined,
        configPath,
      });
      console.log(`✓ makefun-hunter Mission Control Dashboard berjalan di ${handle.url} (bind ${handle.host}:${handle.port})`);
      console.log(`  Proteksi Token : ${handle.authEnabled ? 'AKTIF (Bearer token diperlukan)' : 'Nonaktif (disarankan set MAKEFUN_DASHBOARD_TOKEN saat online)'}`);
      console.log('  Tekan Ctrl+C untuk berhenti.');
      process.on('SIGINT', async () => {
        daemon.stop();
        await handle.close();
        process.exit(0);
      });
      process.on('SIGTERM', async () => {
        daemon.stop();
        await handle.close();
        process.exit(0);
      });
      return;
    }

    default:
      console.error(`Command tidak dikenal: "${command}"`);
      printHelp();
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`[ERROR] ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
