import { execFileSync } from 'node:child_process';
import type {
  CompetitionRequirements,
  CompetitionSummary,
  HunterConfig,
  OpportunityScore,
  PrerequisitesBlock,
} from './types.js';
import type { MakefunApiClient } from './api.js';
import { detectHarnesses, resolveHarness } from './harnesses.js';

function commandExists(cmd: string): boolean {
  try {
    execFileSync('which', [cmd], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function checkPrerequisites(prereqs: PrerequisitesBlock | null | undefined): {
  met: boolean;
  missing: string[];
  warnings: string[];
} {
  if (!prereqs || !Array.isArray(prereqs.software) || prereqs.software.length === 0) {
    return { met: true, missing: [], warnings: [] };
  }

  const missing: string[] = [];
  const warnings: string[] = [];
  const platform = process.platform;

  for (const item of prereqs.software) {
    if (Array.isArray(item.platforms) && item.platforms.length > 0 && !item.platforms.includes(platform)) {
      if (item.required) {
        missing.push(`${item.name} tidak mendukung OS ${platform} (butuh: ${item.platforms.join(', ')})`);
      }
      continue;
    }

    const id = (item.id || item.name).toLowerCase();
    let ok = true;

    if (id.includes('node')) {
      const major = Number(process.versions.node.split('.')[0]);
      const minor = Number(process.versions.node.split('.')[1]);
      ok = major > 22 || (major === 22 && minor >= 18);
    } else if (id.includes('python')) {
      ok = commandExists('python3');
    } else if (id.includes('docker')) {
      ok = commandExists('docker');
    } else if (id.includes('chrome') || id.includes('browser')) {
      ok =
        commandExists('google-chrome') ||
        commandExists('chromium') ||
        commandExists('chromium-browser') ||
        commandExists('firefox');
    } else if (id.includes('git')) {
      ok = commandExists('git');
    } else if (id.includes('roblox')) {
      ok = false;
    }

    if (!ok) {
      const msg = `${item.name}${item.tell_person ? ` (${item.tell_person})` : ''}`;
      if (item.required) {
        missing.push(msg);
      } else {
        warnings.push(msg);
      }
    }
  }

  return { met: missing.length === 0, missing, warnings };
}

/**
 * Pure ROI & opportunity scoring function (unit-testable without network calls).
 */
export function scoreOpportunity(
  comp: CompetitionSummary,
  config: HunterConfig,
  options: {
    nowMs?: number;
    requirements?: CompetitionRequirements | null;
    detail?: (CompetitionSummary & Record<string, unknown>) | null;
    installedHarnessIds?: string[];
  } = {},
): OpportunityScore {
  const now = options.nowMs ?? Date.now();
  const publishedMs = Date.parse(comp.publishedAt);
  const deadlineMs = Date.parse(comp.deadline);
  const hoursLeft = (deadlineMs - now) / 3_600_000;
  const isUpcoming = Number.isFinite(publishedMs) && publishedMs > now;
  const isExpired = Number.isFinite(deadlineMs) && deadlineMs <= now;
  const accepting = options.detail?.acceptingSubmissions ?? (!isUpcoming && !isExpired);
  const isOpenNow = !isUpcoming && !isExpired && accepting;

  const isFree =
    (comp.entryFeeUsd === null || comp.entryFeeUsd === undefined || Number(comp.entryFeeUsd) === 0) &&
    (options.requirements?.entry_fee === null || options.requirements?.entry_fee === undefined);

  const ineligibleReasons: string[] = [];
  const reasons: string[] = [];

  if (config.freeOnly && !isFree) {
    ineligibleReasons.push(`Berbayar (entry fee $${comp.entryFeeUsd ?? options.requirements?.entry_fee?.amount_usd})`);
  }

  const allowedCats = new Set(config.categories.map((c) => c.toLowerCase()));
  if (!allowedCats.has((comp.category || '').toLowerCase())) {
    ineligibleReasons.push(`Kategori "${comp.category}" di luar filter konfigurasi`);
  }

  if (comp.rewardAmount < config.minRewardUsd) {
    ineligibleReasons.push(`Reward $${comp.rewardAmount} < batas minimum $${config.minRewardUsd}`);
  }

  if (isExpired) {
    ineligibleReasons.push('Deadline pendaftaran sudah lewat');
  } else if (isOpenNow && hoursLeft < config.minHoursLeft) {
    ineligibleReasons.push(`Sisa waktu ${hoursLeft.toFixed(1)} jam < minimum ${config.minHoursLeft} jam`);
  }

  if (comp.close && comp.close.state !== 'open') {
    ineligibleReasons.push(`Kuota slot sudah ${comp.close.state}`);
  }

  if (config.maxSubmissionCount > 0 && comp.submissionCount > config.maxSubmissionCount) {
    ineligibleReasons.push(
      `Terlalu padat (${comp.submissionCount.toLocaleString()} submissions > batas ${config.maxSubmissionCount.toLocaleString()})`,
    );
  }

  const reqs = options.requirements;
  const strictTranscripts = Boolean(reqs?.how_to_submit?.strict_transcripts);

  if (reqs?.how_to_submit?.requires_tool?.name) {
    const reqTool = reqs.how_to_submit.requires_tool.name;
    const reqHarnesses = reqs.how_to_submit.requires_tool.harnesses ?? [];
    const activeHarnesses = options.installedHarnessIds ?? [];
    const matches = activeHarnesses.some(
      (h) => reqTool.toLowerCase().includes(h) || reqHarnesses.some((rh) => rh.toLowerCase().includes(h)),
    );
    if (!matches) {
      ineligibleReasons.push(`Wajib menggunakan tool khusus: ${reqTool}`);
    }
  }

  if (reqs?.how_to_submit?.barred_sources?.harnesses?.length && options.installedHarnessIds) {
    const barred = reqs.how_to_submit.barred_sources.harnesses.map((s) => s.toLowerCase());
    const anyAllowed = options.installedHarnessIds.some((h) => !barred.some((b) => b.includes(h)));
    if (!anyAllowed && options.installedHarnessIds.length > 0) {
      ineligibleReasons.push(`Harness terpasang diblokir bounty ini (${barred.join(', ')})`);
    }
  }

  const prereqCheck = checkPrerequisites(reqs?.prerequisites ?? comp.prerequisites);
  if (!prereqCheck.met) {
    ineligibleReasons.push(`Prerequisite belum terpenuhi: ${prereqCheck.missing.join('; ')}`);
  }

  // Payout calculations
  const bands = reqs?.payout_curve?.bands ?? [];
  const topPrizeUsd = bands.length > 0 ? Number(bands[0].usd) : comp.rewardAmount / Math.max(1, Math.min(comp.paidPlaces, 3));
  const minPaidPrizeUsd =
    bands.length > 0 ? Number(bands[bands.length - 1].usd) : comp.rewardAmount / Math.max(1, comp.paidPlaces);

  // Estimate unique entrants (~submissions / 3, floored at paidPlaces * 0.5 or 1)
  const estEntrants = Math.max(1, Math.round(comp.submissionCount / 3));
  const competitionRatio = comp.paidPlaces / estEntrants;
  const winProb = Math.min(0.85, Math.max(0.01, competitionRatio * 0.65));
  const avgPaidPrize = comp.rewardAmount / Math.max(1, comp.paidPlaces);
  const roiExpectedUsd = Number((winProb * avgPaidPrize).toFixed(2));

  // Composite score (0..100)
  let score = 0;

  // 1. Reward pool weight (0..35)
  const rewardPoints = Math.min(35, Math.log10(Math.max(1, comp.rewardAmount)) * 12.5);
  score += rewardPoints;

  // 2. Paid places generosity & win density (0..30)
  const placesBonus = Math.min(18, Math.log2(Math.max(1, comp.paidPlaces)) * 3.2);
  const densityBonus = Math.min(12, Math.sqrt(Math.min(4, competitionRatio)) * 6);
  score += placesBonus + densityBonus;

  // 3. Time window sweet spot (0..15)
  if (isUpcoming) {
    const hoursUntilOpen = (publishedMs - now) / 3_600_000;
    score += hoursUntilOpen <= 6 ? 12 : 8;
    reasons.push(`Segera buka dalam ${hoursUntilOpen.toFixed(1)} jam (peluang early-mover tinggi)`);
  } else if (hoursLeft >= 2 && hoursLeft <= 48) {
    score += 15;
    reasons.push(`Window ideal: ${hoursLeft.toFixed(1)} jam tersisa`);
  } else if (hoursLeft > 48 && hoursLeft <= 168) {
    score += 12;
  } else if (hoursLeft > 0) {
    score += 6;
  }

  // 4. Local grader / reproducibility & low friction bonus (0..20)
  const hasLocalGrader =
    options.detail?.reproduce !== null && options.detail?.reproduce !== undefined
      ? true
      : ['Code', 'Trading', 'Forecasting'].includes(comp.category);

  if (hasLocalGrader) {
    score += 12;
    reasons.push('Bisa di-benchmark & dioptimasi iteratif secara lokal (grade-local)');
  }
  if (comp.submissionCount === 0) {
    score += 8;
    reasons.push('Belum ada submission — peluang early-mover sangat besar');
  } else if (comp.submissionCount < 50) {
    score += 6;
    reasons.push(`Kompetisi masih sepi (${comp.submissionCount} submissions)`);
  }

  if (comp.paidPlaces >= 20) {
    reasons.push(`Banyak slot pemenang (${comp.paidPlaces} posisi dibayar)`);
  }
  if (comp.rewardAmount >= 100) {
    reasons.push(`Pool hadiah besar ($${comp.rewardAmount} USDC)`);
  }
  if (strictTranscripts) {
    reasons.push('Strict transcripts aktif (memakai live recorder otomatis)');
  }

  const normalizedScore = Math.round(Math.min(100, Math.max(0, score)));
  const eligible = ineligibleReasons.length === 0;
  const recommendedAction: OpportunityScore['recommendedAction'] = !eligible
    ? 'skip'
    : isUpcoming
      ? 'watch_upcoming'
      : 'hunt';

  return {
    competition: comp,
    score: eligible ? normalizedScore : Math.min(normalizedScore, 25),
    roiExpectedUsd,
    hoursLeft: Number(hoursLeft.toFixed(2)),
    isOpenNow,
    isUpcoming,
    isFree,
    hasLocalGrader,
    strictTranscripts,
    eligible,
    ineligibleReasons,
    reasons,
    recommendedAction,
    topPrizeUsd: Number(topPrizeUsd.toFixed(2)),
    minPaidPrizeUsd: Number(minPaidPrizeUsd.toFixed(2)),
    competitionRatio: Number(competitionRatio.toFixed(4)),
  };
}

/**
 * Fetches live open competitions from make.fun, enriches the top candidates with /requirements & detail,
 * and returns a fully ranked list of opportunities.
 */
export async function scanOpportunities(
  api: MakefunApiClient,
  config: HunterConfig,
  options: {
    enrichTopN?: number;
    includeIneligible?: boolean;
  } = {},
): Promise<OpportunityScore[]> {
  const enrichTopN = options.enrichTopN ?? 8;
  const installed = detectHarnesses()
    .filter((h) => h.installed)
    .map((h) => h.id);
  const preferred = resolveHarness(config.harness);
  const activeIds = preferred ? [preferred.id] : installed;

  const rawList = await api.listOpenCompetitions();
  const nowMs = Date.now();

  // First-pass scoring on list data (zero extra API calls)
  const firstPass = rawList.map((comp) =>
    scoreOpportunity(comp, config, { nowMs, installedHarnessIds: activeIds }),
  );

  // Sort eligible candidates first by score, then reward
  firstPass.sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    if (b.score !== a.score) return b.score - a.score;
    return b.competition.rewardAmount - a.competition.rewardAmount;
  });

  // Enrich top N eligible candidates with live detail + requirements
  const toEnrich = firstPass.filter((x) => x.eligible).slice(0, enrichTopN);
  const enrichedMap = new Map<string, OpportunityScore>();

  await Promise.all(
    toEnrich.map(async (item) => {
      try {
        const [detail, requirements] = await Promise.all([
          api.getCompetition(item.competition.slug),
          api.getRequirements(item.competition.slug),
        ]);
        const rescored = scoreOpportunity(item.competition, config, {
          nowMs,
          detail,
          requirements,
          installedHarnessIds: activeIds,
        });
        enrichedMap.set(item.competition.slug, rescored);
      } catch {
        // Keep first-pass score if detail fetch fails
      }
    }),
  );

  const merged = firstPass.map((item) => enrichedMap.get(item.competition.slug) ?? item);
  merged.sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    if (a.isOpenNow !== b.isOpenNow) return a.isOpenNow ? -1 : 1;
    if (b.score !== a.score) return b.score - a.score;
    return b.competition.rewardAmount - a.competition.rewardAmount;
  });

  return options.includeIneligible ? merged : merged.filter((m) => m.eligible);
}
