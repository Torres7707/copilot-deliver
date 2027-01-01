import path from 'node:path';
import { extractAcIds } from '../core/spec-parser.js';
import { applyExtendedEntryFields } from './playwright-parser-entry.js';
import { normalizeStatus } from './playwright-reporter-provenance.js';
import type {
  PlaywrightReporterAxeAttachment,
  PlaywrightReporterImageAttachment,
  PlaywrightReporterTestEntry,
} from './playwright-reporter-types.js';

export function normalizeFormatAEntry(raw: unknown): PlaywrightReporterTestEntry | null {
  if (typeof raw !== 'object' || raw === null) {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  const title = typeof rec.title === 'string' ? rec.title : '';
  const fullTitle =
    typeof rec.fullTitle === 'string' && rec.fullTitle.length > 0 ? rec.fullTitle : title;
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
    status: normalizeStatus(typeof rec.status === 'string' ? rec.status : 'failed'),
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
  applyExtendedEntryFields(entry, rec);
  return entry;
}

