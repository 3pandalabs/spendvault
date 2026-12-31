import { describe, expect, it } from "vitest";
import { REPORT_REASONS, reportBody } from "./askReport";

describe("reportBody", () => {
  it("sends only reason, feature and a trimmed comment", () => {
    expect(reportBody("wrong", "  the total looks off  ")).toEqual({ reason: "wrong", feature: "ask", comment: "the total looks off" });
  });
  it("drops an empty comment", () => {
    expect(reportBody("offensive", "   ", "coach")).toEqual({ reason: "offensive", feature: "coach" });
  });
  it("caps the comment at 500 characters", () => {
    expect(reportBody("other", "x".repeat(600)).comment).toHaveLength(500);
  });
  it("offers the four reasons the API accepts", () => {
    expect(REPORT_REASONS.map((r) => r.value)).toEqual(["wrong", "offensive", "unsafe", "other"]);
  });
});
