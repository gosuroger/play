import { describe, expect, it } from 'vitest';
import { calculateBalances, applyBillingRules } from './engine';
import { parseMoney } from './money';
import { normalizePhone } from './phone';
import { warsawDateTime } from './datetime';
import type { Invoice, Payment, PhoneNumber } from '../models';

describe('parseMoney', () => {
  it.each([
    ['12,34', 1234],
    ['12.34', 1234],
    ['-0,05', -5],
    ['1 234,56 zł', 123456],
    ['1.234,56 zł', 123456],
    ['1,234.56', 123456],
  ])('converts %s to integer grosze', (value, expected) => {
    expect(parseMoney(value)).toBe(expected);
  });

  it('rejects more than two fractional digits and malformed input', () => {
    expect(() => parseMoney('2,345')).toThrow();
    expect(() => parseMoney('abc')).toThrow();
  });
});

describe('normalizePhone', () => {
  it.each(['+48 500-123-456', '0048 500 123 456', '500 123 456'])(
    'normalizes %s to the canonical format',
    (phone) => expect(normalizePhone(phone)).toBe('500123456'),
  );
  it('rejects invalid numbers', () => expect(() => normalizePhone('1234')).toThrow());
});

describe('calculateBalances', () => {
  const numbers: PhoneNumber[] = [{
    phoneNumber: '500123456',
    name: 'Test',
    email: '',
    openingBalanceCents: 500,
    openingBalanceDate: '2026-03-01',
    enabled: true,
  }];
  const invoice: Invoice = {
    invoiceNumber: 'F/10000000/03/26',
    issueDate: '2026-03-15',
    customerAccountNumber: '100001',
    grossTotalCents: 3000,
    sha256: 'abc',
    sourceName: 'invoice.pdf',
    sections: [{
      phoneNumber: '500123456',
      controlTotalCents: 3000,
      items: [{
        id: 'item-1',
        invoiceNumber: 'F/10000000/03/26',
        phoneNumber: '500123456',
        category: 'Abonament',
        name: 'Abonament',
        periodFrom: null,
        periodTo: null,
        quantity: null,
        unit: null,
        originalAmountCents: 3000,
        billedAmountCents: 3000,
        sourcePage: 1,
      }],
    }],
  };
  const payment: Payment = {
    id: 'payment-1',
    paymentDatetime: '2026-03-19T13:00:00+01:00',
    phoneNumber: '500123456',
    amountCents: 1000,
    createdAt: '2026-03-19T12:05:00Z',
  };

  it('includes opening balance, charges and payments using cents', () => {
    expect(calculateBalances(numbers, [invoice], [payment], '2026-03-01')[0].balanceCents).toBe(2500);
  });

  it('does not count activity before the opening date', () => {
    const laterOpening = [{ ...numbers[0], openingBalanceDate: '2026-04-01' }];
    expect(calculateBalances(laterOpening, [invoice], [payment], '2026-03-01')[0].balanceCents).toBe(500);
  });
});

describe('applyBillingRules', () => {
  const invoice: Invoice = {
    invoiceNumber: 'F/10000000/03/26',
    issueDate: '2026-03-15',
    customerAccountNumber: '100001',
    grossTotalCents: 1000,
    sha256: 'abc',
    sourceName: 'invoice.pdf',
    sections: [{
      phoneNumber: '500123456',
      controlTotalCents: 1000,
      items: [{
        id: 'item-1',
        invoiceNumber: 'F/10000000/03/26',
        phoneNumber: '500123456',
        category: 'Abonament',
        name: 'Usługa',
        periodFrom: null,
        periodTo: null,
        quantity: '00:00:15',
        unit: 's',
        originalAmountCents: 1000,
        billedAmountCents: 1000,
        sourcePage: 1,
      }],
    }],
  };

  it('uses the specific-number rule before a general rule and preserves zero prices', () => {
    const output = applyBillingRules(invoice, [
      { service: 'Usługa', originalAmountCents: 1000, targetAmountCents: 500, validFrom: '2026-01-01', validTo: null, phoneNumber: null },
      { service: 'Usługa', originalAmountCents: 1000, targetAmountCents: 0, validFrom: '2026-02-01', validTo: null, phoneNumber: '500123456' },
    ]);
    expect(output.sections[0].items[0].billedAmountCents).toBe(0);
  });

  it('leaves original price when no rule matches', () => {
    expect(applyBillingRules(invoice, []).sections[0].items[0].billedAmountCents).toBe(1000);
  });

  it('rejects conflicting rules at the same priority', () => {
    expect(() => applyBillingRules(invoice, [
      { service: 'Usługa', originalAmountCents: 1000, targetAmountCents: 500, validFrom: '2026-01-01', validTo: null, phoneNumber: null },
      { service: 'Usługa', originalAmountCents: 1000, targetAmountCents: 600, validFrom: '2026-02-01', validTo: null, phoneNumber: null },
    ])).toThrow(/Konflikt/);
  });
});

describe('warsawDateTime', () => {
  it('stores the Warsaw offset for summer and winter dates', () => {
    expect(warsawDateTime('2026-06-10', '12:30')).toBe('2026-06-10T12:30:00+02:00');
    expect(warsawDateTime('2026-01-10', '12:30')).toBe('2026-01-10T12:30:00+01:00');
  });

  it('rejects a local time skipped by the daylight-saving transition', () => {
    expect(() => warsawDateTime('2026-03-29', '02:30')).toThrow(/nie istnieje/);
  });
});
