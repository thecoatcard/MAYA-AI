// RPC surface for skills (docs/EXTENSIBILITY.md section 1). Kept out of rpc.ts so the shared file only holds wiring.
import { z } from "zod";
import { skillRoots, type SkillDetail, type SkillInfo, type SkillManager, type SkillScan } from "@coatcard/core";

const skillName = z.string().regex(/^[a-z0-9-]{1,64}$/, "invalid skill name");
const source = z.enum(["project", "project-claude", "user", "user-claude", "builtin"]);

/** zod params for skills.* (merged into the Rpc schema table). */
export const skillSchemas = {
  "skills.list": z.object({ refresh: z.boolean().optional() }).strict(),
  "skills.get": z.object({ name: skillName, source: source.optional() }).strict(),
  "skills.enable": z.object({ name: skillName, sha256: z.string().regex(/^[0-9a-f]{64}$/).optional() }).strict(),
  "skills.disable": z.object({ name: skillName }).strict(),
} as const;

export type SkillsMethod = keyof typeof skillSchemas;
export const isSkillsMethod = (m: string): m is SkillsMethod => Object.hasOwn(skillSchemas, m);

export interface SkillsListResult { skills: SkillInfo[]; warnings: string[]; roots: { source: string; dir: string }[] }

/** Dispatch a validated skills.* call. Throws Error with a user-presentable message on failure. */
export async function handleSkills(mgr: SkillManager, method: SkillsMethod, p: any, cwd: string, log?: (title: string, ok: boolean) => void): Promise<SkillsListResult | { skill: SkillDetail } | { ok: true; skill: SkillInfo }> {
  switch (method) {
    case "skills.list": {
      const scan: SkillScan = mgr.scan(cwd, !!p.refresh);
      return { skills: scan.skills, warnings: scan.warnings, roots: skillRoots(cwd, mgr.userDir, mgr.home, mgr.builtinDir).map((r) => ({ source: r.source, dir: r.dir })) };
    }
    case "skills.get":
      return { skill: mgr.detail(cwd, p.name, p.source) };
    case "skills.enable": {
      const skill = mgr.enable(cwd, p.name, p.sha256);
      log?.(`Skill enabled: ${p.name}`, true);
      return { ok: true, skill };
    }
    case "skills.disable": {
      const skill = mgr.disable(cwd, p.name);
      log?.(`Skill disabled: ${p.name}`, true);
      return { ok: true, skill };
    }
  }
}
