import { describe, expect, it } from "vitest";
import { windowsStageRoot } from "./windows-stage-root.mjs";

const project = String.raw`D:\a\MAYA-AI\MAYA-AI`;
const parent = String.raw`D:\a\MAYA-AI`;
const otherVolume = String.raw`C:\Users\runneradmin\AppData\Local\Temp`;
const runnerTemp = String.raw`D:\a\_temp`;
const identity = (entry: string) => entry;

describe("Windows packaging staging", () => {
  it("prefers runner temp on the canonical project volume", () => {
    expect(windowsStageRoot(project, [runnerTemp, otherVolume], identity)).toBe(runnerTemp);
  });

  it("falls back to a project sibling when temp is on another volume", () => {
    expect(windowsStageRoot(project, [otherVolume, String.raw`${project}\nested`], identity)).toBe(parent);
  });

  it("checks resolved volumes and ignores missing and relative locations", () => {
    const junction = String.raw`D:\temp-link`;
    const missing = String.raw`D:\does-not-exist`;
    const resolve = (entry: string) => {
      if (entry === junction) return otherVolume;
      if (entry === missing) throw new Error("ENOENT");
      return entry;
    };
    expect(windowsStageRoot(project, [junction, missing, "relative", runnerTemp], resolve)).toBe(runnerTemp);
  });

  it("fails closed when no same-volume location outside the project exists", () => {
    expect(() => windowsStageRoot(project, [otherVolume], (entry: string) => {
      if (entry === parent) throw new Error("ENOENT");
      return entry;
    })).toThrow("No usable same-volume");
  });
});
