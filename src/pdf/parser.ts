import * as pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { Invoice, InvoiceItem } from '../models';
import { normalizePhone } from '../billing/phone';
import { parseMoney } from '../billing/money';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

interface PositionedText {
  text: string;
  x: number;
  y: number;
}

export async function parseInvoice(file: File): Promise<Invoice> {
  const bytes = await file.arrayBuffer();
  const sha256 = await digest(bytes);
  const lines = await extractTextLines(bytes);

  const fullText = lines.map((line) => line.text).join('\n');
  if (/FAKTURA\s+KORYGUJĄCA/i.test(normalizeKey(fullText))) {
    throw new Error('Wykryto fakturę korygującą. Nie jest obsługiwana jako zwykła faktura.');
  }
  const invoiceNumber = fullText.match(/\bF\/\d{6,}\/\d{2}\/\d{2}\b/i)?.[0];
  if (!invoiceNumber) throw new Error('Nie rozpoznano numeru faktury.');
  const issueDate = findIssueDate(lines);
  if (!issueDate) throw new Error('Nie rozpoznano daty wystawienia faktury.');
  const customerAccountNumber = findAccountNumber(fullText);
  if (!customerAccountNumber) throw new Error('Nie rozpoznano numeru konta klienta.');

  const sections: Invoice['sections'] = [];
  let section: Invoice['sections'][number] | undefined;
  let category = 'Inne opłaty';
  let pendingPeriod: { from: string; to: string } | null = null;
  let pendingName: string[] = [];
  let pendingQuantity: string | null = null;
  let pendingUnit: string | null = null;
  let occurrence = 0;

  for (const { text, page } of lines) {
    const normalizedText = normalizeKey(text);
    const phoneMatch = normalizedText.match(/OPLATY\s+DLA\s+NR\.?\s*([\d\s+()-]+)/i);
    if (phoneMatch) {
      let phoneNumber: string;
      try {
        phoneNumber = normalizePhone(phoneMatch[1]);
      } catch {
        throw new Error(`Nieprawidłowy numer telefonu w sekcji faktury: ${phoneMatch[1].trim()}`);
      }
      section = { phoneNumber, controlTotalCents: 0, items: [] };
      sections.push(section);
      category = 'Inne opłaty';
      pendingPeriod = null;
      pendingName = [];
      pendingQuantity = null;
      pendingUnit = null;
      continue;
    }
    if (!section) continue;

    if (/OPLATY\s+POZA\s+ABONAMENTEM/i.test(normalizedText)) category = 'Opłaty poza abonamentem';
    else if (/ABONAMENTY\s+I\s+USLUGI/i.test(normalizedText)) category = 'Abonamenty i usługi';

    const control = normalizedText.match(/WARTOSC\s+BRUTTO\s+(-?\d[\d\s.,]*)\s*(?:ZL)?/i);
    if (control) {
      section.controlTotalCents = parseMoney(control[1]);
      section = undefined;
      pendingPeriod = null;
      pendingName = [];
      pendingQuantity = null;
      pendingUnit = null;
      continue;
    }
    const period = text.match(/(\d{2}\.\d{2}\.\d{4})\s*[-–]\s*(\d{2}\.\d{2}\.\d{4})/);
    if (period) {
      pendingPeriod = { from: toIso(period[1]), to: toIso(period[2]) };
    }
    if (isNonCostLine(normalizedText)) continue;

    const amountMatches = [...text.matchAll(/-?(?:\d{1,3}(?:[ .\u00a0]\d{3})+|\d+)[,.]\d{2}(?!\d)/g)]
      .filter((match) => !period || match.index === undefined
        || match.index < period.index!
        || match.index >= period.index! + period[0].length);
    if (!amountMatches.length) {
      if (period) continue;
      if (isNoiseLine(normalizedText)) continue;
      const quantity = parseQuantityLine(text);
      if (quantity) {
        pendingQuantity = quantity.quantity;
        pendingUnit = quantity.unit;
      } else {
        pendingName.push(text);
      }
      continue;
    }
    const amountMatch = amountMatches[amountMatches.length - 1];
    const rawAmount = amountMatch[0].trim();
    const prefix = text.slice(0, amountMatch.index).replace(period?.[0] ?? '', '').trim().replace(/\s+/g, ' ');
    const parsedPrefix = parseQuantitySuffix(prefix);
    const name = [...pendingName, parsedPrefix.name].filter(Boolean).join(' ').trim();
    if (!name || isTableHeading(name)) {
      pendingName = [];
      pendingQuantity = null;
      pendingUnit = null;
      continue;
    }
    const quantity = parsedPrefix.quantity ?? pendingQuantity;
    const unit = parsedPrefix.unit ?? pendingUnit;
    const amountCents = parseMoney(rawAmount);
    const stableText = [
      invoiceNumber, section.phoneNumber, category, name, pendingPeriod?.from ?? '',
      pendingPeriod?.to ?? '', quantity ?? '', amountCents, occurrence,
    ].join('|');
    const item: InvoiceItem = {
      id: `${invoiceNumber}:${await shortHash(stableText)}`,
      invoiceNumber,
      phoneNumber: section.phoneNumber,
      category,
      name,
      periodFrom: pendingPeriod?.from ?? null,
      periodTo: pendingPeriod?.to ?? null,
      quantity,
      unit,
      originalAmountCents: amountCents,
      billedAmountCents: amountCents,
      sourcePage: page,
    };
    section.items.push(item);
    occurrence += 1;
    pendingPeriod = null;
    pendingName = [];
    pendingQuantity = null;
    pendingUnit = null;
  }

  if (!sections.length) throw new Error('Nie rozpoznano sekcji numerów telefonów.');
  const incomplete = sections.find((candidate) => !candidate.controlTotalCents && !candidate.items.length);
  if (incomplete) throw new Error(`Sekcja numeru ${incomplete.phoneNumber} nie zawiera pozycji ani sumy kontrolnej.`);
  for (const candidate of sections) {
    const calculated = candidate.items.reduce((sum, item) => sum + item.originalAmountCents, 0);
    if (Math.abs(calculated - candidate.controlTotalCents) > 1) {
      throw new Error(`Niezgodna suma kontrolna dla numeru ${candidate.phoneNumber}: pozycje ${calculated} gr, suma ${candidate.controlTotalCents} gr.`);
    }
  }

  return {
    invoiceNumber,
    issueDate,
    customerAccountNumber,
    grossTotalCents: sections.reduce((sum, candidate) => sum + candidate.controlTotalCents, 0),
    sections,
    sha256,
    sourceName: file.name,
  };
}

export async function extractPdfLines(file: File): Promise<string[]> {
  const lines = await extractTextLines(await file.arrayBuffer());
  return lines.map((line) => line.text);
}

async function extractTextLines(bytes: ArrayBuffer): Promise<Array<{ text: string; page: number }>> {
  const document = await pdfjs.getDocument({ data: bytes }).promise;
  const lines: Array<{ text: string; page: number }> = [];
  for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
    const page = await document.getPage(pageNumber);
    const content = await page.getTextContent();
    const positioned = content.items.flatMap((item) => {
      if (!('str' in item) || !('transform' in item)) return [];
      const text = item.str.trim();
      return text ? [{ text, x: item.transform[4], y: item.transform[5] }] : [];
    });
    for (const row of groupLines(positioned)) lines.push({ text: row, page: pageNumber });
  }
  return lines;
}

function groupLines(items: PositionedText[]): string[] {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const rows: Array<{ y: number; items: PositionedText[] }> = [];
  for (const item of sorted) {
    const row = rows.find((candidate) => Math.abs(candidate.y - item.y) <= 2.5);
    if (row) row.items.push(item);
    else rows.push({ y: item.y, items: [item] });
  }
  return rows.map((row) => row.items.sort((a, b) => a.x - b.x).map((item) => item.text).join(' ').replace(/\s+/g, ' ').trim());
}

function findIssueDate(lines: Array<{ text: string; page: number }>): string | null {
  for (let index = 0; index < lines.length; index += 1) {
    if (!/DATA\s+WYSTAWIENIA|WYSTAWIONO/i.test(normalizeKey(lines[index].text))) continue;
    for (const candidate of lines.slice(index, index + 4)) {
      const european = candidate.text.match(/\b(\d{2})[.-](\d{2})[.-](\d{4})\b/);
      if (european) return `${european[3]}-${european[2]}-${european[1]}`;
      const iso = candidate.text.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
      if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
    }
  }
  return null;
}

function findAccountNumber(text: string): string | null {
  const labeled = normalizeKey(text).match(/(?:NUMER|NR)\s+KONTA\s+KLIENTA\s*[:.]?\s*(\d{5,})/i);
  return labeled?.[1] ?? null;
}

function toIso(value: string): string {
  const [, day, month, year] = value.match(/^(\d{2})\.(\d{2})\.(\d{4})$/) ?? [];
  return `${year}-${month}-${day}`;
}

function isNonCostLine(text: string): boolean {
  return /^(ABONAMENTY|OPLATY POZA|OKRES ROZLICZENIOWY|WARTOSC BRUTTO|ILOSC|JEDNOSTKA|NAZWA USLUGI)/i.test(text)
    || /NA KWOTE/i.test(text)
    || /(?:ZL|PLN)\s*$/i.test(text) && !/-?\d[\d\s]*[,.]\d{2}/.test(text);
}

function isNoiseLine(text: string): boolean {
  return /^(?:STRONA\s+\d+|WWW\.|PLAY\b|NUMER KONTA|NR KONTA|KWOTA DO ZAPLATY|SUMA KONTROLNA)\b/i.test(text);
}

function isTableHeading(value: string): boolean {
  return /^(WARTOSC|ILOSC|JEDNOSTKA|OKRES ROZLICZENIOWY|ABONAMENTY I USLUGI)/i.test(normalizeKey(value));
}

function parseQuantityLine(text: string): { quantity: string; unit: string | null } | null {
  const match = text.match(/^((?:\d{2}:){1,2}\d{2}|\d+(?:[,.]\d+)?)\s*(szt\.?|s|sek\.?|min\.?|godz\.?)?$/i);
  return match ? { quantity: match[1], unit: match[2] ?? null } : null;
}

function parseQuantitySuffix(prefix: string): { name: string; quantity: string | null; unit: string | null } {
  const match = prefix.match(/^(.*\S)\s+((?:\d{2}:){1,2}\d{2}|\d+(?:[,.]\d+)?)\s*(szt\.?|s|sek\.?|min\.?|godz\.?)?$/i);
  if (!match) return { name: prefix, quantity: null, unit: null };
  return { name: match[1], quantity: match[2], unit: match[3] ?? null };
}

function normalizeKey(value: string): string {
  return value.replace(/[Łł]/g, 'L')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLocaleUpperCase('pl-PL');
}

async function digest(data: ArrayBuffer): Promise<string> {
  const digestBuffer = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digestBuffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function shortHash(value: string): Promise<string> {
  const digestBuffer = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digestBuffer).slice(0, 8)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
