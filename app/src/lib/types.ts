export interface Profile {
  id: string;
  phone: string | null;
  display_name: string;
  security_question?: string | null;
  security_answer?: string | null;
  created_at: string;
}

export interface Group {
  id: string;
  name: string;
  invite_code: string;
  created_by: string;
  created_at: string;
}

export interface Member {
  id: string;
  group_id: string;
  user_id: string | null;
  display_name: string;
  role: "admin" | "member";
  payday_day: number | null;
  phone?: string | null;
  upi_id?: string | null;
  notes?: string | null;
  created_at: string;
}

export interface ExpenseSplit {
  expense_id: string;
  member_id: string;
  share_paise: bigint;
}

export interface Expense {
  id: string;
  group_id: string;
  paid_by_member_id: string;
  amount_paise: bigint;
  details: string;
  spent_on: string;
  created_by: string;
  updated_at: string;
  deleted_at: string | null;
  created_at: string;
  cycle_id?: string | null;
  cycle?: { status: "active" | "closed"; cycle_no: number } | null;
  splits?: ExpenseSplit[];
}

export type SettlementStatus = "pending" | "approved" | "rejected";

// group: payment inside the current cycle
// carry_forward: system entry that moved a cycle debt into personal dues
// personal: payment against personal dues (belongs to no cycle)
export type SettlementKind = "group" | "personal" | "carry_forward";

export interface Settlement {
  id: string;
  group_id: string;
  from_member_id: string;
  to_member_id: string;
  amount_paise: bigint;
  settled_on: string;
  note: string | null;
  status?: SettlementStatus;
  approved_by?: string | null;
  approved_at?: string | null;
  kind?: SettlementKind;
  cycle_id?: string | null;
  created_by: string;
  deleted_at: string | null;
  created_at: string;
}

export interface Cycle {
  id: string;
  group_id: string;
  cycle_no: number;
  status: "active" | "closed";
  started_at: string;
  closed_at: string | null;
  created_by: string | null;
  created_at: string;
}

export interface PersonalDue {
  id: string;
  group_id: string;
  from_member_id: string; // owes
  to_member_id: string; // is owed
  amount_paise: bigint;
  cycle_id: string | null;
  settlement_id: string | null;
  note: string | null;
  created_by: string | null;
  created_at: string;
}

export interface CycleRequestVote {
  request_id: string;
  member_id: string;
  user_id: string;
  created_at: string;
}

export interface CycleRequest {
  id: string;
  group_id: string;
  cycle_id: string;
  requested_by: string | null;
  status: "pending" | "approved" | "rejected" | "cancelled";
  created_at: string;
  votes: CycleRequestVote[];
}

export interface Checkpoint {
  id: string;
  group_id: string;
  note: string | null;
  created_by: string;
  created_at: string;
}

export interface MemberBalanceView {
  member_id: string;
  group_id: string;
  user_id: string | null;
  display_name: string;
  total_paid_paise: bigint;
  total_share_paise: bigint;
  total_settled_out_paise: bigint;
  total_settled_in_paise: bigint;
  net_paise: bigint;
}
