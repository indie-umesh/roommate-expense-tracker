import React, { useState } from "react";
import { useParams, useNavigate } from "react-router-dom";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { supabase } from "../lib/supabase";
import { useAuth } from "../context/AuthContext";
import { useLanguage } from "../context/LanguageContext";
import { formatINR } from "../lib/money";
import { calculatePairwiseDebts } from "../lib/balances";
import { formatDateLocale } from "../lib/i18n";
import { localizeName } from "../lib/transliterate";
import type { Member, Expense, Settlement } from "../lib/types";
import { RecordSettlementModal } from "../components/RecordSettlementModal";
import {
  ChevronLeft,
  CheckCircle2,
  ArrowRight,
  Plus,
  History,
  Clock,
  Check,
  X,
} from "lucide-react";
import confetti from "canvas-confetti";

export const SettleUpPage: React.FC = () => {
  const { groupId } = useParams<{ groupId: string }>();
  const navigate = useNavigate();
  const { user } = useAuth();
  const { t, currentLanguage } = useLanguage();
  const queryClient = useQueryClient();

  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [showRecordSettlementModal, setShowRecordSettlementModal] = useState(false);
  const [settlementModalInitial, setSettlementModalInitial] = useState<{
    fromMemberId?: string;
    toMemberId?: string;
    amountPaise?: bigint;
  }>({});

  // Fetch members
  const { data: members = [] } = useQuery<Member[]>({
    queryKey: ["group-members", groupId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("members")
        .select("*")
        .eq("group_id", groupId);
      if (error) throw error;
      return data;
    },
    enabled: !!groupId,
  });

  // Fetch active expenses
  const { data: expenses = [] } = useQuery<Expense[]>({
    queryKey: ["group-expenses", groupId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("expenses")
        .select(`*, splits:expense_splits(*)`)
        .eq("group_id", groupId)
        .is("deleted_at", null);
      if (error) throw error;
      return (data || []).map((exp: any) => ({
        ...exp,
        amount_paise: exp.amount_paise ? BigInt(String(exp.amount_paise).split(".")[0]) : 0n,
        splits: (exp.splits || []).map((s: any) => ({
          ...s,
          share_paise: s.share_paise ? BigInt(String(s.share_paise).split(".")[0]) : 0n,
        })),
      }));
    },
    enabled: !!groupId,
  });

  // Fetch active settlements
  const { data: settlements = [] } = useQuery<Settlement[]>({
    queryKey: ["group-settlements", groupId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("settlements")
        .select("*")
        .eq("group_id", groupId)
        .is("deleted_at", null)
        .order("settled_on", { ascending: false });
      if (error) throw error;
      return (data || []).map((s: any) => ({
        ...s,
        amount_paise: s.amount_paise ? BigInt(String(s.amount_paise).split(".")[0]) : 0n,
      }));
    },
    enabled: !!groupId,
  });

  const memberMap = new Map(members.map((m) => [m.id, m]));
  const memberIds = members.map((m) => m.id);
  const simplifiedTransfers = calculatePairwiseDebts(memberIds, expenses, settlements);
  const pendingSettlements = settlements.filter((s) => s.status === "pending");
  const historySettlements = settlements.filter((s) => s.status !== "pending");

  // Settle Mutation
  const recordSettlementMutation = useMutation({
    mutationFn: async ({
      fromMemberId,
      toMemberId,
      amountPaise,
    }: {
      fromMemberId: string;
      toMemberId: string;
      amountPaise: bigint;
    }) => {
      const { error } = await supabase.from("settlements").insert({
        group_id: groupId,
        from_member_id: fromMemberId,
        to_member_id: toMemberId,
        amount_paise: amountPaise.toString(),
        settled_on: new Date().toISOString().split("T")[0],
        created_by: user?.id,
      });
      if (error) throw error;
      return { toMemberId };
    },
    onSuccess: (res) => {
      const toM = memberMap.get(res.toMemberId);
      const needsApproval = Boolean(toM?.user_id && toM.user_id !== user?.id);
      if (needsApproval && toM) {
        setNotice(
          `Confirmation sent to ${localizeName(toM.display_name, currentLanguage.code)}! Settlement will complete once they approve it.`
        );
      } else {
        setNotice(null);
        confetti({ particleCount: 70, spread: 60 });
      }
      setError(null);
      queryClient.invalidateQueries({ queryKey: ["group-settlements", groupId] });
      queryClient.invalidateQueries({ queryKey: ["group-expenses", groupId] });
      queryClient.invalidateQueries({ queryKey: ["group-balances", groupId] });
    },
    onError: (err: any) => {
      setError(err?.message || "Failed to record settlement");
    },
  });

  const respondSettlementMutation = useMutation({
    mutationFn: async ({
      settlementId,
      action,
    }: {
      settlementId: string;
      action: "approve" | "reject" | "cancel";
    }) => {
      const { error } = await supabase.rpc("respond_to_settlement", {
        p_settlement_id: settlementId,
        p_action: action,
      });
      if (error) throw error;
      return action;
    },
    onSuccess: (action) => {
      if (action === "approve") {
        confetti({ particleCount: 70, spread: 60 });
        setNotice("Payment approved and settled!");
      } else if (action === "reject") {
        setNotice("Payment request rejected.");
      } else {
        setNotice("Pending payment request cancelled.");
      }
      setError(null);
      queryClient.invalidateQueries({ queryKey: ["group-settlements", groupId] });
      queryClient.invalidateQueries({ queryKey: ["group-expenses", groupId] });
      queryClient.invalidateQueries({ queryKey: ["group-balances", groupId] });
    },
    onError: (err: any) => {
      setError(err?.message || "Failed to update settlement");
    },
  });

  return (
    <div className="min-h-screen bg-[var(--bg-page)] text-[var(--text-primary)] flex flex-col transition-colors duration-200 pb-12">
      <header className="h-16 bg-white/90 dark:bg-[#111827]/90 backdrop-blur-md border-b border-slate-200/80 dark:border-white/10 flex items-center sticky top-0 z-10 transition-all">
        <div className="max-w-2xl w-full h-full mx-auto px-4 flex items-center justify-between">
          <button
            onClick={() => navigate(`/group/${groupId}`)}
            className="w-9 h-9 flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:bg-slate-100 dark:hover:bg-white/10 rounded-xl transition cursor-pointer"
          >
            <ChevronLeft className="w-5 h-5" />
          </button>
          <h1 className="font-bold text-base text-[var(--text-primary)] tracking-tight">{t("settle")}</h1>
          <button
            onClick={() => {
              setSettlementModalInitial({});
              setShowRecordSettlementModal(true);
            }}
            className="btn-surface h-9 px-3 rounded-xl text-xs font-semibold flex items-center gap-1.5 cursor-pointer shadow-xs"
          >
            <Plus className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
            <span className="hidden sm:inline">Custom</span> {t("settle")}
          </button>
        </div>
      </header>

      <main className="flex-1 p-4 md:p-6 max-w-2xl w-full mx-auto space-y-5">
        {error && (
          <div className="p-3.5 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-500/30 rounded-xl text-rose-700 dark:text-rose-300 text-xs font-medium">
            {error}
          </div>
        )}

        {notice && (
          <div className="p-3.5 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-500/30 rounded-xl text-amber-800 dark:text-amber-200 text-xs font-medium flex items-center justify-between gap-2">
            <span>{notice}</span>
            <button onClick={() => setNotice(null)} className="opacity-60 hover:opacity-100 cursor-pointer">
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* Pending Confirmations */}
        {pendingSettlements.length > 0 && (
          <div className="card-clean p-6 space-y-4 border-amber-300/70 dark:border-amber-500/30 bg-amber-50/40 dark:bg-amber-950/10">
            <div className="flex items-center gap-2">
              <Clock className="w-4 h-4 text-amber-600 dark:text-amber-400" />
              <h2 className="text-sm font-bold text-[var(--text-primary)]">
                Pending Confirmations ({pendingSettlements.length})
              </h2>
            </div>
            <div className="space-y-3">
              {pendingSettlements.map((s) => {
                const from = memberMap.get(s.from_member_id);
                const to = memberMap.get(s.to_member_id);
                const isReceiverMe = to?.user_id === user?.id;
                const canCancel = s.created_by === user?.id || from?.user_id === user?.id;
                const fromName = from ? (from.user_id === user?.id ? t("you") : localizeName(from.display_name, currentLanguage.code)) : "Someone";
                const toName = to ? (to.user_id === user?.id ? t("you") : localizeName(to.display_name, currentLanguage.code)) : "Someone";

                return (
                  <div
                    key={s.id}
                    className="p-4 bg-white dark:bg-[#111827] border border-amber-200/80 dark:border-amber-500/20 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="space-y-1">
                      <div className="flex items-center gap-1.5 text-xs">
                        <span className="font-bold text-rose-600 dark:text-rose-400">{fromName}</span>
                        <ArrowRight className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                        <span className="font-bold text-emerald-600 dark:text-emerald-400">{toName}</span>
                        <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300 font-semibold">
                          {isReceiverMe ? "Needs your approval" : `Waiting for ${toName}`}
                        </span>
                      </div>
                      <div className="text-lg font-extrabold text-[var(--text-primary)]">
                        {formatINR(s.amount_paise)}
                      </div>
                      {s.note && (
                        <span className="inline-block text-[11px] bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 px-2 py-0.5 rounded-md font-medium">
                          💬 {s.note}
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      {isReceiverMe ? (
                        <>
                          <button
                            onClick={() => respondSettlementMutation.mutate({ settlementId: s.id, action: "reject" })}
                            disabled={respondSettlementMutation.isPending}
                            className="px-3 py-1.5 rounded-lg border border-rose-200 dark:border-rose-500/30 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 text-xs font-semibold flex items-center gap-1 cursor-pointer disabled:opacity-50"
                          >
                            <X className="w-3.5 h-3.5" />
                            <span>Reject</span>
                          </button>
                          <button
                            onClick={() => respondSettlementMutation.mutate({ settlementId: s.id, action: "approve" })}
                            disabled={respondSettlementMutation.isPending}
                            className="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold flex items-center gap-1 cursor-pointer shadow-xs disabled:opacity-50"
                          >
                            <Check className="w-3.5 h-3.5" />
                            <span>Approve</span>
                          </button>
                        </>
                      ) : canCancel ? (
                        <button
                          onClick={() => respondSettlementMutation.mutate({ settlementId: s.id, action: "cancel" })}
                          disabled={respondSettlementMutation.isPending}
                          className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-white/10 text-[var(--text-muted)] hover:text-rose-600 text-xs font-semibold cursor-pointer disabled:opacity-50"
                        >
                          Cancel Request
                        </button>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Minimal Transfers Card */}
        <div className="card-clean p-6 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h2 className="text-base font-bold text-[var(--text-primary)]">
                {t("optimal_settle_plan")}
              </h2>
              <p className="text-xs text-[var(--text-muted)] mt-0.5">
                {t("optimal_settle_desc")}
              </p>
            </div>
            <button
              onClick={() => {
                setSettlementModalInitial({});
                setShowRecordSettlementModal(true);
              }}
              className="btn-primary py-1.5 px-3 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5 shadow-xs cursor-pointer self-start sm:self-auto"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{t("record_payment")}</span>
            </button>
          </div>

          {simplifiedTransfers.length === 0 ? (
            <div className="text-center py-10 text-emerald-600 dark:text-emerald-400 text-sm font-semibold">
              <CheckCircle2 className="w-10 h-10 mx-auto mb-2 text-emerald-500" />
              {t("all_debts_cleared")}
            </div>
          ) : (
            <div className="space-y-3">
              {simplifiedTransfers.map((item, idx) => {
                const fromMember = memberMap.get(item.fromMemberId);
                const toMember = memberMap.get(item.toMemberId);
                const pendingPairSum = pendingSettlements
                  .filter((s) => s.from_member_id === item.fromMemberId && s.to_member_id === item.toMemberId)
                  .reduce((acc, s) => acc + s.amount_paise, 0n);

                return (
                  <div
                    key={idx}
                    className="p-4 bg-slate-50 dark:bg-white/[0.03] border border-slate-200/80 dark:border-white/10 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div>
                      <div className="flex items-center gap-1.5 text-xs text-[var(--text-primary)]">
                        <span className="font-bold text-rose-600 dark:text-rose-400">
                          {fromMember ? (fromMember.user_id === user?.id ? t("you") : localizeName(fromMember.display_name, currentLanguage.code)) : "Someone"}
                        </span>
                        <ArrowRight className="w-3.5 h-3.5 text-[var(--text-muted)]" />
                        <span className="font-bold text-emerald-600 dark:text-emerald-400">
                          {toMember ? (toMember.user_id === user?.id ? t("you") : localizeName(toMember.display_name, currentLanguage.code)) : "Someone"}
                        </span>
                      </div>
                      <div className="text-xl font-extrabold text-[var(--text-primary)] mt-1">
                        {formatINR(item.amountPaise)}
                      </div>
                      {pendingPairSum > 0n && (
                        <span className="inline-flex items-center gap-1 mt-1 text-[11px] font-semibold text-amber-600 dark:text-amber-400">
                          <Clock className="w-3 h-3" />
                          {formatINR(pendingPairSum)} awaiting approval
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        onClick={() => {
                          setSettlementModalInitial({
                            fromMemberId: item.fromMemberId,
                            toMemberId: item.toMemberId,
                            amountPaise: item.amountPaise,
                          });
                          setShowRecordSettlementModal(true);
                        }}
                        className="px-3 py-1.5 text-xs font-medium text-[var(--text-muted)] hover:text-indigo-600 dark:hover:text-indigo-400 cursor-pointer"
                      >
                        {t("custom_amount_note")}
                      </button>
                      <button
                        onClick={() =>
                          recordSettlementMutation.mutate({
                            fromMemberId: item.fromMemberId,
                            toMemberId: item.toMemberId,
                            amountPaise: item.amountPaise,
                          })
                        }
                        disabled={recordSettlementMutation.isPending}
                        className="px-4 py-2 btn-amber text-xs font-semibold rounded-lg flex items-center gap-1.5 cursor-pointer shadow-xs disabled:opacity-50"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>{t("mark_as_paid")}</span>
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Payment History */}
        <div className="card-clean p-6 space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <History className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
              <h3 className="font-bold text-sm text-[var(--text-primary)]">
                {t("payment_history", { count: historySettlements.length })}
              </h3>
            </div>
          </div>

          {historySettlements.length === 0 ? (
            <div className="text-center py-8 text-xs text-[var(--text-muted)]">
              {t("no_payments_yet")}
            </div>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-white/10">
              {historySettlements.map((s) => {
                const from = memberMap.get(s.from_member_id);
                const to = memberMap.get(s.to_member_id);
                return (
                  <div
                    key={s.id}
                    className="py-3 flex items-center justify-between gap-3 text-xs"
                  >
                    <div className="space-y-0.5">
                      <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                        <span className="font-semibold text-rose-500 dark:text-rose-400">
                          {from ? (from.user_id === user?.id ? t("you") : localizeName(from.display_name, currentLanguage.code)) : t("roommates")}
                        </span>
                        <span className="text-[var(--text-muted)]">{t("pays")}</span>
                        <span className="font-semibold text-emerald-600 dark:text-emerald-400">
                          {to ? (to.user_id === user?.id ? t("you") : localizeName(to.display_name, currentLanguage.code)) : t("roommates")}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[11px] text-[var(--text-muted)]">
                          {formatDateLocale(s.settled_on, currentLanguage.code, {
                            day: "numeric",
                            month: "short",
                            year: "numeric",
                          })}
                        </span>
                        {s.status === "rejected" && (
                          <span className="text-[10px] bg-rose-50 dark:bg-rose-950/40 text-rose-600 dark:text-rose-400 px-2 py-0.5 rounded-md font-semibold">
                            Rejected
                          </span>
                        )}
                        {s.note && (
                          <span className="text-[11px] bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 px-2 py-0.5 rounded-md font-medium border border-indigo-200/50 dark:border-indigo-800/40">
                            💬 {s.note}
                          </span>
                        )}
                      </div>
                    </div>
                    <span className="text-sm font-extrabold text-[var(--text-primary)]">
                      {formatINR(s.amount_paise)}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </main>

      {/* Record Settlement / Reimbursement Modal */}
      <RecordSettlementModal
        groupId={groupId!}
        members={members}
        isOpen={showRecordSettlementModal}
        onClose={() => setShowRecordSettlementModal(false)}
        initialFromMemberId={settlementModalInitial.fromMemberId}
        initialToMemberId={settlementModalInitial.toMemberId}
        initialAmountPaise={settlementModalInitial.amountPaise}
      />
    </div>
  );
};
