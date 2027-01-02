import type { CommandRunner } from '../core/exec.js';
import type { GitClient } from '../core/git.js';
import type { UiApprovalDependencies } from './approval.js';
import type { UiApprovalResolver } from './resolve-types.js';
import type { UiFinalizeDependencies } from './finalize.js';
import type { UiGatesDependencies } from './gates.js';
import type { UiResolutionCommonOptions } from './resolve-types.js';

/** Input accepted by the single `copilot-deliver ui` transition table. */
export interface RunUiCommandOptions extends UiResolutionCommonOptions {
  /** Optional project root relative to the worktree root; inferred from `cwd` when omitted. */
  projectRoot?: string;
  /** `ui draft --target docs/specs/<slug>.md`. */
  target?: string;
  /** `ui next --spec <path>`. */
  spec?: string;
  /** `ui next/step/report --run <id>`. */
  run?: string;
  /** `ui step --action <fixed action>` or `ui draft --action create|adopt`. */
  action?: string;
  /** `ui step --op <opId>`. */
  op?: string;
  /** `ui step --rev <n>`. */
  rev?: number;
  /** Raw JSON payload text for `ui step`; raw body convenience for internal `ui draft` calls. */
  input?: string;
  /** Exact stdin bytes/text for `ui draft create` (never taken from argv). */
  stdin?: string | Uint8Array;
  preparedPath?: string;
  prepareInput?: boolean;
  env?: Record<string, string | undefined>;
  /** Internal test seams only; no CLI flag or env var exposes these. */
  approvalDependencies?: UiApprovalDependencies;
  gatesDependencies?: UiGatesDependencies;
  finalizeDependencies?: UiFinalizeDependencies;
  redeliver?: boolean;
}

export type UiResolveApprovalInput =
  | UiApprovalResolver
  | UiApprovalDependencies
  | undefined;

export interface UiTransitionRuntime {
  cwd: string;
  stateDir: string;
  commandRunner: CommandRunner;
  git?: GitClient;
}
