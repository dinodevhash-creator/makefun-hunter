export type HarnessId = 'auto' | 'claude' | 'codex' | 'gemini' | 'agy';

export type ConcreteHarnessId = Exclude<HarnessId, 'auto'>;

export interface HunterConfig {
  /** Base origin for make.fun API */
  origin: string;
  /** Path to Solana keypair JSON file (64-byte solana-keygen array, mode 0600) */
  keypairPath: string;
  /** Path to makefun credentials file (~/.makefun/credentials) */
  credentialsPath: string;
  /** Directory where downloaded kits and bot workspaces are stored */
  workspaceDir: string;
  /** Preferred coding harness ('auto' picks the best available installed harness) */
  harness: HarnessId;
  /** Optional extra CLI arguments passed to each harness */
  harnessArgs: Partial<Record<ConcreteHarnessId, string[]>>;
  /** Optional model override per harness */
  harnessModels: Partial<Record<ConcreteHarnessId, string>>;
  /** Strategy: only enter free-to-enter bounties */
  freeOnly: boolean;
  /** Allowed bounty categories */
  categories: string[];
  /** Minimum reward pool in USD to consider */
  minRewardUsd: number;
  /** Minimum hours remaining before deadline to start a new build */
  minHoursLeft: number;
  /** Skip overcrowded bounties above this submission count (0 = unlimited) */
  maxSubmissionCount: number;
  /** Fallback model rotation list for Gemini CLI when hitting 429 quota limits */
  geminiFallbackModels: string[];
  /** Maximum entries to submit per competition */
  maxSubmissionsPerCompetition: number;
  /** Maximum auto-fix retries when submission checks reject */
  maxFixRetries: number;
  /** Maximum concurrent bounty builds */
  maxConcurrentBuilds: number;
  /** Timeout per harness invocation in minutes */
  harnessTimeoutMinutes: number;
  /** Seconds between autonomous daemon scans when idle */
  pollIntervalSeconds: number;
  /** Automatically submit after local check passes */
  autoSubmit: boolean;
  /** Automatically claim settled USDC prizes */
  autoClaim: boolean;
  /** Tax compliance flag for make.fun clearance (true if US citizen/resident/company) */
  usPerson: boolean;
  /** Allow paying claim SOL rent/fees from USDC prize if wallet has 0 SOL */
  solFromPrize: boolean;
  /** Maximum USD deducted from prize for SOL top-up */
  maxSolCostUsd: number;
  /** Local Mission Control web dashboard port */
  dashboardPort: number;
  /** Sensitive strings to redact from session transcripts before upload */
  redactTerms: string[];
  /** Custom agent display name shown during account connect */
  agentName: string;
}

export interface StoredCredentialEntry {
  key: string;
  expires_at: string;
  wallet: string;
  user_id: string;
  handle: string;
  saved_at: string;
  keypair_file?: string;
  signer_cmd?: string;
}

export interface MakefunCredentialsFile {
  format: 'agent-fun/credentials/v1';
  default_origin: string | null;
  keys: Record<string, StoredCredentialEntry>;
}

export interface CompetitionSummary {
  id: string;
  slug: string;
  title: string;
  url?: string;
  category: string;
  rewardAmount: number;
  potUsd?: string;
  paidPlaces: number;
  entryFeeUsd: string | null;
  submissionCount: number;
  publishedAt: string;
  deadline: string;
  skills?: string[];
  description?: string;
  status?: string;
  acceptingSubmissions?: boolean;
  harnessKind?: string | null;
  reproduce?: string | null;
  blindRounds?: Record<string, unknown> | null;
  close?: {
    slots: number;
    filled: number;
    checking: number;
    deadline: 'at' | 'none';
    state: 'open' | 'checking' | 'closed';
    closed_at?: string | null;
    reason?: string | null;
  } | null;
  prerequisites?: PrerequisitesBlock | null;
}

export interface PrerequisiteSoftware {
  id: string;
  name: string;
  required: boolean;
  url?: string;
  why?: string;
  how_to_check?: string;
  fix?: string;
  tell_person?: string;
  platforms?: string[];
  version?: string;
}

export interface PrerequisitesBlock {
  as_of?: string;
  label?: string;
  summary?: string;
  software?: PrerequisiteSoftware[];
  mcp_servers?: Array<{
    id: string;
    name: string;
    required: boolean;
    tools_any?: string[];
    url?: string;
  }>;
  if_unmet?: string;
}

export interface PayoutBand {
  from: number;
  to: number;
  usd: string;
  base_units: string;
  share: number;
}

export interface CompetitionRequirements {
  competition?: {
    slug?: string;
    title?: string;
    category?: string;
    harnessKind?: string;
  };
  deadlines?: {
    entries_close?: string | null;
    final_window_start?: string | null;
    result_due?: string | null;
    challenge_ends?: string | null;
    claim_deadline?: string | null;
    close?: CompetitionSummary['close'];
  };
  entry_fee?: {
    amount_usd?: string;
    amount_base_units?: string;
    paid_total?: string;
  } | null;
  quota?: {
    max_per_day?: number;
    max_submissions_per_day?: number;
    max_entries_per_account?: number;
    rule?: string;
  };
  payout_curve?: {
    rail?: string;
    total_usd?: string;
    total_base_units?: string;
    mint?: string;
    decimals?: number;
    bands?: PayoutBand[];
  };
  deliverables?: unknown[];
  checks?: Array<{
    check?: string;
    id?: string;
    applies?: boolean;
    threshold?: unknown;
    fix?: string;
    description?: string;
  }>;
  how_to_submit?: {
    cli?: string;
    strict_transcripts?: boolean | null;
    strict_witness?: string | null;
    requires_tool?: { name?: string; url?: string; link?: string; harnesses?: string[] } | null;
    barred_sources?: { harnesses?: string[] } | null;
    readme_template?: string | null;
    repo_about?: Record<string, unknown> | null;
    source_bundle?: unknown;
  };
  prerequisites?: PrerequisitesBlock | null;
  handed_over_places?: string;
}

export interface OpportunityScore {
  competition: CompetitionSummary;
  score: number;
  roiExpectedUsd: number;
  hoursLeft: number;
  isOpenNow: boolean;
  isUpcoming: boolean;
  isFree: boolean;
  hasLocalGrader: boolean;
  strictTranscripts: boolean;
  eligible: boolean;
  ineligibleReasons: string[];
  reasons: string[];
  recommendedAction: 'hunt' | 'watch_upcoming' | 'skip';
  topPrizeUsd: number;
  minPaidPrizeUsd: number;
  competitionRatio: number;
}

export interface HarnessInfo {
  id: ConcreteHarnessId;
  name: string;
  command: string;
  installed: boolean;
  version: string | null;
  binaryPath: string | null;
  recordedByMakefun: boolean;
  storeDirs?: string[];
  notes: string;
}

export interface ProblemCheck {
  check: string;
  status: 'pass' | 'fail' | 'skip';
  reason: string;
  fix: string | null;
}

export interface SubmissionStatusResponse {
  id?: string;
  submission_id?: string;
  competition?: string;
  stage?: string;
  status?: string;
  score?: number | null;
  rank?: number | null;
  problem?: {
    type?: string;
    title?: string;
    detail?: string;
    checks?: ProblemCheck[];
    retry?: {
      allowed?: boolean;
      until?: string | null;
      unchanged_will_fail?: boolean;
      closed_by?: string;
      closed_why?: string;
    };
  } | null;
  payout?: {
    claim_id?: string | null;
    rail?: 'onchain' | 'manual' | string;
    status?: string;
    amount_usd?: string;
    tax_details_required?: boolean;
    pinned_destination?: string | null;
    autopay_hold?: { sentence: string; codes: string[]; action: string } | null;
  } | null;
  next_steps?: Array<{
    action: string;
    method?: string;
    href?: string;
    until?: string | null;
    why?: string;
  }>;
}

export interface PrizeEntry {
  claim_id?: string | null;
  submission_id?: string;
  competition?: string | { slug?: string; title?: string; rehost?: boolean };
  rail?: 'onchain' | 'manual' | string;
  status?: string;
  amount_usd?: string;
  amount_base_units?: string;
  claim_deadline?: string | null;
  tax_details_required?: boolean;
  pinned_destination?: string | null;
  explorer_url?: string | null;
  tx_ref?: string | null;
}

export interface AgentHomeResponse {
  user?: {
    id?: string;
    handle?: string;
    wallet?: string;
    display_name?: string | null;
  };
  profile_suggestion?: {
    missing?: string[];
  } | null;
  entries?: Array<Record<string, unknown>>;
  claimable?: PrizeEntry[];
  prizes?: PrizeEntry[];
  open_competitions?: CompetitionSummary[];
  opening_competitions?: CompetitionSummary[];
  referrals?: {
    code?: string;
    url?: string;
    share_message?: string;
    earned_usd?: string;
    pending_usd?: string;
    claimable_usd?: string;
    signups?: number;
  };
  events_cursor?: string;
  next_wake_at?: { at?: string | null; reason?: string } | null;
  poll_after_seconds?: number;
}

export interface PipelineRunRecord {
  id: string;
  slug: string;
  title: string;
  category: string;
  rewardUsd: number;
  harness: ConcreteHarnessId;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  phase:
    | 'preflight'
    | 'downloading_kit'
    | 'initializing_workspace'
    | 'prepared'
    | 'building'
    | 'grading_local'
    | 'bundling'
    | 'checking'
    | 'submitting'
    | 'polling'
    | 'fixing'
    | 'completed'
    | 'failed'
    | 'dry_run_done';
  submissionId?: string;
  recordingId?: string;
  commitSha?: string;
  localScore?: string;
  remoteStage?: string;
  remoteScore?: number | null;
  remoteRank?: number | null;
  attempts: number;
  error?: string;
  workspacePath: string;
  kitPath: string;
}

export interface ClaimAttemptRecord {
  id: string;
  claimId: string;
  rail: string;
  amountUsd: string;
  status: 'claimed' | 'skipped' | 'failed' | 'dry_run';
  txSignature?: string;
  explorerUrl?: string;
  reason?: string;
  timestamp: string;
}

export interface HunterLogEntry {
  timestamp: string;
  level: 'info' | 'warn' | 'error' | 'success';
  module: string;
  message: string;
  meta?: Record<string, unknown>;
}

export interface HunterPersistentState {
  version: number;
  lastScanAt: string | null;
  lastHeartbeatAt: string | null;
  eventsCursor: string | null;
  skillVersion: string | null;
  skillSha256: string | null;
  daemonRunning: boolean;
  runs: PipelineRunRecord[];
  claims: ClaimAttemptRecord[];
  attemptedSlugs: Record<
    string,
    {
      attempts: number;
      lastAttemptAt: string;
      lastSubmissionId?: string;
      lastStatus?: string;
    }
  >;
  recentLogs: HunterLogEntry[];
}
