import { expect, test } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';

test('parses synthetic multi-page-aware costs, quantities, and zero-cost items', async ({ page }) => {
  const document = await PDFDocument.create();
  const pdfPage = document.addPage([612, 792]);
  const font = await document.embedFont(StandardFonts.Helvetica);
  const content = [
    'F/11111111/03/26',
    'Data wystawienia',
    '16.03.2026',
    'Numer konta klienta: 1234567',
    'OPLATY DLA NR. 500 000 001',
    'ABONAMENTY I USLUGI OKRES ROZLICZENIOWY WARTOSC BRUTTO ZL',
    'Usluga wielowierszowa',
    'dodatkowy opis',
    '15.03.2026 - 31.03.2026',
    '00:00:15 s',
    '10,00',
    'Usluga testowa 3,69',
    'WARTOSC BRUTTO 13,69 zl',
    'OPLATY DLA NR. 500 000 002',
    'ABONAMENTY I USLUGI OKRES ROZLICZENIOWY WARTOSC BRUTTO ZL',
    'Usluga bezplatna 0,00',
    'WARTOSC BRUTTO 0,00 zl',
  ];
  content.forEach((text, index) => {
    pdfPage.drawText(text, { x: 45, y: 750 - index * 30, size: 10, font });
  });
  const bytes = Array.from(await document.save());
  await page.goto('/');
  const parsed = await page.evaluate(async (pdfBytes) => {
    const parser = await import('/src/pdf/parser.ts');
    const file = new File([new Uint8Array(pdfBytes)], 'synthetic.pdf', { type: 'application/pdf' });
    const invoice = await parser.parseInvoice(file);
    return {
      invoiceNumber: invoice.invoiceNumber,
      issueDate: invoice.issueDate,
      customerAccountNumber: invoice.customerAccountNumber,
      total: invoice.grossTotalCents,
      sections: invoice.sections.map((section) => ({
        phoneNumber: section.phoneNumber,
        total: section.controlTotalCents,
        items: section.items.map((item) => ({
          name: item.name,
          amount: item.originalAmountCents,
          quantity: item.quantity,
          unit: item.unit,
          periodFrom: item.periodFrom,
        })),
      })),
    };
  }, bytes);
  expect(parsed).toEqual({
    invoiceNumber: 'F/11111111/03/26',
    issueDate: '2026-03-16',
    customerAccountNumber: '1234567',
    total: 1369,
    sections: [
      {
        phoneNumber: '500000001',
        total: 1369,
        items: [
          {
            name: 'Usluga wielowierszowa dodatkowy opis',
            amount: 1000,
            quantity: '00:00:15',
            unit: 's',
            periodFrom: '2026-03-15',
          },
          {
            name: 'Usluga testowa',
            amount: 369,
            quantity: null,
            unit: null,
            periodFrom: null,
          },
        ],
      },
      {
        phoneNumber: '500000002',
        total: 0,
        items: [{
          name: 'Usluga bezplatna',
          amount: 0,
          quantity: null,
          unit: null,
          periodFrom: null,
        }],
      },
    ],
  });
});
