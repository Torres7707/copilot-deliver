import { z } from 'zod';
import { UiProtocolError } from './protocol.js';

/** Canonical sealed review packet document (T13). The digest never lives inside the packet. */
export const UI_PACKET_SCHEMA_VERSION = 'ui-packet-v1' as const;

export const UiPacketAcStatusSchema = z.enum(['verified', 'unverified', 'failed']);
export type UiPacketAcStatus = z.infer<typeof UiPacketAcStatusSchema>;

export const UiPacketAcSchema = z
  .object({
    id: z.string().min(1),
    mode: z.enum(['ui', 'logic']),
    description: z.string().optional(),
    status: UiPacketAcStatusSchema,
    testFile: z.string().min(1).optional(),
    testCase: z.string().min(1).optional(),
    assertion: z.string().min(1).optional(),
    viewport: z.string().min(1).optional(),
    state: z.string().min(1).optional(),
    sources: z.array(z.string().min(1)).optional(),
    coverage: z.string().min(1).optional(),
    reasons: z.array(z.string().min(1)).optional(),
  })
  .strict();
export type UiPacketAc = z.infer<typeof UiPacketAcSchema>;

export const UiPacketAttachmentSchema = z
  .object({
    path: z.string().min(1),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    bytes: z.number().int().min(0).optional(),
    kind: z.enum(['screenshot', 'axe', 'coverage', 'unit', 'other']),
  })
  .strict();
export type UiPacketAttachment = z.infer<typeof UiPacketAttachmentSchema>;

export const UiPacketGateSchema = z
  .object({
    name: z.string().min(1),
    ok: z.boolean(),
    detail: z.string().min(1).optional(),
  })
  .strict();
export type UiPacketGate = z.infer<typeof UiPacketGateSchema>;

export const UiPacketDocumentSchema = z
  .object({
    schemaVersion: z.literal(UI_PACKET_SCHEMA_VERSION),
    runId: z.string().min(1),
    scope: z.string().min(1),
    round: z.number().int().min(1),
    commitSha: z.string().min(1),
    treeSha: z.string().min(1).optional(),
    baseSha: z.string().min(1).optional(),
    startHead: z.string().min(1).optional(),
    spec: z
      .object({
        path: z.string().min(1),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
        action: z.enum(['create', 'adopt']),
      })
      .strict(),
    links: z
      .object({
        report: z.string().min(1),
        attachments: z.string().min(1),
        evidence: z.string().min(1).optional(),
      })
      .strict(),
    acs: z.array(UiPacketAcSchema),
    attachments: z.array(UiPacketAttachmentSchema),
    gates: z.array(UiPacketGateSchema),
    exceptions: z.array(z.string().min(1)),
    risks: z.array(z.string().min(1)),
    rollback: z.string().min(1),
    unverified: z.array(z.string().min(1)),
    generatedAt: z.string().min(1),
  })
  .strict();
export type UiPacketDocument = z.infer<typeof UiPacketDocumentSchema>;

/**
 * Keys that would make the packet self-referential (its own digest) or leak handoff
 * parameters (T14 owns those, transiently, after sealing).
 */
const FORBIDDEN_TOP_LEVEL_KEYS = new Set([
  'sha256',
  'digest',
  'packetsha256',
  'selfsha256',
  'handoff',
  'model',
  'agent',
  'prompt',
  'card',
  'buttonparams',
]);

const FORBIDDEN_NESTED_KEYS = new Set([
  'handoff',
  'model',
  'agent',
  'prompt',
  'card',
  'buttonparams',
  'packetsha256',
  'selfsha256',
]);

function collectNestedForbidden(value: unknown, prefix: string[], hits: string[]): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      collectNestedForbidden(item, [...prefix, String(index)], hits);
    });
    return;
  }
  if (value === null || typeof value !== 'object') {
    return;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_NESTED_KEYS.has(key.toLowerCase())) {
      hits.push([...prefix, key].join('.'));
    }
    collectNestedForbidden(nested, [...prefix, key], hits);
  }
}

/**
 * Refuses a packet that embeds its own digest or handoff parameters (exit 2).
 * The digest is written outside the packet, in report facts and run metadata.
 */
export function assertNoSelfDigestOrHandoffParams(document: unknown): void {
  const hits: string[] = [];
  if (document !== null && typeof document === 'object' && !Array.isArray(document)) {
    for (const key of Object.keys(document as Record<string, unknown>)) {
      if (FORBIDDEN_TOP_LEVEL_KEYS.has(key.toLowerCase())) {
        hits.push(key);
      }
    }
  }
  collectNestedForbidden(document, [], hits);
  if (hits.length > 0) {
    throw new UiProtocolError(
      `Packet content may not embed a digest or handoff parameters: ${hits.join(', ')}`,
      {
        reasonCode: 'POLICY_FORBIDDEN_FIELD',
        exitCode: 2,
        details: { fields: hits },
      },
    );
  }
}

export function parseUiPacketDocument(raw: unknown): UiPacketDocument {
  const parsed = UiPacketDocumentSchema.safeParse(raw);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new UiProtocolError(`Invalid sealed packet document: ${summary}`, {
      reasonCode: 'PARSE_ERROR',
      exitCode: 1,
      details: { issues: parsed.error.issues },
    });
  }
  return parsed.data;
}

/** Deterministic serialization: the sealed bytes are stable for identical content. */
export function serializeUiPacketDocument(document: UiPacketDocument): Buffer {
  return Buffer.from(`${JSON.stringify(document, null, 2)}\n`, 'utf8');
}
