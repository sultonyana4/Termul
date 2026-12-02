import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TERMUL_MAINNET } from '../../supabase/functions/_shared/termul-mainnet.js';
import { arcReadFailure, deploymentKey, readArc, setArcDeploymentStore } from '../../src/arc-read.js';
import { verifyManagedDeployment } from './managed-preflight.js';
import { applyEvidence, arcInvoiceEvidence, displayInvoiceEvidence } from './arc-invoice-evidence.js';

export function openArcIndex(path, arc, { criticalClient = arc, network = TERMUL_MAINNET } = {}) {
  const identity = deploymentKey(network);
  const start = Number(network.deploymentBlock);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  chmodSync(path, 0o600);
  db.exec(`
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS deployment_proofs (identity TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS index_state (identity TEXT PRIMARY KEY, next_block INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS index_tail (
      identity TEXT PRIMARY KEY, from_block INTEGER NOT NULL, to_block INTEGER NOT NULL, details TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS invoice_history (
      identity TEXT NOT NULL, merchant TEXT NOT NULL, invoice_id TEXT NOT NULL,
      block_number INTEGER NOT NULL, details TEXT NOT NULL, PRIMARY KEY (identity,merchant,invoice_id)
    );
  `);
  const store = {
    hasDeployment: key => Boolean(db.prepare('SELECT 1 FROM deployment_proofs WHERE identity=?').get(key)),
    saveDeployment: key => db.prepare('INSERT OR IGNORE INTO deployment_proofs VALUES (?)').run(key),
  };
  setArcDeploymentStore(arc, store);
  setArcDeploymentStore(criticalClient, store);
  db.prepare('INSERT OR IGNORE INTO index_state VALUES (?,?)').run(identity, start);
  const cursor = () => db.prepare('SELECT next_block FROM index_state WHERE identity=?').get(identity).next_block;
  const find = db.prepare('SELECT details FROM invoice_history WHERE identity=? AND merchant=? AND invoice_id=?');
  const cached = (merchant, id) => JSON.parse(find.get(identity, merchant, id)?.details ?? 'null');
  const tail = () => db.prepare('SELECT * FROM index_tail WHERE identity=?').get(identity);
  const recentEvents = (recent, next) => recent ? JSON.parse(recent.details).filter(event => event.block >= next) : [];
  const get = (merchant, id) => recentEvents(tail(), cursor())
    .filter(event => event.merchant === merchant && event.invoiceId === id)
    .reduce(applyEvidence, cached(merchant, id));
  let target, targetAt = 0, pending, issue, afterError = 0, range = 9999;
  const endpointError = error => arcReadFailure(error) === 'rate-limit' || /rate-limiting/.test(error?.message)
    ? 'rate-limited' : 'unavailable';
  const read = request => readArc(request);

  const evidence = arcInvoiceEvidence(arc, network, read);
  async function readEvidence(from, to) {
    const records = [];
    for (const log of await evidence.readLogs(from, to)) records.push(await evidence.proof(log));
    return records;
  }

  function commit(from, to, records) {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (cursor() === from) {
        for (const event of records) {
          const { kind, merchant, invoiceId, block, amountBase, expiresAt } = event;
          const row = cached(merchant, invoiceId);
          if (kind === 'create' ? row !== null : !row || row.state !== 'open' || row.amountBase !== amountBase || row.expiresAt !== expiresAt) {
            throw new Error('Arc invoice events are inconsistent with the indexed history.');
          }
          const detail = applyEvidence(row, event);
          db.prepare('INSERT OR REPLACE INTO invoice_history VALUES (?,?,?,?,?)').run(identity, merchant, invoiceId, block, JSON.stringify(detail));
        }
        db.prepare('UPDATE index_state SET next_block=? WHERE identity=?').run(to + 1, identity);
      }
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  async function sync(pages = 6) {
    if (pending) return pending;
    if (afterError > Date.now() || (target !== undefined && cursor() > target && Date.now() - targetAt < 10_000)) return;
    pending = (async () => {
      try {
        if ((await verifyManagedDeployment(arc, network)).status !== 'verified') throw new Error('Arc deployment verification failed.');
        const head = await read(() => arc.getBlock({ blockTag: 'finalized' }));
        if (typeof head.number !== 'bigint' || head.number < network.deploymentBlock) throw new Error('Invalid finalized Arc head.');
        target = Number(head.number); targetAt = Date.now();
        for (let step = 0, attempts = 0; step < pages && attempts < pages + 4 && cursor() <= target; attempts++) {
          const from = cursor();
          const recent = tail();
          try {
            if ((!recent || from > recent.to_block) && target - from + 1 > range * 2 && step < pages - 1) {
              const recentStart = target - range + 1;
              const records = await readEvidence(recentStart, target);
              db.prepare('INSERT OR REPLACE INTO index_tail VALUES (?,?,?,?)').run(identity, recentStart, target, JSON.stringify(records));
            } else if (recent && from >= recent.from_block && from <= recent.to_block) {
              // All events in the staged interval already have canonical receipts.
              const to = Math.min(recent.to_block, target);
              commit(from, to, recentEvents(recent, from).filter(event => event.block <= to));
            } else {
              const beforeTail = recent && from < recent.from_block ? recent.from_block - 1 : target;
              const to = Math.min(from + range - 1, target, beforeTail);
              commit(from, to, await readEvidence(from, to));
            }
            step++;
          } catch (error) {
            if (arcReadFailure(error) !== 'range' || range < 2) throw error;
            range = Math.floor(range / 2);
          }
        }
        issue = undefined;
      } catch (error) { issue = endpointError(error); afterError = Date.now() + 8000; }
    })();
    try { await pending; } finally { pending = null; }
  }

  function snapshot(merchant) {
    const next = cursor();
    const status = issue ? next === start ? 'unavailable' : 'stale'
      : target === undefined ? next === start ? 'indexing' : 'stale'
      : next <= target ? 'indexing' : 'current';
    const recent = tail();
    const owner = merchant.toLowerCase();
    const rows = new Map(db.prepare('SELECT details FROM invoice_history WHERE identity=? AND merchant=? ORDER BY block_number DESC')
      .all(identity, owner).map(({ details }) => { const row = JSON.parse(details); return [row.invoiceId, row]; }));
    for (const event of recentEvents(recent, next)) if (event.merchant === owner) rows.set(event.invoiceId, applyEvidence(rows.get(event.invoiceId), event));
    return { status, issue, throughBlock: next - 1, targetBlock: target, coverageStarted: next > start || Boolean(recent),
      ...(recent && next < recent.from_block && { recentFromBlock: recent.from_block, recentThroughBlock: recent.to_block }),
      invoices: [...rows.values()].sort((a,b) => (b.paidAt ?? b.createdAt ?? '').localeCompare(a.paidAt ?? a.createdAt ?? '')).map(row => displayInvoiceEvidence(row, network)),
    };
  }

  return { sync, snapshot, get, close: () => db.close() };
}
