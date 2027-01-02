import { ConfigError } from '../core/errors.js';
import { type ContractType, ContractTypeSchema } from '../core/config.js';

/** Single owner of the `init --contract` value parsing (split out of cli/index.ts by T15). */
export function parseContractType(value: string): ContractType {
  const parsed = ContractTypeSchema.safeParse(value);
  if (!parsed.success) {
    throw new ConfigError(
      `Invalid --contract value "${value}". Expected one of: ${ContractTypeSchema.options.join(', ')}`,
    );
  }
  return parsed.data;
}
