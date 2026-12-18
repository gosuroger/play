import { describe, expect, it } from 'vitest';
import { parseSemicolonCsv, stringifySemicolonCsv } from './csv';

describe('semicolon CSV', () => {
  it('supports BOM, quoted delimiters, and escaped quotes', () => {
    const rows = parseSemicolonCsv<Record<string, string>>('\uFEFFname;note\r\n"Ala; Ola";"powiedziała ""tak"""');
    expect(rows).toEqual([{ name: 'Ala; Ola', note: 'powiedziała "tak"' }]);
  });

  it('round-trips delimiters and quotes', () => {
    const csv = stringifySemicolonCsv([{ name: 'Play; Usługa', note: 'opis "test"' }]);
    expect(parseSemicolonCsv<Record<string, string>>(csv)).toEqual([{ name: 'Play; Usługa', note: 'opis "test"' }]);
  });
});
