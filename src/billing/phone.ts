export function normalizePhone(value: string): string {
  let digits = value.replace(/\D/g, '');
  if (digits.startsWith('0048')) digits = digits.slice(4);
  else if (digits.startsWith('48') && digits.length === 11) digits = digits.slice(2);
  if (!/^\d{9}$/.test(digits)) throw new Error(`Nieprawidłowy polski numer telefonu: ${value}`);
  return digits;
}
