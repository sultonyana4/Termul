-- Server-only admission for the public Arc read endpoint.
create table public.termul_arc_rpc_budget (
  singleton boolean primary key default true check (singleton),
  window_start timestamptz not null default '-infinity',
  requests integer not null default 0,
  cooldown_until timestamptz not null default '-infinity'
);
insert into public.termul_arc_rpc_budget default values;

create table public.termul_arc_rpc_leases (
  id uuid primary key,
  expires_at timestamptz not null
);

create function public.termul_arc_rpc_acquire(p_cost integer, p_id uuid)
returns jsonb language plpgsql set search_path = '' as $$
declare
  t timestamptz := statement_timestamp();
  budget_window timestamptz := date_trunc('minute', t);
  budget public.termul_arc_rpc_budget%rowtype;
begin
  if p_cost not in (1, 4) then return null; end if;
  select * into strict budget from public.termul_arc_rpc_budget for update;
  if budget.cooldown_until > t then
    return jsonb_build_object('retryMs', ceil(extract(epoch from budget.cooldown_until - t) * 1000));
  end if;
  if budget.window_start = budget_window and budget.requests + p_cost > 360 then
    return jsonb_build_object('retryMs', ceil(extract(epoch from budget_window + interval '1 minute' - t) * 1000));
  end if;
  delete from public.termul_arc_rpc_leases where expires_at <= t;
  if (select count(*) from public.termul_arc_rpc_leases) >= 10 then return jsonb_build_object('retryMs', 2000); end if;
  insert into public.termul_arc_rpc_leases values (p_id, t + interval '25 seconds');
  update public.termul_arc_rpc_budget set window_start = budget_window,
    requests = case when budget.window_start = budget_window then budget.requests else 0 end + p_cost;
  return jsonb_build_object('id', p_id);
end;
$$;

create function public.termul_arc_rpc_release(p_id uuid, p_cooldown_ms bigint)
returns void language plpgsql set search_path = '' as $$
begin
  if p_cooldown_ms > 0 then
    update public.termul_arc_rpc_budget set cooldown_until = greatest(cooldown_until,
      statement_timestamp() + p_cooldown_ms * interval '1 millisecond');
  end if;
  delete from public.termul_arc_rpc_leases where id = p_id;
end;
$$;

-- One deployment-wide cursor plus a recent lane during initial backfill.
create table public.termul_arc_history_state (
  singleton boolean primary key default true check (singleton),
  next_block bigint not null default 32700130,
  after_log integer not null default -1,
  recent_start bigint,
  recent_next bigint,
  recent_after_log integer not null default -1,
  target_block bigint,
  checked_at timestamptz,
  range_width integer not null default 9999,
  historical_verified boolean not null default false,
  lease uuid,
  lease_until timestamptz,
  issue text
);
insert into public.termul_arc_history_state default values;

create table public.termul_arc_history (
  merchant text not null,
  invoice_id text not null,
  details jsonb not null,
  primary key (merchant, invoice_id)
);

create function public.termul_arc_history_claim(p_lease uuid)
returns jsonb language sql set search_path = '' as $$
  update public.termul_arc_history_state s set lease = p_lease, lease_until = statement_timestamp() + interval '90 seconds'
  where (s.lease_until is null or s.lease_until <= statement_timestamp())
    and (s.checked_at is null or s.checked_at <= statement_timestamp() - interval '15 seconds')
  returning to_jsonb(s);
$$;

create function public.termul_arc_history_range(p_lease uuid, p_width integer)
returns void language sql set search_path = '' as $$
  update public.termul_arc_history_state set range_width = p_width
  where lease = p_lease and lease_until > statement_timestamp() and p_width between 1 and range_width;
$$;

create function public.termul_arc_history_head(p_lease uuid, p_head bigint)
returns jsonb language sql set search_path = '' as $$
  update public.termul_arc_history_state s set
    historical_verified = true, target_block = p_head, checked_at = statement_timestamp(),
    recent_start = case when s.recent_start is null and s.target_block is null and p_head - s.next_block >= 19998
      then p_head - 9998 else s.recent_start end,
    recent_next = case when s.recent_next is null and s.target_block is null and p_head - s.next_block >= 19998
      then p_head - 9998 else s.recent_next end
  where s.lease = p_lease and s.lease_until > statement_timestamp()
    and p_head >= greatest(32700130, coalesce(s.target_block, 32700130))
  returning to_jsonb(s);
$$;

create function public.termul_arc_history_advance(
  p_lease uuid, p_recent boolean, p_block bigint, p_log integer, p_event jsonb
) returns boolean language plpgsql set search_path = '' as $$
declare
  cursor_state public.termul_arc_history_state%rowtype;
  kind text := p_event->>'kind';
  evidence jsonb;
begin
  select * into strict cursor_state from public.termul_arc_history_state for update;
  if cursor_state.lease is distinct from p_lease or cursor_state.lease_until <= statement_timestamp() then return false; end if;
  if p_event is not null then
    evidence := jsonb_build_object('invoiceId', p_event->>'invoiceId', 'merchant', p_event->>'merchant',
      'amountBase', p_event->>'amountBase', 'expiresAt', p_event->>'expiresAt', 'state', 'open');
    if kind = 'create' then
      evidence := evidence || jsonb_build_object('createdAt', p_event->>'at', 'createTxHash', p_event->>'hash');
    elsif kind = 'pay' then
      evidence := evidence || jsonb_build_object('state', 'paid', 'paidAt', p_event->>'at',
        'paymentTxHash', p_event->>'hash', 'payer', p_event->>'payer');
    elsif kind = 'cancel' then
      evidence := evidence || jsonb_build_object('state', 'cancelled');
    else
      raise exception 'Unknown Arc invoice event';
    end if;
    insert into public.termul_arc_history as h (merchant, invoice_id, details)
    values (p_event->>'merchant', p_event->>'invoiceId', evidence)
    on conflict (merchant, invoice_id) do update
      set details = case when kind = 'create' then excluded.details || h.details else h.details || excluded.details end
      where h.details->>'amountBase' = excluded.details->>'amountBase'
        and h.details->>'expiresAt' = excluded.details->>'expiresAt';
    if not found then raise exception 'Inconsistent Arc invoice evidence'; end if;
  end if;

  if p_recent then
    update public.termul_arc_history_state set recent_next = p_block, recent_after_log = p_log;
  elsif cursor_state.recent_start = p_block and p_log = -1 then
    update public.termul_arc_history_state set next_block = cursor_state.recent_next, after_log = cursor_state.recent_after_log,
      recent_start = null, recent_next = null, recent_after_log = -1;
  else
    update public.termul_arc_history_state set next_block = p_block, after_log = p_log;
  end if;
  return true;
end;
$$;

create function public.termul_arc_history_finish(p_lease uuid, p_issue text)
returns void language sql set search_path = '' as $$
  update public.termul_arc_history_state set lease = null, lease_until = null,
    checked_at = statement_timestamp(), issue = p_issue where lease = p_lease;
$$;

create function public.termul_arc_history_read(p_merchant text, p_invoice text, p_after text)
returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object('throughBlock', s.next_block - 1, 'targetBlock', s.target_block,
    'recentFromBlock', s.recent_start, 'recentThroughBlock', s.recent_next - 1,
    'coverageStarted', s.next_block > 32700130 or s.recent_next > s.recent_start,
    'checkedAt', s.checked_at, 'issue', s.issue,
    'invoices', coalesce((select jsonb_agg(result.details order by result.invoice_id) from (
      select h.invoice_id, h.details from public.termul_arc_history h
      where h.merchant = p_merchant and (p_invoice is null or h.invoice_id = p_invoice)
        and (p_after is null or h.invoice_id > p_after)
      order by h.invoice_id limit 101
    ) result), '[]'::jsonb))
  from public.termul_arc_history_state s;
$$;

alter table public.termul_arc_rpc_budget enable row level security;
alter table public.termul_arc_rpc_leases enable row level security;
alter table public.termul_arc_history_state enable row level security;
alter table public.termul_arc_history enable row level security;
revoke all on public.termul_arc_rpc_budget, public.termul_arc_rpc_leases,
  public.termul_arc_history_state, public.termul_arc_history from public, anon, authenticated;
grant select, update on public.termul_arc_rpc_budget, public.termul_arc_history_state to service_role;
grant select, insert, delete on public.termul_arc_rpc_leases to service_role;
grant select, insert, update on public.termul_arc_history to service_role;

revoke all on function public.termul_arc_rpc_acquire(integer, uuid), public.termul_arc_rpc_release(uuid, bigint),
  public.termul_arc_history_claim(uuid), public.termul_arc_history_range(uuid, integer), public.termul_arc_history_head(uuid, bigint),
  public.termul_arc_history_advance(uuid, boolean, bigint, integer, jsonb), public.termul_arc_history_finish(uuid, text),
  public.termul_arc_history_read(text, text, text) from public, anon, authenticated;
grant execute on function public.termul_arc_rpc_acquire(integer, uuid), public.termul_arc_rpc_release(uuid, bigint),
  public.termul_arc_history_claim(uuid), public.termul_arc_history_range(uuid, integer), public.termul_arc_history_head(uuid, bigint),
  public.termul_arc_history_advance(uuid, boolean, bigint, integer, jsonb), public.termul_arc_history_finish(uuid, text),
  public.termul_arc_history_read(text, text, text) to service_role;
