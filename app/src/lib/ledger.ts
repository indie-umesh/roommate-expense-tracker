/**
 * Shared queries for a group's ledger, scoped by cycle.
 * Balances on every screen only count the active cycle; personal dues carried
 * over from closed cycles live in their own ledger.
 */
import { useQuery, type QueryClient } from "@tanstack/react-query";
import { supabase } from "./supabase";
import type { Cycle, CycleRequest, Expense, Member, PersonalDue, Settlement } from "./types";

function toPaise(value: unknown): bigint {
  return value ? BigInt(String(value).split(".")[0]) : 0n;
}

export function useCycles(groupId: string | undefined) {
  return useQuery<Cycle[]>({
    queryKey: ["group-cycles", groupId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("cycles")
        .select("*")
        .eq("group_id", groupId)
        .order("cycle_no", { ascending: false });
      if (error) throw error;
      return (data || []) as Cycle[];
    },
    enabled: !!groupId,
  });
}

export function useCycleExpenses(groupId: string | undefined, cycleId: string | undefined) {
  return useQuery<Expense[]>({
    queryKey: ["group-expenses", groupId, cycleId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("expenses")
        .select(`*, splits:expense_splits(*)`)
        .eq("group_id", groupId)
        .eq("cycle_id", cycleId)
        .is("deleted_at", null)
        .order("spent_on", { ascending: false })
        .order("created_at", { ascending: false });
      if (error) throw error;
      return (data || []).map((exp: any) => ({
        ...exp,
        amount_paise: toPaise(exp.amount_paise),
        splits: (exp.splits || []).map((s: any) => ({
          ...s,
          share_paise: toPaise(s.share_paise),
        })),
      }));
    },
    enabled: !!groupId && !!cycleId,
  });
}

/** Every non-deleted settlement of the group, all cycles and personal payments. */
export function useGroupSettlements(groupId: string | undefined) {
  return useQuery<Settlement[]>({
    queryKey: ["group-settlements", groupId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("settlements")
        .select("*")
        .eq("group_id", groupId)
        .is("deleted_at", null)
        .order("settled_on", { ascending: false })
        .order("created_at", { ascending: false });
      if (error) throw error;
      return (data || []).map((s: any) => ({
        ...s,
        amount_paise: toPaise(s.amount_paise),
      }));
    },
    enabled: !!groupId,
  });
}

export function usePersonalDues(groupId: string | undefined) {
  return useQuery<PersonalDue[]>({
    queryKey: ["personal-dues", groupId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("personal_dues")
        .select("*")
        .eq("group_id", groupId)
        .order("created_at", { ascending: true });
      if (error) throw error;
      return (data || []).map((d: any) => ({
        ...d,
        amount_paise: toPaise(d.amount_paise),
      }));
    },
    enabled: !!groupId,
  });
}

export function usePendingCycleRequest(groupId: string | undefined) {
  return useQuery<CycleRequest | null>({
    queryKey: ["cycle-request", groupId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("cycle_requests")
        .select(`*, votes:cycle_request_votes(*)`)
        .eq("group_id", groupId)
        .eq("status", "pending")
        .maybeSingle();
      if (error) throw error;
      return (data as CycleRequest | null) ?? null;
    },
    enabled: !!groupId,
  });
}

/** Splits all settlements into the active cycle's ledger and personal payments. */
export function splitSettlements(settlements: Settlement[], cycleId: string | undefined) {
  const cycleSettlements = settlements.filter(
    (s) => s.kind !== "personal" && !!cycleId && s.cycle_id === cycleId
  );
  const personalPayments = settlements.filter((s) => s.kind === "personal");
  return { cycleSettlements, personalPayments };
}

/**
 * A payment belongs to the two people involved: only the payer or the receiver
 * can record it (the database enforces the same rule). If neither has an
 * account yet, any member may record it.
 */
export function canRecordPayment(
  from: Member | undefined,
  to: Member | undefined,
  userId: string | undefined
): boolean {
  if (!from || !to || !userId) return false;
  if (!from.user_id && !to.user_id) return true;
  return from.user_id === userId || to.user_id === userId;
}

export function invalidateLedger(queryClient: QueryClient, groupId: string | undefined) {
  for (const key of [
    "group-cycles",
    "group-expenses",
    "group-settlements",
    "group-balances",
    "personal-dues",
    "cycle-request",
  ]) {
    queryClient.invalidateQueries({ queryKey: [key, groupId] });
  }
}
