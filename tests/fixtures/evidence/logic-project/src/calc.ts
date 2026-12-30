export function roundHalfUp(value: number): number {
  return Math.round(value * 100) / 100;
}

export function formatMoney(value: number): string {
  return `$${roundHalfUp(value).toFixed(2)}`;
}
