import { describe, expect, it } from "vitest";
import {
  dmVariantPool,
  normalizeDmVariants,
  pickDmVariant,
} from "../lib/automation/dm-variants";

describe("rotating DM text (MBH-342)", () => {
  it("falls back to dmMessage when the campaign has no variants", () => {
    expect(dmVariantPool({ dmMessage: "Hi {username}", dmMessages: [] })).toEqual([
      "Hi {username}",
    ]);
    expect(pickDmVariant({ dmMessage: "Hi", dmMessages: null })).toEqual({
      message: "Hi",
      index: 0,
    });
  });

  it("picks across every variant, keeping {username}", () => {
    const source = { dmMessage: "a", dmMessages: ["a {username}", "b {username}", "c {username}"] };
    expect(pickDmVariant(source, () => 0).message).toBe("a {username}");
    expect(pickDmVariant(source, () => 0.5)).toEqual({ message: "b {username}", index: 1 });
    expect(pickDmVariant(source, () => 0.9999)).toEqual({ message: "c {username}", index: 2 });
    // Math.random never returns 1, but a custom source might.
    expect(pickDmVariant(source, () => 1).index).toBe(2);
  });

  it("varies across many sends", () => {
    const source = { dmMessage: "a", dmMessages: ["a", "b", "c", "d", "e"] };
    const seen = new Set(Array.from({ length: 200 }, () => pickDmVariant(source).index));
    expect(seen.size).toBe(5);
  });

  it("ignores blank variants", () => {
    expect(dmVariantPool({ dmMessage: "main", dmMessages: ["  ", ""] })).toEqual(["main"]);
    expect(dmVariantPool({ dmMessage: "main", dmMessages: [" x ", ""] })).toEqual(["x"]);
  });

  it("normalises variants and keeps dmMessage as the first one", () => {
    expect(normalizeDmVariants("old", [" one ", "", "two", "one"])).toEqual({
      dmMessage: "one",
      dmMessages: ["one", "two"],
    });
    expect(normalizeDmVariants("old", undefined)).toEqual({ dmMessage: "old", dmMessages: [] });
    expect(normalizeDmVariants("old", Array.from({ length: 15 }, (_, i) => `m${i}`)).dmMessages).toHaveLength(10);
  });
});
