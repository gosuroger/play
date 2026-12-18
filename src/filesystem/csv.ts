import Papa from 'papaparse';

export function parseSemicolonCsv<T>(text: string): T[] {
  const result = Papa.parse<T>(text.replace(/^\uFEFF/, ''), {
    header: true,
    delimiter: ';',
    skipEmptyLines: 'greedy',
    transformHeader: (header) => header.trim(),
  });
  if (result.errors.length) {
    throw new Error(`Błąd CSV: ${result.errors.map((error) => error.message).join('; ')}`);
  }
  return result.data;
}

export function stringifySemicolonCsv<T extends object>(rows: T[]): string {
  return Papa.unparse(rows, { delimiter: ';', quotes: true, newline: '\r\n' });
}
