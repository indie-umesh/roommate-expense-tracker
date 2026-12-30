import { describe, it, expect } from "vitest";
import { canRecordPayment } from "../ledger";
import type { Member } from "../types";

const member = (id: string, userId: string | null): Member => ({
  id,
  group_id: "g",
  user_id: userId,
  display_name: id,
  role: "member",
  payday_day: null,
  created_at: "",
});

describe("canRecordPayment", () => {
  const umesh = member("umesh", "u-umesh");
  const aman = member("aman", "u-aman");
  const ritesh = member("ritesh", "u-ritesh");

  it("allows only the payer or the receiver", () => {
    expect(canRecordPayment(umesh, ritesh, "u-umesh")).toBe(true);
    expect(canRecordPayment(umesh, ritesh, "u-ritesh")).toBe(true);
    expect(canRecordPayment(umesh, ritesh, "u-aman")).toBe(false);
    expect(canRecordPayment(aman, ritesh, "u-umesh")).toBe(false);
  });

  it("lets any member record between two roommates without accounts", () => {
    const ghostA = member("ghostA", null);
    const ghostB = member("ghostB", null);
    expect(canRecordPayment(ghostA, ghostB, "u-aman")).toBe(true);
    expect(canRecordPayment(ghostA, ritesh, "u-aman")).toBe(false);
    expect(canRecordPayment(ghostA, ritesh, "u-ritesh")).toBe(true);
  });
});
