import { DatabaseSync } from 'node:sqlite';
import { chmodSync, closeSync, openSync } from 'node:fs';
import { changedWithdrawalRow, withdrawalConflict, withdrawalRow } from './store.js';

export function openWithdrawalStore(filename) {
  if (filename !== ':memory:') {
    closeSync(openSync(filename, 'a', 0o600));
    chmodSync(filename, 0o600);
  }
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS termul_withdrawals (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, wallet TEXT NOT NULL, version INTEGER NOT NULL,
      active INTEGER NOT NULL, details TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS termul_withdrawal_one_active_wallet ON termul_withdrawals(wallet) WHERE active=1;
  `);
  const get = db.prepare('SELECT details FROM termul_withdrawals WHERE id=? AND owner=? AND wallet=?');
  const list = db.prepare(`SELECT details FROM termul_withdrawals WHERE owner=? AND wallet=?
    AND json_extract(details, '$.phase') <> 'review' ORDER BY active DESC, rowid DESC LIMIT 30`);
  const create = db.prepare('INSERT INTO termul_withdrawals VALUES (?, ?, ?, ?, ?, ?)');
  const update = db.prepare('UPDATE OR IGNORE termul_withdrawals SET version=?, active=?, details=? WHERE id=? AND owner=? AND wallet=? AND version=?');
  return {
    create(record) {
      const next = withdrawalRow(record);
      create.run(next.id, next.owner, next.wallet, next.version, Number(next.active), JSON.stringify(next.details));
    },
    get(wallet, id) {
      const record = get.get(id, wallet.owner, wallet.sender.toLowerCase());
      return record && JSON.parse(record.details);
    },
    history(wallet) {
      return list.all(wallet.owner, wallet.sender.toLowerCase()).map(item => JSON.parse(item.details));
    },
    change(record, fields) {
      const next = changedWithdrawalRow(record, fields);
      if (!update.run(next.version, Number(next.active), JSON.stringify(next.details),
        next.id, next.owner, next.wallet, record.version).changes) throw withdrawalConflict();
      return next.details;
    },
    close: () => db.close(),
  };
}
