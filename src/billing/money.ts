export function parseMoney(value: string): number {
  let normalized = value.trim().replace(/\s/g, '').replace(/[zł]/gi, '');
  const comma = normalized.lastIndexOf(',');
  const dot = normalized.lastIndexOf('.');
  const decimalIndex = Math.max(comma, dot);
  if (decimalIndex >= 0) {
    const decimalDigits = normalized.length - decimalIndex - 1;
    if (decimalDigits !== 1 && decimalDigits !== 2) {
      throw new Error(`Nieprawidłowa kwota: ${value}`);
    }
    const whole = normalized.slice(0, decimalIndex).replace(/[.,]/g, '');
    normalized = `${whole}.${normalized.slice(decimalIndex + 1)}`;
  }
  if (!/^-?\d+(?:\.\d{1,2})?$/.test(normalized)) {
    throw new Error(`Nieprawidłowa kwota: ${value}`);
  }
  const negative = normalized.startsWith('-');
  const unsigned = negative ? normalized.slice(1) : normalized;
  const [whole, fraction = ''] = unsigned.split('.');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents)) throw new Error(`Kwota poza zakresem: ${value}`);
  return negative ? -cents : cents;
}

export function formatMoney(cents: number): string {
  return new Intl.NumberFormat('pl-PL', {
    style: 'currency',
    currency: 'PLN',
  }).format(cents / 100);
}
