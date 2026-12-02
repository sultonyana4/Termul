create or replace function public.termul_arc_rpc_acquire(p_cost integer, p_id uuid)
returns jsonb language plpgsql set search_path = '' as $$
declare
  t timestamptz := statement_timestamp();
  budget_window timestamptz := date_trunc('minute', t);
  budget public.termul_arc_rpc_budget%rowtype;
begin
  if p_cost not in (1, 4) then return null; end if;
  select * into strict budget from public.termul_arc_rpc_budget where singleton = true for update;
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
    requests = case when budget.window_start = budget_window then budget.requests else 0 end + p_cost
  where singleton = true;
  return jsonb_build_object('id', p_id);
end;
$$;

create or replace function public.termul_arc_rpc_release(p_id uuid, p_cooldown_ms bigint)
returns void language plpgsql set search_path = '' as $$
begin
  if p_cooldown_ms > 0 then
    update public.termul_arc_rpc_budget set cooldown_until = greatest(cooldown_until,
      statement_timestamp() + p_cooldown_ms * interval '1 millisecond')
    where singleton = true;
  end if;
  delete from public.termul_arc_rpc_leases where id = p_id;
end;
$$;

create or replace function public.termul_arc_history_advance(
  p_lease uuid, p_recent boolean, p_block bigint, p_log integer, p_event jsonb
) returns boolean language plpgsql set search_path = '' as $$
declare
  cursor_state public.termul_arc_history_state%rowtype;
  kind text := p_event->>'kind';
  evidence jsonb;
begin
  select * into strict cursor_state from public.termul_arc_history_state where singleton = true for update;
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
    update public.termul_arc_history_state set recent_next = p_block, recent_after_log = p_log
    where singleton = true;
  elsif cursor_state.recent_start = p_block and p_log = -1 then
    update public.termul_arc_history_state set next_block = cursor_state.recent_next, after_log = cursor_state.recent_after_log,
      recent_start = null, recent_next = null, recent_after_log = -1
    where singleton = true;
  else
    update public.termul_arc_history_state set next_block = p_block, after_log = p_log
    where singleton = true;
  end if;
  return true;
end;
$$;
