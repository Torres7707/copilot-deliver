import { UiProtocolError } from './protocol.js';
import { NATIVE_CARD_BUTTON_PARAMS_FIELDS } from './handoff-types.js';

const HANDOFF_ARTIFACT_KEYS = new Set([
  'handoff',
  'handoffparams',
  'cardparams',
  'nativecard',
  'handoffmodel',
  'handofftarget',
]);
const CARD_FIELD_SET = new Set<string>([...NATIVE_CARD_BUTTON_PARAMS_FIELDS]);

function keysAre(value: object, required: Set<string>): boolean {
  const keys = Object.keys(value as Record<string, unknown>);
  return [...required].every((key) => keys.includes(key));
}

function collectHandoffArtifacts(value: unknown, prefix: string[], hits: string[]): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectHandoffArtifacts(item, [...prefix, String(index)], hits));
    return;
  }
  if (value === null || typeof value !== 'object') {
    return;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (HANDOFF_ARTIFACT_KEYS.has(key.toLowerCase())) {
      hits.push([...prefix, key].join('.'));
    }
    collectHandoffArtifacts(nested, [...prefix, key], hits);
  }
}

/** A nested object carrying every label/agent/model/prompt field is a leaked card-params shape. */
function findCardShape(value: unknown, prefix: string[], hits: string[]): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => findCardShape(item, [...prefix, String(index)], hits));
    return;
  }
  if (value === null || typeof value !== 'object') {
    return;
  }
  if (prefix.length > 0 && keysAre(value, CARD_FIELD_SET)) {
    hits.push(prefix.join('.'));
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    findCardShape(nested, [...prefix, key], hits);
  }
}

export function findHandoffArtifactsInPacket(packet: string | Record<string, unknown>): string[] {
  const value: unknown = typeof packet === 'string' ? (JSON.parse(packet) as unknown) : packet;
  const hits: string[] = [];
  collectHandoffArtifacts(value, [], hits);
  return hits;
}

/** Throws when a packet contains handoff parameters that must never be persisted inside it. */
export function assertNoHandoffParamsInPacket(packet: string | Record<string, unknown>): void {
  const value: unknown = typeof packet === 'string' ? (JSON.parse(packet) as unknown) : packet;
  const hits = findHandoffArtifactsInPacket(packet);
  const cardHits: string[] = [];
  findCardShape(value, [], cardHits);
  for (const hit of cardHits) {
    if (!hits.includes(hit)) {
      hits.push(hit);
    }
  }
  if (hits.length > 0) {
    throw new UiProtocolError(`Handoff parameters must never be persisted in packet.json: ${hits.join(', ')}`, {
      reasonCode: 'POLICY_FORBIDDEN_FIELD',
      details: { hits },
    });
  }
}
