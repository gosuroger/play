import { describe, expect, it } from 'vitest';
import { createRecipientMessage } from './messages';
import type { ApplicationSettings, BillingResult, Invoice, Payment, PhoneNumber } from '../models';

const user: PhoneNumber = {
  phoneNumber: '500123456',
  name: 'Jan Kowalski',
  email: 'jan@example.org',
  openingBalanceCents: 2000,
  openingBalanceDate: '2026-03-01',
  enabled: true,
};
const settings: ApplicationSettings = {
  schemaVersion: 1,
  customerAccountNumber: '',
  settlementStartDate: '2026-03-01',
  currency: 'PLN',
  timezone: 'Europe/Warsaw',
  bankAccountNumber: '',
  blikPhoneNumber: '',
  senderName: '',
  googleClientId: '',
  emailSubjectTemplate: 'Saldo {{phoneNumber}}',
  emailBodyTemplate: '',
};
const item = {
  id: 'item-1',
  invoiceNumber: 'F/10000000/03/26',
  phoneNumber: user.phoneNumber,
  category: 'Abonament',
  name: 'Plan',
  periodFrom: null,
  periodTo: null,
  quantity: null,
  unit: null,
  originalAmountCents: 3000,
  billedAmountCents: 2500,
  sourcePage: 1,
};
const invoice: Invoice = {
  invoiceNumber: item.invoiceNumber,
  issueDate: '2026-03-15',
  customerAccountNumber: '100001',
  grossTotalCents: 3000,
  sha256: 'abc',
  sourceName: 'invoice.pdf',
  sections: [{ phoneNumber: user.phoneNumber, controlTotalCents: 3000, items: [item] }],
};
const payment: Payment = {
  id: 'pay-1',
  paymentDatetime: '2026-03-19T13:00:00+01:00',
  phoneNumber: user.phoneNumber,
  amountCents: 1000,
  createdAt: '2026-03-19T12:05:00Z',
};

describe('settlement message', () => {
  it('reconciles opening balance, billed charges, and payments', () => {
    const balance: BillingResult = {
      phoneNumber: user.phoneNumber,
      name: user.name,
      balanceCents: 3500,
      chargesCents: 2500,
      paymentsCents: 1000,
    };
    const message = createRecipientMessage(user, balance, [invoice], [payment], settings);
    expect(message.text).toContain('Poprzednie saldo: 20,00 zł do zapłaty.');
    expect(message.text).toContain('Nowe należności i korekty: 25,00 zł');
    expect(message.text).toContain('Odnotowane wpłaty: 10,00 zł');
    expect(message.finalBalanceCents).toBe(3500);
  });

  it('includes late additions and price/payment corrections in the next delta', () => {
    const previous = {
      phoneNumber: user.phoneNumber,
      finalBalanceCents: 3000,
      openingBalanceCents: 2000,
      itemAmounts: { 'item-1': 2000, 'removed-item': 1000 },
      paymentAmounts: { 'pay-1': 1500, 'removed-payment': 500 },
    };
    const balance: BillingResult = {
      phoneNumber: user.phoneNumber,
      name: user.name,
      balanceCents: 3500,
      chargesCents: 2500,
      paymentsCents: 1500,
    };
    const message = createRecipientMessage(user, balance, [invoice], [payment], settings, previous);
    expect(message.text).toContain('Korekta');
    expect(message.text).toContain('Korekta usuniętej wpłaty');
    expect(message.text).toContain('Poprzednie saldo: 30,00 zł do zapłaty.');
    expect(message.finalBalanceCents).toBe(3500);
  });

  it('escapes user content in the HTML email body', () => {
    const malicious = { ...user, name: '<img src=x onerror=alert(1)>' };
    const message = createRecipientMessage(malicious, {
      phoneNumber: user.phoneNumber, name: malicious.name, balanceCents: 2000, chargesCents: 0, paymentsCents: 0,
    }, [], [], { ...settings, emailBodyTemplate: 'Dla {{name}}' });
    expect(message.html).not.toContain('<img');
    expect(message.html).toContain('&lt;img');
  });
});
