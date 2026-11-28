import { reject } from './arc.js';

const table = 'termul_withdrawals';
const active = phase => ['awaiting', 'pending', 'uncertain'].includes(phase);
const scope = wallet => ({ owner: wallet.owner, wallet: wallet.sender.toLowerCase() });
export const withdrawalRow = details => ({ id: details.id, ...scope(details),
  version: details.version, active: active(details.phase), details });
export const changedWithdrawalRow = (record, fields) => withdrawalRow({ ...record, ...fields, version: record.version + 1 });
export const withdrawalConflict = () => reject(409, 'A withdrawal is active or its status changed. Check withdrawal history.');

export function hostedWithdrawalStore(db) {
  return {
    create: record => db.insert(table, withdrawalRow(record)),
    async get(wallet, id) {
      const [result] = await db.read(table, { ...scope(wallet), id }, 'details', 1);
      return result?.details;
    },
    async history(wallet) {
      const rows = await db.read(table, { ...scope(wallet), 'details->>phase': { operator: 'neq', value: 'review' } }, 'details', 30, 'active.desc,created_at.desc,id.desc');
      return rows.map(item => item.details);
    },
    async change(record, fields) {
      const next = changedWithdrawalRow(record, fields);
      try {
        const result = await db.update(table, { id: record.id, ...scope(record), version: record.version }, next, true);
        if (!result?.[0]) throw withdrawalConflict();
        return result[0].details;
      } catch (error) {
        if (error.httpStatus === 409) throw withdrawalConflict();
        throw error;
      }
    },
  };
}
