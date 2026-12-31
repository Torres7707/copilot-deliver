import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { AgentInvocationResult } from '../core/agent-driver.js';
import { TrustBoundaryError } from '../core/errors.js';
import type { GitClient } from '../core/git.js';

const ALLOWED_VERIFIER_TOOLS: ReadonlySet<string> = new Set(['read', 'search']);
const VERIFIER_AGENT_REL_PATH = '.github/agents/deliver-verifier.agent.md';

function parseYamlFrontmatter(raw: string): Record<string, string | string[]> | null {
  const normalized = raw.replace(/\r\n?/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return null;
  }
  const endIdx = normalized.indexOf('\n---\n', 4);
  const endIdxAtEof = endIdx === -1 && normalized.endsWith('\n---') ? normalized.length - 4 : endIdx;
  if (endIdxAtEof === -1) {
    return null;
  }
  const body = normalized.slice(4, endIdxAtEof);
  const fields: Record<string, string | string[]> = {};
  let activeArrayKey: string | null = null;

  for (const line of body.split('\n')) {
    if (activeArrayKey !== null) {
      const listMatch = /^\s+-\s+(.+)$/.exec(line);
      if (listMatch && listMatch[1]) {
        const existing = fields[activeArrayKey];
        const item = listMatch[1].trim().replace(/^['"]|['"]$/g, '');
        if (Array.isArray(existing)) {
          existing.push(item);
        }
        continue;
      }
      if (line.trim().length > 0) {
        activeArrayKey = null;
      }
    }

    const kvMatch = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kvMatch || !kvMatch[1]) {
      continue;
    }
    const key = kvMatch[1].trim();
    const rawValue = (kvMatch[2] ?? '').trim();
    if (rawValue.length === 0) {
      fields[key] = [];
      activeArrayKey = key;
    } else if (rawValue.startsWith('[') && rawValue.endsWith(']')) {
      const inner = rawValue.slice(1, -1).trim();
      fields[key] =
        inner.length === 0
          ? []
          : inner
              .split(',')
              .map((item) => item.trim().replace(/^['"]|['"]$/g, ''))
              .filter((item) => item.length > 0);
    } else {
      fields[key] = rawValue.replace(/^['"]|['"]$/g, '');
    }
  }

  return fields;
}

export async function verifyVerifierAgentProfile(
  git: GitClient,
  worktreePath: string,
  baseRef: string,
  implementerModel: string,
): Promise<void> {
  const diskPath = path.join(worktreePath, VERIFIER_AGENT_REL_PATH);
  let worktreeRaw: string;
  try {
    worktreeRaw = await readFile(diskPath, 'utf8');
  } catch (err) {
    throw new TrustBoundaryError(
      `Missing required verifier profile at ${VERIFIER_AGENT_REL_PATH}`,
      { path: VERIFIER_AGENT_REL_PATH },
      { cause: err },
    );
  }

  const baseRaw = await git.getFileAtRef(worktreePath, baseRef, VERIFIER_AGENT_REL_PATH);
  if (baseRaw !== null && baseRaw !== worktreeRaw) {
    throw new TrustBoundaryError(
      `Verifier profile ${VERIFIER_AGENT_REL_PATH} in worktree differs from base ref "${baseRef}"`,
      { path: VERIFIER_AGENT_REL_PATH, baseRef },
    );
  }

  const authoritativeRaw = baseRaw ?? worktreeRaw;
  const fm = parseYamlFrontmatter(authoritativeRaw);
  if (!fm) {
    throw new TrustBoundaryError(
      `Verifier profile ${VERIFIER_AGENT_REL_PATH} is missing valid YAML frontmatter`,
      { path: VERIFIER_AGENT_REL_PATH },
    );
  }

  if (fm['strict-tools-list'] !== 'true') {
    throw new TrustBoundaryError(
      `Verifier profile ${VERIFIER_AGENT_REL_PATH} must set strict-tools-list: true`,
      { path: VERIFIER_AGENT_REL_PATH, value: fm['strict-tools-list'] },
    );
  }

  if (fm['model-policy'] !== 'required') {
    throw new TrustBoundaryError(
      `Verifier profile ${VERIFIER_AGENT_REL_PATH} must set model-policy: required`,
      { path: VERIFIER_AGENT_REL_PATH, value: fm['model-policy'] },
    );
  }

  const toolsValue = fm.tools;
  const toolsList = Array.isArray(toolsValue) ? toolsValue : [];
  if (toolsList.length === 0) {
    throw new TrustBoundaryError(
      `Verifier profile ${VERIFIER_AGENT_REL_PATH} must declare read-only tools`,
      { path: VERIFIER_AGENT_REL_PATH },
    );
  }
  const disallowedTools = toolsList.filter(
    (tool) => !ALLOWED_VERIFIER_TOOLS.has(tool.trim().toLowerCase()),
  );
  if (disallowedTools.length > 0) {
    throw new TrustBoundaryError(
      `Verifier profile ${VERIFIER_AGENT_REL_PATH} declares disallowed tool(s): ${disallowedTools.join(', ')}`,
      { path: VERIFIER_AGENT_REL_PATH, disallowedTools },
    );
  }

  const model = typeof fm.model === 'string' ? fm.model.trim() : '';
  if (model.length === 0) {
    // No model id is pinned on purpose: a retired id makes the agent unselectable in newer VS Code
    // agent runtimes. The distinct-model guarantee is enforced by the runner configuration
    // (runner.verifierModel must differ from runner.implementerModel) and by the agent body, which
    // tells the user to pick a different available model for the verification run.
    return;
  }
  if (model.toLowerCase() === implementerModel.trim().toLowerCase()) {
    throw new TrustBoundaryError(
      `Verifier profile model "${model}" must differ from implementerModel "${implementerModel}"`,
      { path: VERIFIER_AGENT_REL_PATH, model, implementerModel },
    );
  }
}

export type VerifierVerdict = 'APPROVE' | 'CHANGES_REQUESTED' | 'UNKNOWN';

function extractVerdictFromText(text: string): VerifierVerdict {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return 'UNKNOWN';
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      const raw = rec.verdict ?? rec.status;
      if (typeof raw === 'string') {
        const upper = raw.trim().toUpperCase();
        if (upper === 'APPROVE' || upper === 'APPROVED') {
          return 'APPROVE';
        }
        if (upper === 'CHANGES_REQUESTED' || upper === 'REJECT' || upper === 'REJECTED') {
          return 'CHANGES_REQUESTED';
        }
      }
      if (typeof rec.hookPayload === 'string') {
        return extractVerdictFromText(rec.hookPayload);
      }
      if (typeof rec.hookPayload === 'object' && rec.hookPayload !== null) {
        const nested = rec.hookPayload as Record<string, unknown>;
        const nestedRaw = nested.verdict ?? nested.status ?? nested.message ?? nested.reason;
        if (typeof nestedRaw === 'string') {
          return extractVerdictFromText(nestedRaw);
        }
      }
      if (typeof rec.reason === 'string') {
        return extractVerdictFromText(rec.reason);
      }
    }
  } catch {
    // Plain-text verifier output.
  }

  const lineMatch = /\bverdict\s*[:=]\s*[*`]*\s*(CHANGES_REQUESTED|APPROVE)\b/i.exec(trimmed);
  if (lineMatch && lineMatch[1]) {
    return lineMatch[1].toUpperCase() === 'CHANGES_REQUESTED' ? 'CHANGES_REQUESTED' : 'APPROVE';
  }
  return 'UNKNOWN';
}

export function parseVerifierVerdict(result: AgentInvocationResult): VerifierVerdict {
  if (result.checkpoint) {
    if (
      result.checkpoint.status === 'blocked' ||
      result.checkpoint.status === 'failed' ||
      result.checkpoint.status === 'contract_conflict'
    ) {
      return 'CHANGES_REQUESTED';
    }
    const fromVerifierSummary = result.checkpoint.verifierSummary
      ? extractVerdictFromText(result.checkpoint.verifierSummary)
      : 'UNKNOWN';
    if (fromVerifierSummary !== 'UNKNOWN') {
      return fromVerifierSummary;
    }
    const fromSummary = extractVerdictFromText(result.checkpoint.summary);
    if (fromSummary !== 'UNKNOWN') {
      return fromSummary;
    }
  }
  return extractVerdictFromText(result.stdout);
}
