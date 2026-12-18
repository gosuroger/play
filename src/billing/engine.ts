import type { BillingResult, BillingRule, Invoice, Payment, PhoneNumber } from '../models';

function matchesRule(rule: BillingRule, service: string, amount: number): boolean {
  return rule.service.trim().toLocaleLowerCase('pl-PL') === service.trim().toLocaleLowerCase('pl-PL')
    && rule.originalAmountCents === amount;
}

export function applyBillingRules(
  invoice: Invoice,
  rules: BillingRule[],
): Invoice {
  const sections = invoice.sections.map((section) => ({
    ...section,
    items: section.items.map((item) => {
      const applicable = rules.filter((rule) => matchesRule(rule, item.name, item.originalAmountCents)
        && rule.validFrom <= invoice.issueDate
        && (!rule.validTo || rule.validTo >= invoice.issueDate)
        && (!rule.phoneNumber || rule.phoneNumber === item.phoneNumber));
      const specific = applicable.filter((rule) => rule.phoneNumber);
      const general = applicable.filter((rule) => !rule.phoneNumber);
      const winners = specific.length ? specific : general;
      const distinctTargets = new Set(winners.map((rule) => rule.targetAmountCents));
      if (distinctTargets.size > 1) {
        throw new Error(`Konflikt reguł cenowych dla usługi „${item.name}” (${item.phoneNumber}).`);
      }
      return { ...item, billedAmountCents: winners[0]?.targetAmountCents ?? item.originalAmountCents };
    }),
  }));
  return { ...invoice, sections };
}

export function calculateBalances(
  numbers: PhoneNumber[],
  invoices: Invoice[],
  payments: Payment[],
  settlementStartDate: string,
): BillingResult[] {
  return numbers.map((number) => {
    const openingDate = number.openingBalanceDate || settlementStartDate;
    const chargesCents = invoices
      .filter((invoice) => invoice.issueDate >= openingDate)
      .flatMap((invoice) => invoice.sections)
      .filter((section) => section.phoneNumber === number.phoneNumber)
      .flatMap((section) => section.items)
      .reduce((sum, item) => sum + item.billedAmountCents, 0);
    const paymentsCents = payments
      .filter((payment) => payment.phoneNumber === number.phoneNumber
        && payment.paymentDatetime.slice(0, 10) >= openingDate)
      .reduce((sum, payment) => sum + payment.amountCents, 0);
    return {
      phoneNumber: number.phoneNumber,
      name: number.name,
      balanceCents: number.openingBalanceCents + chargesCents - paymentsCents,
      chargesCents,
      paymentsCents,
    };
  });
}
