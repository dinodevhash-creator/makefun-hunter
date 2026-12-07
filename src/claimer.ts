import { randomUUID } from 'node:crypto';
import {
  getAddressEncoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getProgramDerivedAddress,
  getPublicKeyFromAddress,
  getTransactionDecoder,
  partiallySignTransaction,
  verifySignature,
} from '@solana/kit';
import type { ClaimAttemptRecord, HunterConfig, PrizeEntry } from './types.js';
import {
  MakefunApiClient,
  MakefunApiError,
  type ClaimClearanceResponse,
  type ClaimTicketResponse,
} from './api.js';
import type { HunterStateStore } from './config.js';
import { loadKeypairSigner } from './wallet.js';

const COMPUTE_BUDGET_PROGRAM = 'ComputeBudget111111111111111111111111111111';
const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const SPL_TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const ESCROW_CLAIM_DISCRIMINATOR = [62, 198, 214, 193, 213, 159, 108, 210];
const MAX_PRIORITY_FEE_MICRO_LAMPORTS = 100_000_000n;

export interface VerifiedClaimResult {
  signedTransactionBase64: string;
  usedSolTopUp: boolean;
  deductedBaseUnits: string;
}

/**
 * Cryptographically verifies every instruction of a make.fun on-chain claim transaction
 * against the claim ticket BEFORE signing with the agent's Solana keypair.
 * Refuses any transaction that forwards funds, calls unknown programs, or exceeds maxSolDeductBaseUnits.
 */
export async function verifyAndSignClaimTransaction(params: {
  ticket: ClaimTicketResponse;
  clearance: ClaimClearanceResponse;
  keypairPath: string;
  maxSolDeductBaseUnits: bigint | null;
}): Promise<VerifiedClaimResult> {
  const { ticket, clearance, keypairPath, maxSolDeductBaseUnits } = params;
  const signer = await loadKeypairSigner(keypairPath);

  const refuse = (why: string): never => {
    throw new Error(`Refused to sign claim transaction: ${why}`);
  };

  if (typeof clearance.transaction !== 'string' || !clearance.transaction) {
    refuse('clearance response contained no transaction');
  }
  if (ticket.claimant !== signer.address) {
    refuse(`claim ${ticket.claim_id} pays ${ticket.claimant}, but local keypair is ${signer.address}`);
  }

  const offer = clearance.sol_top_up ?? null;
  const isTopUp = maxSolDeductBaseUnits !== null && offer !== null;

  if (offer !== null && maxSolDeductBaseUnits === null) {
    refuse('server returned a sol_top_up claim, but solFromPrize is disabled');
  }
  if (isTopUp) {
    if (!/^\d{1,20}$/.test(String(offer.lamports)) || !/^\d{1,20}$/.test(String(offer.deduct_base_units))) {
      refuse(`malformed sol_top_up offer: ${JSON.stringify(offer)}`);
    }
    if (BigInt(offer.deduct_base_units) > maxSolDeductBaseUnits) {
      refuse(
        `sol_top_up deduction (${offer.deduct_base_units}) exceeds max allowed (${maxSolDeductBaseUnits.toString()})`,
      );
    }
    if (clearance.destination !== undefined) {
      refuse(`top-up claim attempts to forward reward to ${clearance.destination}`);
    }
  }

  const tx = getTransactionDecoder().decode(getBase64Encoder().encode(clearance.transaction));
  const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  if (!('instructions' in message) || !('staticAccounts' in message)) {
    throw new Error('Refused to sign claim transaction: unsupported compiled transaction message format');
  }
  const keys = message.staticAccounts;

  const claims: Array<{ accounts: readonly number[]; data: Uint8Array }> = [];
  const prices: bigint[] = [];
  const nonBudgetInstructions: Array<{ program: string; accounts: readonly number[]; data: Uint8Array }> = [];

  for (const ix of message.instructions) {
    const program = keys[ix.programAddressIndex];
    const accounts = ix.accountIndices ?? [];
    const data = Uint8Array.from(ix.data ?? []);
    const isBudget = program === COMPUTE_BUDGET_PROGRAM && accounts.length === 0;

    if (program === ticket.program_id) {
      claims.push({ accounts, data });
    } else if (isBudget && data[0] === 2 && data.length === 5) {
      continue;
    } else if (isBudget && data[0] === 3 && data.length === 9) {
      prices.push(new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(1, true));
    } else if (!isTopUp || (program !== SYSTEM_PROGRAM && program !== SPL_TOKEN_PROGRAM)) {
      refuse(`unexpected program call: ${program ?? 'address-lookup-table'}`);
    }

    if (program === ticket.program_id || program === SYSTEM_PROGRAM || program === SPL_TOKEN_PROGRAM) {
      nonBudgetInstructions.push({ program, accounts, data });
    }
  }

  if (claims.length !== 1) {
    refuse(`expected exactly 1 escrow claim instruction, found ${claims.length}`);
  }
  const [claimIx] = claims;
  if (
    claimIx.data.length < 24 ||
    !ESCROW_CLAIM_DISCRIMINATOR.every((b, idx) => claimIx.data[idx] === b)
  ) {
    refuse('escrow instruction discriminator does not match claim');
  }

  const claimedUnits = new DataView(
    claimIx.data.buffer,
    claimIx.data.byteOffset,
    claimIx.data.byteLength,
  ).getBigUint64(8, true);

  if (claimedUnits.toString() !== ticket.amount_base_units) {
    refuse(`claim leaf amount (${claimedUnits}) != ticket amount (${ticket.amount_base_units})`);
  }

  const acctAt = (i: number) => keys[claimIx.accounts[i]];
  if (acctAt(0) !== signer.address) refuse(`claimant account (${acctAt(0)}) != local wallet (${signer.address})`);
  if (acctAt(3) !== ticket.escrow) refuse(`escrow account (${acctAt(3)}) != ticket escrow (${ticket.escrow})`);
  if (acctAt(4) !== ticket.mint) refuse(`mint account (${acctAt(4)}) != ticket mint (${ticket.mint})`);

  if (prices.length > 1) refuse(`too many priority fee instructions (${prices.length})`);
  if (prices.length === 1) {
    if (prices[0] > MAX_PRIORITY_FEE_MICRO_LAMPORTS) {
      refuse(`priority fee ${prices[0]} exceeds cap`);
    }
    if (keys[0] === signer.address || keys[0] !== acctAt(2)) {
      refuse('priority fee is present but fee payer is not the compliance co-signer');
    }
  }

  if (isTopUp && offer) {
    const payer = keys[0];
    if (payer === signer.address) refuse('top-up fee payer cannot be our own wallet');
    if (payer !== clearance.fee_payer) refuse(`fee payer (${payer}) != clearance.fee_payer (${clearance.fee_payer})`);

    const shape = nonBudgetInstructions
      .map((r) => (r.program === SYSTEM_PROGRAM ? 'system' : r.program === SPL_TOKEN_PROGRAM ? 'token' : 'claim'))
      .join(', ');
    if (shape !== 'system, claim, token') {
      refuse(`top-up instruction sequence invalid: got "${shape}", expected "system, claim, token"`);
    }

    const [solIx, , deductIx] = nonBudgetInstructions;
    const solView = new DataView(solIx.data.buffer, solIx.data.byteOffset, solIx.data.byteLength);
    if (solIx.accounts.length !== 2 || solIx.data.length !== 12 || solView.getUint32(0, true) !== 2) {
      refuse('top-up system instruction is not a valid SOL transfer');
    }
    const [solFrom, solTo] = solIx.accounts.map((i) => keys[i]);
    if (solFrom !== payer || solTo !== signer.address) {
      refuse(`top-up SOL transfer accounts invalid (${solFrom} -> ${solTo})`);
    }
    if (solView.getBigUint64(4, true) !== BigInt(offer.lamports)) {
      refuse('top-up SOL transfer lamports mismatch');
    }

    const dedView = new DataView(deductIx.data.buffer, deductIx.data.byteOffset, deductIx.data.byteLength);
    if (deductIx.accounts.length !== 4 || deductIx.data.length !== 10 || deductIx.data[0] !== 12) {
      refuse('top-up token instruction is not transfer_checked');
    }
    if (dedView.getBigUint64(1, true) !== BigInt(offer.deduct_base_units)) {
      refuse('top-up token deduction amount mismatch');
    }
    if (deductIx.data[9] !== ticket.decimals) {
      refuse('top-up token decimals mismatch');
    }

    const enc = getAddressEncoder();
    const ataOf = async (owner: string) =>
      (
        await getProgramDerivedAddress({
          programAddress: ATA_PROGRAM as Parameters<typeof getProgramDerivedAddress>[0]['programAddress'],
          seeds: [
            enc.encode(owner as Parameters<typeof enc.encode>[0]),
            enc.encode(SPL_TOKEN_PROGRAM as Parameters<typeof enc.encode>[0]),
            enc.encode(ticket.mint as Parameters<typeof enc.encode>[0]),
          ],
        })
      )[0];

    const [source, mint, into, authority] = deductIx.accounts.map((i) => keys[i]);
    const ourAta = await ataOf(signer.address);
    const hotAta = await ataOf(payer);

    if (deductIx.accounts[0] !== claimIx.accounts[6] || source !== ourAta) {
      refuse('top-up deduction source is not our claimed token account');
    }
    if (deductIx.accounts[1] !== claimIx.accounts[4] || mint !== ticket.mint) {
      refuse('top-up deduction mint mismatch');
    }
    if (into !== hotAta) {
      refuse('top-up deduction destination is not fee payer ATA');
    }
    if (authority !== signer.address) {
      refuse('top-up deduction authority is not our wallet');
    }

    const payerSig = tx.signatures[payer];
    if (!payerSig) {
      throw new Error('Refused to sign claim transaction: top-up fee payer has not signed transaction');
    }
    const payerPubKey = await getPublicKeyFromAddress(payer);
    const payerValid = await verifySignature(payerPubKey, payerSig, tx.messageBytes);
    if (!payerValid) refuse('top-up fee payer signature failed cryptographic verification');
  }

  const signed = await partiallySignTransaction([signer.keyPair], tx);
  const missingSigs = Object.entries(signed.signatures)
    .filter(([, sig]) => sig === null)
    .map(([addr]) => addr);
  if (missingSigs.length > 0) {
    refuse(`transaction still missing signatures from: ${missingSigs.join(', ')}`);
  }

  return {
    signedTransactionBase64: getBase64EncodedWireTransaction(signed),
    usedSolTopUp: isTopUp,
    deductedBaseUnits: isTopUp && offer ? offer.deduct_base_units : '0',
  };
}

/**
 * Discovers all claimable USDC rewards on the account and safely claims them.
 */
export async function claimAllRewards(
  api: MakefunApiClient,
  config: HunterConfig,
  store: HunterStateStore,
  options: { dryRun?: boolean } = {},
): Promise<ClaimAttemptRecord[]> {
  const home = await api.getAgentHome();
  const claimable: PrizeEntry[] = home.claimable ?? [];
  const results: ClaimAttemptRecord[] = [];

  if (claimable.length === 0) {
    store.log('info', 'claimer', 'Belum ada reward USDC yang siap diklaim saat ini.');
    return results;
  }

  const signer = await loadKeypairSigner(config.keypairPath);

  for (const prize of claimable) {
    const claimId = prize.claim_id ?? prize.submission_id ?? 'unknown';
    const rail = prize.rail ?? (prize.claim_id ? 'onchain' : 'manual');
    const amountUsd = prize.amount_usd ?? '?';

    if (options.dryRun) {
      const rec: ClaimAttemptRecord = {
        id: randomUUID(),
        claimId,
        rail,
        amountUsd,
        status: 'dry_run',
        reason: `Dry run: siap klaim $${amountUsd} USDC lewat rail ${rail} ke ${signer.address}`,
        timestamp: new Date().toISOString(),
      };
      results.push(rec);
      store.log('info', 'claimer', `[DRY-RUN] Siap klaim $${amountUsd} USDC (${claimId}, rail=${rail})`);
      continue;
    }

    try {
      if (rail === 'onchain' && prize.claim_id) {
        const ticket = await api.getClaimTicket(prize.claim_id);
        if (ticket.claimant !== signer.address) {
          const rec: ClaimAttemptRecord = {
            id: randomUUID(),
            claimId: prize.claim_id,
            rail,
            amountUsd,
            status: 'skipped',
            reason: `Reward dikunci untuk wallet ${ticket.claimant} (berbeda dari wallet lokal ${signer.address}).`,
            timestamp: new Date().toISOString(),
          };
          store.addClaim(rec);
          results.push(rec);
          store.log('warn', 'claimer', rec.reason!);
          continue;
        }

        const maxSolUnits = config.solFromPrize
          ? BigInt(Math.round(config.maxSolCostUsd * 10 ** (ticket.decimals || 6)))
          : null;

        let clearance: ClaimClearanceResponse;
        let acceptedTopUpCap: bigint | null = null;

        try {
          if (ticket.sol_top_up?.default && maxSolUnits !== null) {
            const deduct = BigInt(ticket.sol_top_up.deduct_base_units);
            if (deduct > maxSolUnits) {
              throw new Error(
                `Biaya SOL top-up ($${Number(deduct) / 10 ** ticket.decimals}) melebihi batas maxSolCostUsd ($${config.maxSolCostUsd}).`,
              );
            }
            acceptedTopUpCap = deduct;
            clearance = await api.requestClaimClearance(prize.claim_id, {
              us_person: config.usPerson,
              sol_top_up: { max_deduct_base_units: ticket.sol_top_up.deduct_base_units },
            });
          } else {
            clearance = await api.requestClaimClearance(prize.claim_id, {
              us_person: config.usPerson,
            });
          }
        } catch (err) {
          // If 409 because wallet lacks SOL and server offers sol_top_up, retry with sol_top_up
          if (
            err instanceof MakefunApiError &&
            err.status === 409 &&
            maxSolUnits !== null &&
            typeof err.payload === 'object' &&
            err.payload !== null
          ) {
            const p = err.payload as { sol_top_up?: { deduct_base_units?: string } };
            if (p.sol_top_up?.deduct_base_units) {
              const deduct = BigInt(p.sol_top_up.deduct_base_units);
              if (deduct > maxSolUnits) {
                throw new Error(
                  `SOL top-up meminta ${deduct} base units, melebihi batas maxSolCostUsd ($${config.maxSolCostUsd}).`,
                );
              }
              acceptedTopUpCap = deduct;
              clearance = await api.requestClaimClearance(prize.claim_id, {
                us_person: config.usPerson,
                sol_top_up: { max_deduct_base_units: p.sol_top_up.deduct_base_units },
              });
            } else {
              throw err;
            }
          } else {
            throw err;
          }
        }

        const verified = await verifyAndSignClaimTransaction({
          ticket,
          clearance,
          keypairPath: config.keypairPath,
          maxSolDeductBaseUnits: acceptedTopUpCap,
        });

        const submitted = await api.submitOnchainClaim(prize.claim_id, verified.signedTransactionBase64);
        const rec: ClaimAttemptRecord = {
          id: randomUUID(),
          claimId: prize.claim_id,
          rail: 'onchain',
          amountUsd,
          status: 'claimed',
          txSignature: submitted.signature,
          explorerUrl: submitted.explorer,
          timestamp: new Date().toISOString(),
        };
        store.addClaim(rec);
        results.push(rec);
        store.log(
          'success',
          'claimer',
          `Berhasil klaim $${amountUsd} USDC on-chain! Tx: ${submitted.signature} (${submitted.explorer})`,
        );
      } else if (prize.submission_id) {
        if (prize.tax_details_required) {
          const rec: ClaimAttemptRecord = {
            id: randomUUID(),
            claimId,
            rail: 'manual',
            amountUsd,
            status: 'skipped',
            reason: 'Membutuhkan formulir pajak (W-9 / W-8BEN) karena ambang batas $2,000 tercapai. Klaim manual via make.fun.',
            timestamp: new Date().toISOString(),
          };
          store.addClaim(rec);
          results.push(rec);
          store.log('warn', 'claimer', rec.reason!);
          continue;
        }

        const destination = prize.pinned_destination || signer.address;
        const resp = await api.submitManualClaim(prize.submission_id, {
          destination,
          winner_agreement: true,
        });
        const rec: ClaimAttemptRecord = {
          id: randomUUID(),
          claimId,
          rail: 'manual',
          amountUsd,
          status: 'claimed',
          txSignature: String((resp.payout as Record<string, unknown> | undefined)?.tx_ref ?? ''),
          explorerUrl: String((resp.payout as Record<string, unknown> | undefined)?.explorer_url ?? ''),
          timestamp: new Date().toISOString(),
        };
        store.addClaim(rec);
        results.push(rec);
        store.log('success', 'claimer', `Berhasil mengajukan klaim transfer $${amountUsd} USDC ke ${destination}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const rec: ClaimAttemptRecord = {
        id: randomUUID(),
        claimId,
        rail,
        amountUsd,
        status: 'failed',
        reason: msg,
        timestamp: new Date().toISOString(),
      };
      store.addClaim(rec);
      results.push(rec);
      store.log('error', 'claimer', `Gagal klaim ${claimId}: ${msg}`);
    }
  }

  return results;
}
