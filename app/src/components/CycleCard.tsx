import React, { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import confetti from "canvas-confetti";
import { CalendarClock, Check, Clock, X, ArrowRight, Loader2 } from "lucide-react";
import { supabase } from "../lib/supabase";
import { useAuth } from "../context/AuthContext";
import { useLanguage } from "../context/LanguageContext";
import { formatINR } from "../lib/money";
import { formatDateLocale } from "../lib/i18n";
import { localizeName } from "../lib/transliterate";
import { invalidateLedger } from "../lib/ledger";
import type { SimplifiedTransfer } from "../lib/balances";
import type { Cycle, CycleRequest, Member } from "../lib/types";

interface CycleCardProps {
  groupId: string;
  members: Member[];
  activeCycle: Cycle | undefined;
  request: CycleRequest | null;
  openTransfers: SimplifiedTransfer[];
  hasActivity: boolean;
  onNotice: (message: string) => void;
}

/**
 * Start-a-new-cycle flow. Any roommate can ask; the cycle closes only after every
 * roommate with an account approves, and open balances move to personal dues.
 */
export const CycleCard: React.FC<CycleCardProps> = ({
  groupId,
  members,
  activeCycle,
  request,
  openTransfers,
  hasActivity,
  onNotice,
}) => {
  const { user } = useAuth();
  const { t, currentLanguage } = useLanguage();
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const memberMap = new Map(members.map((m) => [m.id, m]));
  const voters = members.filter((m) => m.user_id);
  const approvedIds = new Set((request?.votes || []).map((v) => v.member_id));
  const myMember = members.find((m) => m.user_id === user?.id);
  const iApproved = !!myMember && approvedIds.has(myMember.id);
  const iRequested = !!request && request.requested_by === user?.id;
  const requester = request ? members.find((m) => m.user_id === request.requested_by) : undefined;
  const nextCycleNo = (activeCycle?.cycle_no ?? 1) + 1;

  function nameOf(memberId: string) {
    const m = memberMap.get(memberId);
    if (!m) return t("roommates");
    return m.user_id === user?.id ? t("you") : localizeName(m.display_name, currentLanguage.code);
  }

  function handleResult(result: any) {
    setError(null);
    setConfirming(false);
    if (result?.status === "approved") {
      confetti({ particleCount: 90, spread: 70, origin: { y: 0.7 } });
      onNotice(t("cycle_started_notice", { no: nextCycleNo }));
    } else if (result?.status === "pending") {
      onNotice(t("cycle_request_sent_notice", { count: result.waiting ?? 0 }));
    } else if (result?.status === "rejected") {
      onNotice(t("cycle_request_rejected_notice"));
    } else if (result?.status === "cancelled") {
      onNotice(t("cycle_request_cancelled_notice"));
    }
    invalidateLedger(queryClient, groupId);
  }

  const requestMutation = useMutation({
    mutationFn: async () => {
      const { data, error } = await supabase.rpc("request_new_cycle", { p_group_id: groupId });
      if (error) throw error;
      return data;
    },
    onSuccess: handleResult,
    onError: (err: any) => {
      setError(err?.message || t("cycle_action_failed"));
      invalidateLedger(queryClient, groupId);
    },
  });

  const respondMutation = useMutation({
    mutationFn: async (action: "approve" | "reject" | "cancel") => {
      const { data, error } = await supabase.rpc("respond_to_cycle_request", {
        p_request_id: request?.id,
        p_action: action,
      });
      if (error) throw error;
      return data;
    },
    onSuccess: handleResult,
    onError: (err: any) => {
      setError(err?.message || t("cycle_action_failed"));
      invalidateLedger(queryClient, groupId);
    },
  });

  const busy = requestMutation.isPending || respondMutation.isPending;

  const movesList = (
    <div className="space-y-1.5">
      <p className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
        {t("cycle_moves_to_personal")}
      </p>
      {openTransfers.length === 0 ? (
        <p className="text-xs font-medium text-emerald-600 dark:text-emerald-400">
          ✓ {t("cycle_nothing_moves")}
        </p>
      ) : (
        openTransfers.map((tr) => (
          <div
            key={`${tr.fromMemberId}-${tr.toMemberId}`}
            className="flex items-center justify-between gap-2 text-xs py-1.5 px-2.5 rounded-lg bg-white dark:bg-white/5 border border-slate-100 dark:border-white/10"
          >
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="font-semibold text-rose-500 dark:text-rose-400 truncate">{nameOf(tr.fromMemberId)}</span>
              <ArrowRight className="w-3 h-3 text-[var(--text-muted)] shrink-0" />
              <span className="font-semibold text-indigo-600 dark:text-indigo-400 truncate">{nameOf(tr.toMemberId)}</span>
            </div>
            <span className="font-bold text-[var(--text-primary)] shrink-0">{formatINR(tr.amountPaise)}</span>
          </div>
        ))
      )}
    </div>
  );

  const errorBox = error && (
    <div className="p-3 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-500/30 rounded-xl text-rose-700 dark:text-rose-300 text-xs font-medium">
      {error}
    </div>
  );

  // Pending request: show who approved and let the rest vote
  if (request) {
    return (
      <div className="card-clean p-6 md:p-8 space-y-4 border-indigo-300/70 dark:border-indigo-500/30 bg-indigo-50/40 dark:bg-indigo-950/10">
        <div className="flex items-start gap-2.5">
          <CalendarClock className="w-5 h-5 text-indigo-600 dark:text-indigo-400 shrink-0 mt-0.5" />
          <div>
            <h2 className="text-sm md:text-base font-bold text-[var(--text-primary)]">
              {t("cycle_request_title", { no: nextCycleNo })}
            </h2>
            <p className="text-xs text-[var(--text-muted)] mt-0.5">
              {t("cycle_requested_by", {
                name: requester ? nameOf(requester.id) : t("roommates"),
                old: activeCycle?.cycle_no ?? 1,
                no: nextCycleNo,
              })}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap gap-2">
          {voters.map((m) => {
            const approved = approvedIds.has(m.id);
            return (
              <span
                key={m.id}
                className={`inline-flex items-center gap-1 text-[11px] font-semibold px-2.5 py-1 rounded-full border ${
                  approved
                    ? "bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/40"
                    : "bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800/40"
                }`}
              >
                {approved ? <Check className="w-3 h-3" /> : <Clock className="w-3 h-3" />}
                {nameOf(m.id)} · {approved ? t("cycle_vote_approved") : t("cycle_vote_waiting")}
              </span>
            );
          })}
        </div>

        {movesList}
        {errorBox}

        <div className="flex flex-wrap items-center justify-end gap-2">
          {myMember?.user_id && !iApproved && (
            <>
              <button
                onClick={() => respondMutation.mutate("reject")}
                disabled={busy}
                className="px-3 py-1.5 rounded-lg border border-rose-200 dark:border-rose-500/30 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 text-xs font-semibold flex items-center gap-1 cursor-pointer disabled:opacity-50"
              >
                <X className="w-3.5 h-3.5" />
                <span>{t("cycle_reject")}</span>
              </button>
              <button
                onClick={() => respondMutation.mutate("approve")}
                disabled={busy}
                className="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center gap-1 cursor-pointer shadow-xs disabled:opacity-50"
              >
                {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                <span>{t("cycle_approve")}</span>
              </button>
            </>
          )}
          {iRequested && (
            <button
              onClick={() => respondMutation.mutate("cancel")}
              disabled={busy}
              className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-white/10 text-[var(--text-muted)] hover:text-rose-600 text-xs font-semibold cursor-pointer disabled:opacity-50"
            >
              {t("cycle_cancel_request")}
            </button>
          )}
          {iApproved && !iRequested && (
            <span className="text-xs font-medium text-[var(--text-muted)]">{t("cycle_waiting_others")}</span>
          )}
        </div>
      </div>
    );
  }

  // No request yet: offer to start one
  return (
    <div className="card-clean p-6 md:p-8 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start gap-2.5">
          <CalendarClock className="w-5 h-5 text-indigo-600 dark:text-indigo-400 shrink-0 mt-0.5" />
          <div>
            <h3 className="font-bold text-sm md:text-base text-[var(--text-primary)]">
              {t("cycle_label", { no: activeCycle?.cycle_no ?? 1 })}
              {activeCycle && (
                <span className="ml-2 text-xs font-medium text-[var(--text-muted)]">
                  {t("cycle_since", {
                    date: formatDateLocale(activeCycle.started_at, currentLanguage.code, {
                      day: "numeric",
                      month: "short",
                    }),
                  })}
                </span>
              )}
            </h3>
            <p className="text-xs text-[var(--text-muted)] mt-0.5">{t("cycle_start_desc")}</p>
          </div>
        </div>
        {!confirming && (
          <button
            onClick={() => {
              setError(null);
              setConfirming(true);
            }}
            disabled={!hasActivity}
            className="py-2 px-3.5 rounded-xl border border-indigo-200 dark:border-indigo-500/30 text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-950/40 text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <CalendarClock className="w-4 h-4" />
            <span>{t("cycle_start_button")}</span>
          </button>
        )}
      </div>

      {confirming && (
        <div className="p-4 rounded-xl bg-slate-50 dark:bg-white/5 border border-slate-200/80 dark:border-white/10 space-y-3">
          <ul className="text-xs text-[var(--text-primary)] space-y-1 list-disc pl-4">
            <li>{t("cycle_rule_approval")}</li>
            <li>{t("cycle_rule_close", { old: activeCycle?.cycle_no ?? 1, no: nextCycleNo })}</li>
            <li>{t("cycle_rule_personal")}</li>
          </ul>
          {movesList}
          {errorBox}
          <div className="flex justify-end gap-2">
            <button
              onClick={() => setConfirming(false)}
              disabled={busy}
              className="px-4 py-2 text-xs font-semibold text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              {t("cancel")}
            </button>
            <button
              onClick={() => requestMutation.mutate()}
              disabled={busy}
              className="px-4 py-2 rounded-lg btn-primary text-xs font-semibold shadow-xs flex items-center gap-1.5 disabled:opacity-50"
            >
              {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>{voters.length > 1 ? t("cycle_send_for_approval") : t("cycle_start_now")}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
