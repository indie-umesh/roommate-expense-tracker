-- Settlement approval guard:
-- When A marks a settlement to B as paid, it stays 'pending' until B approves it.
-- If B themselves records receiving the payment (auth.uid() = to_member.user_id),
-- or if B has no linked user account (offline placeholder member), it auto-approves.

alter table public.settlements
  add column if not exists status text not null default 'approved'
    check (status in ('pending', 'approved', 'rejected')),
  add column if not exists approved_by uuid references auth.users(id),
  add column if not exists approved_at timestamptz;

create index if not exists idx_settlements_group_status
  on public.settlements(group_id, status)
  where deleted_at is null;

-- Trigger on INSERT: enforce server-side whether a settlement starts as 'pending' or 'approved'
create or replace function public.enforce_settlement_approval_on_insert()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_to_user_id uuid;
begin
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

drop trigger if exists trg_settlements_enforce_approval_insert on public.settlements;
create trigger trg_settlements_enforce_approval_insert
  before insert on public.settlements
  for each row
  execute function public.enforce_settlement_approval_on_insert();

-- Trigger on UPDATE: prevent bypassing approval guard via direct table update
create or replace function public.enforce_settlement_approval_on_update()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_to_user_id uuid;
begin
  -- Allow trusted RPC
  if current_setting('app.settlement_rpc', true) = 'true' then
    return new;
  end if;

  -- Block direct status/approval tampering unless caller is the receiver
  if new.status is distinct from old.status
     or new.approved_by is distinct from old.approved_by
     or new.approved_at is distinct from old.approved_at then
    select user_id into v_to_user_id
    from public.members
    where id = old.to_member_id;

    if v_to_user_id is distinct from auth.uid() then
      raise exception 'Only the receiving roommate can approve or reject a settlement';
    end if;
  end if;

  return new;
end;
$$;

drop trigger if exists trg_settlements_enforce_approval_update on public.settlements;
create trigger trg_settlements_enforce_approval_update
  before update on public.settlements
  for each row
  execute function public.enforce_settlement_approval_on_update();

-- RPC: Receiver approves/rejects, or Payer/Creator cancels a pending settlement
create or replace function public.respond_to_settlement(
  p_settlement_id uuid,
  p_action text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_settlement record;
  v_to_user_id uuid;
  v_from_user_id uuid;
begin
  if v_uid is null then
    raise exception 'Authentication required';
  end if;

  if p_action not in ('approve', 'reject', 'cancel') then
    raise exception 'Invalid action: %', p_action;
  end if;

  select * into v_settlement
  from public.settlements
  where id = p_settlement_id
    and deleted_at is null;

  if not found then
    raise exception 'Settlement not found';
  end if;

  if v_settlement.status <> 'pending' then
    raise exception 'Settlement is already %', v_settlement.status;
  end if;

  select user_id into v_to_user_id from public.members where id = v_settlement.to_member_id;
  select user_id into v_from_user_id from public.members where id = v_settlement.from_member_id;

  perform set_config('app.settlement_rpc', 'true', true);

  if p_action in ('approve', 'reject') then
    if v_to_user_id is distinct from v_uid then
      raise exception 'Only the receiving roommate can % this settlement', p_action;
    end if;

    update public.settlements
    set
      status = case when p_action = 'approve' then 'approved' else 'rejected' end,
      approved_by = v_uid,
      approved_at = now()
    where id = p_settlement_id;
  elsif p_action = 'cancel' then
    if v_settlement.created_by is distinct from v_uid and v_from_user_id is distinct from v_uid then
      raise exception 'Only the sender can cancel this pending settlement';
    end if;

    update public.settlements
    set
      deleted_at = now(),
      status = 'rejected'
    where id = p_settlement_id;
  end if;
end;
$$;

grant execute on function public.respond_to_settlement(uuid, text) to authenticated;

-- Update group_member_balances view so only approved settlements count
create or replace view public.group_member_balances
with (security_invoker = true) as
with paid_expenses as (
  select
    paid_by_member_id as member_id,
    group_id,
    coalesce(sum(amount_paise), 0)::bigint as total_paid_paise
  from public.expenses
  where deleted_at is null
  group by paid_by_member_id, group_id
),
owed_expenses as (
  select
    s.member_id,
    e.group_id,
    coalesce(sum(s.share_paise), 0)::bigint as total_share_paise
  from public.expense_splits s
  join public.expenses e on e.id = s.expense_id
  where e.deleted_at is null
  group by s.member_id, e.group_id
),
settlements_sent as (
  select
    from_member_id as member_id,
    group_id,
    coalesce(sum(amount_paise), 0)::bigint as total_settled_out_paise
  from public.settlements
  where deleted_at is null and status = 'approved'
  group by from_member_id, group_id
),
settlements_received as (
  select
    to_member_id as member_id,
    group_id,
    coalesce(sum(amount_paise), 0)::bigint as total_settled_in_paise
  from public.settlements
  where deleted_at is null and status = 'approved'
  group by to_member_id, group_id
)
select
  m.id as member_id,
  m.group_id,
  m.user_id,
  m.display_name,
  coalesce(pe.total_paid_paise, 0)::bigint as total_paid_paise,
  coalesce(oe.total_share_paise, 0)::bigint as total_share_paise,
  coalesce(ss.total_settled_out_paise, 0)::bigint as total_settled_out_paise,
  coalesce(sr.total_settled_in_paise, 0)::bigint as total_settled_in_paise,
  (
    coalesce(pe.total_paid_paise, 0)
    - coalesce(oe.total_share_paise, 0)
    + coalesce(ss.total_settled_out_paise, 0)
    - coalesce(sr.total_settled_in_paise, 0)
  )::bigint as net_paise
from public.members m
left join paid_expenses pe on pe.member_id = m.id
left join owed_expenses oe on oe.member_id = m.id
left join settlements_sent ss on ss.member_id = m.id
left join settlements_received sr on sr.member_id = m.id;
