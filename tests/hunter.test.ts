import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  getBase58Encoder,
  getPublicKeyFromAddress,
  getUtf8Encoder,
  verifySignature,
} from '@solana/kit';
import { MakefunApiClient } from '../src/api.js';
import { verifyAndSignClaimTransaction } from '../src/claimer.js';
import { HunterStateStore, getDefaultConfig } from '../src/config.js';
import { AutonomousHunterDaemon } from '../src/daemon.js';
import { startDashboardServer } from '../src/dashboard.js';
import { parseDeskNextOutput } from '../src/desk-watcher.js';
import {
  buildBountyPrompt,
  buildHarnessInvocation,
  detectAntigravityStores,
  isQuotaErrorText,
  resolveGeminiModelChain,
} from '../src/harnesses.js';
import { scanOpportunities, scoreOpportunity } from '../src/scanner.js';
import type { CompetitionSummary } from '../src/types.js';
import {
  buildSiwsKeyMessage,
  generateKeypair,
  getWalletAddress,
  signUtf8MessageBase58,
  writeCredentialsEntry,
  getStoredCredential,
  isCredentialLive,
} from '../src/wallet.js';

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'makefun-hunter-test-'));
}

describe('wallet & credentials security', () => {
  it('generates a mode 0600 Solana keypair, never overwrites it, and produces valid Ed25519 signatures', async () => {
    const dir = makeTempDir();
    try {
      const kpPath = join(dir, 'makefun-keypair.json');
      const first = await generateKeypair(kpPath);
      const second = await generateKeypair(kpPath);
      assert.equal(first.address, second.address);
      assert.ok(first.address.length >= 32 && first.address.length <= 44);

      const st = statSync(kpPath);
      assert.equal(st.mode & 0o077, 0, 'keypair must be owner-readable only (0600)');

      const derived = await getWalletAddress(kpPath);
      assert.equal(derived, first.address);

      const msg = buildSiwsKeyMessage({
        domain: 'make.fun',
        uri: 'https://make.fun',
        walletAddress: first.address,
        statement: 'Create an API key for your make.fun account. No transaction, no fee.',
        chainId: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
        nonce: 'abc12345',
        issuedAt: '2026-12-07T00:00:00.000Z',
        expirationTime: '2026-12-07T00:10:00.000Z',
      });
      assert.ok(msg.includes('make.fun wants you to sign in with your Solana account:'));

      const sigBase58 = await signUtf8MessageBase58(kpPath, msg);
      const pubKey = await getPublicKeyFromAddress(first.address as Parameters<typeof getPublicKeyFromAddress>[0]);
      const valid = await verifySignature(
        pubKey,
        getBase58Encoder().encode(sigBase58) as Parameters<typeof verifySignature>[1],
        getUtf8Encoder().encode(msg),
      );
      assert.equal(valid, true);

      // Verify credentials storage and live check
      const credsPath = join(dir, 'credentials');
      const cfg = { ...getDefaultConfig(dir), credentialsPath: credsPath };
      writeCredentialsEntry(credsPath, cfg.origin, {
        key: 'af_' + 'A'.repeat(64),
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        wallet: first.address,
        user_id: 'usr_test',
        handle: 'test-falcon',
        saved_at: new Date().toISOString(),
        keypair_file: kpPath,
      });
      const loaded = getStoredCredential(cfg);
      assert.equal(loaded?.handle, 'test-falcon');
      assert.equal(isCredentialLive(loaded), true);
      assert.equal(statSync(credsPath).mode & 0o077, 0, 'credentials file must be mode 0600');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('ROI opportunity scorer', () => {
  const now = Date.parse('2026-12-07T15:00:00.000Z');
  const config = getDefaultConfig();

  const freeBigCode: CompetitionSummary = {
    id: 'c1',
    slug: 'free-big-code',
    title: 'Fastest Solver',
    category: 'Code',
    rewardAmount: 250,
    paidPlaces: 50,
    entryFeeUsd: null,
    submissionCount: 40,
    publishedAt: '2026-12-06T00:00:00.000Z',
    deadline: '2026-12-08T15:00:00.000Z',
  };

  const paidBounty: CompetitionSummary = {
    ...freeBigCode,
    id: 'c2',
    slug: 'paid-bounty',
    entryFeeUsd: '0.50',
  };

  it('ranks high-reward, high-paid-places free bounties highly and skips paid bounties when freeOnly=true', () => {
    const freeScore = scoreOpportunity(freeBigCode, config, { nowMs: now });
    const paidScore = scoreOpportunity(paidBounty, config, { nowMs: now });

    assert.equal(freeScore.eligible, true);
    assert.equal(freeScore.recommendedAction, 'hunt');
    assert.ok(freeScore.score >= 70, `expected high score, got ${freeScore.score}`);

    assert.equal(paidScore.eligible, false);
    assert.equal(paidScore.recommendedAction, 'skip');
    assert.ok(paidScore.ineligibleReasons.some((r) => r.includes('Berbayar')));
  });

  it('marks upcoming bounties as watch_upcoming', () => {
    const upcoming: CompetitionSummary = {
      ...freeBigCode,
      slug: 'upcoming-game',
      publishedAt: '2026-12-07T17:00:00.000Z',
      deadline: '2026-12-08T17:00:00.000Z',
      submissionCount: 0,
    };
    const res = scoreOpportunity(upcoming, config, { nowMs: now });
    assert.equal(res.isUpcoming, true);
    assert.equal(res.eligible, true);
    assert.equal(res.recommendedAction, 'watch_upcoming');
  });
});

describe('multi-harness adapter', () => {
  it('builds valid CLI invocations for claude, codex, gemini, and agy (with stream-json)', () => {
    const cfg = getDefaultConfig();
    assert.equal(buildHarnessInvocation('claude', 'hello', cfg).command, 'claude');
    assert.equal(buildHarnessInvocation('codex', 'hello', cfg).command, 'codex');
    assert.equal(buildHarnessInvocation('gemini', 'hello', cfg).command, 'gemini');

    const agyInv = buildHarnessInvocation('agy', 'hello world', cfg);
    assert.equal(agyInv.command, 'agy');
    assert.deepEqual(agyInv.args, ['-p', 'hello world', '--output-format', 'stream-json']);

    const prompt = buildBountyPrompt({
      competition: {
        id: 'x',
        slug: 'demo-bounty',
        title: 'Demo Bounty',
        category: 'Code',
        rewardAmount: 100,
        paidPlaces: 20,
        entryFeeUsd: null,
        submissionCount: 5,
        publishedAt: '2026-12-06T00:00:00.000Z',
        deadline: '2026-12-08T00:00:00.000Z',
      },
      requirements: {},
      kitDir: '/tmp/kit',
      botDir: '/tmp/bot',
      hasLocalGrader: true,
    });
    assert.ok(prompt.includes('grade-local'));
    assert.ok(prompt.includes('thinking_reproduces'));
  });

  it('detects Antigravity session store directories under ~/.gemini/', () => {
    const dir = makeTempDir();
    try {
      mkdirSync(join(dir, '.gemini', 'antigravity'), { recursive: true });
      mkdirSync(join(dir, '.gemini', 'jetski'), { recursive: true });
      const stores = detectAntigravityStores(dir);
      assert.equal(stores.length, 2);
      assert.ok(stores.some((s) => s.endsWith('antigravity')));
      assert.ok(stores.some((s) => s.endsWith('jetski')));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('claim transaction safety guardrails', () => {
  it('refuses to sign when claimant wallet mismatches local keypair or sol_top_up is unauthorized', async () => {
    const dir = makeTempDir();
    try {
      const kpPath = join(dir, 'makefun-keypair.json');
      const { address } = await generateKeypair(kpPath);

      await assert.rejects(
        () =>
          verifyAndSignClaimTransaction({
            ticket: {
              claim_id: 'clm_1',
              escrow: '11111111111111111111111111111111',
              program_id: '11111111111111111111111111111111',
              mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
              decimals: 6,
              claimant: 'DifferentWallet1111111111111111111111111111',
              amount_base_units: '10000000',
            },
            clearance: {
              transaction: 'AAAA',
              fee_payer: address,
            },
            keypairPath: kpPath,
            maxSolDeductBaseUnits: null,
          }),
        /Refused to sign claim transaction/,
      );

      await assert.rejects(
        () =>
          verifyAndSignClaimTransaction({
            ticket: {
              claim_id: 'clm_2',
              escrow: '11111111111111111111111111111111',
              program_id: '11111111111111111111111111111111',
              mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
              decimals: 6,
              claimant: address,
              amount_base_units: '10000000',
            },
            clearance: {
              transaction: 'AAAA',
              fee_payer: 'HotWallet1111111111111111111111111111111111',
              sol_top_up: {
                deduct_base_units: '9000000',
                receive_base_units: '1000000',
                lamports: '2500000',
              },
            },
            keypairPath: kpPath,
            maxSolDeductBaseUnits: 5_000_000n,
          }),
        /exceeds max allowed/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('dashboard server & live make.fun API integration', () => {
  it('serves dashboard HTML and /api/overview JSON cleanly', async () => {
    const dir = makeTempDir();
    try {
      const cfg = getDefaultConfig(dir);
      const store = new HunterStateStore(dir);
      const api = new MakefunApiClient(cfg);
      const daemon = new AutonomousHunterDaemon(api, cfg, store);

      const handle = await startDashboardServer({
        api,
        config: cfg,
        store,
        daemon,
        port: 0,
      });

      try {
        const htmlRes = await fetch(`${handle.url}/`);
        assert.equal(htmlRes.status, 200);
        const html = await htmlRes.text();
        assert.ok(html.includes('makefun-hunter'));

        const ovRes = await fetch(`${handle.url}/api/overview`);
        assert.equal(ovRes.status, 200);
        const ov = (await ovRes.json()) as { wallet: unknown; harnesses: unknown[] };
        assert.ok(Array.isArray(ov.harnesses));
        assert.equal(ov.harnesses.length, 4);
      } finally {
        await handle.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces Bearer token auth and CORS headers when configured', async () => {
    const dir = makeTempDir();
    try {
      const cfg = getDefaultConfig(dir);
      const store = new HunterStateStore(dir);
      const api = new MakefunApiClient(cfg);
      const daemon = new AutonomousHunterDaemon(api, cfg, store);
      const secret = 'test-secret-token-12345';

      const handle = await startDashboardServer({
        api,
        config: cfg,
        store,
        daemon,
        port: 0,
        authToken: secret,
        corsOrigin: 'https://dinodevhash-creator.github.io',
      });

      try {
        assert.equal(handle.authEnabled, true);
        const health = await fetch(`${handle.url}/healthz`);
        assert.equal(health.status, 200);

        const unauth = await fetch(`${handle.url}/api/overview`);
        assert.equal(unauth.status, 401);

        const authed = await fetch(`${handle.url}/api/overview`, {
          headers: {
            Authorization: `Bearer ${secret}`,
            Origin: 'https://dinodevhash-creator.github.io',
          },
        });
        assert.equal(authed.status, 200);
        assert.equal(
          authed.headers.get('access-control-allow-origin'),
          'https://dinodevhash-creator.github.io',
        );
      } finally {
        await handle.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ships standalone GitHub Pages live web dashboard at docs/index.html', () => {
    const htmlPath = join(process.cwd(), 'docs', 'index.html');
    assert.equal(existsSync(htmlPath), true, 'docs/index.html must exist');
    const html = readFileSync(htmlPath, 'utf8');
    assert.ok(html.includes('https://make.fun'));
    assert.ok(html.includes('Remote Agent Bridge'));
  });

  it('scans live open free bounties from https://make.fun', async () => {
    const cfg = getDefaultConfig();
    const api = new MakefunApiClient(cfg);
    const opps = await scanOpportunities(api, cfg, { enrichTopN: 3 });
    assert.ok(Array.isArray(opps));
    for (const o of opps) {
      assert.equal(o.isFree, true, 'freeOnly=true must only return free bounties');
      assert.equal(o.eligible, true);
    }
  });
});

describe('autonomous upgrade: desk watcher, crowd filter & Gemini rotation', () => {
  it('parses desk next output for waves posted, pending waves, open unit, and head', () => {
    const sample = `
  open unit: 01a24e8f-99c6-7649-9a24-f8f8e5a13023
  head: cee863033e92b2e48072373e6ecbbda04e517338 (make the files from it)
  waves posted: 1, 2 (hidden cases at case store v2); not posted yet: 3, 4
  eligible leaves: L001-api, L038-arith, L028-object-compr
`;
    const parsed = parseDeskNextOutput(sample);
    assert.equal(parsed.openUnit, '01a24e8f-99c6-7649-9a24-f8f8e5a13023');
    assert.equal(parsed.head, 'cee863033e92b2e48072373e6ecbbda04e517338');
    assert.deepEqual(parsed.wavesPosted, [1, 2]);
    assert.deepEqual(parsed.wavesPending, [3, 4]);
    assert.deepEqual(parsed.eligibleLeaves, ['L001-api', 'L038-arith', 'L028-object-compr']);
  });

  it('skips overcrowded competitions above maxSubmissionCount', () => {
    const cfg = getDefaultConfig();
    const now = Date.parse('2026-12-13T12:00:00.000Z');
    const crowded: CompetitionSummary = {
      id: 'c1',
      slug: 'crowded-bounty',
      title: 'Overcrowded Bounty',
      category: 'Trading',
      rewardAmount: 1325,
      paidPlaces: 10,
      entryFeeUsd: null,
      submissionCount: 45000,
      publishedAt: '2026-12-10T10:00:00.000Z',
      deadline: '2026-12-14T10:00:00.000Z',
    };
    const scored = scoreOpportunity(crowded, cfg, { nowMs: now });
    assert.equal(scored.eligible, false);
    assert.equal(scored.recommendedAction, 'skip');
    assert.ok(scored.ineligibleReasons.some((r) => r.includes('Terlalu padat')));
  });

  it('detects Gemini 429 quota errors and builds deduplicated fallback model chain', () => {
    assert.equal(isQuotaErrorText('TerminalQuotaError: Quota exceeded (Status: 429)'), true);
    assert.equal(isQuotaErrorText('SyntaxError: Unexpected token'), false);
    const cfg = getDefaultConfig();
    cfg.harnessModels.gemini = 'gemini-3.6-flash';
    const chain = resolveGeminiModelChain(cfg);
    assert.equal(chain[0], 'gemini-3.6-flash');
    assert.ok(chain.includes('gemini-3.5-flash-lite'));
    assert.equal(new Set(chain).size, chain.length);
  });
});

