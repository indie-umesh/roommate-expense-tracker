-- Cycles & personal dues
-- A group's ledger runs in cycles (e.g. one month). Any roommate can ask to start a
-- new cycle; it starts only once every roommate with a linked account approves.
-- Whatever is still owed when a cycle closes moves into personal dues between the
-- two people, and the new cycle starts from ₹0. Closed cycles become read-only.
--
-- Settlement kinds:
--   group          normal payment inside the current cycle (default)
--   carry_forward  system entry that clears a cycle debt by moving it to personal dues
--   personal       payment against personal dues (belongs to no cycle)

--------------------------------------------------------------------------------
-- 1. Cycles
--------------------------------------------------------------------------------

create table if not exists public.cycles (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  cycle_no int not null,
  status text not null default 'active' check (status in ('active', 'closed')),
  started_at timestamptz not null default now(),
  closed_at timestamptz null,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  constraint uq_cycles_group_no unique (group_id, cycle_no)
);

create unique index if not exists uq_cycles_one_active
  on public.cycles(group_id)
  where status = 'active';

alter table public.cycles enable row level security;

drop policy if exists "Members can view cycles" on public.cycles;
create policy "Members can view cycles"
  on public.cycles for select
  using (public.is_group_member(group_id));

-- Internal RPCs flag themselves so the lock triggers below let them through
create or replace function public.is_cycle_rpc()
returns boolean
language sql
stable
as $$
  select coalesce(current_setting('app.cycle_rpc', true), '') = 'true';
$$;

create or replace function public.ensure_active_cycle(p_group_id uuid)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_cycle_id uuid;
begin
  select id into v_cycle_id
  from public.cycles
  where group_id = p_group_id and status = 'active';

  if v_cycle_id is not null then
    return v_cycle_id;
  end if;

  insert into public.cycles (group_id, cycle_no)
  values (
    p_group_id,
    coalesce((select max(cycle_no) from public.cycles where group_id = p_group_id), 0) + 1
  )
  on conflict do nothing
  returning id into v_cycle_id;

  if v_cycle_id is null then
    select id into v_cycle_id
    from public.cycles
    where group_id = p_group_id and status = 'active';
  end if;

  return v_cycle_id;
end;
$$;

-- Every existing group starts in cycle 1
insert into public.cycles (group_id, cycle_no, started_at, created_by)
select g.id, 1, g.created_at, g.created_by
from public.groups g
where not exists (select 1 from public.cycles c where c.group_id = g.id);

-- New groups get cycle 1 right away
create or replace function public.create_first_cycle()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  perform public.ensure_active_cycle(new.id);
  return new;
end;
$$;

drop trigger if exists trg_groups_first_cycle on public.groups;
create trigger trg_groups_first_cycle
  after insert on public.groups
  for each row
  execute function public.create_first_cycle();

--------------------------------------------------------------------------------
-- 2. Cycle on expenses & settlements, kind on settlements (+ backfill)
--------------------------------------------------------------------------------

alter table public.expenses
  add column if not exists cycle_id uuid references public.cycles(id);

alter table public.settlements
  add column if not exists cycle_id uuid references public.cycles(id),
  add column if not exists kind text not null default 'group'
    check (kind in ('group', 'personal', 'carry_forward'));

-- Backfill without writing 65 fake "edited" rows into expense_audit
alter table public.expenses disable trigger tr_audit_expense_changes;
update public.expenses e
set cycle_id = c.id
from public.cycles c
where c.group_id = e.group_id
  and c.status = 'active'
  and e.cycle_id is null;
alter table public.expenses enable trigger tr_audit_expense_changes;

update public.settlements s
set cycle_id = c.id
from public.cycles c
where c.group_id = s.group_id
  and c.status = 'active'
  and s.cycle_id is null
  and s.kind <> 'personal';

create index if not exists idx_expenses_group_cycle
  on public.expenses(group_id, cycle_id)
  where deleted_at is null;

create index if not exists idx_settlements_group_cycle
  on public.settlements(group_id, cycle_id)
  where deleted_at is null;

--------------------------------------------------------------------------------
-- 3. Personal dues
--------------------------------------------------------------------------------

create table if not exists public.personal_dues (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  from_member_id uuid not null references public.members(id),
  to_member_id uuid not null references public.members(id),
  amount_paise bigint not null check (amount_paise > 0),
  cycle_id uuid references public.cycles(id),
  settlement_id uuid references public.settlements(id) on delete set null,
  note text null,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  constraint chk_personal_dues_two_people check (from_member_id <> to_member_id)
);

create index if not exists idx_personal_dues_group on public.personal_dues(group_id);

alter table public.personal_dues enable row level security;

drop policy if exists "Members can view personal dues" on public.personal_dues;
create policy "Members can view personal dues"
  on public.personal_dues for select
  using (public.is_group_member(group_id));

--------------------------------------------------------------------------------
-- 4. New-cycle requests & approvals
--------------------------------------------------------------------------------

create table if not exists public.cycle_requests (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  cycle_id uuid not null references public.cycles(id) on delete cascade,
  requested_by uuid references auth.users(id) on delete set null,
  status text not null default 'pending'
    check (status in ('pending', 'approved', 'rejected', 'cancelled')),
  resolved_by uuid references auth.users(id) on delete set null,
  resolved_at timestamptz null,
  created_at timestamptz not null default now()
);

create unique index if not exists uq_cycle_requests_one_pending
  on public.cycle_requests(group_id)
  where status = 'pending';

create table if not exists public.cycle_request_votes (
  request_id uuid not null references public.cycle_requests(id) on delete cascade,
  member_id uuid not null references public.members(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (request_id, member_id)
);

alter table public.cycle_requests enable row level security;
alter table public.cycle_request_votes enable row level security;

drop policy if exists "Members can view cycle requests" on public.cycle_requests;
create policy "Members can view cycle requests"
  on public.cycle_requests for select
  using (public.is_group_member(group_id));

drop policy if exists "Members can view cycle request votes" on public.cycle_request_votes;
create policy "Members can view cycle request votes"
  on public.cycle_request_votes for select
  using (
    exists (
      select 1 from public.cycle_requests r
      where r.id = request_id
        and public.is_group_member(r.group_id)
    )
  );

--------------------------------------------------------------------------------
-- 5. Triggers: assign cycle on insert, lock closed cycles
--------------------------------------------------------------------------------

create or replace function public.expenses_assign_cycle()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  new.cycle_id := public.ensure_active_cycle(new.group_id);
  return new;
end;
$$;

drop trigger if exists trg_expenses_assign_cycle on public.expenses;
create trigger trg_expenses_assign_cycle
  before insert on public.expenses
  for each row
  execute function public.expenses_assign_cycle();

create or replace function public.expenses_lock_closed_cycle()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status text;
begin
  if public.is_cycle_rpc() then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;

  select status into v_status from public.cycles where id = old.cycle_id;
  if v_status = 'closed' then
    raise exception 'This bill is part of a closed cycle and can no longer be changed';
  end if;

  if tg_op = 'DELETE' then
    return old;
  end if;

  new.cycle_id := old.cycle_id;
  return new;
end;
$$;

drop trigger if exists trg_expenses_lock_closed_cycle on public.expenses;
create trigger trg_expenses_lock_closed_cycle
  before update or delete on public.expenses
  for each row
  execute function public.expenses_lock_closed_cycle();

create or replace function public.expense_splits_lock_closed_cycle()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status text;
  v_expense_id uuid;
begin
  if tg_op = 'DELETE' then
    v_expense_id := old.expense_id;
  else
    v_expense_id := new.expense_id;
  end if;

  if not public.is_cycle_rpc() then
    select c.status into v_status
    from public.expenses e
    join public.cycles c on c.id = e.cycle_id
    where e.id = v_expense_id;

    if v_status = 'closed' then
      raise exception 'This bill is part of a closed cycle and can no longer be changed';
    end if;
  end if;

  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_expense_splits_lock_closed_cycle on public.expense_splits;
create trigger trg_expense_splits_lock_closed_cycle
  before insert or update or delete on public.expense_splits
  for each row
  execute function public.expense_splits_lock_closed_cycle();

-- Fires before trg_settlements_enforce_approval_insert (triggers run in name order)
create or replace function public.settlements_assign_cycle()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.kind = 'carry_forward' and not public.is_cycle_rpc() then
    raise exception 'Carry-forward entries are created automatically when a new cycle starts';
  end if;

  if new.kind = 'personal' then
    new.cycle_id := null;
  else
    new.cycle_id := public.ensure_active_cycle(new.group_id);
  end if;

  return new;
end;
$$;

drop trigger if exists trg_settlements_assign_cycle on public.settlements;
create trigger trg_settlements_assign_cycle
  before insert on public.settlements
  for each row
  execute function public.settlements_assign_cycle();

create or replace function public.settlements_lock_closed_cycle()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status text;
begin
  if public.is_cycle_rpc() then
    return new;
  end if;

  if old.kind = 'carry_forward' then
    raise exception 'Carry-forward entries cannot be changed';
  end if;

  select status into v_status from public.cycles where id = old.cycle_id;
  if v_status = 'closed' then
    raise exception 'This payment is part of a closed cycle and can no longer be changed';
  end if;

  new.cycle_id := old.cycle_id;
  new.kind := old.kind;
  return new;
end;
$$;

drop trigger if exists trg_settlements_lock_closed_cycle on public.settlements;
create trigger trg_settlements_lock_closed_cycle
  before update on public.settlements
  for each row
  execute function public.settlements_lock_closed_cycle();

-- Carry-forward entries come from a cycle close that everyone approved, so they
-- are approved on insert; everything else keeps the receiver-approval guard.
create or replace function public.enforce_settlement_approval_on_insert()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_to_user_id uuid;
begin
  if new.kind = 'carry_forward' and public.is_cycle_rpc() then
    new.status := 'approved';
    new.approved_by := auth.uid();
    new.approved_at := now();
    return new;
  end if;

  select user_id into v_to_user_id
  from public.members
  where id = new.to_member_id;

  -- If the receiver has a linked account and is NOT the one creating this settlement,
  -- require receiver's approval before it counts toward balances.
  if v_to_user_id is not null and v_to_user_id is distinct from auth.uid() then
    new.status := 'pending';
    new.approved_by := null;
    new.approved_at := null;
  else
    new.status := 'approved';
    new.approved_by := auth.uid();
    new.approved_at := now();
  end if;

  return new;
end;
$$;

--------------------------------------------------------------------------------
-- 6. Cycle math & close
--------------------------------------------------------------------------------

-- Same pairwise netting as calculatePairwiseDebts() in app/src/lib/balances.ts
create or replace function public.cycle_pairwise_debts(p_cycle_id uuid)
returns table (from_member_id uuid, to_member_id uuid, amount_paise bigint)
language sql
stable
security definer
set search_path = public
as $$
  with raw as (
    select s.member_id as debtor, e.paid_by_member_id as creditor, s.share_paise as amt
    from public.expenses e
    join public.expense_splits s on s.expense_id = e.id
    where e.cycle_id = p_cycle_id
      and e.deleted_at is null
      and s.member_id <> e.paid_by_member_id
      and s.share_paise > 0
    union all
    select st.from_member_id, st.to_member_id, -st.amount_paise
    from public.settlements st
    where st.cycle_id = p_cycle_id
      and st.deleted_at is null
      and st.status = 'approved'
      and st.kind in ('group', 'carry_forward')
      and st.from_member_id <> st.to_member_id
  ),
  pairs as (
    select
      least(debtor, creditor) as a,
      greatest(debtor, creditor) as b,
      sum(case when debtor < creditor then amt else -amt end)::bigint as net
    from raw
    group by 1, 2
  )
  select
    case when net > 0 then a else b end,
    case when net > 0 then b else a end,
    abs(net)::bigint
  from pairs
  where net <> 0;
$$;

create or replace function public.finalize_cycle_request(p_request_id uuid)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_request record;
  v_cycle record;
  v_debts jsonb;
  v_debt record;
  v_settlement_id uuid;
  v_new_cycle_id uuid;
begin
  select * into v_request
  from public.cycle_requests
  where id = p_request_id
  for update;

  if not found or v_request.status <> 'pending' then
    raise exception 'This new-cycle request is no longer pending';
  end if;

  select * into v_cycle
  from public.cycles
  where id = v_request.cycle_id
  for update;

  if v_cycle.status <> 'active' then
    raise exception 'This cycle is already closed';
  end if;

  perform set_config('app.cycle_rpc', 'true', true);

  -- Snapshot the open balances before writing anything
  select coalesce(jsonb_agg(to_jsonb(d)), '[]'::jsonb) into v_debts
  from public.cycle_pairwise_debts(v_cycle.id) d;

  for v_debt in
    select * from jsonb_to_recordset(v_debts)
      as x(from_member_id uuid, to_member_id uuid, amount_paise bigint)
  loop
    insert into public.settlements (
      group_id, from_member_id, to_member_id, amount_paise,
      settled_on, note, created_by, kind
    ) values (
      v_cycle.group_id, v_debt.from_member_id, v_debt.to_member_id, v_debt.amount_paise,
      (now() at time zone 'Asia/Kolkata')::date, 'Moved to personal dues', auth.uid(), 'carry_forward'
    )
    returning id into v_settlement_id;

    insert into public.personal_dues (
      group_id, from_member_id, to_member_id, amount_paise,
      cycle_id, settlement_id, note, created_by
    ) values (
      v_cycle.group_id, v_debt.from_member_id, v_debt.to_member_id, v_debt.amount_paise,
      v_cycle.id, v_settlement_id, 'Cycle #' || v_cycle.cycle_no, auth.uid()
    );
  end loop;

  -- Payments still awaiting approval were paying a debt that is now personal
  update public.settlements
  set kind = 'personal', cycle_id = null
  where cycle_id = v_cycle.id
    and status = 'pending'
    and deleted_at is null;

  update public.cycles
  set status = 'closed', closed_at = now()
  where id = v_cycle.id;

  insert into public.cycles (group_id, cycle_no, created_by)
  values (v_cycle.group_id, v_cycle.cycle_no + 1, auth.uid())
  returning id into v_new_cycle_id;

  update public.cycle_requests
  set status = 'approved', resolved_by = auth.uid(), resolved_at = now()
  where id = p_request_id;

  return v_new_cycle_id;
end;
$$;

create or replace function public.try_finalize_cycle_request(p_request_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_group_id uuid;
  v_waiting int;
  v_new_cycle_id uuid;
begin
  select group_id into v_group_id
  from public.cycle_requests
  where id = p_request_id;

  -- Every member with a linked account must approve; unclaimed spots cannot vote
  select count(*) into v_waiting
  from public.members m
  where m.group_id = v_group_id
    and m.user_id is not null
    and not exists (
      select 1 from public.cycle_request_votes v
      where v.request_id = p_request_id and v.member_id = m.id
    );

  if v_waiting > 0 then
    return jsonb_build_object('request_id', p_request_id, 'status', 'pending', 'waiting', v_waiting);
  end if;

  v_new_cycle_id := public.finalize_cycle_request(p_request_id);
  return jsonb_build_object('request_id', p_request_id, 'status', 'approved', 'new_cycle_id', v_new_cycle_id);
end;
$$;

--------------------------------------------------------------------------------
-- 7. Client RPCs
--------------------------------------------------------------------------------

create or replace function public.request_new_cycle(p_group_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_member_id uuid;
  v_cycle_id uuid;
  v_request_id uuid;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  select id into v_member_id
  from public.members
  where group_id = p_group_id and user_id = v_uid;

  if v_member_id is null then
    raise exception 'Unauthorized: caller is not a member of this group';
  end if;

  if exists (
    select 1 from public.cycle_requests
    where group_id = p_group_id and status = 'pending'
  ) then
    raise exception 'A new-cycle request is already waiting for approval';
  end if;

  v_cycle_id := public.ensure_active_cycle(p_group_id);

  if not exists (select 1 from public.expenses where cycle_id = v_cycle_id and deleted_at is null)
     and not exists (select 1 from public.settlements where cycle_id = v_cycle_id and deleted_at is null) then
    raise exception 'This cycle has no bills yet, so there is nothing to close';
  end if;

  insert into public.cycle_requests (group_id, cycle_id, requested_by)
  values (p_group_id, v_cycle_id, v_uid)
  returning id into v_request_id;

  insert into public.cycle_request_votes (request_id, member_id, user_id)
  values (v_request_id, v_member_id, v_uid);

  return public.try_finalize_cycle_request(v_request_id);
end;
$$;

create or replace function public.respond_to_cycle_request(
  p_request_id uuid,
  p_action text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_request record;
  v_member_id uuid;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  if p_action not in ('approve', 'reject', 'cancel') then
    raise exception 'Invalid action: %', p_action;
  end if;

  select * into v_request
  from public.cycle_requests
  where id = p_request_id
  for update;

  if not found then
    raise exception 'New-cycle request not found';
  end if;

  if v_request.status <> 'pending' then
    raise exception 'This request is already %', v_request.status;
  end if;

  select id into v_member_id
  from public.members
  where group_id = v_request.group_id and user_id = v_uid;

  if v_member_id is null then
    raise exception 'Unauthorized: caller is not a member of this group';
  end if;

  if p_action = 'approve' then
    insert into public.cycle_request_votes (request_id, member_id, user_id)
    values (p_request_id, v_member_id, v_uid)
    on conflict do nothing;

    return public.try_finalize_cycle_request(p_request_id);
  end if;

  if p_action = 'cancel' and v_request.requested_by is distinct from v_uid then
    raise exception 'Only the roommate who asked can cancel this request';
  end if;

  update public.cycle_requests
  set
    status = case when p_action = 'reject' then 'rejected' else 'cancelled' end,
    resolved_by = v_uid,
    resolved_at = now()
  where id = p_request_id;

  return jsonb_build_object(
    'request_id', p_request_id,
    'status', case when p_action = 'reject' then 'rejected' else 'cancelled' end
  );
end;
$$;

--------------------------------------------------------------------------------
-- 8. Grants: only the two client RPCs are callable from the app
--------------------------------------------------------------------------------

revoke execute on function public.ensure_active_cycle(uuid) from public, anon, authenticated;
revoke execute on function public.cycle_pairwise_debts(uuid) from public, anon, authenticated;
revoke execute on function public.finalize_cycle_request(uuid) from public, anon, authenticated;
revoke execute on function public.try_finalize_cycle_request(uuid) from public, anon, authenticated;
revoke execute on function public.create_first_cycle() from public, anon, authenticated;
revoke execute on function public.expenses_assign_cycle() from public, anon, authenticated;
revoke execute on function public.expenses_lock_closed_cycle() from public, anon, authenticated;
revoke execute on function public.expense_splits_lock_closed_cycle() from public, anon, authenticated;
revoke execute on function public.settlements_assign_cycle() from public, anon, authenticated;
revoke execute on function public.settlements_lock_closed_cycle() from public, anon, authenticated;

revoke execute on function public.request_new_cycle(uuid) from public, anon;
revoke execute on function public.respond_to_cycle_request(uuid, text) from public, anon;
grant execute on function public.request_new_cycle(uuid) to authenticated;
grant execute on function public.respond_to_cycle_request(uuid, text) to authenticated;

notify pgrst, 'reload schema';
