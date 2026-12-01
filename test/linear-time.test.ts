import { describe, expect, it } from 'vitest';

import { htmlToText, htmlToTextWithLinks } from '../src/analyze.js';
import { extractZipDocument } from '../src/extract/ooxml.js';
import { expandsTooFar } from '../src/extract/pdf.js';
import { zip } from './document-fixtures.js';

/**
 * Shapes that make a scan restart from the top for every occurrence of a
 * token: quadratic in the number of occurrences, and the occurrences are the
 * sender's to multiply. Each case is a file of ten megabytes or so built from a
 * unit a few dozen bytes long, and each must be answered in a fraction of a
 * second. The assertions are on time alone — the verdicts are covered where the
 * formats are.
 */
const TEN_MIB = 10 * 1024 * 1024;

function repeated(unit: string, size = TEN_MIB): Uint8Array {
  const text = unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
  return new Uint8Array(Buffer.from(text, 'latin1'));
}

async function timed(work: () => Promise<unknown>): Promise<number> {
  const started = performance.now();
  await work();
  return performance.now() - started;
}

/**
 * Growth, not wall-clock alone: CI runs these under v8 coverage, which makes a
 * tight loop an order of magnitude slower, so a fixed budget measures the
 * instrumentation. Four times the input may cost at most eight times the time
 * — linear is four, a restart per occurrence is sixteen — and the absolute
 * ceiling stays as the net for anything that hangs.
 */
async function expectLinear(
  work: (size: number) => Promise<unknown>
): Promise<void> {
  const small = await timed(() => work(TEN_MIB / 4));
  const large = await timed(() => work(TEN_MIB));
  expect(large).toBeLessThan(15_000);
  expect(large / Math.max(small, 25)).toBeLessThan(8);
}

const extract = (
  kind: Parameters<typeof extractZipDocument>[0],
  files: Record<string, string>
) =>
  extractZipDocument(kind, new Uint8Array(zip(files)), 1_000_000, htmlToText);

describe('the PDF pre-scan is linear in the number of streams', () => {
  const cases: Record<string, string> = {
    // 32 bytes: an object header, an empty dictionary, a three-byte stream.
    'object, stream and endstream in 32 bytes':
      '1 0 obj<<>>stream\nabc\nendstream\n',
    // A backward search for `obj` finds nothing and walks to the start.
    'streams with no object header in front of them':
      '\n<<>>stream\nabc\nendstream\n',
    // A lookup of `99 0 R` that never resolves is a scan of the whole file.
    'an indirect /Length that resolves to nothing':
      '1 0 obj<</Length 99 0 R>>stream\nx\nendstream\n',
    'an indirect /Length that resolves':
      '9 0 obj 1 endobj 1 0 obj<</Length 9 0 R>>stream\nx\nendstream\n',
    'a stream keyword that is never closed': '1 0 obj<<>>stream\nabcdef ',
    'nothing but stream keywords': '\nstream\n',
  };
  for (const [name, unit] of Object.entries(cases)) {
    it(`answers ${name} in linear time`, async () => {
      await expectLinear((size) => expandsTooFar(repeated(unit, size)));
    }, 40_000);
  }
});

/**
 * 100 000 unclosed tags for the small run, 400 000 for the large one — the
 * count the OOXML cases used to time against a fixed second, which a coverage
 * run on a busy runner overshot (1 018 ms on 2026-12-01) without anything
 * having become slower.
 */
const unclosed = (size: number): number => Math.round(size / 26);

describe('the OOXML readers are linear in the number of unclosed tags', () => {
  it('reads relationships that never close in linear time', async () => {
    await expectLinear((size) =>
      extract('xlsx', {
        'xl/workbook.xml':
          '<workbook><sheets><sheet name="A" sheetId="1" r:id="rId1"/></sheets></workbook>',
        'xl/_rels/workbook.xml.rels': '<Relationship '.repeat(unclosed(size)),
        'xl/worksheets/sheet1.xml':
          '<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>',
      })
    );
  }, 40_000);

  it('reads sheets that never close in linear time', async () => {
    await expectLinear((size) =>
      extract('xlsx', {
        'xl/workbook.xml':
          '<workbook><sheets>' + '<sheet '.repeat(unclosed(size)),
        'xl/_rels/workbook.xml.rels':
          '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
        'xl/worksheets/sheet1.xml':
          '<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>',
      })
    );
  }, 40_000);

  it('reads spreadsheet cells that never close in linear time', async () => {
    await expectLinear((size) =>
      extract('ods', {
        'content.xml':
          '<office:spreadsheet><table:table table:name="T"><table:table-row>' +
          '<table:table-cell>'.repeat(unclosed(size)),
      })
    );
  }, 40_000);

  it('reads shared strings that never close in linear time', async () => {
    await expectLinear((size) =>
      extract('xlsx', {
        'xl/sharedStrings.xml': '<sst>' + '<si><r>'.repeat(unclosed(size)),
        'xl/worksheets/sheet1.xml':
          '<worksheet><sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData></worksheet>',
      })
    );
  }, 40_000);
});

describe('link destinations are linear in the number of anchors', () => {
  const schemes = new Set(['https', 'http', 'mailto', 'tel']);
  // htmlToText reads 512 000 characters of a body; the units fill that.
  const cases: Record<string, string> = {
    'anchors with a destination each': '<a href="https://x.example/a">x</a>',
    'anchors that are never closed': '<a href="https://x.example/">x',
    'a quote that never closes': '<a x=" href=>',
    'unquoted attributes without a value': '<a b c d e f g h>',
    'hrefs of nothing but spaces': `<a href="${' '.repeat(40)}x">`,
    'anchors with tab-split schemes': '<a href="java\tscript:x">y</a>',
  };
  for (const [name, unit] of Object.entries(cases)) {
    it(`answers ${name} in linear time`, async () => {
      await expectLinear(async (size) =>
        htmlToTextWithLinks(
          unit.repeat(Math.ceil(size / 20 / unit.length)),
          schemes
        )
      );
    }, 40_000);
  }

  // One attribute value, not many, with the run in its middle: a leading run
  // is consumed in one go by the `^…` half of a pattern trim, and only a run
  // that the `…+$` half has to try from every position is quadratic. Both
  // sizes stay under the 512 000 characters htmlToText reads — past them the
  // tag never closes, there is no anchor, and the large run is cheap enough
  // to make anything look linear.
  it('answers one attribute value with up to 400 000 inner spaces in linear time', async () => {
    await expectLinear(async (size) =>
      htmlToTextWithLinks(
        `<a href="https://x.example/${' '.repeat(Math.round(size / 26))}x">x</a>`,
        schemes
      )
    );
  }, 40_000);
});
