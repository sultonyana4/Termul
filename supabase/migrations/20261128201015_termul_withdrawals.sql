create table public.termul_withdrawals (
  id uuid primary key,
  owner text not null,
  wallet text not null,
  version integer not null default 0,
  active boolean not null default false,
  created_at timestamptz not null default now(),
  details jsonb not null
);

create unique index termul_withdrawal_one_active_wallet
  on public.termul_withdrawals (wallet) where active;
create index termul_withdrawal_owner_wallet
  on public.termul_withdrawals (owner, wallet, created_at desc);

alter table public.termul_withdrawals enable row level security;
revoke all on public.termul_withdrawals from public, anon, authenticated;
grant select, insert, update on public.termul_withdrawals to service_role;
