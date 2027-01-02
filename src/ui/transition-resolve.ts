import { resolveUiApproval } from './approval.js';
import type { UiApprovalResolver } from './resolve-types.js';
import type { RunUiCommandOptions, UiResolveApprovalInput } from './transition-types.js';

export function resolverOf(
  options: RunUiCommandOptions,
  provided?: UiResolveApprovalInput,
): UiApprovalResolver {
  if (typeof provided === 'function') {
    return provided;
  }
  const dependencies = provided ?? options.approvalDependencies ?? {};
  return (resolveOptions) => resolveUiApproval(resolveOptions, dependencies);
}
