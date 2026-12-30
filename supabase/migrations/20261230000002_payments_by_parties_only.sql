-- Payments belong to the two people involved.
-- Only the payer or the receiver can record a payment, and only they can change it.
-- A third roommate can no longer record "X paid Y" on someone's behalf.
-- Exception: if neither person has a linked account yet, any member may record it.
-- created_by is always the real caller, so it cannot be spoofed from the client.

create or replace function public.can_record_payment(p_from_member_id uuid, p_to_member_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select
    (f.user_id is null and t.user_id is null)
    or f.user_id = auth.uid()
    or t.user_id = auth.uid()
  from public.members f, public.members t
  where f.id = p_from_member_id and t.id = p_to_member_id;
$$;

create or replace function public.payment_parties_error(p_from_member_id uuid, p_to_member_id uuid)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select 'Only ' || f.display_name || ' or ' || t.display_name || ' can record or change this payment'
  from public.members f, public.members t
  where f.id = p_from_member_id and t.id = p_to_member_id;
$$;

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

  if auth.uid() is not null then
    if not coalesce(public.can_record_payment(new.from_member_id, new.to_member_id), false) then
      raise exception '%', public.payment_parties_error(new.from_member_id, new.to_member_id);
    end if;
    new.created_by := auth.uid();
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

create or replace function public.enforce_settlement_approval_on_update()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_to_user_id uuid;
begin
  -- Allow trusted RPCs (respond_to_settlement, new-cycle close)
  if current_setting('app.settlement_rpc', true) = 'true' or public.is_cycle_rpc() then
    return new;
  end if;

  -- A third roommate cannot edit or delete someone else's payment
  if auth.uid() is not null
     and not coalesce(public.can_record_payment(old.from_member_id, old.to_member_id), false) then
    raise exception '%', public.payment_parties_error(old.from_member_id, old.to_member_id);
  end if;

  -- The two people stay fixed once recorded
  new.from_member_id := old.from_member_id;
  new.to_member_id := old.to_member_id;
  new.created_by := old.created_by;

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

revoke execute on function public.can_record_payment(uuid, uuid) from public, anon;
revoke execute on function public.payment_parties_error(uuid, uuid) from public, anon, authenticated;
grant execute on function public.can_record_payment(uuid, uuid) to authenticated;

notify pgrst, 'reload schema';
