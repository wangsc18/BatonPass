import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import zlib from 'node:zlib';
import {
  DEFAULT_VISIT_CANONICAL_COLUMNS,
  DEFAULT_VISIT_TEMPLATE_V1,
  DEFAULT_VISIT_TEMPLATE_V2,
  auditCleanWorkbook,
  buildTemplateWorkbookBuffer,
  buildZipBuffer,
  columnIndexToLetters,
  columnLettersToIndex,
  computeCrc32,
  generateCleanSingleCompanyWorkbook,
  parseTemplateWorkbook,
  parseTemplateWorkbookBuffer,
  readZipBuffer,
  writeTemplateWorkbook,
  type SpreadsheetRow,
} from '../src/spreadsheet-template.js';

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-xlsx-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function mutateXlsxZip(
  baseXlsx: Buffer,
  mutator: (entries: Map<string, Buffer>) => void,
  compression: 'store' | 'deflate' | 'auto' = 'auto',
): Buffer {
  const entries = readZipBuffer(baseXlsx);
  mutator(entries);
  return buildZipBuffer(
    Array.from(entries.entries()).map(([name, data]) => ({
      name,
      data,
      compression,
    })),
  );
}

/**
 * Builds a ZIP archive using General Purpose Bit Flag bit 3 (Data Descriptor, 0x0008),
 * matching streaming writers such as macOS Numbers, LibreOffice, and openpyxl.
 * Local File Headers intentionally store 0 for CRC/compressedSize/uncompressedSize
 * AND use a different extra-field length than Central Directory Headers.
 */
function buildBit3DataDescriptorZip(
  entries: Array<{ name: string; data: Buffer; compress: boolean }>,
): Buffer {
  const localChunks: Buffer[] = [];
  const cdChunks: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const crc = computeCrc32(entry.data);
    const method = entry.compress ? 8 : 0;
    const payload = entry.compress ? zlib.deflateRawSync(entry.data) : entry.data;
    const flags = 0x0008 | 0x0800; // bit 3 (Data Descriptor) + bit 11 (UTF-8)

    // LFH has 9-byte extended timestamp extra field; CDH has 5-byte extra field (common in macOS/Info-ZIP)
    const lfhExtra = Buffer.from([0x55, 0x54, 0x05, 0x00, 0x01, 0x10, 0x20, 0x30, 0x67]);
    const cdExtra = Buffer.from([0x55, 0x54, 0x01, 0x00, 0x01]);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0x5c21, 12);
    lfh.writeUInt32LE(0, 14); // crc deferred to data descriptor
    lfh.writeUInt32LE(0, 18); // compressed size deferred
    lfh.writeUInt32LE(0, 22); // uncompressed size deferred
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(lfhExtra.length, 28);

    const dd = Buffer.alloc(16);
    dd.writeUInt32LE(0x08074b50, 0);
    dd.writeUInt32LE(crc, 4);
    dd.writeUInt32LE(payload.length, 8);
    dd.writeUInt32LE(entry.data.length, 12);

    const localOffset = offset;
    localChunks.push(lfh, nameBuf, lfhExtra, payload, dd);
    offset += lfh.length + nameBuf.length + lfhExtra.length + payload.length + dd.length;

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0x5c21, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(entry.data.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(cdExtra.length, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(localOffset, 42);

    cdChunks.push(cdh, nameBuf, cdExtra);
  }

  const cdBuf = Buffer.concat(cdChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, cdBuf, eocd]);
}

const SAMPLE_ROWS: Array<Record<string, string>> = [
  {
    visitId: 'V17',
    companyId: 'COMP-A',
    companyName: '星辰智造有限公司',
    arrivalTime: '09:30',
    walkingSegment: '楼后访客入口步行 3 分钟',
    address: '创新大道 88 号 A 座',
    notes: '带访客证 & 提前联系前台 <重要>',
    quoteAmount: '128000',
    quoteQuarter: '2026-Q4',
  },
  {
    visitId: 'V18',
    companyId: 'COMP-B',
    companyName: '远航精密科技',
    arrivalTime: '11:00',
    walkingSegment: '东门大厅步行 5 分钟',
    address: '创新大道 88 号 B 座',
    notes: '  含前后空格\n第二行备注  ',
    quoteAmount: '95000',
    quoteQuarter: '2026-Q4',
  },
];

describe('M0-7: Fixed-template zero-dependency .xlsx codec, adapter & clean workbook auditor', () => {
  it('round-trips Chinese UTF-8 content, preserves whitespace/entities, and emits all required ECMA-376 parts deterministically', async () => {
    await withTempDir((dir) => {
      const filePath = path.join(dir, '拜访路线-模板一.xlsx');
      const headers = [...DEFAULT_VISIT_CANONICAL_COLUMNS];

      const buf1 = buildTemplateWorkbookBuffer({
        sheetName: '拜访路线表',
        headers,
        rows: SAMPLE_ROWS,
        mapping: DEFAULT_VISIT_TEMPLATE_V1,
      });
      const buf2 = buildTemplateWorkbookBuffer({
        sheetName: '拜访路线表',
        headers,
        rows: SAMPLE_ROWS,
        mapping: DEFAULT_VISIT_TEMPLATE_V1,
      });
      // Deterministic output guarantees stable SHA-256 for frozen payloads & baselines
      assert.equal(buf1.equals(buf2), true);

      // Verify all 7 required OOXML parts exist
      const zipEntries = readZipBuffer(buf1);
      for (const requiredPart of [
        '[Content_Types].xml',
        '_rels/.rels',
        'xl/workbook.xml',
        'xl/_rels/workbook.xml.rels',
        'xl/styles.xml',
        'xl/sharedStrings.xml',
        'xl/worksheets/sheet1.xml',
      ]) {
        assert.ok(zipEntries.has(requiredPart), `Missing OOXML part: ${requiredPart}`);
      }

      const written = writeTemplateWorkbook(filePath, {
        sheetName: '拜访路线表',
        headers,
        rows: SAMPLE_ROWS,
        mapping: DEFAULT_VISIT_TEMPLATE_V1,
      });
      assert.equal(written.byteLength, buf1.byteLength);

      const parsed = parseTemplateWorkbook(filePath, { mapping: DEFAULT_VISIT_TEMPLATE_V1 });
      assert.equal(parsed.status, 'ok');
      assert.equal(parsed.fileSha256, written.fileSha256);
      assert.equal(parsed.sheetName, '拜访路线表');
      assert.equal(parsed.templateId, DEFAULT_VISIT_TEMPLATE_V1.templateId);
      assert.deepEqual(parsed.headers, headers);
      assert.deepEqual(parsed.canonicalHeaders, headers);
      assert.equal(parsed.rows.length, 2);

      const rowA = parsed.rows.find((r) => r.visitId === 'V17' && r.companyId === 'COMP-A');
      const rowB = parsed.rows.find((r) => r.visitId === 'V18' && r.companyId === 'COMP-B');
      assert.ok(rowA);
      assert.ok(rowB);
      assert.equal(rowA.fields.companyName, '星辰智造有限公司');
      assert.equal(rowA.fields.arrivalTime, '09:30');
      assert.equal(rowA.fields.walkingSegment, '楼后访客入口步行 3 分钟');
      assert.equal(rowA.fields.notes, '带访客证 & 提前联系前台 <重要>');
      assert.equal(rowB.fields.notes, '  含前后空格\n第二行备注  ');
    });
  });

  it('supports Template V1 <-> Template V2 mapping round-trip, column reordering, and row swapping by (visitId, companyId)', () => {
    // 1. Write using Template V2 (renamed Chinese headers) from canonical-keyed rows
    const v2HeadersReordered = [
      '现场备注',
      '步行路线段',
      '公司名称',
      '预计到达时间',
      '公司编号',
      '拜访编号',
      '拜访地址',
      '报价金额',
      '报价季度',
    ];
    // Swap row order (COMP-B first, COMP-A second)
    const swappedRows = [SAMPLE_ROWS[1]!, SAMPLE_ROWS[0]!];

    const v2Buf = buildTemplateWorkbookBuffer({
      sheetName: '路线模板二',
      headers: v2HeadersReordered,
      rows: swappedRows,
      mapping: DEFAULT_VISIT_TEMPLATE_V2,
    });

    const parsedV2 = parseTemplateWorkbookBuffer(v2Buf, { mapping: DEFAULT_VISIT_TEMPLATE_V2 });
    assert.equal(parsedV2.status, 'ok');
    assert.equal(parsedV2.templateId, DEFAULT_VISIT_TEMPLATE_V2.templateId);
    assert.deepEqual(parsedV2.headers, v2HeadersReordered);
    assert.deepEqual(parsedV2.canonicalHeaders, [
      'notes',
      'walkingSegment',
      'companyName',
      'arrivalTime',
      'companyId',
      'visitId',
      'address',
      'quoteAmount',
      'quoteQuarter',
    ]);

    // Original row numbers reflect swapped layout, yet identity lookup locates exact objects
    const rowA = parsedV2.rows.find((r) => r.visitId === 'V17' && r.companyId === 'COMP-A');
    const rowB = parsedV2.rows.find((r) => r.visitId === 'V18' && r.companyId === 'COMP-B');
    assert.ok(rowA && rowB);
    assert.equal(rowB.originalRowNumber, 2);
    assert.equal(rowA.originalRowNumber, 3);
    assert.equal(rowA.fields.walkingSegment, '楼后访客入口步行 3 分钟');
    assert.equal(rowB.fields.walkingSegment, '东门大厅步行 5 分钟');

    // 2. Write canonical headers with mapping=DEFAULT_VISIT_TEMPLATE_V2 -> emits Chinese headers
    const v2FromCanonical = buildTemplateWorkbookBuffer({
      headers: ['visitId', 'companyId', 'arrivalTime', 'walkingSegment', 'notes'],
      rows: [rowA.fields, rowB.fields],
      mapping: DEFAULT_VISIT_TEMPLATE_V2,
    });
    const reParsedV2 = parseTemplateWorkbookBuffer(v2FromCanonical, {
      mapping: DEFAULT_VISIT_TEMPLATE_V2,
    });
    assert.equal(reParsedV2.status, 'ok');
    assert.deepEqual(reParsedV2.headers, ['拜访编号', '公司编号', '预计到达时间', '步行路线段', '现场备注']);

    // 3. Round-trip back into Template V1
    const v1Buf = buildTemplateWorkbookBuffer({
      headers: [...DEFAULT_VISIT_CANONICAL_COLUMNS],
      rows: parsedV2.rows.map((r) => r.fields),
      mapping: DEFAULT_VISIT_TEMPLATE_V1,
    });
    const parsedV1 = parseTemplateWorkbookBuffer(v1Buf, { mapping: DEFAULT_VISIT_TEMPLATE_V1 });
    assert.equal(parsedV1.status, 'ok');
    const backRowA = parsedV1.rows.find((r) => r.visitId === 'V17' && r.companyId === 'COMP-A');
    assert.ok(backRowA);
    assert.equal(backRowA.fields.arrivalTime, '09:30');
    assert.equal(backRowA.fields.notes, '带访客证 & 提前联系前台 <重要>');

    // 4. Parsing a V2 workbook with V1 mapping must stop at needs_identification
    const mismatched = parseTemplateWorkbookBuffer(v2Buf, { mapping: DEFAULT_VISIT_TEMPLATE_V1 });
    assert.equal(mismatched.status, 'needs_identification');
    assert.equal(mismatched.preserveBoth, true);
    assert.ok(mismatched.reasons.includes('unmapped_column_change'));
    assert.ok(mismatched.reasons.includes('missing_identity_columns'));
  });

  it('handles ZIP STORE(0), DEFLATE(8), bit-3 Data Descriptor format, UTF-8 ZIP filenames, and diverse OOXML cell types & AA..ZZ coordinates', () => {
    // Column letter conversion checks
    assert.equal(columnIndexToLetters(0), 'A');
    assert.equal(columnIndexToLetters(25), 'Z');
    assert.equal(columnIndexToLetters(26), 'AA');
    assert.equal(columnIndexToLetters(701), 'ZZ');
    assert.equal(columnIndexToLetters(702), 'AAA');
    assert.equal(columnLettersToIndex('A'), 0);
    assert.equal(columnLettersToIndex('AA'), 26);
    assert.equal(columnLettersToIndex('ZZ'), 701);
    assert.equal(columnLettersToIndex('XFD'), 16383);

    // Craft workbook exercising:
    // - bit-3 Data Descriptor (STORE + DEFLATE mixed)
    // - non-standard UTF-8 worksheet path resolved via rels
    // - sharedStrings with rich text <r><t> AND ignored <rPh> phonetic ruby text
    // - t="inlineStr", t="str", t="b", numeric cell without t, and columns at A1, AA1, AB1, AZ1, ZZ1
    const contentTypes =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '</Types>';
    const rootRels =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      '</Relationships>';
    const workbookXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<sheets><sheet name="混合类型" sheetId="1" r:id="rIdSheet"/></sheets>' +
      '</workbook>';
    const workbookRels =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rIdSheet" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/行程表.xml"/>' +
      '<Relationship Id="rIdSS" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>' +
      '</Relationships>';
    const sharedStringsXml =
      '\uFEFF<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="2" uniqueCount="2">' +
      '<si><t>visitId</t></si>' +
      '<si><r><rPr><b/></rPr><t>星辰</t></r><r><t>智造</t></r><rPh sb="0" eb="2"><t>xingchen</t></rPh></si>' +
      '</sst>';
    const sheetXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      '<sheetData>' +
      '<row r="1">' +
      '<c r="A1" t="s"><v>0</v></c>' +
      '<c r="AA1" t="inlineStr"><is><t>companyId</t></is></c>' +
      '<c r="AB1" t="str"><v>companyName</v></c>' +
      '<c r="AZ1" t="inlineStr"><is><r><t>quoteAmount</t></r></is></c>' +
      '<c r="ZZ1" t="str"><v>confirmedFlag</v></c>' +
      '</row>' +
      '<row r="999">' +
      '<c r="A999" t="str"><v>V99</v></c>' +
      '<c r="AA999" t="inlineStr"><is><t>COMP-Z</t></is></c>' +
      '<c r="AB999" t="s"><v>1</v></c>' +
      '<c r="AZ999"><v>54321</v></c>' +
      '<c r="ZZ999" t="b"><v>1</v></c>' +
      '</row>' +
      '</sheetData>' +
      '</worksheet>';

    const bit3Zip = buildBit3DataDescriptorZip([
      { name: '[Content_Types].xml', data: Buffer.from(contentTypes, 'utf8'), compress: false },
      { name: '_rels/.rels', data: Buffer.from(rootRels, 'utf8'), compress: true },
      { name: 'xl/workbook.xml', data: Buffer.from(workbookXml, 'utf8'), compress: true },
      { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(workbookRels, 'utf8'), compress: false },
      { name: 'xl/sharedStrings.xml', data: Buffer.from(sharedStringsXml, 'utf8'), compress: true },
      { name: 'xl/worksheets/行程表.xml', data: Buffer.from(sheetXml, 'utf8'), compress: true },
    ]);

    const parsed = parseTemplateWorkbookBuffer(bit3Zip);
    assert.equal(parsed.status, 'ok');
    assert.equal(parsed.sheetName, '混合类型');
    assert.equal(parsed.rows.length, 1);
    const row = parsed.rows[0]!;
    assert.equal(row.visitId, 'V99');
    assert.equal(row.companyId, 'COMP-Z');
    assert.equal(row.originalRowNumber, 999);
    // Phonetic ruby <rPh> text ("xingchen") MUST NOT pollute rich text value!
    assert.equal(row.fields.companyName, '星辰智造');
    assert.equal(row.fields.quoteAmount, '54321');
    assert.equal(row.fields.confirmedFlag, 'TRUE');

    // Explicit STORE-only round-trip check
    const storeZip = mutateXlsxZip(bit3Zip, () => {}, 'store');
    const parsedStore = parseTemplateWorkbookBuffer(storeZip);
    assert.equal(parsedStore.status, 'ok');
    assert.equal(parsedStore.rows[0]?.fields.companyName, '星辰智造');
  });

  it('halts in needs_identification (preserveBoth: true) for every unsupported or hazardous workbook condition', () => {
    const validBase = buildTemplateWorkbookBuffer({
      headers: [...DEFAULT_VISIT_CANONICAL_COLUMNS],
      rows: SAMPLE_ROWS,
      mapping: DEFAULT_VISIT_TEMPLATE_V1,
    });

    // 1. Formula cell (<f>SUM(...)</f>)
    const withFormula = mutateXlsxZip(validBase, (entries) => {
      const sheet = entries.get('xl/worksheets/sheet1.xml')!.toString('utf8');
      const injected = sheet.replace(
        '<c r="H2" s="0" t="s"><v>',
        '<c r="H2" s="0"><f>SUM(H2:H3)</f><v>',
      );
      entries.set('xl/worksheets/sheet1.xml', Buffer.from(injected, 'utf8'));
    });
    const resFormula = parseTemplateWorkbookBuffer(withFormula, { mapping: DEFAULT_VISIT_TEMPLATE_V1 });
    assert.equal(resFormula.status, 'needs_identification');
    assert.equal(resFormula.preserveBoth, true);
    assert.ok(resFormula.reasons.includes('formula_detected'));

    // 1b. Shared formula follower (<f t="shared" si="0"/>)
    const withSharedFormula = mutateXlsxZip(validBase, (entries) => {
      const sheet = entries.get('xl/worksheets/sheet1.xml')!.toString('utf8');
      const injected = sheet.replace(
        '<c r="H3" s="0" t="s"><v>',
        '<c r="H3" s="0"><f t="shared" si="0"/><v>',
      );
      entries.set('xl/worksheets/sheet1.xml', Buffer.from(injected, 'utf8'));
    });
    const resSharedFormula = parseTemplateWorkbookBuffer(withSharedFormula);
    assert.equal(resSharedFormula.status, 'needs_identification');
    assert.ok(resSharedFormula.reasons.includes('formula_detected'));

    // 2. Multiple worksheets + hidden worksheet
    const withHiddenSecondSheet = mutateXlsxZip(validBase, (entries) => {
      const wb = entries.get('xl/workbook.xml')!.toString('utf8');
      entries.set(
        'xl/workbook.xml',
        Buffer.from(
          wb.replace(
            '</sheets>',
            '<sheet name="内部底价" sheetId="2" state="hidden" r:id="rId4"/></sheets>',
          ),
          'utf8',
        ),
      );
      const rels = entries.get('xl/_rels/workbook.xml.rels')!.toString('utf8');
      entries.set(
        'xl/_rels/workbook.xml.rels',
        Buffer.from(
          rels.replace(
            '</Relationships>',
            '<Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>',
          ),
          'utf8',
        ),
      );
      entries.set('xl/worksheets/sheet2.xml', entries.get('xl/worksheets/sheet1.xml')!);
    });
    const resMultiHidden = parseTemplateWorkbookBuffer(withHiddenSecondSheet);
    assert.equal(resMultiHidden.status, 'needs_identification');
    assert.equal(resMultiHidden.preserveBoth, true);
    assert.ok(resMultiHidden.reasons.includes('multiple_worksheets'));
    assert.ok(resMultiHidden.reasons.includes('hidden_worksheet'));

    // 3. Single sheet marked state="veryHidden"
    const withVeryHidden = mutateXlsxZip(validBase, (entries) => {
      const wb = entries.get('xl/workbook.xml')!.toString('utf8');
      entries.set(
        'xl/workbook.xml',
        Buffer.from(wb.replace('sheetId="1"', 'sheetId="1" state="veryHidden"'), 'utf8'),
      );
    });
    const resVeryHidden = parseTemplateWorkbookBuffer(withVeryHidden);
    assert.equal(resVeryHidden.status, 'needs_identification');
    assert.ok(resVeryHidden.reasons.includes('hidden_worksheet'));

    // 4. Comments part (xl/comments1.xml)
    const withComments = mutateXlsxZip(validBase, (entries) => {
      entries.set(
        'xl/comments1.xml',
        Buffer.from(
          '<?xml version="1.0" encoding="UTF-8"?><comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>',
          'utf8',
        ),
      );
    });
    const resComments = parseTemplateWorkbookBuffer(withComments);
    assert.equal(resComments.status, 'needs_identification');
    assert.ok(resComments.reasons.includes('comments_detected'));

    // 5. External links (xl/externalLinks/externalLink1.xml + workbook externalReferences)
    const withExternalLinks = mutateXlsxZip(validBase, (entries) => {
      entries.set(
        'xl/externalLinks/externalLink1.xml',
        Buffer.from(
          '<?xml version="1.0" encoding="UTF-8"?><externalLink xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>',
          'utf8',
        ),
      );
    });
    const resExtLinks = parseTemplateWorkbookBuffer(withExternalLinks);
    assert.equal(resExtLinks.status, 'needs_identification');
    assert.ok(resExtLinks.reasons.includes('external_links_detected'));

    // 5b. External hyperlink in worksheet rels (TargetMode="External")
    const withExternalRel = mutateXlsxZip(validBase, (entries) => {
      entries.set(
        'xl/worksheets/_rels/sheet1.xml.rels',
        Buffer.from(
          '<?xml version="1.0" encoding="UTF-8"?>' +
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
            '<Relationship Id="rIdExt" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.invalid/leak" TargetMode="External"/>' +
            '</Relationships>',
          'utf8',
        ),
      );
    });
    const resExtRel = parseTemplateWorkbookBuffer(withExternalRel);
    assert.equal(resExtRel.status, 'needs_identification');
    assert.ok(resExtRel.reasons.includes('external_links_detected'));

    // 6. Duplicate (visitId, companyId) identity key
    const dupBuf = buildTemplateWorkbookBuffer({
      headers: ['visitId', 'companyId', 'arrivalTime'],
      rows: [
        { visitId: 'V17', companyId: 'COMP-A', arrivalTime: '09:00' },
        { visitId: 'V17', companyId: 'COMP-A', arrivalTime: '09:30' },
      ],
    });
    const resDup = parseTemplateWorkbookBuffer(dupBuf);
    assert.equal(resDup.status, 'needs_identification');
    assert.ok(resDup.reasons.includes('duplicate_identity_key'));

    // 7. Missing visitId / companyId header
    const missingIdHeaderBuf = buildTemplateWorkbookBuffer({
      headers: ['visitId', 'companyName', 'arrivalTime'],
      rows: [{ visitId: 'V17', companyName: '星辰智造', arrivalTime: '09:30' }],
    });
    const resMissingId = parseTemplateWorkbookBuffer(missingIdHeaderBuf);
    assert.equal(resMissingId.status, 'needs_identification');
    assert.ok(resMissingId.reasons.includes('missing_identity_columns'));

    // 7b. Blank companyId value on a data row
    const blankIdValBuf = buildTemplateWorkbookBuffer({
      headers: ['visitId', 'companyId', 'arrivalTime'],
      rows: [{ visitId: 'V17', companyId: '   ', arrivalTime: '09:30' }],
    });
    const resBlankId = parseTemplateWorkbookBuffer(blankIdValBuf);
    assert.equal(resBlankId.status, 'needs_identification');
    assert.ok(resBlankId.reasons.includes('missing_identity_columns'));

    // 8. Unmapped new/renamed column under strict template mapping
    const unmappedColBuf = buildTemplateWorkbookBuffer({
      headers: ['visitId', 'companyId', 'arrivalTime', 'secretDiscountTier'],
      rows: [{ visitId: 'V17', companyId: 'COMP-A', arrivalTime: '09:30', secretDiscountTier: 'VIP' }],
    });
    const resUnmapped = parseTemplateWorkbookBuffer(unmappedColBuf, {
      mapping: DEFAULT_VISIT_TEMPLATE_V1,
    });
    assert.equal(resUnmapped.status, 'needs_identification');
    assert.ok(resUnmapped.reasons.includes('unmapped_column_change'));

    // 9. Empty sheet (0 rows and headers-only)
    const emptyBuf = buildTemplateWorkbookBuffer({ headers: [], rows: [] });
    const resEmpty = parseTemplateWorkbookBuffer(emptyBuf);
    assert.equal(resEmpty.status, 'needs_identification');
    assert.ok(resEmpty.reasons.includes('empty_sheet'));

    const headersOnlyBuf = buildTemplateWorkbookBuffer({
      headers: ['visitId', 'companyId'],
      rows: [],
    });
    const resHeadersOnly = parseTemplateWorkbookBuffer(headersOnlyBuf);
    assert.equal(resHeadersOnly.status, 'needs_identification');
    assert.ok(resHeadersOnly.reasons.includes('empty_sheet'));

    // 10. Corrupt / non-ZIP / CRC tampered / XXE XML / missing file
    const resNotZip = parseTemplateWorkbookBuffer(Buffer.from('not an xlsx archive', 'utf8'));
    assert.equal(resNotZip.status, 'needs_identification');
    assert.ok(resNotZip.reasons.includes('invalid_xlsx'));

    // Tamper 1 byte inside compressed payload to trigger CRC/DEFLATE error
    const tamperedCrc = Buffer.from(validBase);
    const midIdx = Math.floor(tamperedCrc.length / 3);
    tamperedCrc[midIdx] = (tamperedCrc[midIdx] ?? 0) ^ 0xff;
    const resTampered = parseTemplateWorkbookBuffer(tamperedCrc);
    assert.equal(resTampered.status, 'needs_identification');
    assert.ok(resTampered.reasons.includes('invalid_xlsx'));

    // XXE DOCTYPE rejection
    const withDoctype = mutateXlsxZip(validBase, (entries) => {
      const wb = entries.get('xl/workbook.xml')!.toString('utf8');
      entries.set(
        'xl/workbook.xml',
        Buffer.from(
          wb.replace('<workbook', '<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><workbook'),
          'utf8',
        ),
      );
    });
    const resXxe = parseTemplateWorkbookBuffer(withDoctype);
    assert.equal(resXxe.status, 'needs_identification');
    assert.ok(resXxe.reasons.includes('invalid_xlsx'));

    // Missing file path
    const resMissingFile = parseTemplateWorkbook('/nonexistent/path/missing-workbook.xlsx');
    assert.equal(resMissingFile.status, 'needs_identification');
    assert.ok(resMissingFile.reasons.includes('invalid_xlsx'));
  });

  it('generates clean single-company workbook with pageToObjectMap and blocks leaked rows, hidden quote columns, and hidden metadata during auditCleanWorkbook', async () => {
    await withTempDir((dir) => {
      const allRows: SpreadsheetRow[] = [
        {
          visitId: 'V17',
          companyId: 'COMP-A',
          fields: { ...SAMPLE_ROWS[0]! },
          originalRowNumber: 2,
        },
        {
          visitId: 'V18',
          companyId: 'COMP-B',
          fields: { ...SAMPLE_ROWS[1]! },
          originalRowNumber: 3,
        },
        {
          visitId: 'V19',
          companyId: 'COMP-A',
          fields: {
            visitId: 'V19',
            companyId: 'COMP-A',
            companyName: '星辰智造有限公司',
            arrivalTime: '14:00',
            walkingSegment: '楼后访客入口步行 3 分钟',
            address: '创新大道 88 号 A 座',
            notes: '下午复核',
            quoteAmount: '256000',
            quoteQuarter: '2026-Q4',
          },
          originalRowNumber: 4,
        },
      ];

      const allowedCols = [
        'visitId',
        'companyId',
        'companyName',
        'arrivalTime',
        'walkingSegment',
        'address',
        'notes',
      ];

      // 1. Clean single-company export for COMP-A (excludes COMP-B and excludes quoteAmount/quoteQuarter)
      const cleanPath = path.join(dir, 'comp-a-clean.xlsx');
      const gen = generateCleanSingleCompanyWorkbook(cleanPath, {
        sheetName: '星辰智造行程',
        companyId: 'COMP-A',
        allowedCanonicalColumns: allowedCols,
        mapping: DEFAULT_VISIT_TEMPLATE_V2,
        rows: allRows,
      });

      assert.equal(gen.audit.clean, true);
      assert.deepEqual(gen.audit.reasons, []);
      assert.equal(gen.audit.rowCount, 2);
      assert.equal(gen.audit.sha256, gen.fileSha256);
      assert.deepEqual(gen.audit.headers, allowedCols);
      assert.deepEqual(gen.pageToObjectMap, {
        '1': { visitId: 'V17', companyId: 'COMP-A' },
        '2': { visitId: 'V19', companyId: 'COMP-A' },
      });

      // Verify raw XML on disk contains ZERO trace of COMP-B or quoteAmount values
      const rawEntries = readZipBuffer(fs.readFileSync(cleanPath));
      const allXmlText = Array.from(rawEntries.values())
        .map((b) => b.toString('utf8'))
        .join('\n');
      assert.equal(allXmlText.includes('COMP-B'), false);
      assert.equal(allXmlText.includes('远航精密科技'), false);
      assert.equal(allXmlText.includes('128000'), false);
      assert.equal(allXmlText.includes('256000'), false);
      assert.equal(allXmlText.includes('95000'), false);

      // 2. Deliberately mix in COMP-B row -> auditCleanWorkbook MUST block with leaked_company_row
      const leakedRowPath = path.join(dir, 'leaked-company.xlsx');
      writeTemplateWorkbook(leakedRowPath, {
        headers: allowedCols,
        rows: [SAMPLE_ROWS[0]!, SAMPLE_ROWS[1]!],
        mapping: DEFAULT_VISIT_TEMPLATE_V1,
      });
      const auditLeakedRow = auditCleanWorkbook(leakedRowPath, {
        expectedCompanyId: 'COMP-A',
        allowedCanonicalColumns: allowedCols,
        mapping: DEFAULT_VISIT_TEMPLATE_V1,
      });
      assert.equal(auditLeakedRow.clean, false);
      assert.ok(auditLeakedRow.reasons.includes('leaked_company_row'));

      // 3. Deliberately include quoteAmount column (even styled with <col hidden="1"/>!) -> MUST block with disallowed_column
      const hiddenQuotePath = path.join(dir, 'hidden-quote-col.xlsx');
      const dirtyQuoteBuf = buildTemplateWorkbookBuffer({
        headers: [...allowedCols, 'quoteAmount'],
        rows: [SAMPLE_ROWS[0]!],
        mapping: DEFAULT_VISIT_TEMPLATE_V1,
      });
      const withHiddenColStyle = mutateXlsxZip(dirtyQuoteBuf, (entries) => {
        const sheet = entries.get('xl/worksheets/sheet1.xml')!.toString('utf8');
        entries.set(
          'xl/worksheets/sheet1.xml',
          Buffer.from(
            sheet.replace(
              '<sheetData>',
              '<cols><col min="8" max="8" width="0" hidden="1"/></cols><sheetData>',
            ),
            'utf8',
          ),
        );
      });
      fs.writeFileSync(hiddenQuotePath, withHiddenColStyle);
      const auditHiddenQuote = auditCleanWorkbook(hiddenQuotePath, {
        expectedCompanyId: 'COMP-A',
        allowedCanonicalColumns: allowedCols,
        mapping: DEFAULT_VISIT_TEMPLATE_V1,
      });
      assert.equal(auditHiddenQuote.clean, false);
      assert.ok(auditHiddenQuote.reasons.includes('disallowed_column'));

      // 4. Clean workbook tampered with hidden sheet + comment + external link -> MUST block with all hazards
      const tamperedCleanPath = path.join(dir, 'tampered-clean.xlsx');
      const tamperedBuf = mutateXlsxZip(fs.readFileSync(cleanPath), (entries) => {
        const wb = entries.get('xl/workbook.xml')!.toString('utf8');
        entries.set(
          'xl/workbook.xml',
          Buffer.from(
            wb.replace('</sheets>', '<sheet name="Secret" sheetId="2" state="hidden" r:id="rId9"/></sheets>'),
            'utf8',
          ),
        );
        entries.set(
          'xl/comments1.xml',
          Buffer.from('<?xml version="1.0"?><comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>'),
        );
        entries.set(
          'xl/externalLinks/externalLink1.xml',
          Buffer.from('<?xml version="1.0"?><externalLink xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>'),
        );
      });
      fs.writeFileSync(tamperedCleanPath, tamperedBuf);
      const auditTampered = auditCleanWorkbook(tamperedCleanPath, {
        expectedCompanyId: 'COMP-A',
        allowedCanonicalColumns: allowedCols,
        mapping: DEFAULT_VISIT_TEMPLATE_V2,
      });
      assert.equal(auditTampered.clean, false);
      assert.ok(auditTampered.reasons.includes('hidden_worksheet'));
      assert.ok(auditTampered.reasons.includes('multiple_worksheets'));
      assert.ok(auditTampered.reasons.includes('comments_detected'));
      assert.ok(auditTampered.reasons.includes('external_links_detected'));

      // 5. Generating for a non-existent company yields empty_sheet -> audit.clean === false
      const emptyCompanyPath = path.join(dir, 'empty-company.xlsx');
      const emptyGen = generateCleanSingleCompanyWorkbook(emptyCompanyPath, {
        companyId: 'COMP-NONE',
        allowedCanonicalColumns: allowedCols,
        rows: allRows,
      });
      assert.equal(emptyGen.audit.clean, false);
      assert.ok(emptyGen.audit.reasons.includes('empty_sheet'));

      // 6. Full-schema mapping whose requiredCanonicalColumns includes redacted quoteAmount still audits clean
      const fullRequiredV2: typeof DEFAULT_VISIT_TEMPLATE_V2 = {
        ...DEFAULT_VISIT_TEMPLATE_V2,
        requiredCanonicalColumns: [...DEFAULT_VISIT_CANONICAL_COLUMNS],
      };
      const redactedWithFullMappingPath = path.join(dir, 'comp-a-redacted-full-mapping.xlsx');
      const genRedacted = generateCleanSingleCompanyWorkbook(redactedWithFullMappingPath, {
        sheetName: '无报价行程',
        companyId: 'COMP-A',
        allowedCanonicalColumns: allowedCols,
        mapping: fullRequiredV2,
        rows: allRows,
      });
      assert.equal(genRedacted.audit.clean, true);
      assert.deepEqual(genRedacted.audit.reasons, []);
      assert.equal(genRedacted.audit.rowCount, 2);
    });
  });

  it('passes host python3 stdlib zipfile CRC/directory integrity, XML well-formedness, and bidirectional openpyxl interop (when available)', async () => {
    const pyCheck = spawnSync('python3', ['--version'], { encoding: 'utf8' });
    if (pyCheck.status !== 0) {
      // Gracefully skip if host has no python3 binary
      return;
    }

    await withTempDir((dir) => {
      const xlsxPath = path.join(dir, 'python-verify.xlsx');
      writeTemplateWorkbook(xlsxPath, {
        sheetName: '拜访表',
        headers: [...DEFAULT_VISIT_CANONICAL_COLUMNS],
        rows: SAMPLE_ROWS,
        mapping: DEFAULT_VISIT_TEMPLATE_V2,
      });

      const pyScript = [
        'import json, os, sys, zipfile, xml.etree.ElementTree as ET',
        'path = sys.argv[1]',
        'out_dir = sys.argv[2]',
        'with zipfile.ZipFile(path, "r") as zf:',
        '    bad = zf.testzip()',
        '    assert bad is None, f"Corrupt ZIP member: {bad}"',
        '    names = sorted(zf.namelist())',
        '    for name in names:',
        '        data = zf.read(name)',
        '        ET.fromstring(data)',
        'res = {"ok": True, "names": names, "openpyxl": False}',
        'try:',
        '    import openpyxl',
        '    from openpyxl.comments import Comment',
        '    wb = openpyxl.load_workbook(path, data_only=False)',
        '    assert wb.sheetnames == ["拜访表"], f"Unexpected sheetnames: {wb.sheetnames}"',
        '    ws = wb["拜访表"]',
        '    rows = [[ws.cell(r, c).value for c in range(1, ws.max_column + 1)] for r in range(1, ws.max_row + 1)]',
        '    assert rows[0][0] == "拜访编号" and rows[1][2] == "星辰智造有限公司" and rows[1][3] == "09:30"',
        '    # Also write a clean openpyxl workbook and a hazardous openpyxl workbook for our parser to inspect',
        '    clean_py = os.path.join(out_dir, "from-openpyxl-clean.xlsx")',
        '    wb2 = openpyxl.Workbook()',
        '    ws2 = wb2.active',
        '    ws2.title = "路线"',
        '    ws2.append(["visitId", "companyId", "companyName", "arrivalTime", "quoteAmount"])',
        '    ws2.append(["V21", "COMP-X", "青松科技", "10:15", 66000])',
        '    wb2.save(clean_py)',
        '    hazard_py = os.path.join(out_dir, "from-openpyxl-hazard.xlsx")',
        '    wb3 = openpyxl.Workbook()',
        '    ws3 = wb3.active',
        '    ws3.title = "Main"',
        '    ws3.append(["visitId", "companyId", "quoteAmount"])',
        '    ws3.append(["V21", "COMP-X", "=100+200"])',
        '    ws3["C2"].comment = Comment("internal note", "tester")',
        '    ws_hidden = wb3.create_sheet("HiddenQuotes")',
        '    ws_hidden.sheet_state = "hidden"',
        '    ws_hidden.append(["secret"])',
        '    wb3.save(hazard_py)',
        '    res["openpyxl"] = True',
        '    res["clean_py"] = clean_py',
        '    res["hazard_py"] = hazard_py',
        'except ImportError:',
        '    pass',
        'print(json.dumps(res, ensure_ascii=False))',
      ].join('\n');

      const proc = spawnSync('python3', ['-c', pyScript, xlsxPath, dir], { encoding: 'utf8' });
      assert.equal(
        proc.status,
        0,
        `python3 zipfile/XML/openpyxl check failed:\nstdout=${proc.stdout}\nstderr=${proc.stderr}`,
      );
      const parsed = JSON.parse(proc.stdout.trim()) as {
        ok: boolean;
        names: string[];
        openpyxl: boolean;
        clean_py?: string;
        hazard_py?: string;
      };
      assert.equal(parsed.ok, true);
      assert.deepEqual(parsed.names, [
        '[Content_Types].xml',
        '_rels/.rels',
        'xl/_rels/workbook.xml.rels',
        'xl/sharedStrings.xml',
        'xl/styles.xml',
        'xl/workbook.xml',
        'xl/worksheets/sheet1.xml',
      ]);

      if (parsed.openpyxl && parsed.clean_py && parsed.hazard_py) {
        const fromOpenpyxlClean = parseTemplateWorkbook(parsed.clean_py, {
          mapping: DEFAULT_VISIT_TEMPLATE_V1,
        });
        assert.equal(fromOpenpyxlClean.status, 'ok');
        assert.equal(fromOpenpyxlClean.sheetName, '路线');
        assert.equal(fromOpenpyxlClean.rows.length, 1);
        assert.equal(fromOpenpyxlClean.rows[0]?.visitId, 'V21');
        assert.equal(fromOpenpyxlClean.rows[0]?.companyId, 'COMP-X');
        assert.equal(fromOpenpyxlClean.rows[0]?.fields.companyName, '青松科技');
        assert.equal(fromOpenpyxlClean.rows[0]?.fields.arrivalTime, '10:15');
        assert.equal(fromOpenpyxlClean.rows[0]?.fields.quoteAmount, '66000');

        const fromOpenpyxlHazard = parseTemplateWorkbook(parsed.hazard_py, {
          mapping: DEFAULT_VISIT_TEMPLATE_V1,
        });
        assert.equal(fromOpenpyxlHazard.status, 'needs_identification');
        assert.equal(fromOpenpyxlHazard.preserveBoth, true);
        assert.ok(fromOpenpyxlHazard.reasons.includes('formula_detected'));
        assert.ok(fromOpenpyxlHazard.reasons.includes('comments_detected'));
        assert.ok(fromOpenpyxlHazard.reasons.includes('hidden_worksheet'));
        assert.ok(fromOpenpyxlHazard.reasons.includes('multiple_worksheets'));
      }
    });
  });
});
