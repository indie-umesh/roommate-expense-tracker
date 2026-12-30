import React from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import confetti from "canvas-confetti";
import { HandCoins, ArrowRight, CheckCircle2, Clock } from "lucide-react";
import { supabase } from "../lib/supabase";
import { useAuth } from "../context/AuthContext";
import { useLanguage } from "../context/LanguageContext";
import { formatINR } from "../lib/money";
import { localizeName } from "../lib/transliterate";
import { invalidateLedger, canRecordPayment } from "../lib/ledger";
import type { SimplifiedTransfer } from "../lib/balances";
import type { Cycle, Member, PersonalDue, Settlement } from "../lib/types";

interface PersonalDuesCardProps {
  groupId: string;
  members: Member[];
  cycles: Cycle[];
  dues: PersonalDue[];
  personalPayments: Settlement[];
  transfers: SimplifiedTransfer[];
  onCustomPayment: (transfer: SimplifiedTransfer) => void;
  onNotice: (message: string | null) => void;
}

/** Balances carried over from closed cycles, settled directly between two roommates. */
export const PersonalDuesCard: React.FC<PersonalDuesCardProps> = ({
  groupId,
  members,
  cycles,
  dues,
  personalPayments,
  transfers,
  onCustomPayment,
  onNotice,
}) => {
  const { user } = useAuth();
  const { t, currentLanguage } = useLanguage();
  const queryClient = useQueryClient();

  const memberMap = new Map(members.map((m) => [m.id, m]));
  const cycleNoById = new Map(cycles.map((c) => [c.id, c.cycle_no]));

  function nameOf(memberId: string) {
    const m = memberMap.get(memberId);
    if (!m) return t("roommates");
    return m.user_id === user?.id ? t("you") : localizeName(m.display_name, currentLanguage.code);
  }

  const payMutation = useMutation({
    mutationFn: async (tr: SimplifiedTransfer) => {
      const { error } = await supabase.from("settlements").insert({
        group_id: groupId,
        from_member_id: tr.fromMemberId,
        to_member_id: tr.toMemberId,
        amount_paise: tr.amountPaise.toString(),
        settled_on: new Date().toISOString().split("T")[0],
        created_by: user?.id,
        kind: "personal",
      });
      if (error) throw error;
      return tr;
    },
    onSuccess: (tr) => {
      const toM = memberMap.get(tr.toMemberId);
      if (toM?.user_id && toM.user_id !== user?.id) {
        onNotice(
          `Confirmation sent to ${localizeName(toM.display_name, currentLanguage.code)}! Settlement will complete once they approve it.`
        );
      } else {
        onNotice(null);
        confetti({ particleCount: 80, spread: 60, origin: { y: 0.7 } });
      }
      invalidateLedger(queryClient, groupId);
    },
    onError: (err: any) => {
      onNotice(err?.message || t("failed_record_payment"));
    },
  });

  return (
    <div className="card-clean p-6 md:p-8 space-y-5">
      <div className="flex items-start gap-2.5">
        <HandCoins className="w-5 h-5 text-indigo-600 dark:text-indigo-400 shrink-0 mt-0.5" />
        <div>
          <h2 className="text-base md:text-lg font-bold text-[var(--text-primary)]">{t("personal_dues_title")}</h2>
          <p className="text-xs text-[var(--text-muted)] mt-0.5">{t("personal_dues_desc")}</p>
        </div>
      </div>

      {transfers.length === 0 ? (
        <p className="text-xs font-medium text-emerald-600 dark:text-emerald-400">✓ {t("personal_dues_cleared")}</p>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {transfers.map((tr) => {
            const pairCycles = Array.from(
              new Set(
                dues
                  .filter(
                    (d) =>
                      (d.from_member_id === tr.fromMemberId && d.to_member_id === tr.toMemberId) ||
                      (d.from_member_id === tr.toMemberId && d.to_member_id === tr.fromMemberId)
                  )
                  .map((d) => (d.cycle_id ? cycleNoById.get(d.cycle_id) : undefined))
                  .filter((n): n is number => typeof n === "number")
              )
            ).sort((a, b) => a - b);
            const pendingSum = personalPayments
              .filter(
                (s) =>
                  s.status === "pending" &&
                  s.from_member_id === tr.fromMemberId &&
                  s.to_member_id === tr.toMemberId
              )
              .reduce((acc, s) => acc + s.amount_paise, 0n);

            return (
              <div
                key={`${tr.fromMemberId}-${tr.toMemberId}`}
                className="card-clean p-5 flex flex-col justify-between gap-4 border border-slate-200/80 dark:border-white/10"
              >
                <div>
                  <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
                    <span className="font-semibold text-rose-500 dark:text-rose-400 text-sm">{nameOf(tr.fromMemberId)}</span>
                    <ArrowRight className="w-4 h-4 text-[var(--text-muted)]" />
                    <span className="font-semibold text-indigo-600 dark:text-indigo-400 text-sm">{nameOf(tr.toMemberId)}</span>
                  </div>
                  <span className="text-3xl font-extrabold text-[var(--text-primary)] mt-2 block tracking-tight">
                    {formatINR(tr.amountPaise)}
                  </span>
                  {pairCycles.length > 0 && (
                    <span className="inline-block mt-1.5 text-[10px] font-semibold px-2 py-0.5 rounded-md bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300">
                      {t("personal_from_cycles", { cycles: pairCycles.map((n) => `#${n}`).join(", ") })}
                    </span>
                  )}
                  {pendingSum > 0n && (
                    <span className="flex items-center gap-1 mt-1.5 text-[11px] font-semibold text-amber-600 dark:text-amber-400">
                      <Clock className="w-3 h-3" />
                      {formatINR(pendingSum)} awaiting {nameOf(tr.toMemberId)}'s approval
                    </span>
                  )}
                </div>

                {!canRecordPayment(memberMap.get(tr.fromMemberId), memberMap.get(tr.toMemberId), user?.id) ? (
                  <p className="text-[11px] font-medium text-[var(--text-muted)]">
                    🔒 {t("payment_parties_only", {
                      from: localizeName(memberMap.get(tr.fromMemberId)?.display_name || "", currentLanguage.code),
                      to: localizeName(memberMap.get(tr.toMemberId)?.display_name || "", currentLanguage.code),
                    })}
                  </p>
                ) : (
                  <div className="space-y-2">
                    <button
                      onClick={() => payMutation.mutate(tr)}
                      disabled={payMutation.isPending}
                      className="w-full py-2.5 rounded-xl bg-amber-500 hover:bg-amber-600 text-white text-xs font-semibold flex items-center justify-center gap-1.5 transition active:scale-[0.98] cursor-pointer disabled:opacity-50"
                    >
                      <CheckCircle2 className="w-4 h-4" />
                      {t("mark_as_paid")}
                    </button>
                    <button
                      onClick={() => onCustomPayment(tr)}
                      className="w-full py-1.5 text-[11px] font-medium text-[var(--text-muted)] hover:text-indigo-600 dark:hover:text-indigo-400 transition cursor-pointer"
                    >
                      {t("custom_amount_note")}
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
