import { randomUUID, timingSafeEqual } from 'node:crypto';
import { TERMUL_MAINNET as network } from '../supabase/functions/_shared/termul-mainnet.js';
import { arcInvoiceEvidence, displayInvoiceEvidence } from '../experiments/circle-wallet-poc/arc-invoice-evidence.js';
import { verifyManagedDeployment } from '../experiments/circle-wallet-poc/managed-preflight.js';
import { arcReadFailure } from '../src/arc-read.js';
import { arcBrowserIdentity, arcJson, boundedJson } from './arc-rpc-api.js';

const maxRanges = 4;
const maxProofs = 8;
const maxRangeBlocks = 9999;
const startBlock = Number(network.deploymentBlock);

export function createArcHistoryWorker({ db, arc, now = Date.now, evidence,
  verify = options => verifyManagedDeployment(arc, network, options) }) {
  return async () => {
    const lease = randomUUID();
    const state = await db.rpc('termul_arc_history_claim', { p_lease: lease });
    if (!state) return { busy: true };
    const deadline = now() + 48_000;
    const scanner = evidence ?? arcInvoiceEvidence(arc, network, async request => {
      if (now() >= deadline) throw new Error('The history run reached its work budget.');
      return request();
    });
    let ranges = 0;
    let proofs = 0;
    let issue = null;
    const advance = async (recent, block, log = -1, event = null) => {
      if (!await db.rpc('termul_arc_history_advance', {
        p_lease: lease, p_recent: recent, p_block: block, p_log: log, p_event: event,
      })) throw new Error('The Arc history lease expired.');
    };
    try {
      const deployment = await verify({ historicalVerified: state.historical_verified });
      if (deployment.status !== 'verified') throw new Error('Arc history deployment verification failed.');
      const head = await arc.getBlock({ blockTag: 'finalized' });
      if (typeof head.number !== 'bigint' || head.number < network.deploymentBlock || head.number > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error('Arc finalized history head is invalid.');
      }
      const target = Number(head.number);
      const current = await db.rpc('termul_arc_history_head', { p_lease: lease, p_head: target });
      if (!current) throw new Error('Arc finalized head regressed or the history lease expired.');
      let next = current.next_block;
      let after = current.after_log;
      let recentNext = current.recent_next;
      let recentAfter = current.recent_after_log;
      let recentStart = current.recent_start;
      let width = current.range_width ?? maxRangeBlocks;
      while (ranges < maxRanges && proofs < maxProofs && now() < deadline) {
        if (recentStart !== null && next === recentStart) {
          await advance(false, next);
          next = recentNext;
          after = recentAfter;
          recentStart = null;
        }
        const recent = recentStart !== null && recentNext <= target && (ranges === 0 || next > target);
        const from = recent ? recentNext : next;
        const lastLog = recent ? recentAfter : after;
        const to = Math.min(from + width - 1, recent || recentStart === null ? target : recentStart - 1);
        if (from > to) break;
        ranges++;
        let logs;
        try { logs = await scanner.readLogs(from, to); }
        catch (error) {
          if (arcReadFailure(error) !== 'range' || width <= 1) throw error;
          width = Math.max(1, Math.floor(width / 4));
          // Persist provider range reductions across invocations.
          await db.rpc('termul_arc_history_range', { p_lease: lease, p_width: width });
          continue;
        }
        for (const log of logs) {
          const block = Number(log.blockNumber);
          if (block === from && log.logIndex <= lastLog) continue;
          if (proofs >= maxProofs || now() >= deadline) return { ranges, proofs, target, partial: true };
          proofs++;
          await advance(recent, block, log.logIndex, await scanner.proof(log));
        }
        await advance(recent, to + 1);
        if (recent) { recentNext = to + 1; recentAfter = -1; }
        else { next = to + 1; after = -1; }
      }
      return { ranges, proofs, target, partial: next <= target };
    } catch (error) {
      issue = arcReadFailure(error) === 'rate-limit' ? 'rate-limited' : 'unavailable';
      return { ranges, proofs, issue };
    } finally {
      await db.rpc('termul_arc_history_finish', { p_lease: lease, p_issue: issue });
    }
  };
}

function statusOf(state, now) {
  if (state.issue || !state.checkedAt || now - Date.parse(state.checkedAt) > 150_000) {
    return state.coverageStarted || state.invoices.length ? 'stale' : state.issue ? 'unavailable' : 'indexing';
  }
  return state.throughBlock >= Number(state.targetBlock ?? startBlock) ? 'current' : 'indexing';
}

export function createArcHistoryApi({ store, run, secret, now = Date.now, origin = network.origin }) {
  return async request => {
    if (request.headers.has('authorization')) {
      const actual = Buffer.from(request.headers.get('authorization') ?? '');
      const expected = Buffer.from('Bearer ' + secret);
      if (request.method !== 'POST' || !secret || secret.length < 32 || actual.length !== expected.length
        || !timingSafeEqual(actual, expected)) return arcJson({ error: 'Unavailable.' }, 404);
      try {
        const result = await run();
        return arcJson(result, result.issue ? 503 : 200);
      } catch { return arcJson({ error: 'Arc history indexing is unavailable.' }, 503); }
    }
    const identity = arcBrowserIdentity(request, origin);
    if (!identity) return arcJson({ error: 'Request rejected.' }, 403);
    let input;
    try { input = await boundedJson(request, 1024); } catch { return arcJson({ error: 'Invalid history request.' }, 400); }
    const { merchant, invoiceId = null, after = null } = input ?? {};
    const validId = id => typeof id === 'string' && /^0x[0-9a-f]{64}$/i.test(id);
    if (typeof merchant !== 'string' || !/^0x[0-9a-f]{40}$/i.test(merchant) || (invoiceId !== null && !validId(invoiceId))
      || (after !== null && !validId(after)) || (after && invoiceId)) return arcJson({ error: 'Invalid history request.' }, 400);
    try {
      if (!await store.rate('arc:history:ip:' + identity, 30) || !await store.rate('arc:history:global', 300)) {
        return arcJson({ error: 'Arc history request budget exceeded.' }, 429, 15_000);
      }
      const state = await store.walletDb.rpc('termul_arc_history_read', {
        p_merchant: merchant.toLowerCase(), p_invoice: invoiceId?.toLowerCase() ?? null, p_after: after?.toLowerCase() ?? null,
      });
      const status = statusOf(state, now());
      const { invoices, ...coverage } = state;
      if (invoiceId) return arcJson({ ...coverage, status, invoice: invoices[0] ? displayInvoiceEvidence(invoices[0], network, now()) : null });
      const page = invoices.slice(0, 100);
      return arcJson({ ...coverage, status, next: invoices.length > page.length ? page.at(-1).invoiceId : null,
        invoices: page.map(row => displayInvoiceEvidence(row, network, now())) });
    } catch {
      return arcJson({ error: 'Arc invoice history is temporarily unavailable.' }, 503);
    }
  };
}
