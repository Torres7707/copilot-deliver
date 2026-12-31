import path from 'node:path';
import {
  SAFE_DELIVERY_SUBCOMMANDS,
  VERSIONED_DELIVERY_BASENAME_REGEX,
} from './constants.js';
import { matchesProtectedOrAncestor } from './paths.js';
import { extractCommandBasename } from './shell-wrappers.js';

const ANSI_CSI_REGEX = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, 'g');

export function formatPreToolDenyStderr(reason: string): string {
  const withoutAnsi = reason.replace(ANSI_CSI_REGEX, '');
  let cleaned = '';
  for (let i = 0; i < withoutAnsi.length; i += 1) {
    const code = withoutAnsi.charCodeAt(i);
    cleaned += code < 0x20 || code === 0x7f ? ' ' : withoutAnsi.charAt(i);
  }
  return cleaned.replace(/ +/g, ' ').trim();
}

export function isCopilotDeliverBinaryToken(token: string): boolean {
  const normalized = token.replaceAll('\\', '/').replace(/\/+$/, '');
  return (
    normalized.toLowerCase() === 'copilot-deliver' ||
    normalized === 'node_modules/.bin/copilot-deliver' ||
    normalized === './node_modules/.bin/copilot-deliver' ||
    normalized.endsWith('/node_modules/.bin/copilot-deliver')
  );
}

export function isCopilotDeliverVersionedSpec(token: string): boolean {
  const normalized = token.replaceAll('\\', '/').replace(/\/+$/, '');
  const base = path.posix.basename(normalized);
  return VERSIONED_DELIVERY_BASENAME_REGEX.test(base);
}

export function resolveDeliverySubcommand(args: readonly string[]): {
  subcommand: string | undefined;
  rest: string[];
} {
  let idx = 0;
  if (args[idx] === '--') {
    idx += 1;
  }
  const first = args[idx]?.toLowerCase();
  if (first && SAFE_DELIVERY_SUBCOMMANDS.has(first)) {
    return { subcommand: first, rest: args.slice(idx + 1) };
  }
  // Scan past leading flags (e.g. `copilot-deliver --json init`) so `init` is always detected.
  let scan = idx;
  while (scan < args.length) {
    const tok = args[scan];
    if (!tok) {
      break;
    }
    if (tok === '--') {
      scan += 1;
      if (args[scan]?.toLowerCase() === 'init') {
        return { subcommand: 'init', rest: args.slice(scan + 1) };
      }
      break;
    }
    if (tok === '--cwd' || tok === '--config') {
      scan += 2;
      continue;
    }
    if (tok.startsWith('-')) {
      scan += 1;
      continue;
    }
    if (tok.toLowerCase() === 'init') {
      return { subcommand: 'init', rest: args.slice(scan + 1) };
    }
    break;
  }
  return { subcommand: first, rest: args.slice(idx + 1) };
}

export function skipGlobalPmFlags(tokens: readonly string[], startIndex: number): {
  index: number;
  hasScopedFlag: boolean;
} {
  const valueFlags = new Set(['--reporter', '-C', '--dir', '--prefix', '--cwd', '--filter']);
  let idx = startIndex;
  let hasScopedFlag = false;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (!tok || !tok.startsWith('-') || tok === '--') {
      break;
    }
    if (tok === '-s' || tok === '--silent' || tok === '--verbose' || tok === '-w' || tok === '--workspace-root' || tok === '--no-color') {
      idx += 1;
      continue;
    }
    const eqIdx = tok.indexOf('=');
    if (eqIdx !== -1) {
      const key = tok.slice(0, eqIdx);
      if (key === '--dir' || key === '--prefix' || key === '--cwd' || key === '--filter') {
        hasScopedFlag = true;
      }
      if (valueFlags.has(key)) {
        idx += 1;
        continue;
      }
    }
    if (valueFlags.has(tok)) {
      if (tok === '-C' || tok === '--dir' || tok === '--prefix' || tok === '--cwd' || tok === '--filter') {
        hasScopedFlag = true;
      }
      idx += 2;
      continue;
    }
    idx += 1;
  }
  return { index: idx, hasScopedFlag };
}

export function isCopilotDeliverDistBinToken(token: string): boolean {
  const normalized = token.replaceAll('\\', '/').replace(/\/+$/, '');
  return (
    normalized === 'node_modules/copilot-deliver/dist/bin/copilot-deliver.js' ||
    normalized === './node_modules/copilot-deliver/dist/bin/copilot-deliver.js' ||
    normalized.endsWith('/node_modules/copilot-deliver/dist/bin/copilot-deliver.js')
  );
}

export function extractCopilotDeliverInvocation(tokens: readonly string[]): {
  isDelivery: boolean;
  allowListEligible: boolean;
  subcommand: string | undefined;
  args: string[];
} {
  const none = {
    isDelivery: false,
    allowListEligible: false,
    subcommand: undefined,
    args: [] as string[],
  };
  const first = tokens[0];
  if (!first) {
    return none;
  }
  if (isCopilotDeliverBinaryToken(first)) {
    const resolved = resolveDeliverySubcommand(tokens.slice(1));
    return {
      isDelivery: true,
      allowListEligible: true,
      subcommand: resolved.subcommand,
      args: resolved.rest,
    };
  }
  if (isCopilotDeliverVersionedSpec(first)) {
    const resolved = resolveDeliverySubcommand(tokens.slice(1));
    return {
      isDelivery: true,
      allowListEligible: false,
      subcommand: resolved.subcommand,
      args: resolved.rest,
    };
  }
  const base = extractCommandBasename(first);
  if (base === 'node') {
    const script = tokens[1];
    if (script && isCopilotDeliverDistBinToken(script)) {
      const resolved = resolveDeliverySubcommand(tokens.slice(2));
      return {
        isDelivery: true,
        allowListEligible: true,
        subcommand: resolved.subcommand,
        args: resolved.rest,
      };
    }
    return none;
  }
  const scanExecFlags = (
    startIndex: number,
  ): {
    targetIndex: number;
    hasExtraFlag: boolean;
    packageMatchesDelivery: boolean;
  } => {
    let idx = startIndex;
    let hasExtraFlag = false;
    let packageMatchesDelivery = false;
    while (idx < tokens.length) {
      const tok = tokens[idx];
      if (!tok) {
        break;
      }
      if (tok === '--') {
        idx += 1;
        break;
      }
      if (tok === '--no-install' || tok === '--no' || tok === '-q' || tok === '--quiet') {
        idx += 1;
        continue;
      }
      if (tok === '-y' || tok === '--yes') {
        hasExtraFlag = true;
        idx += 1;
        continue;
      }
      if (tok.startsWith('--package=')) {
        hasExtraFlag = true;
        if (isCopilotDeliverVersionedSpec(tok.slice('--package='.length))) {
          packageMatchesDelivery = true;
        }
        idx += 1;
        continue;
      }
      if (tok === '-p' || tok === '--package') {
        hasExtraFlag = true;
        const pkg = tokens[idx + 1];
        if (pkg && isCopilotDeliverVersionedSpec(pkg)) {
          packageMatchesDelivery = true;
        }
        idx += 2;
        continue;
      }
      if (tok === '-c' || tok === '--call' || tok.startsWith('--call=')) {
        hasExtraFlag = true;
        idx += tok.includes('=') ? 1 : 2;
        continue;
      }
      if (tok.startsWith('-')) {
        hasExtraFlag = true;
        idx += 1;
        continue;
      }
      break;
    }
    return { targetIndex: idx, hasExtraFlag, packageMatchesDelivery };
  };

  if (base === 'pnpm' || base === 'yarn' || base === 'npm' || base === 'bun') {
    const pm = skipGlobalPmFlags(tokens, 1);
    const arg1 = tokens[pm.index]?.toLowerCase();
    const argToken = tokens[pm.index];
    if (argToken && (isCopilotDeliverBinaryToken(argToken) || isCopilotDeliverVersionedSpec(argToken))) {
      const resolved = resolveDeliverySubcommand(tokens.slice(pm.index + 1));
      return {
        isDelivery: true,
        allowListEligible: base !== 'npm' && !pm.hasScopedFlag && isCopilotDeliverBinaryToken(argToken),
        subcommand: resolved.subcommand,
        args: resolved.rest,
      };
    }
    if (
      arg1 === 'exec' ||
      arg1 === 'run' ||
      ((base === 'bun' || base === 'npm') && arg1 === 'x')
    ) {
      const scanned = scanExecFlags(pm.index + 1);
      const target = tokens[scanned.targetIndex];
      if (target && (isCopilotDeliverBinaryToken(target) || isCopilotDeliverVersionedSpec(target))) {
        const resolved = resolveDeliverySubcommand(tokens.slice(scanned.targetIndex + 1));
        return {
          isDelivery: true,
          allowListEligible:
            !pm.hasScopedFlag &&
            !scanned.hasExtraFlag &&
            isCopilotDeliverBinaryToken(target) &&
            arg1 !== 'run',
          subcommand: resolved.subcommand,
          args: resolved.rest,
        };
      }
      if (scanned.packageMatchesDelivery) {
        const resolved = resolveDeliverySubcommand(tokens.slice(scanned.targetIndex));
        return {
          isDelivery: true,
          allowListEligible: false,
          subcommand: resolved.subcommand,
          args: resolved.rest,
        };
      }
      return none;
    }
    if ((base === 'pnpm' || base === 'yarn') && arg1 === 'dlx') {
      const scanned = scanExecFlags(pm.index + 1);
      const target = tokens[scanned.targetIndex];
      if (target && (isCopilotDeliverBinaryToken(target) || isCopilotDeliverVersionedSpec(target))) {
        const resolved = resolveDeliverySubcommand(tokens.slice(scanned.targetIndex + 1));
        return {
          isDelivery: true,
          allowListEligible: false,
          subcommand: resolved.subcommand,
          args: resolved.rest,
        };
      }
      if (scanned.packageMatchesDelivery) {
        const resolved = resolveDeliverySubcommand(tokens.slice(scanned.targetIndex));
        return {
          isDelivery: true,
          allowListEligible: false,
          subcommand: resolved.subcommand,
          args: resolved.rest,
        };
      }
      return none;
    }
    return none;
  }
  if (base === 'npx' || base === 'bunx') {
    const scanned = scanExecFlags(1);
    const target = tokens[scanned.targetIndex];
    if (target && (isCopilotDeliverBinaryToken(target) || isCopilotDeliverVersionedSpec(target))) {
      const resolved = resolveDeliverySubcommand(tokens.slice(scanned.targetIndex + 1));
      return {
        isDelivery: true,
        allowListEligible: !scanned.hasExtraFlag && isCopilotDeliverBinaryToken(target),
        subcommand: resolved.subcommand,
        args: resolved.rest,
      };
    }
    if (scanned.packageMatchesDelivery) {
      const resolved = resolveDeliverySubcommand(tokens.slice(scanned.targetIndex));
      return {
        isDelivery: true,
        allowListEligible: false,
        subcommand: resolved.subcommand,
        args: resolved.rest,
      };
    }
  }
  return none;
}

/**
 * How a guarded flag target is validated.
 * - `protected`: the target must not resolve to (or inside) a protected path.
 * - `forbidden`: the flag may not be passed from agent tool execution at all, because its value
 *   would replace the repository's own governance configuration.
 */
type DeliveryGuardMode = 'protected' | 'forbidden';

const DELIVERY_GUARDED_FLAGS: ReadonlyMap<string, ReadonlyMap<string, DeliveryGuardMode>> = new Map([
  [
    'evidence',
    new Map<string, DeliveryGuardMode>([
      ['--output', 'protected'],
      ['-o', 'protected'],
      ['--manifest', 'protected'],
    ]),
  ],
  ['verify', new Map<string, DeliveryGuardMode>([['--canary-file', 'protected']])],
  [
    'run',
    new Map<string, DeliveryGuardMode>([
      ['--config', 'forbidden'],
      ['--cwd', 'protected'],
    ]),
  ],
  [
    'watch',
    new Map<string, DeliveryGuardMode>([
      ['--config', 'forbidden'],
      ['--cwd', 'protected'],
    ]),
  ],
  ['hook-stop', new Map<string, DeliveryGuardMode>([['--cwd', 'protected']])],
  [
    'logs',
    new Map<string, DeliveryGuardMode>([
      ['--output', 'protected'],
      ['-o', 'protected'],
      ['--cwd', 'protected'],
    ]),
  ],
]);

/** Audited subcommands (the safe set minus the `--version` / `--help` style aliases). */
const AUDITED_DELIVERY_SUBCOMMANDS: readonly string[] = [...SAFE_DELIVERY_SUBCOMMANDS].filter(
  (subcommand) => !subcommand.startsWith('-'),
);

interface DeliveryArgsVerdict {
  allowed: boolean;
  reason?: string;
}

export async function checkCopilotDeliverArgs(
  subcommand: string | undefined,
  args: readonly string[],
  effectiveCwd: string,
  realCwd: string,
  realRepoRoot: string,
  protectedPaths: readonly string[],
  protectedAncestors: ReadonlySet<string>,
): Promise<DeliveryArgsVerdict> {
  if (!subcommand || !SAFE_DELIVERY_SUBCOMMANDS.has(subcommand)) {
    return {
      allowed: false,
      reason: `the "${subcommand ?? 'unknown'}" subcommand is not on the audited allowlist`,
    };
  }
  const guardedFlags = DELIVERY_GUARDED_FLAGS.get(subcommand);
  if (!guardedFlags) {
    return { allowed: true };
  }
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg) {
      continue;
    }
    let flag: string | undefined;
    let target: string | undefined;
    if (guardedFlags.has(arg)) {
      flag = arg;
      target = args[i + 1];
      i += 1;
    } else if (
      arg.startsWith('-o') &&
      arg.length > 2 &&
      !arg.startsWith('--') &&
      guardedFlags.has('-o')
    ) {
      flag = '-o';
      target = arg.startsWith('-o=') ? arg.slice(3) : arg.slice(2);
    } else {
      const eqIdx = arg.indexOf('=');
      if (eqIdx !== -1) {
        const key = arg.slice(0, eqIdx);
        if (guardedFlags.has(key)) {
          flag = key;
          target = arg.slice(eqIdx + 1);
        }
      }
    }
    if (target === undefined || flag === undefined) {
      continue;
    }
    const mode = guardedFlags.get(flag);
    if (!mode) {
      continue;
    }
    if (mode === 'forbidden') {
      return {
        allowed: false,
        reason: `the ${flag} flag is not allowed from agent tool execution because it would replace the repository's own governance configuration (the pinned .copilot-deliver.json is auto-discovered)`,
      };
    }
    const matched =
      (await matchesProtectedOrAncestor(effectiveCwd, realRepoRoot, target, protectedPaths, protectedAncestors)) ??
      (await matchesProtectedOrAncestor(realCwd, realRepoRoot, target, protectedPaths, protectedAncestors));
    if (matched) {
      return {
        allowed: false,
        reason: `the ${flag} flag must not target protected path "${target}" (matched "${matched}")`,
      };
    }
  }
  return { allowed: true };
}

export async function isSafeCopilotDeliverArgs(
  subcommand: string | undefined,
  args: readonly string[],
  effectiveCwd: string,
  realCwd: string,
  realRepoRoot: string,
  protectedPaths: readonly string[],
  protectedAncestors: ReadonlySet<string>,
): Promise<boolean> {
  const verdict = await checkCopilotDeliverArgs(
    subcommand,
    args,
    effectiveCwd,
    realCwd,
    realRepoRoot,
    protectedPaths,
    protectedAncestors,
  );
  return verdict.allowed;
}

export function formatDeliveryDenyMessage(subcommand: string | undefined, reason: string): string {
  const label = subcommand ? `"${subcommand}"` : 'unknown';
  return [
    `Blocked copilot-deliver ${label} invocation: ${reason}.`,
    `Audited copilot-deliver subcommands are: ${AUDITED_DELIVERY_SUBCOMMANDS.join(', ')}.`,
    'Protected paths may be passed as read-only inputs (for example the run/watch spec argument); guarded flags such as --config, --cwd, --output, --manifest and --canary-file must never target a protected path.',
  ].join(' ');
}
