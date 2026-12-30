import { describe, expect, it } from 'vitest';
import { formatMoney, roundHalfUp } from '../src/calc.js';

describe('money', () => {
  it('rounds half up AC-2', () => {
    expect(roundHalfUp(1.0049)).toBe(1);
    expect(roundHalfUp(2.5)).toBe(2.5);
  });
  it('formats AC-2', () => {
    expect(formatMoney(3)).toBe('$3.00');
  });
});
