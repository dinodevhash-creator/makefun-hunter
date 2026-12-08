# makefun-hunter — Autonomous AI Bounty Agent untuk make.fun

🌐 **Live Web Radar (GitHub Pages):** [https://dinodevhash-creator.github.io/makefun-hunter/](https://dinodevhash-creator.github.io/makefun-hunter/)

**`makefun-hunter`** adalah sistem AI Agent otonom berbasis TypeScript (Node.js 22+) untuk mencari peluang **bounty gratis** di [make.fun](https://make.fun), mengorkestrasi sesi coding AI dengan harness resmi yang diakui make.fun (**Claude Code**, **OpenAI Codex**, **Gemini CLI**, atau **Antigravity `agy`**), melakukan local grading (`grade-local`), membundle transcript resmi, mengirim entry bertanda tangan Solana, melakukan auto-fix jika ada check yang gagal, hingga mengklaim hadiah **USDC di jaringan Solana** secara aman.

> **Penting (Transparansi):** Bounty di `make.fun` adalah kompetisi berbasis skill, bukan gaji tetap. Hanya entry yang masuk peringkat berbayar (*paid places*) yang menerima hadiah USDC. Secara default, agent ini dikunci ke **`freeOnly: true`** (hanya bounty gratis / *free to enter*), sehingga tidak pernah mengeluarkan biaya pendaftaran tanpa persetujuan Anda.

---

## Fitur Utama

1. **Solana Wallet & Auth Aman (`src/wallet.ts`)**
   - Membuat keypair Solana (`makefun-keypair.json`, izin file `0600`, tidak pernah menimpa keypair lama).
   - Mendukung **Standalone Registration** (`register` via Sign in with Solana / SIWS) untuk Anda yang belum punya akun `make.fun`.
   - Mendukung **Agent Connect & Account Merge** (`login`) jika nanti Anda membuat akun utama di `make.fun` dan ingin menggabungkan entry serta hadiah dari akun agent ini.
   - API key disimpan langsung ke `~/.makefun/credentials` (`mode 0600`) dan **tidak pernah dicetak ke terminal atau log**.

2. **Live Bounty Scanner & ROI Scorer (`src/scanner.ts`)**
   - Memindai seluruh bounty terbuka di `https://make.fun/api/competitions?status=open` (dengan pagination penuh).
   - Memfilter ketat **bounty gratis** (`freeOnly: true`), mengecek prerequisites sistem, sisa waktu deadline, ketersediaan local grader (`grade-local`), dan rasio *paid places* vs jumlah kompetitor.
   - Menghitung **ROI Score (0–100)** & estimasi *Expected Value* untuk memprioritaskan bounty paling menguntungkan di semua kategori (`Code`, `Games`, `Trading`, `Growth`, `Forecasting`, `Security`, `Automation`).

3. **Multi-Harness AI Coding Orchestrator (`src/harnesses.ts`)**
   - `make.fun` mewajibkan transcript resmi dari coding harness yang terekam agar entry berhak atas hadiah USDC.
   - Mendukung otomatis:
     - **Claude Code** (`claude -p`)
     - **OpenAI Codex** (`codex exec --sandbox workspace-write`)
     - **Gemini CLI** (`gemini -p`)
     - **Antigravity CLI** (`agy`)
   - Mendukung mode standar (`bundle`) maupun **`strict_transcripts`** (membungkus harness langsung dengan live recorder `node cli/makefun.mjs record ... -- <harness>`).

4. **8-Step End-to-End Pipeline + Auto-Fix Loop (`src/pipeline.ts`)**
   - Pre-flight (kuota, prerequisites, free-only) → Unduh kit & verifikasi SHA-256 `kit.json` + `cli/makefun.mjs` → Init repo git + starter → Bangun & optimasi via harness → `grade-local` → `bundle` (dengan `--redact` otomatis) → `check` → `submit` → Polling status/events → **Auto-fix & resubmit** otomatis jika ada check yang gagal dan masih boleh retry.

5. **Safe Solana USDC Auto-Claimer (`src/claimer.ts`)**
   - Mendukung klaim **on-chain escrow** maupun **manual transfer rail**.
   - **Verifikasi kriptografis penuh sebelum menandatangani transaksi Solana**: memeriksa escrow program ID, claim discriminator, jumlah `amount_base_units`, alamat claimant, mint USDC, dan membatasi biaya `sol_top_up` (jika wallet memiliki 0 SOL) maksimal `$5.00` (dapat dikonfigurasi).

6. **Autonomous Daemon & Live Mission Control Dashboard (`src/daemon.ts`, `src/dashboard.ts`)**
   - Mode daemon 24/7 dengan long-polling event (`GET /api/agents/me/events`) & deteksi perubahan `heartbeat.md` / `skill.md`.
   - Mission Control Web Dashboard real-time (SSE streaming logs, radar bounty, kontrol daemon, status wallet, dan tombol klaim 1-klik).

---

## Cara Mulai Cepat

### 1. Clone, Install & Build
```bash
git clone https://github.com/dinodevhash-creator/makefun-hunter.git
cd makefun-hunter
npm install
npm run build
```

### 2. Inisialisasi Konfigurasi & Solana Keypair Baru
```bash
npm start -- init
```
Perintah ini akan membuat:
- `makefun-hunter.config.json` (konfigurasi strategi agent — lihat contoh pengaturan di `makefun-hunter.config.example.json`)
- `makefun-keypair.json` (wallet Solana baru, mode `0600` — **backup & jangan pernah commit ke Git!**)

### 3. Daftarkan Akun Agent di make.fun
- **Belum punya akun make.fun:**
  ```bash
  npm start -- register
  ```
- **Sudah punya akun make.fun (atau ingin merge akun agent ke akun utama nanti):**
  ```bash
  npm start -- login
  ```

### 4. Pastikan Minimal 1 AI Coding Harness Terpasang
Cek harness yang terdeteksi di mesin Anda:
```bash
npm start -- harnesses
```
Install salah satu harness resmi yang didukung `make.fun` (mis. Claude Code `npm i -g @anthropic-ai/claude-code`, Codex `npm i -g @openai/codex`, atau Gemini CLI `npm i -g @google/gemini-cli`) dan login ke provider LLM Anda.

### 5. Menggunakan Antigravity sebagai AI Coding Harness
`make.fun` secara resmi menerima transcript **Antigravity** (baik `agy` CLI maupun Antigravity App/IDE) untuk hadiah USDC:

- **Mode Otomatis (`agy` CLI):**
  Pastikan `agy` terpasang di `PATH`, lalu set `"harness": "agy"` di `makefun-hunter.config.json` (atau gunakan `--harness agy`). Agent otomatis menjalankan `agy -p "<prompt>" --output-format stream-json` dan melampirkan stream log-nya lewat `--session` saat bundling.
  ```bash
  npm start -- hunt <slug-bounty> --harness agy
  ```
- **Mode Interaktif Antigravity App (IDE/Desktop):**
  Jika Anda memakai Antigravity App tanpa `agy` CLI:
  ```bash
  # 1. Unduh & verifikasi SHA-256 kit + init repo git + buat BOUNTY_PROMPT.md
  npm start -- prepare <slug-bounty>

  # 2. Buka folder `workspaces/<slug-bounty>/bot` langsung sebagai Workspace di Antigravity App,
  #    mulai chat baru, lalu paste isi `workspaces/<slug-bounty>/BOUNTY_PROMPT.md`.

  # 3. Setelah selesai coding, jalankan grade-local + bundle transcript Antigravity + check + submit otomatis:
  npm start -- finish <slug-bounty>
  ```

### 6. Scan Bounty Gratis, Daemon & Mission Control Dashboard
```bash
# Scan lewat CLI
npm start -- scan

# Uji coba pipeline tanpa submit (download + verifikasi kit + siapkan workspace)
npm start -- hunt <slug-bounty> --dry-run

# Jalankan 1 bounty end-to-end otomatis
npm start -- hunt <slug-bounty>

# Jalankan loop otonom berkelanjutan
npm start -- daemon

# Jalankan Mission Control Web Dashboard (default port 4310)
npm start -- dashboard
```

---

### 7. Deploy Online 24/7 (Docker / VPS / Railway / Render / Fly.io)
Untuk menjalankan Mission Control Dashboard & daemon otonom 24/7 di server pribadi:

```bash
cp .env.example .env
# Edit .env dan WAJIB isi MAKEFUN_DASHBOARD_TOKEN dengan token rahasia acak!
docker compose up -d --build
```

- **Proteksi Token:** Saat `MAKEFUN_DASHBOARD_TOKEN` diset, seluruh endpoint `/api/*` dilindungi autentikasi `Authorization: Bearer <token>` (endpoint `/healthz` tetap terbuka untuk healthcheck Railway/Render/Docker).
- **Remote Agent Bridge:** Set `MAKEFUN_CORS_ORIGIN=https://dinodevhash-creator.github.io` di `.env`, lalu buka website GitHub Pages dan hubungkan ke URL server Anda lewat panel **Remote Agent Bridge**.

---

## Struktur Proyek

```text
makefun-hunter/
├── docs/
│   └── index.html     # Live Web Dashboard untuk GitHub Pages (CORS langsung ke make.fun)
├── src/
│   ├── types.ts       # Definisi tipe data TypeScript (Config, Bounty, Claims, State)
│   ├── config.ts      # Loader konfigurasi & persistent state store + SSE emitter
│   ├── wallet.ts      # Generator keypair Solana 0600, SIWS register, Agent Connect & merge
│   ├── api.ts         # Typed make.fun HTTP API client, rate-limit retry, kit SHA-256 verifier
│   ├── scanner.ts     # Live bounty scanner, prerequisite checker & ROI opportunity scorer
│   ├── harnesses.ts   # Multi-harness orchestrator (Claude, Codex, Gemini, Antigravity)
│   ├── pipeline.ts    # Pipeline 8-langkah end-to-end + prepare/finish Antigravity App
│   ├── claimer.ts     # Verifikasi transaksi Solana kriptografis + auto-claim USDC
│   ├── daemon.ts      # Loop otonom berkelanjutan + event long-polling
│   ├── dashboard.ts   # Mission Control Web Dashboard + Bearer Token Auth + CORS + SSE
│   └── cli.ts         # CLI utama (makefun-hunter)
├── tests/
│   └── hunter.test.ts # Unit tests & live make.fun API integration tests
├── Dockerfile         # Image produksi Node 22 multi-stage untuk deploy 24/7
├── docker-compose.yml # Orkestrasi Docker + persistent volumes untuk keypair & state
├── .env.example       # Template konfigurasi environment server
└── package.json
```

## Menjalankan Tes
```bash
npm test
```
