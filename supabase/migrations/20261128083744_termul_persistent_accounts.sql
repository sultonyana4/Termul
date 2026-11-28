create table public.termul_circle_accounts (
  id uuid primary key,
  handle_hash text not null unique check (handle_hash ~ '^[a-f0-9]{64}$'),
  previous_handle_hash text,
  version integer not null default 0,
  idle_until bigint not null,
  absolute_until bigint not null,
  revoked boolean not null default false,
  state jsonb not null check (jsonb_typeof(state) = 'object'),
  check (idle_until <= absolute_until)
);

create index termul_circle_accounts_expiry on public.termul_circle_accounts(idle_until);
create index termul_circle_accounts_previous on public.termul_circle_accounts(previous_handle_hash)
  where previous_handle_hash is not null;
alter table public.termul_circle_accounts enable row level security;
revoke all on public.termul_circle_accounts from public, anon, authenticated, service_role;
grant select, insert, update, delete on public.termul_circle_accounts to service_role;

create table public.termul_circle_credential_claims (
  token_hash text primary key check (token_hash ~ '^[a-f0-9]{64}$'),
  expires_at bigint not null
);
create index termul_circle_credential_claims_expiry on public.termul_circle_credential_claims(expires_at);
alter table public.termul_circle_credential_claims enable row level security;
revoke all on public.termul_circle_credential_claims from public, anon, authenticated, service_role;
grant insert, delete, select on public.termul_circle_credential_claims to service_role;

create function public.termul_circle_account_issue(p_row jsonb, p_claim text, p_claim_until bigint)
returns boolean language plpgsql set search_path = '' as $$
declare
  tick bigint := floor(extract(epoch from clock_timestamp()) * 1000);
begin
  if p_claim_until <= tick then return false; end if;
  insert into public.termul_circle_credential_claims values (p_claim, p_claim_until)
    on conflict do nothing;
  if not found then return false; end if;
  insert into public.termul_circle_accounts(id, handle_hash, idle_until, absolute_until, state)
    values ((p_row->>'id')::uuid, p_row->>'handle_hash', tick + 604800000,
      tick + 2592000000, p_row->'state');
  return true;
end;
$$;

alter table public.termul_wallet_sessions add column circle_account_id uuid
  references public.termul_circle_accounts(id) on delete cascade;

create unique index termul_circle_current_proof on public.termul_wallet_sessions(circle_account_id)
  where circle_account_id is not null and revoked_at is null;

create function public.termul_circle_account_change(
  p_id uuid, p_version integer, p_handle text, p_next jsonb, p_proof text default null, p_claim text default null, p_claim_until bigint default null
) returns boolean language plpgsql set search_path = '' as $$
declare
  tick bigint := floor(extract(epoch from clock_timestamp()) * 1000);
begin
  update public.termul_circle_accounts
    set version = version + 1,
        previous_handle_hash = case when p_next->>'handle_hash' <> handle_hash
          then handle_hash else previous_handle_hash end,
        handle_hash = p_next->>'handle_hash',
        idle_until = greatest(idle_until, least((p_next->>'idle_until')::bigint, absolute_until, tick + 604800000)),
        state = p_next->'state'
    where id = p_id and version = p_version and handle_hash = p_handle
      and not revoked and idle_until > tick and absolute_until > tick;
  if not found then return false; end if;
  if p_claim is not null then
    if coalesce(p_claim_until, 0) <= tick then raise exception 'Credential expired' using errcode = '23505'; end if;
    insert into public.termul_circle_credential_claims values(p_claim, p_claim_until);
  end if;
  if p_proof is not null then
    update public.termul_wallet_sessions set revoked_at = statement_timestamp()
      where circle_account_id = p_id and revoked_at is null;
    insert into public.termul_wallet_sessions(token_hash, wallet_address, expires_at, circle_account_id)
      values (p_proof, lower(p_next->'state'->'wallet'->>'address'),
        least(statement_timestamp() + interval '24 hours',
          to_timestamp((select absolute_until from public.termul_circle_accounts where id = p_id) / 1000.0)), p_id);
  end if;
  return true;
end;
$$;

create function public.termul_circle_account_touch(p_handle text)
returns boolean language plpgsql set search_path = '' as $$
declare
  tick bigint := floor(extract(epoch from clock_timestamp()) * 1000);
begin
  update public.termul_circle_accounts
    set idle_until = greatest(idle_until, least(absolute_until, tick + 604800000))
    where handle_hash = p_handle and not revoked and idle_until > tick and absolute_until > tick;
  return found;
end;
$$;

create function public.termul_circle_account_revoke(p_hash text, p_csrf_hash text)
returns boolean language plpgsql set search_path = '' as $$
declare
  account_id uuid;
begin
  update public.termul_circle_accounts
    set revoked = true, version = version + 1, state = jsonb_build_object('csrfHash', p_csrf_hash)
    where not revoked and (handle_hash = p_hash or previous_handle_hash = p_hash)
      and state->>'csrfHash' = p_csrf_hash returning id into account_id;
  if account_id is null then return false; end if;
  update public.termul_wallet_sessions set revoked_at = statement_timestamp()
    where circle_account_id = account_id and revoked_at is null;
  return true;
end;
$$;

create function public.termul_circle_account_cleanup()
returns void language sql set search_path = '' as $$
  delete from public.termul_circle_accounts
    where id in (
      select id from public.termul_circle_accounts
      where idle_until <= floor(extract(epoch from statement_timestamp()) * 1000)
      order by idle_until limit 100 for update skip locked
    );
  delete from public.termul_circle_credential_claims where token_hash in (
    select token_hash from public.termul_circle_credential_claims
    where expires_at <= floor(extract(epoch from statement_timestamp()) * 1000)
    order by expires_at limit 100
  );
$$;

-- Preserve the original consume-and-issue transaction for External Web3.
create function public.termul_wallet_confirm_v2(
  p_challenge text, p_message text, p_wallet text, p_session text
) returns boolean language sql set search_path = '' as $$
  with consumed as (
    update public.termul_wallet_challenges set consumed_at = statement_timestamp()
    where token_hash = p_challenge and message_hash = p_message and wallet_address = p_wallet
      and consumed_at is null and expires_at > statement_timestamp()
    returning wallet_address
  ), issued as (
    insert into public.termul_wallet_sessions(token_hash, wallet_address, expires_at)
    select p_session, wallet_address, statement_timestamp() + interval '24 hours' from consumed
    returning 1
  )
  select exists(select 1 from issued);
$$;

revoke execute on function public.termul_circle_account_issue(jsonb, text, bigint),
  public.termul_circle_account_change(uuid, integer, text, jsonb, text, text, bigint),
  public.termul_circle_account_touch(text), public.termul_circle_account_revoke(text, text),
  public.termul_circle_account_cleanup(),
  public.termul_wallet_confirm_v2(text, text, text, text) from public, anon, authenticated;
grant execute on function public.termul_circle_account_issue(jsonb, text, bigint),
  public.termul_circle_account_change(uuid, integer, text, jsonb, text, text, bigint),
  public.termul_circle_account_touch(text), public.termul_circle_account_revoke(text, text),
  public.termul_circle_account_cleanup(),
  public.termul_wallet_confirm_v2(text, text, text, text) to service_role;
