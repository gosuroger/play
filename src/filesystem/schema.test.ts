import { describe, expect, it } from 'vitest';
import { parseNumbers, parsePayments, parseRules } from './schema';

describe('workspace data validation', () => {
  it('rejects duplicate numbers after canonical phone normalization', () => {
    const csv = [
      'phone_number;name;email;opening_balance;opening_balance_date;enabled',
      '500123456;A;;0,00;2026-03-01;true',
      '+48 500 123 456;B;;0,00;2026-03-01;true',
    ].join('\n');
    expect(() => parseNumbers(csv)).toThrow(/występuje więcej niż raz/);
  });

  it('rejects invalid dates and duplicate payment identifiers', () => {
    expect(() => parseNumbers([
      'phone_number;name;email;opening_balance;opening_balance_date;enabled',
      '500123456;A;;0,00;2026-02-31;true',
    ].join('\n'))).toThrow(/data/);
    const paymentCsv = [
      'id;payment_datetime;phone_number;amount;created_at',
      'id-1;2026-03-01T10:00:00+01:00;500123456;10,00;2026-03-01T10:01:00+01:00',
      'id-1;2026-03-02T10:00:00+01:00;500123456;10,00;2026-03-02T10:01:00+01:00',
    ].join('\n');
    expect(() => parsePayments(paymentCsv)).toThrow(/Id wpłaty/);
  });

  it('rejects a rule whose end date is earlier than its start date', () => {
    const rulesCsv = [
      'service;original_amount;target_amount;valid_from;valid_to;phone_number',
      'Usługa;10,00;0,00;2026-04-01;2026-03-31;',
    ].join('\n');
    expect(() => parseRules(rulesCsv)).toThrow(/valid_to/);
  });

  it('rejects overlapping rules with the same priority and different target prices', () => {
    const rulesCsv = [
      'service;original_amount;target_amount;valid_from;valid_to;phone_number',
      'Usługa;10,00;5,00;2026-01-01;2026-06-30;',
      'usługa;10,00;7,00;2026-06-30;;',
    ].join('\n');
    expect(() => parseRules(rulesCsv)).toThrow(/Konflikt reguł cenowych/);
  });
});
