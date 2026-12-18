import { z } from 'zod';
import { parseMoney } from '../billing/money';
import { normalizePhone } from '../billing/phone';
import { DEFAULT_SETTINGS } from '../models';
import { parseSemicolonCsv } from './csv';

export const settingsSchema = z.object({
  schemaVersion: z.number().int().positive(),
  customerAccountNumber: z.string(),
  settlementStartDate: z.string(),
  currency: z.literal('PLN'),
  timezone: z.literal('Europe/Warsaw'),
  bankAccountNumber: z.string(),
  blikPhoneNumber: z.string(),
  senderName: z.string(),
  googleClientId: z.string(),
  emailSubjectTemplate: z.string(),
  emailBodyTemplate: z.string(),
});

export function parseSettings(text: string) {
  const parsed: unknown = JSON.parse(text);
  return settingsSchema.parse(parsed);
}

export function serializeSettings(value: unknown): string {
  return `${JSON.stringify(settingsSchema.parse(value), null, 2)}\n`;
}

export function parseNumbers(text: string) {
  const numbers = parseRows(text).map((row, index) => {
    try {
      const openingBalanceDate = validDate(required(row.opening_balance_date, 'opening_balance_date'));
      return {
        phoneNumber: normalizePhone(row.phone_number ?? ''),
        name: required(row.name, 'name'),
        email: row.email ?? '',
        openingBalanceCents: parseMoney(row.opening_balance ?? '0'),
        openingBalanceDate,
        enabled: parseBoolean(row.enabled ?? ''),
      };
    } catch (error) {
      throw new Error(`Wiersz numbers.csv ${index + 2}: ${messageOf(error)}`);
    }
  });
  assertUnique(numbers.map((number) => number.phoneNumber), 'Numer telefonu występuje więcej niż raz w numbers.csv.');
  return numbers;
}

export function parsePayments(text: string) {
  const payments = parseRows(text).map((row, index) => {
    try {
      return {
        id: required(row.id, 'id'),
        paymentDatetime: validTimestamp(required(row.payment_datetime, 'payment_datetime'), 'payment_datetime'),
        phoneNumber: normalizePhone(row.phone_number ?? ''),
        amountCents: parseMoney(row.amount ?? ''),
        createdAt: validTimestamp(required(row.created_at, 'created_at'), 'created_at'),
      };
    } catch (error) {
      throw new Error(`Wiersz payments.csv ${index + 2}: ${messageOf(error)}`);
    }
  });
  if (payments.some((payment) => payment.amountCents <= 0)) throw new Error('Wpłaty muszą być większe od zera.');
  assertUnique(payments.map((payment) => payment.id), 'Id wpłaty występuje więcej niż raz w payments.csv.');
  return payments;
}

export function parseRules(text: string) {
  const rules = parseRows(text).map((row, index) => {
    try {
      return {
        service: required(row.service, 'service'),
        originalAmountCents: parseMoney(row.original_amount ?? ''),
        targetAmountCents: parseMoney(row.target_amount ?? ''),
        validFrom: validDate(required(row.valid_from, 'valid_from')),
        validTo: row.valid_to ? validDate(row.valid_to) : null,
        phoneNumber: row.phone_number ? normalizePhone(row.phone_number) : null,
      };
    } catch (error) {
      throw new Error(`Wiersz billing_rules.csv ${index + 2}: ${messageOf(error)}`);
    }
  });
  if (rules.some((rule) => rule.validTo !== null && rule.validTo < rule.validFrom)) {
    throw new Error('Data valid_to nie może być wcześniejsza niż valid_from.');
  }
  for (let left = 0; left < rules.length; left += 1) {
    for (let right = left + 1; right < rules.length; right += 1) {
      const first = rules[left];
      const second = rules[right];
      const sameKey = first.service.toLocaleLowerCase('pl-PL') === second.service.toLocaleLowerCase('pl-PL')
        && first.originalAmountCents === second.originalAmountCents
        && first.phoneNumber === second.phoneNumber
        && first.targetAmountCents !== second.targetAmountCents;
      const end = (rule: typeof first) => rule.validTo ?? '9999-12-31';
      const overlaps = first.validFrom <= end(second) && second.validFrom <= end(first);
      if (sameKey && overlaps) {
        throw new Error(`Konflikt reguł cenowych dla usługi „${first.service}” i kwoty ${first.originalAmountCents} gr.`);
      }
    }
  }
  return rules;
}

export function emptySettings() {
  return DEFAULT_SETTINGS;
}

function parseRows(text: string): Record<string, string>[] {
  return parseSemicolonCsv<Record<string, string>>(text);
}

function required(value: string | undefined, field: string): string {
  if (!value?.trim()) throw new Error(`brak pola ${field}`);
  return value.trim();
}

function parseBoolean(value: string): boolean {
  if (['true', '1', 'tak', 'yes'].includes(value.trim().toLocaleLowerCase('pl-PL'))) return true;
  if (['false', '0', 'nie', 'no'].includes(value.trim().toLocaleLowerCase('pl-PL'))) return false;
  throw new Error(`nieprawidłowa wartość enabled: ${value}`);
}

function validDate(value: string): string {
  const parsed = new Date(`${value}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)
    || Number.isNaN(parsed.getTime())
    || parsed.toISOString().slice(0, 10) !== value) {
    throw new Error(`nieprawidłowa data: ${value}`);
  }
  return value;
}

function validTimestamp(value: string, field: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    || Number.isNaN(Date.parse(value))) {
    throw new Error(`nieprawidłowa data i godzina w polu ${field}: ${value}`);
  }
  return value;
}

function assertUnique(values: string[], error: string): void {
  if (new Set(values).size !== values.length) throw new Error(error);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
