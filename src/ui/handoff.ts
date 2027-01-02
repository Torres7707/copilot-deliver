import path from 'node:path';
import { UiProtocolError } from './protocol.js';
import { MANUAL_FRESH_CHAT_DEFAULT, P1_HANDOFF_DECISION } from './review-policy.js';
import { uiPacketPath } from './scope-paths.js';
import { HANDOFF_PREFS_RELATIVE_PATH, readHandoffPrefs, saveHandoffPrefs, parseHandoffPrefs } from './handoff-prefs.js';
import {
  buildHandoffPrompt,
  buildManualFreshChatFallback,
  buildSealedHandoffTarget,
  isNativeHandoffCardAvailable,
  resolveHandoff,
  resolveHandoffTarget,
} from './handoff-resolve.js';
import { assertNoHandoffParamsInPacket, findHandoffArtifactsInPacket } from './handoff-packet.js';
import { NATIVE_CARD_BUTTON_PARAMS_FIELDS } from './handoff-types.js';

export { HANDOFF_AGENT, HANDOFF_PREFS_FILE_VERSION, NATIVE_CARD_BUTTON_PARAMS_FIELDS } from './handoff-types.js';
export type * from './handoff-types.js';
export {
  HANDOFF_PREFS_RELATIVE_PATH,
  HandoffPrefsSchema,
  createExclusiveTempFile,
  parseHandoffPrefs,
  readHandoffPrefs,
  resolveHandoffPrefsHome,
  saveHandoffPrefs,
} from './handoff-prefs.js';
export {
  buildHandoffPrompt,
  buildManualFreshChatFallback,
  buildSealedHandoffTarget,
  isNativeHandoffCardAvailable,
  resolveHandoff,
  resolveHandoffTarget,
} from './handoff-resolve.js';
export { assertNoHandoffParamsInPacket, findHandoffArtifactsInPacket } from './handoff-packet.js';

/** Environment variable the CLI may set to its HOME; it is never a cwd/repo override. */
export const HANDOFF_HOME_ENV = 'COPILOT_DELIVER_HOME' as const;

/** Loose structural check used by `HandoffResultSchema.parse` in tests/consumers. */
export const HandoffResultSchema = {
  parse(input: unknown): unknown {
    const result = input as {
      phase?: unknown;
      result?: { kind?: unknown; success?: unknown };
      cardParams?: Record<string, unknown> | null;
    };
    if (
      result === null ||
      typeof result !== 'object' ||
      result.phase !== 'pending_verifier' ||
      result.result?.kind !== 'pending_verifier' ||
      result.result?.success !== false
    ) {
      throw new UiProtocolError('Invalid handoff result', { reasonCode: 'INVALID_INPUT' });
    }
    if (result.cardParams !== null && result.cardParams !== undefined) {
      const keys = Object.keys(result.cardParams).sort();
      if (keys.join(',') !== [...NATIVE_CARD_BUTTON_PARAMS_FIELDS].sort().join(',')) {
        throw new UiProtocolError('Card params must be label/agent/model/prompt only', { reasonCode: 'INVALID_INPUT' });
      }
    }
    return input;
  },
};

/** API surface exported for T15 (CLI/transition) and T16 (init/registration). No wiring here. */
export function buildHandoffApi() {
  return {
    p1Decision: P1_HANDOFF_DECISION,
    nativeCardEnabled: false as const,
    manualFreshChat: MANUAL_FRESH_CHAT_DEFAULT,
    resolveHandoff,
    resolveHandoffTarget,
    readHandoffPrefs,
    saveHandoffPrefs,
    parseHandoffPrefs,
    buildSealedHandoffTarget,
    buildManualFreshChatFallback,
    buildHandoffPrompt,
    isNativeHandoffCardAvailable,
    findHandoffArtifactsInPacket,
    assertNoHandoffParamsInPacket,
    prefsPath: (homeDir: string): string => path.join(homeDir, HANDOFF_PREFS_RELATIVE_PATH),
    packetPath: uiPacketPath,
  };
}
