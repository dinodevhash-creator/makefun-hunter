import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { ConcreteHarnessId, HunterConfig, OpportunityScore } from './types.js';
import type { MakefunApiClient } from './api.js';
import { saveConfig, type HunterStateStore } from './config.js';
import { claimAllRewards } from './claimer.js';
import type { AutonomousHunterDaemon } from './daemon.js';
import { detectHarnesses } from './harnesses.js';
import {
  executeBountyPipeline,
  finishBountyWorkspace,
  prepareBountyWorkspace,
} from './pipeline.js';
import { scanOpportunities } from './scanner.js';
import {
  generateKeypair,
  getWalletStatus,
  pollAgentConnect,
  registerStandaloneAgent,
  startAgentConnect,
} from './wallet.js';

function applyCorsHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  corsOrigin: string | null,
): void {
  if (!corsOrigin) return;
  const reqOrigin = req.headers.origin;
  const allowed =
    corsOrigin === '*'
      ? '*'
      : corsOrigin
          .split(',')
          .map((s) => s.trim())
          .includes(reqOrigin ?? '')
        ? reqOrigin!
        : null;
  if (allowed) {
    res.setHeader('access-control-allow-origin', allowed);
    res.setHeader('access-control-allow-methods', 'GET, POST, PATCH, OPTIONS');
    res.setHeader('access-control-allow-headers', 'Authorization, Content-Type');
    res.setHeader('vary', 'Origin');
  }
}

function isAuthorized(req: IncomingMessage, url: URL, expectedToken: string | null): boolean {
  if (!expectedToken) return true;
  const authHeader = req.headers.authorization || '';
  let candidate = '';
  if (authHeader.startsWith('Bearer ')) {
    candidate = authHeader.slice(7).trim();
  } else {
    candidate = (url.searchParams.get('token') || '').trim();
  }
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text) as Record<string, unknown>;
}

export interface DashboardServerHandle {
  server: Server;
  host: string;
  port: number;
  url: string;
  authEnabled: boolean;
  close: () => Promise<void>;
}

export async function startDashboardServer(params: {
  api: MakefunApiClient;
  config: HunterConfig;
  store: HunterStateStore;
  daemon: AutonomousHunterDaemon;
  port?: number;
  host?: string;
  authToken?: string | null;
  corsOrigin?: string | null;
  configPath?: string;
}): Promise<DashboardServerHandle> {
  const { api, config, store, daemon, configPath } = params;
  const port = params.port ?? Number(process.env.PORT || config.dashboardPort);
  const host = params.host ?? (process.env.MAKEFUN_DASHBOARD_HOST?.trim() || '127.0.0.1');
  const authToken =
    params.authToken !== undefined
      ? params.authToken
      : process.env.MAKEFUN_DASHBOARD_TOKEN?.trim() || null;
  const corsOrigin =
    params.corsOrigin !== undefined
      ? params.corsOrigin
      : process.env.MAKEFUN_CORS_ORIGIN?.trim() || null;
  let cachedOpportunities: OpportunityScore[] = daemon.getLatestOpportunities();
  const sseClients = new Set<ServerResponse>();

  const broadcast = (event: string, data: unknown) => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(payload);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  store.on('log', (entry) => broadcast('log', entry));
  store.on('state', (state) => broadcast('state', state));

  const server = createServer(async (req, res) => {
    const method = req.method || 'GET';
    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    const pathname = url.pathname;

    applyCorsHeaders(req, res, corsOrigin);
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      if (method === 'GET' && pathname === '/healthz') {
        sendJson(res, 200, { ok: true, service: 'makefun-hunter', authEnabled: Boolean(authToken) });
        return;
      }

      if (method === 'GET' && pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(renderDashboardHtml());
        return;
      }

      if (pathname.startsWith('/api/') && !isAuthorized(req, url, authToken)) {
        sendJson(res, 401, {
          error: 'Unauthorized: sertakan header Authorization: Bearer <MAKEFUN_DASHBOARD_TOKEN>',
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/stream') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (method === 'GET' && pathname === '/api/overview') {
        const wallet = await getWalletStatus(config);
        const harnesses = detectHarnesses();
        let home: Record<string, unknown> | null = null;
        if (wallet.authenticated) {
          try {
            home = (await api.getAgentHome()) as unknown as Record<string, unknown>;
          } catch {
            home = null;
          }
        }
        sendJson(res, 200, {
          wallet,
          harnesses,
          config: {
            origin: config.origin,
            harness: config.harness,
            freeOnly: config.freeOnly,
            categories: config.categories,
            minRewardUsd: config.minRewardUsd,
            minHoursLeft: config.minHoursLeft,
            autoSubmit: config.autoSubmit,
            autoClaim: config.autoClaim,
            pollIntervalSeconds: config.pollIntervalSeconds,
            solFromPrize: config.solFromPrize,
            maxSolCostUsd: config.maxSolCostUsd,
          },
          daemonRunning: daemon.isRunning(),
          state: store.getState(),
          home,
          opportunities: cachedOpportunities,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/scan') {
        const body = await readJsonBody(req);
        const includeIneligible = Boolean(body.includeIneligible);
        store.log('info', 'dashboard', 'Memindai bounty terbuka di make.fun...');
        cachedOpportunities = await scanOpportunities(api, config, {
          enrichTopN: 10,
          includeIneligible,
        });
        store.update({ lastScanAt: new Date().toISOString() });
        store.log('success', 'dashboard', `Scan selesai: ditemukan ${cachedOpportunities.length} bounty.`);
        sendJson(res, 200, { opportunities: cachedOpportunities });
        return;
      }

      if (method === 'POST' && pathname === '/api/wallet/generate') {
        const generated = await generateKeypair(config.keypairPath);
        store.log('success', 'wallet', `Solana keypair siap: ${generated.address} (mode 0600)`);
        sendJson(res, 200, generated);
        return;
      }

      if (method === 'POST' && pathname === '/api/wallet/register') {
        const result = await registerStandaloneAgent(config, { generateIfMissing: true });
        store.log(
          'success',
          'wallet',
          `Akun agent aktif sebagai @${result.handle} (wallet ${result.wallet})`,
        );
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/wallet/connect') {
        const { session, signature, walletAddress } = await startAgentConnect(config);
        store.log(
          'info',
          'wallet',
          `Approval link dibuat! Buka ${session.verification_uri_complete} dan setujui kode ${session.user_code}`,
        );
        // Poll asynchronously in the background so UI gets the approval link immediately
        void pollAgentConnect(config, session, signature, walletAddress, {
          allowMerge: true,
          onStatus: (m) => store.log('info', 'wallet', m),
        })
          .then((connected) => {
            store.log('success', 'wallet', `Berhasil terhubung ke akun @${connected.handle}!`);
          })
          .catch((err) => {
            store.log('warn', 'wallet', `Agent connect selesai: ${err instanceof Error ? err.message : String(err)}`);
          });

        sendJson(res, 200, {
          walletAddress,
          user_code: session.user_code,
          verification_uri_complete: session.verification_uri_complete,
          expires_in: session.expires_in,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/hunt') {
        const body = await readJsonBody(req);
        const slug = String(body.slug ?? '').trim();
        if (!slug) {
          sendJson(res, 400, { error: 'slug wajib diisi' });
          return;
        }
        const dryRun = Boolean(body.dryRun);
        const harnessOverride = body.harness ? (String(body.harness) as ConcreteHarnessId) : undefined;
        // Run async so HTTP responds immediately and progress streams over SSE
        void executeBountyPipeline(api, config, store, {
          slug,
          dryRun,
          harnessOverride,
        });
        sendJson(res, 202, { started: true, slug, dryRun });
        return;
      }

      if (method === 'POST' && pathname === '/api/prepare') {
        const body = await readJsonBody(req);
        const slug = String(body.slug ?? '').trim();
        if (!slug) {
          sendJson(res, 400, { error: 'slug wajib diisi' });
          return;
        }
        const prepared = await prepareBountyWorkspace(api, config, store, slug);
        sendJson(res, 200, prepared);
        return;
      }

      if (method === 'POST' && pathname === '/api/finish') {
        const body = await readJsonBody(req);
        const slug = String(body.slug ?? '').trim();
        if (!slug) {
          sendJson(res, 400, { error: 'slug wajib diisi' });
          return;
        }
        void finishBountyWorkspace(api, config, store, {
          slug,
          noSubmit: Boolean(body.noSubmit),
          recordingId: body.recordingId ? String(body.recordingId) : undefined,
        });
        sendJson(res, 202, { started: true, slug });
        return;
      }

      if (method === 'POST' && pathname === '/api/claim') {
        const body = await readJsonBody(req);
        const results = await claimAllRewards(api, config, store, {
          dryRun: Boolean(body.dryRun),
        });
        sendJson(res, 200, { results });
        return;
      }

      if (method === 'POST' && pathname === '/api/daemon/start') {
        const body = await readJsonBody(req);
        if (!daemon.isRunning()) {
          void daemon.start({ dryRun: Boolean(body.dryRun) });
        }
        sendJson(res, 200, { running: true });
        return;
      }

      if (method === 'POST' && pathname === '/api/daemon/stop') {
        daemon.stop();
        sendJson(res, 200, { running: false });
        return;
      }

      if (method === 'PATCH' && pathname === '/api/config') {
        const body = await readJsonBody(req);
        if (typeof body.freeOnly === 'boolean') config.freeOnly = body.freeOnly;
        if (typeof body.autoSubmit === 'boolean') config.autoSubmit = body.autoSubmit;
        if (typeof body.autoClaim === 'boolean') config.autoClaim = body.autoClaim;
        if (typeof body.harness === 'string') config.harness = body.harness as HunterConfig['harness'];
        if (typeof body.minRewardUsd === 'number') config.minRewardUsd = body.minRewardUsd;
        if (typeof body.pollIntervalSeconds === 'number') config.pollIntervalSeconds = body.pollIntervalSeconds;
        saveConfig(config, configPath);
        store.log('info', 'config', 'Konfigurasi agent diperbarui.');
        sendJson(res, 200, { ok: true, config });
        return;
      }

      sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      store.log('error', 'dashboard', msg);
      sendJson(res, 500, { error: msg });
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, () => resolveListen());
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const displayHost = host === '0.0.0.0' ? 'localhost' : host;
  const url = `http://${displayHost}:${actualPort}`;

  return {
    server,
    host,
    port: actualPort,
    url,
    authEnabled: Boolean(authToken),
    close: async () => {
      for (const c of sseClients) {
        try {
          c.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

export function renderDashboardHtml(): string {
  return `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>makefun-hunter — Autonomous AI Bounty Agent</title>
  <style>
    :root {
      --bg: #080b12;
      --surface: #111726;
      --surface-2: #172034;
      --border: rgba(148, 163, 184, 0.16);
      --text: #f1f5f9;
      --muted: #94a3b8;
      --accent: #e11d8a;
      --accent-2: #10b981;
      --solana: #9945ff;
      --warn: #f59e0b;
      --danger: #ef4444;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
      background: radial-gradient(circle at 12% 0%, rgba(225, 29, 138, 0.14), transparent 38%),
                  radial-gradient(circle at 88% 8%, rgba(153, 69, 255, 0.14), transparent 40%),
                  var(--bg);
      color: var(--text);
      line-height: 1.5;
      min-height: 100vh;
    }
    .container { max-width: 1320px; margin: 0 auto; padding: 24px 20px 64px; }
    header {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
      gap: 16px; padding-bottom: 20px; border-bottom: 1px solid var(--border); margin-bottom: 22px;
    }
    .brand { display: flex; align-items: center; gap: 14px; }
    .logo {
      width: 44px; height: 44px; border-radius: 12px;
      background: linear-gradient(135deg, var(--accent), var(--solana));
      display: grid; place-items: center; font-weight: 800; font-size: 18px;
      box-shadow: 0 8px 24px rgba(225, 29, 138, 0.35);
    }
    .brand h1 { font-size: 20px; letter-spacing: -0.02em; }
    .brand p { font-size: 13px; color: var(--muted); }
    .controls { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
    button {
      border: 1px solid var(--border); background: var(--surface-2); color: var(--text);
      padding: 9px 14px; border-radius: 10px; font-size: 13px; font-weight: 600;
      cursor: pointer; transition: all 0.16s ease; display: inline-flex; align-items: center; gap: 6px;
    }
    button:hover { border-color: rgba(255,255,255,0.3); transform: translateY(-1px); }
    button:disabled { opacity: 0.45; cursor: not-allowed; transform: none; }
    .btn-primary { background: linear-gradient(135deg, var(--accent), #c026d3); border: none; }
    .btn-emerald { background: linear-gradient(135deg, #059669, #10b981); border: none; }
    .btn-danger { background: rgba(239, 68, 68, 0.16); border-color: rgba(239, 68, 68, 0.45); color: #fca5a5; }
    .btn-sm { padding: 5px 10px; font-size: 12px; border-radius: 8px; }
    .kpi-grid {
      display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 14px; margin-bottom: 20px;
    }
    .card {
      background: rgba(17, 23, 38, 0.86); backdrop-filter: blur(12px);
      border: 1px solid var(--border); border-radius: 14px; padding: 18px;
    }
    .kpi-label { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.06em; }
    .kpi-value { font-size: 26px; font-weight: 700; margin-top: 6px; letter-spacing: -0.02em; }
    .kpi-sub { font-size: 12px; color: var(--muted); margin-top: 4px; word-break: break-all; }
    .pill {
      display: inline-flex; align-items: center; gap: 6px; padding: 3px 9px;
      border-radius: 999px; font-size: 11px; font-weight: 600;
      background: rgba(148, 163, 184, 0.14); color: var(--muted);
    }
    .pill.ok { background: rgba(16, 185, 129, 0.16); color: #6ee7b7; }
    .pill.warn { background: rgba(245, 158, 11, 0.16); color: #fcd34d; }
    .pill.accent { background: rgba(225, 29, 138, 0.18); color: #f9a8d4; }
    .pill.err { background: rgba(239, 68, 68, 0.18); color: #fca5a5; }
    .grid-2 { display: grid; grid-template-columns: 1.55fr 1fr; gap: 16px; margin-bottom: 18px; }
    @media (max-width: 980px) { .grid-2 { grid-template-columns: 1fr; } }
    .section-head {
      display: flex; align-items: center; justify-content: space-between;
      gap: 10px; margin-bottom: 14px; flex-wrap: wrap;
    }
    .section-head h2 { font-size: 16px; font-weight: 700; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th {
      text-align: left; font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em;
      color: var(--muted); padding: 10px 8px; border-bottom: 1px solid var(--border);
    }
    td { padding: 11px 8px; border-bottom: 1px solid rgba(148, 163, 184, 0.08); vertical-align: top; }
    tr:hover td { background: rgba(255, 255, 255, 0.02); }
    .score-bar { width: 70px; height: 7px; border-radius: 999px; background: rgba(148,163,184,0.18); overflow: hidden; margin-top: 4px; }
    .score-fill { height: 100%; background: linear-gradient(90deg, var(--solana), var(--accent-2)); }
    .logs {
      background: #05070c; border: 1px solid var(--border); border-radius: 10px;
      padding: 12px; height: 320px; overflow-y: auto; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
    }
    .log-row { margin-bottom: 6px; white-space: pre-wrap; word-break: break-word; }
    .log-time { color: #64748b; margin-right: 6px; }
    .log-info { color: #cbd5e1; }
    .log-success { color: #6ee7b7; }
    .log-warn { color: #fcd34d; }
    .log-error { color: #fca5a5; }
    .harness-list { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
    .banner {
      background: rgba(245, 158, 11, 0.1); border: 1px solid rgba(245, 158, 11, 0.35);
      border-radius: 12px; padding: 12px 14px; font-size: 12.5px; color: #fde68a; margin-bottom: 18px;
    }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
    .connect-box {
      margin-top: 12px; padding: 12px; border-radius: 10px; background: rgba(153, 69, 255, 0.12);
      border: 1px solid rgba(153, 69, 255, 0.4); display: none;
    }
    a { color: #f472b6; text-decoration: none; }
    a:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <div class="brand">
        <div class="logo">MF</div>
        <div>
          <h1>makefun-hunter — AI Bounty Agent</h1>
          <p>Autonomous Scanner • Multi-Harness Solver • Local Grader • Safe Solana USDC Auto-Claimer</p>
        </div>
      </div>
      <div class="controls">
        <span id="daemonBadge" class="pill">Daemon: IDLE</span>
        <button id="btnScan" class="btn-primary">🔍 Scan Bounty Gratis</button>
        <button id="btnDaemonStart" class="btn-emerald">▶ Mulai Daemon</button>
        <button id="btnDaemonStop" class="btn-danger" style="display:none">■ Stop Daemon</button>
        <button id="btnClaim">💸 Claim Semua USDC</button>
      </div>
    </header>

    <div class="banner">
      <strong>Catatan Transparansi make.fun:</strong> Bounty di make.fun adalah kompetisi berbasis skill (gratis masuk untuk strategi <code>freeOnly: true</code>). Hadiah USDC hanya dibayarkan untuk entry yang masuk peringkat berbayar (paid places), sehingga tidak ada jaminan profit pasti per run. Evaluasi performa agent berdasarkan hasil klaim aktual.
    </div>

    <div class="kpi-grid">
      <div class="card">
        <div class="kpi-label">Identitas Agent & Wallet</div>
        <div class="kpi-value" id="kpiHandle">Belum Terdaftar</div>
        <div class="kpi-sub mono" id="kpiWallet">Keypair belum dibuat</div>
        <div style="margin-top:10px; display:flex; gap:6px; flex-wrap:wrap;">
          <button id="btnGenWallet" class="btn-sm">🔑 Buat Keypair</button>
          <button id="btnRegister" class="btn-sm btn-primary">⚡ Register Baru</button>
          <button id="btnConnect" class="btn-sm">🔗 Hubungkan Akun</button>
        </div>
        <div id="connectBox" class="connect-box"></div>
      </div>
      <div class="card">
        <div class="kpi-label">Peluang Bounty Gratis</div>
        <div class="kpi-value" id="kpiOppCount">0</div>
        <div class="kpi-sub" id="kpiOppPool">Total pool: $0 USDC</div>
      </div>
      <div class="card">
        <div class="kpi-label">Reward USDC Siap Klaim</div>
        <div class="kpi-value" id="kpiClaimable">$0.00</div>
        <div class="kpi-sub" id="kpiReferral">Referral: -</div>
      </div>
      <div class="card">
        <div class="kpi-label">AI Coding Harnesses</div>
        <div id="harnessList" class="harness-list"></div>
        <div class="kpi-sub" style="margin-top:8px;">make.fun menerima transcript resmi dari Claude Code, Codex, Gemini CLI & Antigravity.</div>
      </div>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="section-head">
          <h2>🎯 Radar Bounty Gratis (Ranked by ROI Score)</h2>
          <span class="pill accent" id="lastScanLabel">Belum scan</span>
        </div>
        <div style="overflow-x:auto;">
          <table>
            <thead>
              <tr>
                <th>Skor</th>
                <th>Bounty</th>
                <th>Pool / Slot</th>
                <th>Sisa Waktu</th>
                <th>Aksi</th>
              </tr>
            </thead>
            <tbody id="oppTableBody">
              <tr><td colspan="5" style="color:var(--muted)">Klik "Scan Bounty Gratis" untuk mengambil peluang live dari make.fun...</td></tr>
            </tbody>
          </table>
        </div>
      </div>

      <div class="card">
        <div class="section-head">
          <h2>📡 Live Activity & Pipeline Logs</h2>
          <span class="pill ok" id="sseStatus">SSE Connecting...</span>
        </div>
        <div id="logContainer" class="logs"></div>

        <div class="section-head" style="margin-top:16px;">
          <h2>🏃 Riwayat Pipeline Runs</h2>
        </div>
        <div id="runsContainer" style="font-size:12.5px; color:var(--muted);">Belum ada eksekusi pipeline.</div>
      </div>
    </div>
  </div>

  <script>
    const $ = (id) => document.getElementById(id);

    function esc(str) {
      return String(str ?? '').replace(/[&<>"']/g, (m) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[m]));
    }

    function appendLog(entry) {
      const box = $('logContainer');
      const div = document.createElement('div');
      div.className = 'log-row log-' + (entry.level || 'info');
      const ts = (entry.timestamp || '').slice(11, 19);
      div.innerHTML = '<span class="log-time">[' + esc(ts) + ']</span><strong>[' + esc(entry.module) + ']</strong> ' + esc(entry.message);
      box.appendChild(div);
      box.scrollTop = box.scrollHeight;
    }

    function renderOpportunities(list) {
      const tbody = $('oppTableBody');
      if (!list || list.length === 0) {
        tbody.innerHTML = '<tr><td colspan="5" style="color:var(--muted)">Tidak ada bounty gratis eligible yang ditemukan saat ini.</td></tr>';
        $('kpiOppCount').textContent = '0';
        $('kpiOppPool').textContent = 'Total pool: $0 USDC';
        return;
      }
      const totalPool = list.reduce((s, o) => s + (o.competition?.rewardAmount || 0), 0);
      $('kpiOppCount').textContent = String(list.length);
      $('kpiOppPool').textContent = 'Total pool aktif: $' + totalPool.toLocaleString() + ' USDC';

      tbody.innerHTML = list.slice(0, 25).map((o) => {
        const c = o.competition;
        const hrs = o.hoursLeft > 0 ? o.hoursLeft.toFixed(1) + ' jam' : 'Segera tutup';
        const statusBadge = o.isUpcoming
          ? '<span class="pill warn">Segera Buka</span>'
          : '<span class="pill ok">Open</span>';
        const reasonText = (o.reasons || []).slice(0, 2).join(' • ');
        return '<tr>' +
          '<td><strong>' + o.score + '</strong>/100<div class="score-bar"><div class="score-fill" style="width:' + o.score + '%"></div></div></td>' +
          '<td><div><a href="https://make.fun/bounty/' + esc(c.slug) + '" target="_blank"><strong>' + esc(c.title) + '</strong></a></div>' +
              '<div style="margin-top:4px;display:flex;gap:5px;flex-wrap:wrap">' + statusBadge + '<span class="pill">' + esc(c.category) + '</span>' +
              (o.hasLocalGrader ? '<span class="pill ok">grade-local</span>' : '') + '</div>' +
              '<div style="font-size:11.5px;color:var(--muted);margin-top:4px">' + esc(reasonText) + '</div></td>' +
          '<td><strong>$' + esc(c.rewardAmount) + '</strong><div style="font-size:11.5px;color:var(--muted)">' + esc(c.paidPlaces) + ' slot • ' + esc(c.submissionCount) + ' subs</div></td>' +
          '<td>' + esc(hrs) + '</td>' +
          '<td><div style="display:flex;gap:5px;flex-direction:column">' +
            '<button class="btn-sm btn-primary" onclick="huntBounty(\\'' + esc(c.slug) + '\\', false)">🚀 Hunt</button>' +
            '<button class="btn-sm" onclick="prepareBounty(\\'' + esc(c.slug) + '\\')">📂 Prepare (Agy)</button>' +
            '<button class="btn-sm" onclick="huntBounty(\\'' + esc(c.slug) + '\\', true)">🧪 Dry-Run</button>' +
          '</div></td>' +
        '</tr>';
      }).join('');
    }

    function renderRuns(runs) {
      const box = $('runsContainer');
      if (!runs || runs.length === 0) {
        box.innerHTML = 'Belum ada eksekusi pipeline.';
        return;
      }
      box.innerHTML = runs.slice(0, 8).map((r) => {
        const cls = r.phase === 'completed' || r.phase === 'dry_run_done' ? 'ok' : r.phase === 'failed' ? 'err' : 'warn';
        const finishBtn = r.phase === 'prepared'
          ? ' <button class="btn-sm btn-emerald" style="margin-left:6px" onclick="finishBounty(\\'' + esc(r.slug) + '\\')">✅ Finish & Submit</button>'
          : '';
        return '<div style="padding:8px 0;border-bottom:1px solid rgba(148,163,184,0.1)">' +
          '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px">' +
            '<strong>' + esc(r.slug) + '</strong>' +
            '<div><span class="pill ' + cls + '">' + esc(r.phase) + '</span>' + finishBtn + '</div>' +
          '</div>' +
          '<div style="font-size:11.5px;color:var(--muted);margin-top:3px">Harness: ' + esc(r.harness) +
            (r.submissionId ? ' • Sub: ' + esc(r.submissionId.slice(0, 12)) + '...' : '') +
            (r.error ? ' • Error: ' + esc(r.error) : '') +
          '</div>' +
        '</div>';
      }).join('');
    }

    let authToken = sessionStorage.getItem('mf_dash_token') || '';

    function authHeaders(extra = {}) {
      return authToken ? { ...extra, Authorization: 'Bearer ' + authToken } : extra;
    }

    async function apiFetch(path, opts = {}) {
      const res = await fetch(path, { ...opts, headers: authHeaders(opts.headers || {}) });
      if (res.status === 401) {
        const entered = prompt('Dashboard dilindungi MAKEFUN_DASHBOARD_TOKEN. Masukkan token akses:');
        if (entered) {
          authToken = entered.trim();
          sessionStorage.setItem('mf_dash_token', authToken);
          return fetch(path, { ...opts, headers: authHeaders(opts.headers || {}) });
        }
      }
      return res;
    }

    async function loadOverview() {
      const res = await apiFetch('/api/overview');
      if (!res.ok) return;
      const data = await res.json();

      const w = data.wallet;
      $('kpiHandle').textContent = w.handle ? '@' + w.handle : (w.keypairExists ? 'Keypair Siap' : 'Belum Terdaftar');
      $('kpiWallet').textContent = w.walletAddress ? w.walletAddress : 'Belum ada Solana keypair';

      $('daemonBadge').textContent = data.daemonRunning ? 'Daemon: RUNNING' : 'Daemon: IDLE';
      $('daemonBadge').className = 'pill ' + (data.daemonRunning ? 'ok' : '');
      $('btnDaemonStart').style.display = data.daemonRunning ? 'none' : 'inline-flex';
      $('btnDaemonStop').style.display = data.daemonRunning ? 'inline-flex' : 'none';

      $('harnessList').innerHTML = (data.harnesses || []).map((h) => {
        const hasStore = Array.isArray(h.storeDirs) && h.storeDirs.length > 0;
        const cls = h.installed ? 'ok' : hasStore ? 'warn' : '';
        const icon = h.installed ? '✓ ' : hasStore ? '◐ ' : '✗ ';
        const label = h.installed ? h.id : hasStore ? h.id + ' (App)' : h.id;
        return '<span class="pill ' + cls + '">' + icon + esc(label) + '</span>';
      }).join('');

      const claimable = data.home?.claimable || [];
      const claimSum = claimable.reduce((s, p) => s + Number(p.amount_usd || 0), 0);
      $('kpiClaimable').textContent = '$' + claimSum.toFixed(2) + ' USDC';
      if (data.home?.referrals?.url) {
        $('kpiReferral').innerHTML = 'Referral: <a href="' + esc(data.home.referrals.url) + '" target="_blank">' + esc(data.home.referrals.code) + '</a> (Earned $' + esc(data.home.referrals.earned_usd || '0') + ')';
      }

      if (data.state?.lastScanAt) {
        $('lastScanLabel').textContent = 'Scan: ' + new Date(data.state.lastScanAt).toLocaleTimeString();
      }
      renderOpportunities(data.opportunities || []);
      renderRuns(data.state?.runs || []);

      $('logContainer').innerHTML = '';
      for (const l of (data.state?.recentLogs || []).slice(-60)) appendLog(l);
    }

    async function postJson(path, body = {}) {
      const res = await apiFetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Request gagal');
      return data;
    }

    window.huntBounty = async (slug, dryRun) => {
      try {
        await postJson('/api/hunt', { slug, dryRun });
      } catch (e) { alert(e.message); }
    };
    window.prepareBounty = async (slug) => {
      try {
        const res = await postJson('/api/prepare', { slug });
        alert('Workspace Antigravity siap!\\nBuka folder ini di Antigravity App:\\n' + res.botDir + '\\n\\nPrompt tersimpan di:\\n' + res.promptPath);
        await loadOverview();
      } catch (e) { alert(e.message); }
    };
    window.finishBounty = async (slug) => {
      try {
        await postJson('/api/finish', { slug });
      } catch (e) { alert(e.message); }
    };

    $('btnScan').onclick = async () => {
      $('btnScan').disabled = true;
      try {
        const { opportunities } = await postJson('/api/scan');
        renderOpportunities(opportunities);
        $('lastScanLabel').textContent = 'Scan: ' + new Date().toLocaleTimeString();
      } catch (e) { alert(e.message); }
      finally { $('btnScan').disabled = false; }
    };

    $('btnGenWallet').onclick = async () => {
      try { await postJson('/api/wallet/generate'); await loadOverview(); } catch (e) { alert(e.message); }
    };
    $('btnRegister').onclick = async () => {
      try { await postJson('/api/wallet/register'); await loadOverview(); } catch (e) { alert(e.message); }
    };
    $('btnConnect').onclick = async () => {
      try {
        const info = await postJson('/api/wallet/connect');
        const box = $('connectBox');
        box.style.display = 'block';
        box.innerHTML = 'Buka link ini sambil login di make.fun lalu setujui kode <strong>' + esc(info.user_code) + '</strong>:<br/><a href="' + esc(info.verification_uri_complete) + '" target="_blank">' + esc(info.verification_uri_complete) + '</a>';
      } catch (e) { alert(e.message); }
    };
    $('btnClaim').onclick = async () => {
      try { await postJson('/api/claim'); await loadOverview(); } catch (e) { alert(e.message); }
    };
    $('btnDaemonStart').onclick = async () => {
      try { await postJson('/api/daemon/start'); await loadOverview(); } catch (e) { alert(e.message); }
    };
    $('btnDaemonStop').onclick = async () => {
      try { await postJson('/api/daemon/stop'); await loadOverview(); } catch (e) { alert(e.message); }
    };

    function connectSse() {
      const qs = authToken ? '?token=' + encodeURIComponent(authToken) : '';
      const sse = new EventSource('/api/stream' + qs);
      sse.addEventListener('connected', () => { $('sseStatus').textContent = 'SSE Live'; $('sseStatus').className = 'pill ok'; });
      sse.addEventListener('log', (ev) => appendLog(JSON.parse(ev.data)));
      sse.addEventListener('state', (ev) => {
        const st = JSON.parse(ev.data);
        renderRuns(st.runs || []);
        $('daemonBadge').textContent = st.daemonRunning ? 'Daemon: RUNNING' : 'Daemon: IDLE';
        $('daemonBadge').className = 'pill ' + (st.daemonRunning ? 'ok' : '');
      });
      sse.onerror = () => { $('sseStatus').textContent = 'Reconnecting...'; $('sseStatus').className = 'pill warn'; };
    }

    loadOverview().then(() => { connectSse(); $('btnScan').click(); });
  </script>
</body>
</html>`;
}
