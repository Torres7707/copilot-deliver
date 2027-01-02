/** Managed skill content recognition shared by init, upgrade and hazard inspection (T16). */
import { createHash } from 'node:crypto';
import { buildGrillSpecSkill } from './skills/grill-spec.js';
import {
  buildImplementGuardSkill,
  buildPrVerifierSkill,
  buildSpecSeamsSkill,
} from './templates-guardrails.js';
import { buildDeliverSkill } from './templates-deliver.js';

export const MANAGED_SKILL_PATHS: readonly string[] = [
  '.github/skills/grill-spec/SKILL.md',
  '.github/skills/deliver/SKILL.md',
  '.github/skills/deliver-spec-seams/SKILL.md',
  '.github/skills/deliver-implement-guard/SKILL.md',
  '.github/skills/deliver-pr-verifier/SKILL.md',
];

export function parseSkillName(content: string): string | null {
  if (!content.startsWith('---\n')) {
    return null;
  }
  const end = content.indexOf('\n---', 4);
  if (end === -1) {
    return null;
  }
  for (const line of content.slice(4, end).split('\n')) {
    const separator = line.indexOf(':');
    if (separator > 0 && line.slice(0, separator).trim() === 'name') {
      return line.slice(separator + 1).trim();
    }
  }
  return null;
}

export function idealSkillContent(skillPath: string): string {
  if (skillPath === '.github/skills/grill-spec/SKILL.md') {
    return buildGrillSpecSkill().content;
  }
  if (skillPath === '.github/skills/deliver-spec-seams/SKILL.md') {
    return buildSpecSeamsSkill();
  }
  if (skillPath === '.github/skills/deliver-implement-guard/SKILL.md') {
    return buildImplementGuardSkill();
  }
  if (skillPath === '.github/skills/deliver-pr-verifier/SKILL.md') {
    return buildPrVerifierSkill();
  }
  if (skillPath === '.github/skills/deliver/SKILL.md') {
    return buildDeliverSkill();
  }
  throw new Error(`No template source registered for ${skillPath}`);
}

/** SHA-256 of the official v0.1.2 skill bodies, so upgrades refresh them but keep user edits. */
export const LEGACY_SKILL_SHA256: Readonly<Record<string, string>> = {
  '.github/skills/deliver-spec-seams/SKILL.md':
    'b9aa8a073519b30f739d429b060888679b6224d940774ad1b30e85628af211c9',
  '.github/skills/deliver-implement-guard/SKILL.md':
    'fc93d1d40826a66587905b68f12cf316e563606cb83047864c071d2c8c2f42fb',
  '.github/skills/deliver-pr-verifier/SKILL.md':
    '8f397aed68fafe9873fb73d8d57dd2d2063b15b6a6057e892a6bc36e67abd3ae',
  '.github/skills/deliver/SKILL.md':
    '7ec84bb83de7556a5dfba94131431d70103acd05d90b6e594ca2da52b1939ace',
};

export function isLegacyManagedSkill(skillPath: string, existing: string): boolean {
  const expected = LEGACY_SKILL_SHA256[skillPath];
  if (expected === undefined) {
    return false;
  }
  const normalized = existing.replace(/\r\n/g, '\n');
  return createHash('sha256').update(normalized, 'utf8').digest('hex') === expected;
}

/** A same-name skill that is neither the current source nor a known official version is user content. */
export function isCustomManagedSkill(skillPath: string, existing: string): boolean {
  const normalized = existing.replace(/\r\n/g, '\n');
  if (normalized === idealSkillContent(skillPath).replace(/\r\n/g, '\n')) {
    return false;
  }
  if (isLegacyManagedSkill(skillPath, existing)) {
    return false;
  }
  if (/your team|team-owned|customer-owned|internal/i.test(existing)) {
    return true;
  }
  return true;
}
