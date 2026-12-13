import { describe, expect, it } from "vitest";
import { isCurrentFileLoad } from "../src/ui/outline-load-guard";

describe("outline file load guard", () => {
  it("accepts only the still-current file and generation", () => {
    const file = {};
    const otherFile = {};
    expect(isCurrentFileLoad(file, file, 4, 4)).toBe(true);
    expect(isCurrentFileLoad(otherFile, file, 4, 4)).toBe(false);
    expect(isCurrentFileLoad(file, file, 5, 4)).toBe(false);
  });

  it("rejects a read after the view has been unloaded", () => {
    const file = {};
    expect(isCurrentFileLoad(null, file, 8, 8)).toBe(false);
  });
});
