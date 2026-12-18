import type { ApplicationSettings, BillingResult, Invoice, Payment, PhoneNumber } from '../models';

export interface RecipientMessage {
  phoneNumber: string;
  email: string;
  subject: string;
  text: string;
  html: string;
  previousBalanceCents: number;
  finalBalanceCents: number;
  openingBalanceCents: number;
  itemAmounts: Record<string, number>;
  paymentAmounts: Record<string, number>;
}

export interface PreviousRecipient {
  phoneNumber: string;
  finalBalanceCents: number;
  openingBalanceCents?: number;
  itemAmounts: Record<string, number>;
  paymentAmounts: Record<string, number>;
}

export function createRecipientMessage(
  number: PhoneNumber,
  balance: BillingResult,
  invoices: Invoice[],
  payments: Payment[],
  settings: ApplicationSettings,
  previous?: PreviousRecipient,
): RecipientMessage {
  const previousBalanceCents = previous?.finalBalanceCents ?? number.openingBalanceCents;
  const openingBalanceCents = number.openingBalanceCents;
  const openingBalanceAdjustment = previous
    ? openingBalanceCents - (previous.openingBalanceCents ?? openingBalanceCents)
    : 0;
  const openingDate = number.openingBalanceDate || settings.settlementStartDate;
  const previousItems = previous?.itemAmounts ?? {};
  const previousPayments = previous?.paymentAmounts ?? {};
  const eligibleInvoices = invoices.filter((invoice) => invoice.issueDate >= openingDate);
  const eligiblePayments = payments.filter((payment) => payment.paymentDatetime.slice(0, 10) >= openingDate);
  const currentItems = Object.fromEntries(eligibleInvoices.flatMap((invoice) => invoice.sections)
    .filter((section) => section.phoneNumber === number.phoneNumber)
    .flatMap((section) => section.items)
    .map((item) => [item.id, item.billedAmountCents]));
  const currentPayments = Object.fromEntries(eligiblePayments
    .filter((payment) => payment.phoneNumber === number.phoneNumber)
    .map((payment) => [payment.id, payment.amountCents]));
  const invoiceRows = eligibleInvoices.flatMap((invoice) => {
    const section = invoice.sections.find((candidate) => candidate.phoneNumber === number.phoneNumber);
    if (!section) return [];
    const rows = section.items.flatMap((item) => {
      const old = previousItems[item.id];
      if (old === item.billedAmountCents) return [];
      const delta = item.billedAmountCents - (old ?? 0);
      return [{ label: `${item.name}${old === undefined ? '' : ' (korekta)'}`, amount: delta }];
    });
    return rows.length ? [{ invoiceNumber: invoice.invoiceNumber, issueDate: invoice.issueDate, rows }] : [];
  });
  const paymentRows = eligiblePayments.flatMap((payment) => {
    if (payment.phoneNumber !== number.phoneNumber) return [];
    const old = previousPayments[payment.id];
    if (old === payment.amountCents) return [];
    const delta = payment.amountCents - (old ?? 0);
    return [`${formatDate(payment.paymentDatetime.slice(0, 10))} – ${formatMoney(delta)}${old === undefined ? '' : ' (korekta)'}`];
  });
  const removedPayments = Object.entries(previousPayments)
    .filter(([id]) => currentPayments[id] === undefined)
    .map(([, amount]) => `Korekta usuniętej wpłaty: ${formatMoney(-amount)}`);
  const removedCharges = Object.entries(previousItems)
    .filter(([id]) => currentItems[id] === undefined)
    .reduce((sum, [, amount]) => sum - amount, 0);
  const newCharges = Object.values(currentItems).reduce((sum, amount) => sum + amount, 0)
    - Object.values(previousItems).reduce((sum, amount) => sum + amount, 0);
  const newPayments = Object.values(currentPayments).reduce((sum, amount) => sum + amount, 0)
    - Object.values(previousPayments).reduce((sum, amount) => sum + amount, 0);
  const currentBalanceFromDelta = previousBalanceCents + openingBalanceAdjustment + newCharges - newPayments;
  if (currentBalanceFromDelta !== balance.balanceCents) {
    throw new Error(`Nie można uzgodnić treści rozliczenia dla numeru ${number.phoneNumber}: różnica ${currentBalanceFromDelta - balance.balanceCents} gr.`);
  }
  const lines = [
    `Dzień dobry,`,
    ``,
    `Przesyłam aktualne rozliczenie numeru telefonu ${number.phoneNumber}.`,
    ``,
    `Poprzednie saldo: ${formatSigned(previousBalanceCents)}.`,
    ``,
    `NALICZENIA`,
    ...(invoiceRows.length || removedCharges
      ? invoiceRows.flatMap((invoice) => [
        ``,
        formatDate(invoice.issueDate),
        ...invoice.rows.map((row) => `- ${row.label}: ${formatMoney(row.amount)}`),
        `Razem: ${formatMoney(invoice.rows.reduce((sum, row) => sum + row.amount, 0))}`,
      ]).concat(removedCharges ? ['', `Korekta usuniętych należności: ${formatMoney(removedCharges)}`] : [])
      : ['', 'Brak nowych należności.']),
    ``,
    `WPŁATY`,
    ...(paymentRows.length || removedPayments.length
      ? [...paymentRows, ...removedPayments]
      : ['Brak wpłat od ostatniego rozliczenia.']),
    ``,
    `PODSUMOWANIE`,
    `Poprzednie saldo: ${formatMoney(previousBalanceCents)}`,
    `Zmiana salda początkowego: ${formatMoney(openingBalanceAdjustment)}`,
    `Nowe należności i korekty: ${formatMoney(newCharges)}`,
    `Odnotowane wpłaty: ${formatMoney(newPayments)}`,
    ``,
    balance.balanceCents > 0
      ? `DO ZAPŁATY: ${formatMoney(balance.balanceCents)}`
      : balance.balanceCents < 0
        ? `NADPŁATA: ${formatMoney(Math.abs(balance.balanceCents))}. Nie trzeba dokonywać wpłaty; nadpłata przechodzi na kolejne rozliczenie.`
        : 'Wszystkie należności zostały rozliczone.',
    ...(balance.balanceCents > 0 && settings.bankAccountNumber
      ? ['', 'Proszę o wpłatę na rachunek bankowy:', settings.bankAccountNumber]
      : []),
    ...(balance.balanceCents > 0 && settings.blikPhoneNumber
      ? ['', 'lub przelewem BLIK na numer telefonu:', settings.blikPhoneNumber]
      : []),
    '',
    'Dziękuję.',
  ];
  const text = lines.join('\n');
  const subject = settings.emailSubjectTemplate.replaceAll('{{phoneNumber}}', number.phoneNumber)
    || `Rozliczenie telefonu – ${number.phoneNumber}`;
  const introduction = settings.emailBodyTemplate.trim()
    .replaceAll('{{name}}', number.name)
    .replaceAll('{{phoneNumber}}', number.phoneNumber);
  const finalText = introduction ? `${introduction}\n\n${text}` : text;
  const html = `<div style="font-family:Arial,sans-serif;line-height:1.55;white-space:pre-wrap">${escapeHtml(finalText)}</div>`;
  return {
    phoneNumber: number.phoneNumber,
    email: number.email,
    subject,
    text: finalText,
    html,
    previousBalanceCents,
    finalBalanceCents: balance.balanceCents,
    openingBalanceCents,
    itemAmounts: currentItems,
    paymentAmounts: currentPayments,
  };
}

function formatMoney(cents: number): string {
  return `${(cents / 100).toLocaleString('pl-PL', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} zł`;
}

function formatSigned(cents: number): string {
  if (cents > 0) return `${formatMoney(cents)} do zapłaty`;
  if (cents < 0) return `${formatMoney(Math.abs(cents))} nadpłaty`;
  return '0,00 zł';
}

function formatDate(value: string): string {
  const [year, month, day] = value.split('-');
  return year && month && day ? `${day}.${month}.${year}` : value;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character] ?? character);
}
