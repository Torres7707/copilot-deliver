import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { DEFAULT_CONFIG_FILENAME, type DeliverConfig, loadConfig } from '../core/config.js';
import { ConfigError } from '../core/errors.js';
import { ExecGitClient, type GitClient } from '../core/git.js';
import { extractAcIds, parseSpecMarkdown } from '../core/spec-parser.js';
import {
  parseAxeAttachmentBody,
  type PlaywrightAnnotationLike,
  type PlaywrightReporterAxeAttachment,
  type PlaywrightReporterImageAttachment,
  type PlaywrightReporterTestEntry,
  type PlaywrightTestStatus,
} from './playwright-reporter.js';

export type EvidenceAcStatus = 'verified' | 'failed' | 'unverified';

export const EvidenceAcStatusSchema = z.enum(['verified', 'failed', 'unverified']);

export const EvidenceScreenshotSchema = z.object({
  path: z.string().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  viewport: z.string().min(1).optional(),
  state: z.string().min(1).optional(),
});

export const EvidenceAcEntrySchema = z.object({
  id: z.string().min(1),
  description: z.string(),
  status: EvidenceAcStatusSchema,
  tests: z.array(z.string()),
  screenshots: z.array(EvidenceScreenshotSchema),
  axeViolations: z.number().int().min(0).optional(),
  notes: z.string().optional(),
});

export const EvidenceManifestSchema = z.object({
  version: z.literal(1),
  specPath: z.string().min(1),
  specSlug: z.string().min(1),
  commitSha: z.string().min(1),
  generatedAt: z.string().min(1),
  entries: z.array(EvidenceAcEntrySchema),
  summary: z.object({
    total: z.number().int().min(0),
    verified: z.number().int().min(0),
    failed: z.number().int().min(0),
    unverified: z.number().int().min(0),
  }),
});

export interface EvidenceOptions {
  cwd?: string;
  specPath: string;
  playwrightReportPath?: string;
  axeReportPath?: string;
  outputDir?: string;
  commitSha?: string;
  configPath?: string;
  git?: GitClient;
}

export interface EvidenceAcEntry {
  id: string;
  description: string;
  status: EvidenceAcStatus;
  tests: string[];
  screenshots: Array<{
    path: string;
    sha256: string;
    viewport?: string;
    state?: string;
  }>;
  axeViolations?: number;
  notes?: string;
}

export interface EvidenceManifest {
  version: 1;
  specPath: string;
  specSlug: string;
  commitSha: string;
  generatedAt: string;
  entries: EvidenceAcEntry[];
  summary: {
    total: number;
    verified: number;
    failed: number;
    unverified: number;
  };
}

export interface EvidenceResult {
  ok: boolean;
  manifestPath: string;
  markdownTable: string;
  manifest: EvidenceManifest;
}

export interface EvidenceIntegrityResult {
  ok: boolean;
  commitMatches: boolean;
  expectedCommitSha: string;
  actualCommitSha?: string;
  missingFiles: string[];
  hashMismatches: Array<{
    path: string;
    expected: string;
    actual: string;
  }>;
}

interface ParsedAxeReport {
  globalViolations?: number;
  byAc: Map<string, number>;
  reports: Array<{
    acId?: string;
    route?: string;
    violations: number;
  }>;
}

const IMAGE_EXT_PATTERN = /\.(?:png|jpe?g|webp|gif)$/i;
const DEFAULT_OUTPUT_SUBDIR = path.join('.copilot-deliver', 'evidence');
const AUTO_PLAYWRIGHT_REPORT_CANDIDATES: readonly string[] = [
  path.join('.copilot-deliver', 'evidence', 'playwright-raw.json'),
  path.join('playwright-report', 'results.json'),
  path.join('test-results', 'results.json'),
];
const PROJECT_ROOT_MARKERS: readonly string[] = ['.git', '.copilot-deliver.json', 'package.json'];

function toPosixPath(value: string): string {
  return value.replaceAll('\\', '/');
}

function isContainedWithinRoot(realRoot: string, realTarget: string): boolean {
  const rel = path.relative(realRoot, realTarget);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function loadOptionalEvidenceConfig(
  cwd: string,
  configPath?: string,
): Promise<DeliverConfig | null> {
  if (configPath) {
    return loadConfig(cwd, configPath);
  }
  const defaultPath = path.resolve(cwd, DEFAULT_CONFIG_FILENAME);
  if (!(await isRegularFile(defaultPath))) {
    return null;
  }
  return loadConfig(cwd);
}

function formatRelativeOrAbsolute(cwd: string, targetPath: string): string {
  const rel = path.relative(cwd, targetPath);
  if (rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return toPosixPath(rel);
  }
  return targetPath;
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile();
  } catch {
    return false;
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readJsonFile(filePath: string, label: string): Promise<unknown> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new ConfigError(`Unable to read ${label} at ${filePath}: ${message}`, {
      path: filePath,
    }, { cause: err });
  }

  try {
    return JSON.parse(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new ConfigError(`Invalid JSON in ${label} at ${filePath}: ${message}`, {
      path: filePath,
    }, { cause: err });
  }
}

function computeSha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function normalizeStatus(raw: unknown): PlaywrightTestStatus {
  if (
    raw === 'passed' ||
    raw === 'failed' ||
    raw === 'timedOut' ||
    raw === 'skipped' ||
    raw === 'interrupted'
  ) {
    return raw;
  }
  if (raw === 'expected' || raw === 'flaky') {
    return 'passed';
  }
  return 'failed';
}

function asAnnotationArray(value: unknown): PlaywrightAnnotationLike[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const result: PlaywrightAnnotationLike[] = [];
  for (const item of value) {
    if (typeof item === 'object' && item !== null && 'type' in item) {
      const rec = item as Record<string, unknown>;
      if (typeof rec.type === 'string') {
        result.push({
          type: rec.type,
          description: typeof rec.description === 'string' ? rec.description : undefined,
        });
      }
    }
  }
  return result;
}

function extractAnnotationValue(
  annotations: readonly PlaywrightAnnotationLike[],
  typeName: string,
): string | undefined {
  const target = typeName.toLowerCase();
  for (const annotation of annotations) {
    if (annotation.type.trim().toLowerCase() === target) {
      const value = annotation.description?.trim();
      if (value && value.length > 0) {
        return value;
      }
    }
  }
  return undefined;
}

function collectAcIds(
  title: string,
  annotations: readonly PlaywrightAnnotationLike[],
): string[] {
  const parts: string[] = [title];
  for (const annotation of annotations) {
    if (annotation.type.trim().toLowerCase() === 'ac' && annotation.description) {
      for (const token of annotation.description.split(',')) {
        const trimmed = token.trim();
        if (trimmed.length > 0) {
          parts.push(trimmed);
        }
      }
    }
  }
  return extractAcIds(parts.join(' '));
}

function normalizeFormatAEntry(raw: unknown): PlaywrightReporterTestEntry | null {
  if (typeof raw !== 'object' || raw === null) {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  const title = typeof rec.title === 'string' ? rec.title : '';
  const fullTitle = typeof rec.fullTitle === 'string' && rec.fullTitle.length > 0 ? rec.fullTitle : title;
  const acIdsRaw = Array.isArray(rec.acIds)
    ? rec.acIds.filter((id): id is string => typeof id === 'string')
    : [];
  const acIds = extractAcIds([...acIdsRaw, title].join(' '));

  const images: PlaywrightReporterImageAttachment[] = [];
  if (Array.isArray(rec.images)) {
    for (const item of rec.images) {
      if (typeof item === 'object' && item !== null) {
        const img = item as Record<string, unknown>;
        if (typeof img.path === 'string' && img.path.length > 0) {
          images.push({
            path: img.path,
            name: typeof img.name === 'string' ? img.name : path.basename(img.path),
            contentType: typeof img.contentType === 'string' ? img.contentType : 'image/png',
          });
        }
      }
    }
  }

  const axe: PlaywrightReporterAxeAttachment[] = [];
  if (Array.isArray(rec.axe)) {
    for (const item of rec.axe) {
      if (typeof item === 'object' && item !== null) {
        const a = item as Record<string, unknown>;
        const axeEntry: PlaywrightReporterAxeAttachment = {
          name: typeof a.name === 'string' ? a.name : 'axe',
        };
        if (typeof a.path === 'string') {
          axeEntry.path = a.path;
        }
        if (Array.isArray(a.violations)) {
          axeEntry.violations = a.violations;
        }
        if (typeof a.violationCount === 'number' && Number.isFinite(a.violationCount)) {
          axeEntry.violationCount = a.violationCount;
        }
        axe.push(axeEntry);
      }
    }
  }

  const entry: PlaywrightReporterTestEntry = {
    title,
    fullTitle,
    status: normalizeStatus(rec.status),
    durationMs: typeof rec.durationMs === 'number' ? Math.round(rec.durationMs) : 0,
    acIds,
    images,
    axe,
  };
  if (typeof rec.state === 'string' && rec.state.length > 0) {
    entry.state = rec.state;
  }
  if (typeof rec.route === 'string' && rec.route.length > 0) {
    entry.route = rec.route;
  }
  if (typeof rec.viewport === 'string' && rec.viewport.length > 0) {
    entry.viewport = rec.viewport;
  }
  return entry;
}

function collectBuiltInSuiteTests(
  suites: unknown[],
  parentTitles: string[],
  out: PlaywrightReporterTestEntry[],
): void {
  for (const rawSuite of suites) {
    if (typeof rawSuite !== 'object' || rawSuite === null) {
      continue;
    }
    const suite = rawSuite as Record<string, unknown>;
    const suiteTitle = typeof suite.title === 'string' ? suite.title : '';
    const nextTitles = suiteTitle.length > 0 ? [...parentTitles, suiteTitle] : parentTitles;

    if (Array.isArray(suite.specs)) {
      for (const rawSpec of suite.specs) {
        if (typeof rawSpec !== 'object' || rawSpec === null) {
          continue;
        }
        const spec = rawSpec as Record<string, unknown>;
        const specTitle = typeof spec.title === 'string' ? spec.title : '';
        const specAnnotations = asAnnotationArray(spec.annotations);
        const fullTitle = [...nextTitles, specTitle].filter((part) => part.length > 0).join(' > ');
        const specTests = Array.isArray(spec.tests) ? spec.tests : [];

        for (const rawTest of specTests) {
          if (typeof rawTest !== 'object' || rawTest === null) {
            continue;
          }
          const testRec = rawTest as Record<string, unknown>;
          const testAnnotations = [
            ...specAnnotations,
            ...asAnnotationArray(testRec.annotations),
          ];
          const results = Array.isArray(testRec.results) ? testRec.results : [];
          const lastResult =
            results.length > 0 && typeof results[results.length - 1] === 'object'
              ? (results[results.length - 1] as Record<string, unknown>)
              : undefined;

          const attachments = Array.isArray(lastResult?.attachments)
            ? lastResult.attachments
            : [];
          const images: PlaywrightReporterImageAttachment[] = [];
          const axe: PlaywrightReporterAxeAttachment[] = [];

          for (const rawAtt of attachments) {
            if (typeof rawAtt !== 'object' || rawAtt === null) {
              continue;
            }
            const att = rawAtt as Record<string, unknown>;
            const attName = typeof att.name === 'string' ? att.name : '';
            const contentType = typeof att.contentType === 'string' ? att.contentType : '';
            const attPath = typeof att.path === 'string' && att.path.length > 0 ? att.path : undefined;

            if (
              attPath &&
              (contentType.toLowerCase().startsWith('image/') || IMAGE_EXT_PATTERN.test(attPath))
            ) {
              images.push({
                path: attPath,
                name: attName || path.basename(attPath),
                contentType: contentType || 'image/png',
              });
            }

            if (/axe/i.test(attName) && (attPath !== undefined || att.body !== undefined)) {
              const rawBody = att.body;
              const parsedBody =
                typeof rawBody === 'string' ||
                Buffer.isBuffer(rawBody) ||
                rawBody instanceof Uint8Array ||
                (typeof rawBody === 'object' && rawBody !== null)
                  ? parseAxeAttachmentBody(
                      rawBody as Buffer | Uint8Array | string | Record<string, unknown>,
                    )
                  : undefined;

              const axeEntry: PlaywrightReporterAxeAttachment = { name: attName };
              if (attPath !== undefined) {
                axeEntry.path = attPath;
              }
              if (parsedBody?.violations !== undefined) {
                axeEntry.violations = parsedBody.violations;
              }
              if (parsedBody?.violationCount !== undefined) {
                axeEntry.violationCount = parsedBody.violationCount;
              }
              axe.push(axeEntry);
            }
          }

          const entry: PlaywrightReporterTestEntry = {
            title: specTitle,
            fullTitle,
            status: normalizeStatus(lastResult?.status ?? testRec.status),
            durationMs:
              typeof lastResult?.duration === 'number' ? Math.round(lastResult.duration) : 0,
            acIds: collectAcIds(specTitle, testAnnotations),
            images,
            axe,
          };

          const state = extractAnnotationValue(testAnnotations, 'state');
          if (state !== undefined) {
            entry.state = state;
          }
          const route = extractAnnotationValue(testAnnotations, 'route');
          if (route !== undefined) {
            entry.route = route;
          }
          const viewport = extractAnnotationValue(testAnnotations, 'viewport');
          if (viewport !== undefined) {
            entry.viewport = viewport;
          }
          out.push(entry);
        }
      }
    }

    if (Array.isArray(suite.suites)) {
      collectBuiltInSuiteTests(suite.suites, nextTitles, out);
    }
  }
}

function parsePlaywrightReportPayload(
  payload: unknown,
  sourcePath: string,
): PlaywrightReporterTestEntry[] {
  if (typeof payload !== 'object' || payload === null) {
    throw new ConfigError(`Unrecognized Playwright report format at ${sourcePath}`);
  }
  const rec = payload as Record<string, unknown>;

  // Format A: CopilotDeliverPlaywrightReporter output
  if (Array.isArray(rec.tests)) {
    const entries: PlaywrightReporterTestEntry[] = [];
    for (const item of rec.tests) {
      const normalized = normalizeFormatAEntry(item);
      if (normalized !== null) {
        entries.push(normalized);
      }
    }
    return entries;
  }

  // Format B: Built-in Playwright --reporter=json nested suites
  if (Array.isArray(rec.suites)) {
    const entries: PlaywrightReporterTestEntry[] = [];
    collectBuiltInSuiteTests(rec.suites, [], entries);
    return entries;
  }

  throw new ConfigError(
    `Unrecognized Playwright report format at ${sourcePath}: expected "tests" or "suites" array`,
  );
}

function parseAxeReportPayload(payload: unknown, sourcePath: string): ParsedAxeReport {
  if (typeof payload !== 'object' || payload === null) {
    throw new ConfigError(`Invalid axe report format at ${sourcePath}`);
  }
  const rec = payload as Record<string, unknown>;
  const parsed: ParsedAxeReport = {
    byAc: new Map<string, number>(),
    reports: [],
  };

  if (Array.isArray(rec.violations)) {
    parsed.globalViolations = rec.violations.length;
  }

  if (typeof rec.byAc === 'object' && rec.byAc !== null && !Array.isArray(rec.byAc)) {
    for (const [rawKey, rawVal] of Object.entries(rec.byAc as Record<string, unknown>)) {
      if (typeof rawVal !== 'number' || !Number.isFinite(rawVal) || rawVal < 0) {
        continue;
      }
      const normalizedIds = extractAcIds(rawKey);
      const key = normalizedIds[0] ?? rawKey.toUpperCase();
      parsed.byAc.set(key, (parsed.byAc.get(key) ?? 0) + Math.round(rawVal));
    }
  }

  if (Array.isArray(rec.reports)) {
    for (const rawItem of rec.reports) {
      if (typeof rawItem !== 'object' || rawItem === null) {
        continue;
      }
      const item = rawItem as Record<string, unknown>;
      const violations = Array.isArray(item.violations) ? item.violations.length : 0;
      const acRaw = typeof item.ac === 'string' ? extractAcIds(item.ac)[0] : undefined;
      const route = typeof item.route === 'string' && item.route.length > 0 ? item.route : undefined;
      parsed.reports.push({
        acId: acRaw,
        route,
        violations,
      });
    }
  }

  return parsed;
}

async function resolveArtifactPath(
  rawPath: string,
  cwd: string,
  realRoot: string,
  reportDir?: string,
  requireImageExtension = false,
): Promise<{ ok: true; realPath: string; relPath: string } | { ok: false; reason: string }> {
  const candidates: string[] = [];
  if (path.isAbsolute(rawPath)) {
    candidates.push(rawPath);
  } else {
    candidates.push(path.resolve(cwd, rawPath));
    if (reportDir) {
      candidates.push(path.resolve(reportDir, rawPath));
    }
  }

  for (const candidate of candidates) {
    if (!(await isRegularFile(candidate))) {
      continue;
    }
    const realTarget = await realpath(candidate).catch(() => candidate);
    if (!isContainedWithinRoot(realRoot, realTarget)) {
      return {
        ok: false,
        reason: `Artifact path escapes repository root: ${rawPath}`,
      };
    }
    if (requireImageExtension && !IMAGE_EXT_PATTERN.test(realTarget)) {
      return {
        ok: false,
        reason: `Screenshot path does not have an allowed image extension (.png, .jpg, .jpeg, .webp, .gif): ${rawPath}`,
      };
    }
    return {
      ok: true,
      realPath: realTarget,
      relPath: toPosixPath(path.relative(realRoot, realTarget)),
    };
  }

  return { ok: false, reason: `Missing artifact: ${rawPath}` };
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\r?\n/g, ' ').replaceAll('|', '\\|');
}

function formatScreenshotsCell(screenshots: EvidenceAcEntry['screenshots']): string {
  if (screenshots.length === 0) {
    return '_None_';
  }
  return screenshots
    .map((shot) => {
      const meta: string[] = [];
      if (shot.viewport) {
        meta.push(escapeMarkdownCell(shot.viewport));
      }
      if (shot.state) {
        meta.push(escapeMarkdownCell(shot.state));
      }
      meta.push(`\`sha256:${shot.sha256}\``);
      return `\`${escapeMarkdownCell(shot.path)}\` (${meta.join(', ')})`;
    })
    .join('<br>');
}

export function renderEvidenceMarkdownTable(entries: readonly EvidenceAcEntry[]): string {
  const note =
    entries.length === 0
      ? '> **Note:** No acceptance criteria entries were found in the specification. The **Verifier Visual Check** column remains `_Pending read-only verifier_` until completed by the independent read-only Verifier.'
      : entries.every((entry) => entry.status === 'verified')
        ? '> **Note:** Mechanical evidence (tests, screenshot SHA-256 hashes, and axe checks) is verified. The **Verifier Visual Check** column remains `_Pending read-only verifier_` until completed by the independent read-only Verifier.'
        : '> **Note:** Mechanical evidence (tests, screenshot SHA-256 hashes, and axe checks) is incomplete or failed for one or more acceptance criteria. The **Verifier Visual Check** column remains `_Pending read-only verifier_` until completed by the independent read-only Verifier.';

  const lines: string[] = [
    note,
    '',
    '| AC | Requirement | Tests | Screenshots (Viewport & SHA-256) | Axe | Status | Verifier Visual Check |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];

  for (const entry of entries) {
    const testsCell =
      entry.tests.length > 0
        ? entry.tests.map((testName) => escapeMarkdownCell(testName)).join('<br>')
        : '_None_';
    const axeCell =
      entry.axeViolations === undefined
        ? 'N/A'
        : entry.axeViolations === 0
          ? '0 violations'
          : `${entry.axeViolations} violation(s)`;
    lines.push(
      `| ${escapeMarkdownCell(entry.id)} | ${escapeMarkdownCell(entry.description || '_No description_')} | ${testsCell} | ${formatScreenshotsCell(entry.screenshots)} | ${axeCell} | ${entry.status.toUpperCase()} | _Pending read-only verifier_ |`,
    );
  }

  return `${lines.join('\n')}\n`;
}

async function resolveCommitSha(cwd: string, options: EvidenceOptions): Promise<string> {
  const explicit = options.commitSha?.trim();
  if (explicit && explicit.length > 0) {
    return explicit;
  }
  const git = options.git ?? new ExecGitClient();
  if (!(await git.isGitRepo(cwd))) {
    throw new ConfigError(
      'Unable to resolve commitSha outside a git repository; pass --commit-sha explicitly.',
    );
  }
  return git.getHeadSha(cwd);
}

export async function runEvidence(options: EvidenceOptions): Promise<EvidenceResult> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const git = options.git ?? new ExecGitClient();
  const realCwd = await realpath(cwd).catch(() => cwd);
  const inGitRepo = await git.isGitRepo(cwd).catch(() => false);
  const realRoot = inGitRepo
    ? await realpath(await git.getRepoRoot(cwd).catch(() => realCwd)).catch(() => realCwd)
    : realCwd;

  const config = await loadOptionalEvidenceConfig(cwd, options.configPath);
  const absSpecPath = path.resolve(cwd, options.specPath);

  let specRaw: string;
  try {
    specRaw = await readFile(absSpecPath, 'utf8');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new ConfigError(
      `Unable to read spec file at ${absSpecPath}: ${message}`,
      { path: absSpecPath },
      { cause: err },
    );
  }

  const parsedSpec = parseSpecMarkdown(specRaw, absSpecPath);
  const commitSha = await resolveCommitSha(cwd, { ...options, git });

  let effectivePlaywrightPath: string | undefined;
  if (options.playwrightReportPath) {
    effectivePlaywrightPath = path.resolve(cwd, options.playwrightReportPath);
  } else if (config?.evidence.playwrightReportPath) {
    effectivePlaywrightPath = path.resolve(cwd, config.evidence.playwrightReportPath);
  } else {
    for (const candidate of AUTO_PLAYWRIGHT_REPORT_CANDIDATES) {
      const full = path.resolve(cwd, candidate);
      if (await isRegularFile(full)) {
        effectivePlaywrightPath = full;
        break;
      }
    }
  }

  let playwrightReportDir: string | undefined;
  let normalizedTests: PlaywrightReporterTestEntry[] = [];
  if (effectivePlaywrightPath) {
    playwrightReportDir = path.dirname(effectivePlaywrightPath);
    const payload = await readJsonFile(effectivePlaywrightPath, 'Playwright report');
    normalizedTests = parsePlaywrightReportPayload(payload, effectivePlaywrightPath);
  }

  let effectiveAxePath: string | undefined;
  if (options.axeReportPath) {
    effectiveAxePath = path.resolve(cwd, options.axeReportPath);
  } else if (config?.evidence.axeReportPath) {
    const candidate = path.resolve(cwd, config.evidence.axeReportPath);
    if (await isRegularFile(candidate)) {
      effectiveAxePath = candidate;
    }
  }

  let axeReport: ParsedAxeReport | undefined;
  if (effectiveAxePath) {
    const payload = await readJsonFile(effectiveAxePath, 'axe report');
    axeReport = parseAxeReportPayload(payload, effectiveAxePath);
  }

  const entries: EvidenceAcEntry[] = [];
  for (const ac of parsedSpec.acceptanceCriteria) {
    const mappedTests = normalizedTests.filter((test) => test.acIds.includes(ac.id));
    const uniqueTestNames = [...new Set(mappedTests.map((t) => t.fullTitle || t.title))];
    const screenshots: EvidenceAcEntry['screenshots'] = [];
    const notes: string[] = [];

    let hasTestFailure = false;
    let hasMissingScreenshot = false;
    let hasAxeReadError = false;
    let axeCount = 0;
    let sawAxeSource = false;

    const mappedRoutes = new Set<string>();
    for (const test of mappedTests) {
      if (test.status !== 'passed') {
        hasTestFailure = true;
        notes.push(`Test "${test.fullTitle || test.title}" ended with status "${test.status}"`);
      }
      if (test.route) {
        mappedRoutes.add(test.route);
      }

      for (const image of test.images) {
        const resolved = await resolveArtifactPath(
          image.path,
          cwd,
          realRoot,
          playwrightReportDir,
          true,
        );
        if (!resolved.ok) {
          hasMissingScreenshot = true;
          notes.push(
            resolved.reason.startsWith('Missing artifact:')
              ? `Missing screenshot: ${image.path}`
              : resolved.reason,
          );
          continue;
        }
        const bytes = await readFile(resolved.realPath);
        const shot: EvidenceAcEntry['screenshots'][number] = {
          path: resolved.relPath,
          sha256: computeSha256(bytes),
        };
        if (test.viewport) {
          shot.viewport = test.viewport;
        }
        if (test.state) {
          shot.state = test.state;
        }
        screenshots.push(shot);
      }

      for (const axeAttachment of test.axe) {
        if (axeAttachment.violationCount !== undefined) {
          sawAxeSource = true;
          axeCount += axeAttachment.violationCount;
        } else if (Array.isArray(axeAttachment.violations)) {
          sawAxeSource = true;
          axeCount += axeAttachment.violations.length;
        } else if (axeAttachment.path) {
          const resolvedAxe = await resolveArtifactPath(
            axeAttachment.path,
            cwd,
            realRoot,
            playwrightReportDir,
            false,
          );
          if (!resolvedAxe.ok) {
            hasAxeReadError = true;
            notes.push(
              resolvedAxe.reason.startsWith('Missing artifact:')
                ? `Missing axe attachment: ${axeAttachment.path}`
                : resolvedAxe.reason,
            );
            continue;
          }
          const axePayload = await readJsonFile(resolvedAxe.realPath, 'axe attachment');
          const parsedBody =
            typeof axePayload === 'object' && axePayload !== null
              ? parseAxeAttachmentBody(axePayload as Record<string, unknown>)
              : undefined;
          if (parsedBody?.violationCount !== undefined) {
            sawAxeSource = true;
            axeCount += parsedBody.violationCount;
          } else {
            hasAxeReadError = true;
            notes.push(`Invalid axe attachment format: ${axeAttachment.path}`);
          }
        }
      }
    }

    if (axeReport) {
      const byAcCount = axeReport.byAc.get(ac.id);
      if (byAcCount !== undefined) {
        sawAxeSource = true;
        axeCount += byAcCount;
      }

      for (const item of axeReport.reports) {
        if (item.acId === ac.id || (item.route !== undefined && mappedRoutes.has(item.route))) {
          sawAxeSource = true;
          axeCount += item.violations;
        }
      }

      if (axeReport.globalViolations !== undefined && mappedTests.length > 0) {
        sawAxeSource = true;
        axeCount += axeReport.globalViolations;
      }
    }

    if (sawAxeSource && axeCount > 0) {
      notes.push(`Axe reported ${axeCount} violation(s)`);
    }

    let status: EvidenceAcStatus;
    if (mappedTests.length === 0) {
      status = 'unverified';
      notes.push('No mapped test found for acceptance criterion');
    } else if (hasTestFailure || hasMissingScreenshot || hasAxeReadError || (sawAxeSource && axeCount > 0)) {
      status = 'failed';
    } else {
      status = 'verified';
    }

    const entry: EvidenceAcEntry = {
      id: ac.id,
      description: ac.description,
      status,
      tests: uniqueTestNames,
      screenshots,
    };
    if (sawAxeSource) {
      entry.axeViolations = axeCount;
    }
    if (notes.length > 0) {
      entry.notes = notes.join('; ');
    }
    entries.push(entry);
  }

  const summary = {
    total: entries.length,
    verified: entries.filter((e) => e.status === 'verified').length,
    failed: entries.filter((e) => e.status === 'failed').length,
    unverified: entries.filter((e) => e.status === 'unverified').length,
  };

  const manifest: EvidenceManifest = EvidenceManifestSchema.parse({
    version: 1,
    specPath: formatRelativeOrAbsolute(cwd, absSpecPath),
    specSlug: parsedSpec.slug,
    commitSha,
    generatedAt: new Date().toISOString(),
    entries,
    summary,
  });

  const markdownTable = renderEvidenceMarkdownTable(manifest.entries);
  const configuredOutputDir = options.outputDir ?? config?.evidence.outputDir;
  const outputDir = configuredOutputDir
    ? path.resolve(cwd, configuredOutputDir)
    : path.resolve(cwd, DEFAULT_OUTPUT_SUBDIR);
  await mkdir(outputDir, { recursive: true });

  const manifestPath = path.join(outputDir, 'evidence.json');
  const markdownPath = path.join(outputDir, 'pr-evidence-table.md');
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  await writeFile(markdownPath, markdownTable, 'utf8');

  return {
    ok: manifest.summary.failed === 0 && manifest.summary.unverified === 0,
    manifestPath,
    markdownTable,
    manifest,
  };
}

async function collectAncestorCandidates(manifestDir: string): Promise<string[]> {
  const candidates: string[] = [];
  const normalizedParts = manifestDir.split(path.sep);
  const cdIndex = normalizedParts.lastIndexOf('.copilot-deliver');
  if (cdIndex > 0) {
    candidates.push(normalizedParts.slice(0, cdIndex).join(path.sep) || path.sep);
  }

  let current = manifestDir;
  for (let depth = 0; depth < 3; depth += 1) {
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    candidates.push(parent);
    let foundMarker = false;
    for (const marker of PROJECT_ROOT_MARKERS) {
      if (await pathExists(path.join(parent, marker))) {
        foundMarker = true;
        break;
      }
    }
    if (foundMarker) {
      break;
    }
    current = parent;
  }

  return [...new Set(candidates)];
}

async function resolveIntegrityScreenshotPath(
  shotPath: string,
  manifestDir: string,
  ancestorCandidates: readonly string[],
  realRoot: string,
  baseDir?: string,
): Promise<string | null> {
  if (path.isAbsolute(shotPath)) {
    return null;
  }

  const candidates = baseDir
    ? [path.resolve(baseDir, shotPath), path.resolve(manifestDir, shotPath)]
    : [
        path.resolve(manifestDir, shotPath),
        ...ancestorCandidates.map((dir) => path.resolve(dir, shotPath)),
      ];

  for (const candidate of candidates) {
    if (!(await isRegularFile(candidate))) {
      continue;
    }
    const realTarget = await realpath(candidate).catch(() => candidate);
    if (!isContainedWithinRoot(realRoot, realTarget)) {
      return null;
    }
    if (!IMAGE_EXT_PATTERN.test(realTarget)) {
      return null;
    }
    return realTarget;
  }
  return null;
}

export async function verifyEvidenceIntegrity(
  manifestPath: string,
  expectedCommitSha: string,
  baseDir?: string,
): Promise<EvidenceIntegrityResult> {
  const absManifestPath = path.resolve(manifestPath);
  const raw = await readJsonFile(absManifestPath, 'evidence manifest');
  const parsed = EvidenceManifestSchema.safeParse(raw);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new ConfigError(`Invalid evidence manifest at ${absManifestPath}: ${summary}`, {
      path: absManifestPath,
      issues: parsed.error.issues,
    });
  }

  const manifest = parsed.data;
  const manifestDir = path.dirname(absManifestPath);
  const ancestorCandidates = baseDir ? [] : await collectAncestorCandidates(manifestDir);
  const inferredRoot = baseDir
    ? baseDir
    : (ancestorCandidates[0] ?? manifestDir);
  const realRoot = await realpath(inferredRoot).catch(() => path.resolve(inferredRoot));
  const commitMatches = manifest.commitSha === expectedCommitSha;
  const missingFiles: string[] = [];
  const hashMismatches: EvidenceIntegrityResult['hashMismatches'] = [];

  for (const entry of manifest.entries) {
    for (const screenshot of entry.screenshots) {
      const resolved = await resolveIntegrityScreenshotPath(
        screenshot.path,
        manifestDir,
        ancestorCandidates,
        realRoot,
        baseDir,
      );
      if (!resolved) {
        missingFiles.push(screenshot.path);
        continue;
      }
      const bytes = await readFile(resolved);
      const actualHash = computeSha256(bytes);
      if (actualHash !== screenshot.sha256) {
        hashMismatches.push({
          path: screenshot.path,
          expected: screenshot.sha256,
          actual: actualHash,
        });
      }
    }
  }

  return {
    ok: commitMatches && missingFiles.length === 0 && hashMismatches.length === 0,
    commitMatches,
    expectedCommitSha,
    actualCommitSha: manifest.commitSha,
    missingFiles,
    hashMismatches,
  };
}
