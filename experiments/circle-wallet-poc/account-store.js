import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export function openAccountStore(path, now = Date.now) {
  closeSync(openSync(path, 'a', 0o600));
  const db = new DatabaseSync(path);
  db.exec(`
    pragma busy_timeout = 5000;
    create table if not exists accounts (
      id text primary key, handle_hash text unique not null, previous_handle_hash text,
      version integer not null, idle_until integer not null, absolute_until integer not null,
      revoked integer not null default 0, state text not null
    );
    create table if not exists credential_claims (token_hash text primary key, expires_at integer not null);
    create table if not exists external_proofs (
      token_hash text primary key, address text not null, verified_at integer not null, expires_at integer not null
    );
    create index if not exists account_expiry on accounts(idle_until);
  `);
  const get = db.prepare('select * from accounts where handle_hash = ? and revoked = 0');
  const insert = db.prepare('insert into accounts(id,handle_hash,version,idle_until,absolute_until,state) values(?,?,?,?,?,?)');
  const change = db.prepare(`
    update accounts set handle_hash = ?, previous_handle_hash = case when handle_hash <> ? then handle_hash else previous_handle_hash end,
      version = version + 1, idle_until = max(idle_until, min(?, absolute_until, ?)), state = ?
    where id = ? and version = ? and handle_hash = ? and revoked = 0 and idle_until > ? and absolute_until > ?
  `);
  const revoke = db.prepare(`
    update accounts set revoked = 1, version = version + 1, state = '{}'
    where (handle_hash = ? or previous_handle_hash = ?) and revoked = 0 and json_extract(state,'$.csrfHash') = ?
  `);
  const touch = db.prepare(`
    update accounts set idle_until = max(idle_until, min(absolute_until, ?))
    where handle_hash = ? and revoked = 0 and idle_until > ? and absolute_until > ?
  `);
  const cleanup = db.prepare('delete from accounts where idle_until <= ?');
  const addClaim = db.prepare('insert or ignore into credential_claims values(?,?)');
  const clearClaims = db.prepare('delete from credential_claims where expires_at <= ?');
  function withClaim(claim, deadline, mutate) {
    db.exec('begin immediate');
    try {
      const changed = (!claim || (deadline > now() && addClaim.run(claim, deadline).changes === 1)) && mutate();
      db.exec(changed ? 'commit' : 'rollback');
      return changed;
    } catch (error) {
      db.exec('rollback');
      throw error;
    }
  }
  const proofGet = db.prepare('select address, verified_at AS verifiedAt, expires_at AS expiresAt from external_proofs where token_hash = ?');
  const proofPut = db.prepare('insert into external_proofs values(?,?,?,?)');
  const proofDelete = db.prepare('delete from external_proofs where token_hash = ?');
  const proofCleanup = db.prepare('delete from external_proofs where expires_at <= ?');
  const proofCount = db.prepare('select count(*) as count from external_proofs');
  return {
    externalProofs: {
      prune: time => proofCleanup.run(time),
      count: () => proofCount.get().count,
      get: token => proofGet.get(token),
      set: (token, proof) => proofPut.run(token, proof.address, proof.verifiedAt, proof.expiresAt),
      delete: token => proofDelete.run(token),
    },
    get(handle) {
      const row = get.get(handle);
      return row && { ...row, state: JSON.parse(row.state) };
    },
    cleanup() {
      const tick = now();
      cleanup.run(tick);
      clearClaims.run(tick);
    },
    insert(row, claim, deadline) {
      cleanup.run(now());
      clearClaims.run(now());
      return withClaim(claim, deadline, () => insert.run(row.id, row.handle_hash, row.version, row.idle_until, row.absolute_until,
        JSON.stringify(row.state)).changes === 1);
    },
    change(row, next, proof, claim, deadline) {
      const mutate = () => {
        const tick = now();
        return change.run(next.handle_hash, next.handle_hash, next.idle_until, tick + 604_800_000, JSON.stringify(next.state),
          row.id, row.version, row.handle_hash, tick, tick).changes === 1;
      };
      return claim ? withClaim(claim, deadline, mutate) : mutate();
    },
    touch(handle) {
      const tick = now();
      return touch.run(tick + 604_800_000, handle, tick, tick).changes === 1;
    },
    revoke(handle, csrf) { return revoke.run(handle, handle, csrf).changes === 1; },
    close() { db.close(); },
  };
}

export function localAccountKey(path) {
  if (!existsSync(path)) {
    try { writeFileSync(path, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  return readFileSync(path, 'utf8');
}
