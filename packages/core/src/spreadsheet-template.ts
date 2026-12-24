/**
 * M0-7 · Fixed-Template `.xlsx` Zero-Dependency OOXML Codec, Adapter & Clean Workbook Auditor.
 *
 * Implements ECMA-376 OOXML SpreadsheetML (`.xlsx`) reading, writing, and independent
 * security/content auditing using pure TypeScript + Node built-ins (`node:zlib`, `node:crypto`,
 * `node:fs`, `node:path`) with strictly zero external npm dependencies.
 *
 * Design invariants (`HARNESS_OF_HARNESSES_LANDING_FINAL.md` §2.3 & `LANDING_REVIEW.md` §2.2, §6.1 #2):
 * - Single worksheet, values-only (zero formulas), row 1 = column headers, identity by `(visitId, companyId)`.
 * - Fields are ALWAYS addressed by column header / explicit `TemplateColumnMapping`, NEVER by row number.
 * - Any unsupported or hazardous workbook structure fails closed with
 *   `{ status: 'needs_identification', reasons, details, preserveBoth: true }` — never silently
 *   dropping rows, guessing row numbers, or accepting hidden sheets / formulas / comments / external links.
 * - Clean single-company export filters rows & columns to the approved whitelist, writes deterministic
 *   ECMA-376 `.xlsx` compatible with macOS Numbers, Microsoft Excel, LibreOffice Calc, and Python openpyxl,
 *   and independently re-decodes & audits the resulting file on disk.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type {
  CleanWorkbookAuditResult,
  SpreadsheetHazardCode,
  SpreadsheetIdentityKey,
  SpreadsheetNeedsIdentification,
  SpreadsheetParseOk,
  SpreadsheetParseResult,
  SpreadsheetRow,
  TemplateColumnMapping,
} from '@batonpass/protocol';

export type {
  CleanWorkbookAuditResult,
  SpreadsheetHazardCode,
  SpreadsheetIdentityKey,
  SpreadsheetNeedsIdentification,
  SpreadsheetParseOk,
  SpreadsheetParseResult,
  SpreadsheetRow,
  TemplateColumnMapping,
};

// ---------------------------------------------------------------------------
// Default Fixed Templates (V1 Canonical & V2 Renamed Column Mapping for M2)
// ---------------------------------------------------------------------------

export const DEFAULT_VISIT_CANONICAL_COLUMNS = [
  'visitId',
  'companyId',
  'companyName',
  'arrivalTime',
  'walkingSegment',
  'address',
  'notes',
  'quoteAmount',
  'quoteQuarter',
] as const;

export type DefaultVisitCanonicalColumn = (typeof DEFAULT_VISIT_CANONICAL_COLUMNS)[number];

export const DEFAULT_VISIT_TEMPLATE_V1: TemplateColumnMapping = {
  templateId: 'visit-template-v1',
  headerToCanonical: {
    visitId: 'visitId',
    companyId: 'companyId',
    companyName: 'companyName',
    arrivalTime: 'arrivalTime',
    walkingSegment: 'walkingSegment',
    address: 'address',
    notes: 'notes',
    quoteAmount: 'quoteAmount',
    quoteQuarter: 'quoteQuarter',
  },
  canonicalToHeader: {
    visitId: 'visitId',
    companyId: 'companyId',
    companyName: 'companyName',
    arrivalTime: 'arrivalTime',
    walkingSegment: 'walkingSegment',
    address: 'address',
    notes: 'notes',
    quoteAmount: 'quoteAmount',
    quoteQuarter: 'quoteQuarter',
  },
  requiredCanonicalColumns: ['visitId', 'companyId'],
};

export const DEFAULT_VISIT_TEMPLATE_V2: TemplateColumnMapping = {
  templateId: 'visit-template-v2',
  headerToCanonical: {
    拜访编号: 'visitId',
    公司编号: 'companyId',
    公司名称: 'companyName',
    预计到达时间: 'arrivalTime',
    步行路线段: 'walkingSegment',
    拜访地址: 'address',
    现场备注: 'notes',
    报价金额: 'quoteAmount',
    报价季度: 'quoteQuarter',
  },
  canonicalToHeader: {
    visitId: '拜访编号',
    companyId: '公司编号',
    companyName: '公司名称',
    arrivalTime: '预计到达时间',
    walkingSegment: '步行路线段',
    address: '拜访地址',
    notes: '现场备注',
    quoteAmount: '报价金额',
    quoteQuarter: '报价季度',
  },
  requiredCanonicalColumns: ['visitId', 'companyId'],
};

// ---------------------------------------------------------------------------
// Public Options & Result Interfaces
// ---------------------------------------------------------------------------

export interface ParseTemplateWorkbookOptions {
  mapping?: TemplateColumnMapping;
  strictMapping?: boolean;
}

export interface BuildTemplateWorkbookInput {
  sheetName?: string;
  headers: string[];
  rows: Array<Record<string, string>>;
  mapping?: TemplateColumnMapping;
}

export interface WriteTemplateWorkbookResult {
  fileSha256: string;
  byteLength: number;
}

export interface GenerateCleanSingleCompanyWorkbookOptions {
  sheetName?: string;
  companyId: string;
  allowedCanonicalColumns: string[];
  mapping?: TemplateColumnMapping;
  rows: SpreadsheetRow[];
}

export interface GenerateCleanSingleCompanyWorkbookResult {
  fileSha256: string;
  byteLength: number;
  audit: CleanWorkbookAuditResult;
  pageToObjectMap: Record<string, SpreadsheetIdentityKey>;
}

export interface AuditCleanWorkbookOptions {
  expectedCompanyId: string;
  allowedCanonicalColumns: string[];
  mapping?: TemplateColumnMapping;
}

export interface ZipWriteEntry {
  name: string;
  data: Buffer;
  compression?: 'store' | 'deflate' | 'auto';
}

// ---------------------------------------------------------------------------
// Safety Bounds & Constants
// ---------------------------------------------------------------------------

const MAX_ZIP_ENTRIES = 2_048;
const MAX_SINGLE_ENTRY_UNCOMPRESSED_BYTES = 32 * 1024 * 1024; // 32 MiB
const MAX_TOTAL_UNCOMPRESSED_BYTES = 64 * 1024 * 1024; // 64 MiB
const MAX_EXCEL_COLUMNS = 16_384; // XFD
const MAX_EXCEL_ROWS = 1_048_576;

const ZIP_SIG_LOCAL_FILE_HEADER = 0x04034b50;
const ZIP_SIG_CENTRAL_DIRECTORY = 0x02014b50;
const ZIP_SIG_EOCD = 0x06054b50;
const ZIP_SIG_ZIP64_EOCD = 0x06064b50;
const ZIP_SIG_ZIP64_LOCATOR = 0x07064b50;

const ZIP_FLAG_ENCRYPTED = 0x0001;
const ZIP_FLAG_DATA_DESCRIPTOR = 0x0008;
const ZIP_FLAG_UTF8 = 0x0800;

const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;

// Deterministic DOS timestamp: 2026-01-01 00:00:00 (ensures reproducible SHA-256)
const DETERMINISTIC_DOS_TIME = 0x0000;
const DETERMINISTIC_DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1; // 0x5C21

// ---------------------------------------------------------------------------
// IEEE 802.3 CRC-32
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function computeCrc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    const byte = data[i] ?? 0;
    const lookup = CRC32_TABLE[(crc ^ byte) & 0xff] ?? 0;
    crc = lookup ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// ---------------------------------------------------------------------------
// Zero-Dependency ZIP Reader & Writer (STORE + DEFLATE + Bit-3 Data Descriptor)
// ---------------------------------------------------------------------------

class ZipFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipFormatError';
  }
}

function normalizeZipPath(rawName: string): string {
  const replaced = rawName.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!replaced) {
    throw new ZipFormatError('ZIP entry has empty filename');
  }
  const segments = replaced.split('/');
  for (const seg of segments) {
    if (seg === '..') {
      throw new ZipFormatError(`ZIP entry path traversal rejected: ${rawName}`);
    }
  }
  return replaced;
}

function readUint64Safe(buf: Buffer, offset: number): number {
  const val = buf.readBigUInt64LE(offset);
  if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ZipFormatError('ZIP64 integer exceeds safe JS integer range');
  }
  return Number(val);
}

function findEocdOffset(buf: Buffer): number {
  if (buf.length < 22) {
    throw new ZipFormatError('Buffer is too short to be a valid ZIP archive');
  }
  const minOffset = Math.max(0, buf.length - 22 - 65_535);
  for (let offset = buf.length - 22; offset >= minOffset; offset--) {
    if (buf.readUInt32LE(offset) === ZIP_SIG_EOCD) {
      const commentLen = buf.readUInt16LE(offset + 20);
      if (offset + 22 + commentLen === buf.length) {
        return offset;
      }
    }
  }
  throw new ZipFormatError('ZIP End of Central Directory (EOCD) signature not found');
}

export function readZipBuffer(buf: Buffer): Map<string, Buffer> {
  const eocdOffset = findEocdOffset(buf);

  const diskNumber = buf.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = buf.readUInt16LE(eocdOffset + 6);
  let entriesOnDisk = buf.readUInt16LE(eocdOffset + 8);
  let totalEntries = buf.readUInt16LE(eocdOffset + 10);
  let cdSize = buf.readUInt32LE(eocdOffset + 12);
  let cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (
    diskNumber !== 0 ||
    cdStartDisk !== 0 ||
    (entriesOnDisk !== totalEntries && totalEntries !== 0xffff)
  ) {
    throw new ZipFormatError('Multi-disk ZIP archives are not supported');
  }

  // Handle ZIP64 EOCD when standard EOCD fields hold sentinel values
  if (
    totalEntries === 0xffff ||
    entriesOnDisk === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    const locatorOffset = eocdOffset - 20;
    if (locatorOffset < 0 || buf.readUInt32LE(locatorOffset) !== ZIP_SIG_ZIP64_LOCATOR) {
      throw new ZipFormatError('ZIP64 sentinel present without valid ZIP64 EOCD locator');
    }
    const zip64EocdOffset = readUint64Safe(buf, locatorOffset + 8);
    if (
      zip64EocdOffset + 56 > locatorOffset ||
      buf.readUInt32LE(zip64EocdOffset) !== ZIP_SIG_ZIP64_EOCD
    ) {
      throw new ZipFormatError('Invalid ZIP64 EOCD record');
    }
    entriesOnDisk = readUint64Safe(buf, zip64EocdOffset + 24);
    totalEntries = readUint64Safe(buf, zip64EocdOffset + 32);
    cdSize = readUint64Safe(buf, zip64EocdOffset + 40);
    cdOffset = readUint64Safe(buf, zip64EocdOffset + 48);
    if (entriesOnDisk !== totalEntries) {
      throw new ZipFormatError('Multi-disk ZIP64 archives are not supported');
    }
  }

  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new ZipFormatError(`ZIP contains too many entries (${totalEntries} > ${MAX_ZIP_ENTRIES})`);
  }
  if (cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > eocdOffset) {
    throw new ZipFormatError('ZIP Central Directory extends out of bounds');
  }

  const entries = new Map<string, Buffer>();
  const lowerNames = new Set<string>();
  const cdEnd = cdOffset + cdSize;
  let pos = cdOffset;
  let totalUncompressed = 0;

  for (let idx = 0; idx < totalEntries; idx++) {
    if (pos + 46 > cdEnd) {
      throw new ZipFormatError(`Truncated Central Directory entry at index ${idx}`);
    }
    if (buf.readUInt32LE(pos) !== ZIP_SIG_CENTRAL_DIRECTORY) {
      throw new ZipFormatError(`Invalid Central Directory signature at entry ${idx}`);
    }

    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const expectedCrc = buf.readUInt32LE(pos + 16);
    let compressedSize = buf.readUInt32LE(pos + 20);
    let uncompressedSize = buf.readUInt32LE(pos + 24);
    const fileNameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    let localHeaderOffset = buf.readUInt32LE(pos + 42);

    if ((flags & ZIP_FLAG_ENCRYPTED) !== 0) {
      throw new ZipFormatError('Encrypted ZIP entries are not supported');
    }

    const nameStart = pos + 46;
    const extraStart = nameStart + fileNameLen;
    const commentStart = extraStart + extraLen;
    const nextPos = commentStart + commentLen;
    if (nextPos > cdEnd) {
      throw new ZipFormatError(`Central Directory entry ${idx} metadata overflows bounds`);
    }

    // Parse ZIP64 extra field (header ID 0x0001) if needed
    if (
      uncompressedSize === 0xffffffff ||
      compressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      let exPos = extraStart;
      const exEnd = extraStart + extraLen;
      while (exPos + 4 <= exEnd) {
        const headerId = buf.readUInt16LE(exPos);
        const fieldSize = buf.readUInt16LE(exPos + 2);
        const fieldDataStart = exPos + 4;
        if (fieldDataStart + fieldSize > exEnd) {
          throw new ZipFormatError('Malformed ZIP extra field');
        }
        if (headerId === 0x0001) {
          let cursor = fieldDataStart;
          if (uncompressedSize === 0xffffffff) {
            if (cursor + 8 > fieldDataStart + fieldSize) {
              throw new ZipFormatError('Truncated ZIP64 uncompressedSize');
            }
            uncompressedSize = readUint64Safe(buf, cursor);
            cursor += 8;
          }
          if (compressedSize === 0xffffffff) {
            if (cursor + 8 > fieldDataStart + fieldSize) {
              throw new ZipFormatError('Truncated ZIP64 compressedSize');
            }
            compressedSize = readUint64Safe(buf, cursor);
            cursor += 8;
          }
          if (localHeaderOffset === 0xffffffff) {
            if (cursor + 8 > fieldDataStart + fieldSize) {
              throw new ZipFormatError('Truncated ZIP64 localHeaderOffset');
            }
            localHeaderOffset = readUint64Safe(buf, cursor);
            cursor += 8;
          }
          break;
        }
        exPos = fieldDataStart + fieldSize;
      }
    }

    const rawName = buf.toString('utf8', nameStart, nameStart + fileNameLen);
    pos = nextPos;

    // Directory entries end with '/' and contain no file data
    if (rawName.endsWith('/') || rawName.endsWith('\\')) {
      continue;
    }

    const normalizedName = normalizeZipPath(rawName);
    const lowerKey = normalizedName.toLowerCase();
    if (lowerNames.has(lowerKey)) {
      throw new ZipFormatError(`Duplicate ZIP entry detected: ${normalizedName}`);
    }
    lowerNames.add(lowerKey);

    if (uncompressedSize > MAX_SINGLE_ENTRY_UNCOMPRESSED_BYTES) {
      throw new ZipFormatError(
        `ZIP entry "${normalizedName}" exceeds maximum uncompressed size (${uncompressedSize})`,
      );
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new ZipFormatError('ZIP archive exceeds total uncompressed safety limit');
    }

    // Validate Local File Header and locate compressed payload.
    // Note: when bit 3 (Data Descriptor) is set (macOS Numbers / Excel / LibreOffice / openpyxl),
    // LFH crc32/compressedSize/uncompressedSize are 0 and authoritative values come from Central Directory.
    // LFH extraLen can differ from Central Directory extraLen, so always compute dataStart from LFH!
    if (localHeaderOffset + 30 > cdOffset) {
      throw new ZipFormatError(`Local File Header out of bounds for "${normalizedName}"`);
    }
    if (buf.readUInt32LE(localHeaderOffset) !== ZIP_SIG_LOCAL_FILE_HEADER) {
      throw new ZipFormatError(`Invalid Local File Header signature for "${normalizedName}"`);
    }

    const lfhFlags = buf.readUInt16LE(localHeaderOffset + 6);
    const lfhMethod = buf.readUInt16LE(localHeaderOffset + 8);
    const lfhCrc = buf.readUInt32LE(localHeaderOffset + 14);
    const lfhCompressedSize = buf.readUInt32LE(localHeaderOffset + 18);
    const lfhUncompressedSize = buf.readUInt32LE(localHeaderOffset + 22);
    const lfhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);

    if (lfhMethod !== method) {
      throw new ZipFormatError(`Compression method mismatch for "${normalizedName}"`);
    }
    if ((lfhFlags & ZIP_FLAG_DATA_DESCRIPTOR) === 0) {
      if (lfhCompressedSize !== 0xffffffff && lfhCompressedSize !== compressedSize) {
        throw new ZipFormatError(`Compressed size mismatch for "${normalizedName}"`);
      }
      if (lfhUncompressedSize !== 0xffffffff && lfhUncompressedSize !== uncompressedSize) {
        throw new ZipFormatError(`Uncompressed size mismatch for "${normalizedName}"`);
      }
      if (lfhCrc !== expectedCrc) {
        throw new ZipFormatError(`LFH CRC mismatch for "${normalizedName}"`);
      }
    }

    const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > cdOffset) {
      throw new ZipFormatError(`Compressed data out of bounds for "${normalizedName}"`);
    }

    const compressedSlice = buf.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (method === ZIP_METHOD_STORE) {
      if (compressedSlice.length !== uncompressedSize) {
        throw new ZipFormatError(`STORE size mismatch for "${normalizedName}"`);
      }
      data = Buffer.from(compressedSlice);
    } else if (method === ZIP_METHOD_DEFLATE) {
      try {
        data = zlib.inflateRawSync(compressedSlice, {
          maxOutputLength: Math.max(uncompressedSize + 1, 1024),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new ZipFormatError(`DEFLATE decompression failed for "${normalizedName}": ${msg}`);
      }
      if (data.length !== uncompressedSize) {
        throw new ZipFormatError(
          `DEFLATE size mismatch for "${normalizedName}" (expected ${uncompressedSize}, got ${data.length})`,
        );
      }
    } else {
      throw new ZipFormatError(
        `Unsupported ZIP compression method ${method} for "${normalizedName}"`,
      );
    }

    const actualCrc = computeCrc32(data);
    if (actualCrc !== expectedCrc) {
      throw new ZipFormatError(
        `CRC-32 mismatch for "${normalizedName}" (expected 0x${expectedCrc.toString(16)}, got 0x${actualCrc.toString(16)})`,
      );
    }

    entries.set(normalizedName, data);
  }

  return entries;
}

export function buildZipBuffer(entries: ZipWriteEntry[]): Buffer {
  const localChunks: Buffer[] = [];
  const cdChunks: Buffer[] = [];
  let currentOffset = 0;

  for (const entry of entries) {
    const normalizedName = normalizeZipPath(entry.name);
    const nameBuf = Buffer.from(normalizedName, 'utf8');
    const crc = computeCrc32(entry.data);
    const uncompressedSize = entry.data.length;

    let method: number;
    let payload: Buffer;
    const mode = entry.compression ?? 'auto';
    if (mode === 'store') {
      method = ZIP_METHOD_STORE;
      payload = entry.data;
    } else if (mode === 'deflate') {
      method = ZIP_METHOD_DEFLATE;
      payload = zlib.deflateRawSync(entry.data, { level: 6 });
    } else {
      const deflated = zlib.deflateRawSync(entry.data, { level: 6 });
      if (deflated.length < entry.data.length) {
        method = ZIP_METHOD_DEFLATE;
        payload = deflated;
      } else {
        method = ZIP_METHOD_STORE;
        payload = entry.data;
      }
    }

    const compressedSize = payload.length;
    const flags = ZIP_FLAG_UTF8;

    // Local File Header (30 bytes + filename)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(ZIP_SIG_LOCAL_FILE_HEADER, 0);
    lfh.writeUInt16LE(20, 4); // version needed to extract (2.0)
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(DETERMINISTIC_DOS_TIME, 10);
    lfh.writeUInt16LE(DETERMINISTIC_DOS_DATE, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressedSize, 18);
    lfh.writeUInt32LE(uncompressedSize, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28); // extra length

    const localHeaderOffset = currentOffset;
    localChunks.push(lfh, nameBuf, payload);
    currentOffset += 30 + nameBuf.length + compressedSize;

    // Central Directory Header (46 bytes + filename)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(ZIP_SIG_CENTRAL_DIRECTORY, 0);
    cdh.writeUInt16LE(20, 4); // version made by
    cdh.writeUInt16LE(20, 6); // version needed
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(DETERMINISTIC_DOS_TIME, 12);
    cdh.writeUInt16LE(DETERMINISTIC_DOS_DATE, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compressedSize, 20);
    cdh.writeUInt32LE(uncompressedSize, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30); // extra length
    cdh.writeUInt16LE(0, 32); // comment length
    cdh.writeUInt16LE(0, 34); // disk number start
    cdh.writeUInt16LE(0, 36); // internal file attributes
    cdh.writeUInt32LE(0, 38); // external file attributes
    cdh.writeUInt32LE(localHeaderOffset, 42);

    cdChunks.push(cdh, nameBuf);
  }

  const cdBuf = Buffer.concat(cdChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(ZIP_SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // cd start disk
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(currentOffset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localChunks, cdBuf, eocd]);
}

// ---------------------------------------------------------------------------
// Strict Lightweight XML Parser & Escaper (Zero Dependencies, XXE-Safe)
// ---------------------------------------------------------------------------

interface XmlNode {
  tag: string;
  localName: string;
  attrs: Record<string, string>;
  children: Array<XmlNode | string>;
}

class XmlParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'XmlParseError';
  }
}

function getLocalName(rawName: string): string {
  const colonIdx = rawName.indexOf(':');
  return colonIdx >= 0 ? rawName.slice(colonIdx + 1) : rawName;
}

function decodeXmlEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (match, entity: string) => {
    switch (entity) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default: {
        let codePoint: number;
        if (entity.startsWith('#x') || entity.startsWith('#X')) {
          codePoint = Number.parseInt(entity.slice(2), 16);
        } else if (entity.startsWith('#')) {
          codePoint = Number.parseInt(entity.slice(1), 10);
        } else {
          return match;
        }
        if (!Number.isFinite(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
          throw new XmlParseError(`Invalid XML character reference: ${match}`);
        }
        return String.fromCodePoint(codePoint);
      }
    }
  });
}

function escapeXmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r/g, '&#13;');
}

function escapeXmlAttr(text: string): string {
  return escapeXmlText(text)
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/\n/g, '&#10;')
    .replace(/\t/g, '&#9;');
}

function parseXml(input: string): XmlNode {
  const xml = input.startsWith('\uFEFF') ? input.slice(1) : input;
  const len = xml.length;
  let pos = 0;
  const stack: XmlNode[] = [];
  let root: XmlNode | null = null;

  const isWs = (ch: string): boolean => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';

  while (pos < len) {
    const lt = xml.indexOf('<', pos);
    if (lt < 0) {
      const trailing = xml.slice(pos);
      if (stack.length > 0) {
        const parent = stack[stack.length - 1];
        if (parent) parent.children.push(decodeXmlEntities(trailing));
      } else if (trailing.trim().length > 0) {
        throw new XmlParseError('Unexpected non-whitespace text outside XML root');
      }
      break;
    }

    if (lt > pos) {
      const textSegment = xml.slice(pos, lt);
      if (stack.length > 0) {
        const parent = stack[stack.length - 1];
        if (parent) parent.children.push(decodeXmlEntities(textSegment));
      } else if (textSegment.trim().length > 0) {
        throw new XmlParseError('Unexpected non-whitespace text before XML root');
      }
    }

    pos = lt + 1;
    if (pos >= len) {
      throw new XmlParseError('Truncated XML tag');
    }

    // XML Comment: <!-- ... -->
    if (xml.startsWith('!--', pos)) {
      const end = xml.indexOf('-->', pos + 3);
      if (end < 0) throw new XmlParseError('Unterminated XML comment');
      pos = end + 3;
      continue;
    }

    // CDATA: <![CDATA[ ... ]]>
    if (xml.startsWith('![CDATA[', pos)) {
      const end = xml.indexOf(']]>', pos + 8);
      if (end < 0) throw new XmlParseError('Unterminated CDATA section');
      const cdata = xml.slice(pos + 8, end);
      const parent = stack[stack.length - 1];
      if (!parent) throw new XmlParseError('CDATA outside XML element');
      parent.children.push(cdata);
      pos = end + 3;
      continue;
    }

    // Processing instruction: <? ... ?>
    if (xml[pos] === '?') {
      const end = xml.indexOf('?>', pos + 1);
      if (end < 0) throw new XmlParseError('Unterminated XML processing instruction');
      pos = end + 2;
      continue;
    }

    // Reject DOCTYPE / ENTITY declarations (XXE defense-in-depth)
    if (xml[pos] === '!') {
      throw new XmlParseError('XML DOCTYPE/ENTITY declarations are not permitted');
    }

    // Closing tag: </name>
    if (xml[pos] === '/') {
      pos += 1;
      const startName = pos;
      while (pos < len && xml[pos] !== '>' && !isWs(xml[pos] ?? '')) {
        pos += 1;
      }
      const closeName = xml.slice(startName, pos);
      while (pos < len && isWs(xml[pos] ?? '')) pos += 1;
      if (pos >= len || xml[pos] !== '>') {
        throw new XmlParseError(`Malformed closing tag </${closeName}>`);
      }
      pos += 1;
      const popped = stack.pop();
      if (!popped || popped.tag !== closeName) {
        throw new XmlParseError(
          `Mismatched closing tag </${closeName}> (expected </${popped?.tag ?? 'EOF'}>)`,
        );
      }
      continue;
    }

    // Opening tag: <name attr="val" ... [/]>
    const startName = pos;
    while (
      pos < len &&
      xml[pos] !== '>' &&
      xml[pos] !== '/' &&
      !isWs(xml[pos] ?? '')
    ) {
      pos += 1;
    }
    const tagName = xml.slice(startName, pos);
    if (!tagName) {
      throw new XmlParseError('Empty XML tag name');
    }

    const attrs: Record<string, string> = {};
    let selfClosing = false;

    while (pos < len) {
      while (pos < len && isWs(xml[pos] ?? '')) pos += 1;
      if (pos >= len) throw new XmlParseError(`Unterminated tag <${tagName}>`);
      if (xml[pos] === '>') {
        pos += 1;
        break;
      }
      if (xml[pos] === '/') {
        if (xml[pos + 1] !== '>') {
          throw new XmlParseError(`Malformed self-closing tag <${tagName}/>`);
        }
        selfClosing = true;
        pos += 2;
        break;
      }

      // Attribute name
      const attrStart = pos;
      while (
        pos < len &&
        xml[pos] !== '=' &&
        xml[pos] !== '>' &&
        xml[pos] !== '/' &&
        !isWs(xml[pos] ?? '')
      ) {
        pos += 1;
      }
      const attrName = xml.slice(attrStart, pos);
      if (!attrName) {
        throw new XmlParseError(`Malformed attribute in <${tagName}>`);
      }
      while (pos < len && isWs(xml[pos] ?? '')) pos += 1;
      if (xml[pos] !== '=') {
        throw new XmlParseError(`Expected '=' after attribute "${attrName}" in <${tagName}>`);
      }
      pos += 1;
      while (pos < len && isWs(xml[pos] ?? '')) pos += 1;

      const quote = xml[pos];
      if (quote !== '"' && quote !== "'") {
        throw new XmlParseError(`Expected quoted value for attribute "${attrName}" in <${tagName}>`);
      }
      pos += 1;
      const valStart = pos;
      const valEnd = xml.indexOf(quote, pos);
      if (valEnd < 0) {
        throw new XmlParseError(`Unterminated attribute "${attrName}" in <${tagName}>`);
      }
      const rawVal = xml.slice(valStart, valEnd);
      attrs[attrName] = decodeXmlEntities(rawVal);
      pos = valEnd + 1;
    }

    const node: XmlNode = {
      tag: tagName,
      localName: getLocalName(tagName),
      attrs,
      children: [],
    };

    if (stack.length > 0) {
      const parent = stack[stack.length - 1];
      if (parent) parent.children.push(node);
    } else {
      if (root !== null) {
        throw new XmlParseError('Multiple root elements in XML document');
      }
      root = node;
    }

    if (!selfClosing) {
      stack.push(node);
    }
  }

  if (stack.length > 0) {
    throw new XmlParseError(`Unclosed XML element <${stack[stack.length - 1]?.tag ?? ''}>`);
  }
  if (!root) {
    throw new XmlParseError('Empty XML document');
  }
  return root;
}

function getChildElements(node: XmlNode, localName?: string): XmlNode[] {
  const result: XmlNode[] = [];
  for (const child of node.children) {
    if (typeof child !== 'string' && (!localName || child.localName === localName)) {
      result.push(child);
    }
  }
  return result;
}

function getFirstChildElement(node: XmlNode, localName: string): XmlNode | undefined {
  for (const child of node.children) {
    if (typeof child !== 'string' && child.localName === localName) {
      return child;
    }
  }
  return undefined;
}

function getDirectText(node: XmlNode): string {
  let out = '';
  for (const child of node.children) {
    if (typeof child === 'string') {
      out += child;
    }
  }
  return out;
}

function getAttrByLocalName(node: XmlNode, localName: string): string | undefined {
  if (Object.prototype.hasOwnProperty.call(node.attrs, localName)) {
    return node.attrs[localName];
  }
  for (const [key, value] of Object.entries(node.attrs)) {
    if (getLocalName(key) === localName) {
      return value;
    }
  }
  return undefined;
}

/**
 * Extracts text from an OOXML `<si>` (shared string item) or `<is>` (inline string).
 * Supports both plain `<t>` and rich-text `<r><t>...</t></r>` runs while ignoring `<rPh>` phonetic runs.
 */
function extractRichStringText(container: XmlNode): string {
  let text = '';
  for (const child of container.children) {
    if (typeof child === 'string') continue;
    if (child.localName === 't') {
      text += getDirectText(child);
    } else if (child.localName === 'r') {
      for (const rChild of child.children) {
        if (typeof rChild !== 'string' && rChild.localName === 't') {
          text += getDirectText(rChild);
        }
      }
    }
    // Intentionally ignore <rPh> (phonetic ruby runs) and <phoneticPr>.
  }
  return text;
}

// ---------------------------------------------------------------------------
// Excel Column / Cell Reference Helpers
// ---------------------------------------------------------------------------

export function columnIndexToLetters(colIndex: number): string {
  if (!Number.isInteger(colIndex) || colIndex < 0 || colIndex >= MAX_EXCEL_COLUMNS) {
    throw new Error(`Invalid Excel column index: ${colIndex}`);
  }
  let n = colIndex + 1;
  let letters = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

export function columnLettersToIndex(letters: string): number {
  const upper = letters.toUpperCase();
  if (!/^[A-Z]+$/.test(upper)) {
    throw new Error(`Invalid Excel column letters: ${letters}`);
  }
  let idx = 0;
  for (let i = 0; i < upper.length; i++) {
    idx = idx * 26 + (upper.charCodeAt(i) - 64);
  }
  const zeroBased = idx - 1;
  if (zeroBased < 0 || zeroBased >= MAX_EXCEL_COLUMNS) {
    throw new Error(`Excel column out of range: ${letters}`);
  }
  return zeroBased;
}

function parseCellReference(ref: string): { colIndex: number; rowNumber: number } | null {
  const match = /^([A-Za-z]+)([1-9][0-9]*)$/.exec(ref.trim());
  if (!match) return null;
  const letters = match[1];
  const rowStr = match[2];
  if (!letters || !rowStr) return null;
  try {
    const colIndex = columnLettersToIndex(letters);
    const rowNumber = Number.parseInt(rowStr, 10);
    if (!Number.isInteger(rowNumber) || rowNumber < 1 || rowNumber > MAX_EXCEL_ROWS) {
      return null;
    }
    return { colIndex, rowNumber };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// OOXML Relationship & Part Resolution Helpers
// ---------------------------------------------------------------------------

interface OoxmlRelationship {
  id: string;
  type: string;
  target: string;
  targetMode?: string;
}

function getZipEntryCaseInsensitive(
  entries: Map<string, Buffer>,
  targetPath: string,
): Buffer | undefined {
  const direct = entries.get(targetPath);
  if (direct) return direct;
  const lower = targetPath.toLowerCase();
  for (const [name, data] of entries.entries()) {
    if (name.toLowerCase() === lower) {
      return data;
    }
  }
  return undefined;
}

function resolveOoxmlTarget(sourcePartPath: string, target: string): string {
  const cleaned = target.replace(/\\/g, '/');
  if (cleaned.startsWith('/')) {
    return cleaned.replace(/^\/+/, '');
  }
  const baseDir = path.posix.dirname(sourcePartPath);
  const joined = baseDir === '.' ? cleaned : path.posix.join(baseDir, cleaned);
  return path.posix.normalize(joined).replace(/^\/+/, '');
}

function getRelsPathForPart(partPath: string): string {
  const dir = path.posix.dirname(partPath);
  const base = path.posix.basename(partPath);
  return dir === '.' ? `_rels/${base}.rels` : `${dir}/_rels/${base}.rels`;
}

function parseRelationships(xmlBuf: Buffer | undefined): OoxmlRelationship[] {
  if (!xmlBuf) return [];
  const root = parseXml(xmlBuf.toString('utf8'));
  const rels: OoxmlRelationship[] = [];
  for (const child of getChildElements(root, 'Relationship')) {
    const id = child.attrs.Id ?? '';
    const type = child.attrs.Type ?? '';
    const target = child.attrs.Target ?? '';
    const targetMode = child.attrs.TargetMode;
    if (id && target) {
      rels.push({ id, type, target, targetMode });
    }
  }
  return rels;
}

// ---------------------------------------------------------------------------
// Internal Workbook Inspection Engine
// ---------------------------------------------------------------------------

interface HazardCollector {
  reasons: SpreadsheetHazardCode[];
  details: string[];
  add: (code: SpreadsheetHazardCode, detail: string) => void;
}

function createHazardCollector(): HazardCollector {
  const seen = new Set<SpreadsheetHazardCode>();
  const reasons: SpreadsheetHazardCode[] = [];
  const details: string[] = [];
  return {
    reasons,
    details,
    add(code: SpreadsheetHazardCode, detail: string) {
      if (!seen.has(code)) {
        seen.add(code);
        reasons.push(code);
      }
      details.push(detail);
    },
  };
}

interface InspectedWorkbook {
  fileSha256: string;
  hazards: HazardCollector;
  sheetName: string;
  headers: string[];
  canonicalHeaders: string[];
  templateId?: string;
  rows: SpreadsheetRow[];
}

function inspectWorkbookBuffer(
  buf: Buffer,
  opts?: ParseTemplateWorkbookOptions,
): InspectedWorkbook {
  const fileSha256 = sha256Hex(buf);
  const hazards = createHazardCollector();
  const emptyResult: InspectedWorkbook = {
    fileSha256,
    hazards,
    sheetName: '',
    headers: [],
    canonicalHeaders: [],
    rows: [],
  };

  let entries: Map<string, Buffer>;
  try {
    entries = readZipBuffer(buf);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    hazards.add('invalid_xlsx', `Invalid ZIP container: ${msg}`);
    return emptyResult;
  }

  // Verify [Content_Types].xml exists and is valid XML; also inspect overrides for comments / externalLinks
  const contentTypesBuf = getZipEntryCaseInsensitive(entries, '[Content_Types].xml');
  if (!contentTypesBuf) {
    hazards.add('invalid_xlsx', 'Missing required [Content_Types].xml part');
    return emptyResult;
  }
  try {
    const ctRoot = parseXml(contentTypesBuf.toString('utf8'));
    for (const override of getChildElements(ctRoot, 'Override')) {
      const contentType = (override.attrs.ContentType ?? '').toLowerCase();
      const partName = override.attrs.PartName ?? '';
      if (contentType.includes('comments') || contentType.includes('threadedcomments')) {
        hazards.add('comments_detected', `Comments content type declared for part ${partName}`);
      }
      if (
        contentType.includes('externallink') ||
        contentType.includes('connections') ||
        contentType.includes('querytable')
      ) {
        hazards.add(
          'external_links_detected',
          `External link/connection content type declared for part ${partName}`,
        );
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    hazards.add('invalid_xlsx', `Malformed [Content_Types].xml: ${msg}`);
    return emptyResult;
  }

  // Scan ZIP part paths for comments, external links, and extra worksheet XML files
  const zipWorksheetPaths: string[] = [];
  for (const partName of entries.keys()) {
    const lower = partName.toLowerCase();
    if (
      /^xl\/comments[^/]*\.xml$/.test(lower) ||
      /^xl\/threadedcomments\/.+\.xml$/.test(lower)
    ) {
      hazards.add('comments_detected', `Workbook contains comments part: ${partName}`);
    }
    if (
      lower.startsWith('xl/externallinks/') ||
      lower === 'xl/connections.xml' ||
      lower.startsWith('xl/querytables/')
    ) {
      hazards.add('external_links_detected', `Workbook contains external link/connection part: ${partName}`);
    }
    if (/^xl\/worksheets\/[^/]+\.xml$/.test(lower)) {
      zipWorksheetPaths.push(partName);
    }
  }

  // Resolve workbook path from _rels/.rels (fallback to xl/workbook.xml)
  let workbookPath = 'xl/workbook.xml';
  try {
    const rootRels = parseRelationships(getZipEntryCaseInsensitive(entries, '_rels/.rels'));
    const officeDocRel = rootRels.find((r) => r.type.toLowerCase().endsWith('/officedocument'));
    if (officeDocRel) {
      workbookPath = resolveOoxmlTarget('', officeDocRel.target);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    hazards.add('invalid_xlsx', `Malformed _rels/.rels: ${msg}`);
    return emptyResult;
  }

  const workbookBuf = getZipEntryCaseInsensitive(entries, workbookPath);
  if (!workbookBuf) {
    hazards.add('invalid_xlsx', `Missing workbook part: ${workbookPath}`);
    return emptyResult;
  }

  let workbookRoot: XmlNode;
  try {
    workbookRoot = parseXml(workbookBuf.toString('utf8'));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    hazards.add('invalid_xlsx', `Malformed ${workbookPath}: ${msg}`);
    return emptyResult;
  }

  // Check <externalReferences> in workbook.xml
  const externalRefsNode = getFirstChildElement(workbookRoot, 'externalReferences');
  if (externalRefsNode && getChildElements(externalRefsNode).length > 0) {
    hazards.add('external_links_detected', 'workbook.xml declares <externalReferences>');
  }

  // Parse workbook relationships
  let workbookRels: OoxmlRelationship[] = [];
  try {
    workbookRels = parseRelationships(
      getZipEntryCaseInsensitive(entries, getRelsPathForPart(workbookPath)),
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    hazards.add('invalid_xlsx', `Malformed workbook relationships: ${msg}`);
    return emptyResult;
  }

  const relById = new Map<string, OoxmlRelationship>();
  for (const rel of workbookRels) {
    relById.set(rel.id, rel);
    const typeLower = rel.type.toLowerCase();
    if (
      rel.targetMode?.toLowerCase() === 'external' ||
      typeLower.includes('externallink') ||
      typeLower.includes('connections') ||
      typeLower.includes('querytable')
    ) {
      hazards.add(
        'external_links_detected',
        `Workbook relationship ${rel.id} references external resource (${rel.target})`,
      );
    }
  }

  // Inspect <sheets>
  const sheetsContainer = getFirstChildElement(workbookRoot, 'sheets');
  if (!sheetsContainer) {
    hazards.add('invalid_xlsx', 'workbook.xml is missing <sheets>');
    return emptyResult;
  }
  const sheetNodes = getChildElements(sheetsContainer, 'sheet');
  if (sheetNodes.length === 0) {
    hazards.add('empty_sheet', 'workbook.xml contains zero worksheets');
    return emptyResult;
  }

  interface SheetMeta {
    name: string;
    state: string;
    relId: string;
    partPath: string;
  }
  const sheets: SheetMeta[] = [];
  for (const sNode of sheetNodes) {
    const name = sNode.attrs.name ?? '';
    const state = (sNode.attrs.state ?? 'visible').trim();
    const relId = getAttrByLocalName(sNode, 'id') ?? '';
    const rel = relId ? relById.get(relId) : undefined;
    const partPath = rel ? resolveOoxmlTarget(workbookPath, rel.target) : '';
    sheets.push({ name, state, relId, partPath });

    if (state.toLowerCase() !== 'visible') {
      hazards.add(
        'hidden_worksheet',
        `Worksheet "${name || relId}" has non-visible state="${state}"`,
      );
    }
  }

  if (sheets.length > 1) {
    hazards.add(
      'multiple_worksheets',
      `Workbook has ${sheets.length} worksheets (${sheets.map((s) => s.name).join(', ')}); only 1 worksheet is supported`,
    );
  }
  if (zipWorksheetPaths.length > 1) {
    hazards.add(
      'multiple_worksheets',
      `ZIP archive contains ${zipWorksheetPaths.length} worksheet XML parts (${zipWorksheetPaths.join(', ')})`,
    );
  }

  // Parse sharedStrings.xml if present
  const sharedStrings: string[] = [];
  const ssRel = workbookRels.find((r) => r.type.toLowerCase().endsWith('/sharedstrings'));
  const ssPath = ssRel ? resolveOoxmlTarget(workbookPath, ssRel.target) : 'xl/sharedStrings.xml';
  const ssBuf = getZipEntryCaseInsensitive(entries, ssPath);
  if (ssBuf) {
    try {
      const ssRoot = parseXml(ssBuf.toString('utf8'));
      for (const siNode of getChildElements(ssRoot, 'si')) {
        sharedStrings.push(extractRichStringText(siNode));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      hazards.add('invalid_xlsx', `Malformed ${ssPath}: ${msg}`);
      return emptyResult;
    }
  }

  // Check relationships of EVERY worksheet (comments, external hyperlinks, etc.)
  for (const sheet of sheets) {
    if (!sheet.partPath) continue;
    const sheetRelsPath = getRelsPathForPart(sheet.partPath);
    const sheetRelsBuf = getZipEntryCaseInsensitive(entries, sheetRelsPath);
    if (sheetRelsBuf) {
      try {
        const sheetRels = parseRelationships(sheetRelsBuf);
        for (const rel of sheetRels) {
          const typeLower = rel.type.toLowerCase();
          if (typeLower.includes('comments') || typeLower.includes('threadedcomment')) {
            hazards.add(
              'comments_detected',
              `Worksheet "${sheet.name}" references comments (${rel.target})`,
            );
          }
          if (
            rel.targetMode?.toLowerCase() === 'external' ||
            typeLower.includes('externallink') ||
            typeLower.includes('querytable')
          ) {
            hazards.add(
              'external_links_detected',
              `Worksheet "${sheet.name}" has external relationship (${rel.target})`,
            );
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        hazards.add('invalid_xlsx', `Malformed ${sheetRelsPath}: ${msg}`);
      }
    }
  }

  // Parse primary worksheet (and scan secondary worksheets for formulas as well)
  const primarySheet = sheets[0];
  if (!primarySheet || !primarySheet.partPath) {
    hazards.add('invalid_xlsx', 'Unable to resolve primary worksheet relationship');
    return emptyResult;
  }

  const primarySheetBuf = getZipEntryCaseInsensitive(entries, primarySheet.partPath);
  if (!primarySheetBuf) {
    hazards.add('invalid_xlsx', `Missing primary worksheet XML part: ${primarySheet.partPath}`);
    return emptyResult;
  }

  // Helper to parse one worksheet XML into sparse row->col->string map + formula checks
  const parseWorksheetGrid = (
    sheetLabel: string,
    xmlBuf: Buffer,
  ): Map<number, Map<number, string>> | null => {
    let wsRoot: XmlNode;
    try {
      wsRoot = parseXml(xmlBuf.toString('utf8'));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      hazards.add('invalid_xlsx', `Malformed worksheet "${sheetLabel}": ${msg}`);
      return null;
    }

    const sheetData = getFirstChildElement(wsRoot, 'sheetData');
    if (!sheetData) {
      hazards.add('invalid_xlsx', `Worksheet "${sheetLabel}" is missing <sheetData>`);
      return null;
    }

    const grid = new Map<number, Map<number, string>>();
    let lastRowNumber = 0;

    for (const rowNode of getChildElements(sheetData, 'row')) {
      const rAttr = rowNode.attrs.r;
      let rowNumber: number;
      if (rAttr !== undefined && rAttr.trim() !== '') {
        const trimmedRow = rAttr.trim();
        rowNumber = /^[1-9]\d*$/.test(trimmedRow) ? Number.parseInt(trimmedRow, 10) : Number.NaN;
        if (!Number.isInteger(rowNumber) || rowNumber < 1 || rowNumber > MAX_EXCEL_ROWS) {
          hazards.add('invalid_xlsx', `Invalid row number "${rAttr}" in "${sheetLabel}"`);
          continue;
        }
      } else {
        rowNumber = lastRowNumber + 1;
      }
      lastRowNumber = rowNumber;

      let rowMap = grid.get(rowNumber);
      if (!rowMap) {
        rowMap = new Map<number, string>();
        grid.set(rowNumber, rowMap);
      }

      let lastColIndex = -1;
      for (const cellNode of getChildElements(rowNode, 'c')) {
        const refAttr = cellNode.attrs.r;
        let colIndex: number;
        let cellRowNumber = rowNumber;
        let displayRef: string;

        if (refAttr !== undefined && refAttr.trim() !== '') {
          const parsedRef = parseCellReference(refAttr);
          if (!parsedRef) {
            hazards.add('invalid_xlsx', `Invalid cell reference "${refAttr}" in "${sheetLabel}"`);
            continue;
          }
          colIndex = parsedRef.colIndex;
          cellRowNumber = parsedRef.rowNumber;
          displayRef = refAttr.toUpperCase();
        } else {
          colIndex = lastColIndex + 1;
          displayRef = `${columnIndexToLetters(colIndex)}${rowNumber}`;
        }
        lastColIndex = colIndex;

        // Formula check (<f> child element, including shared/array formulas)
        const formulaNode = getFirstChildElement(cellNode, 'f');
        if (formulaNode) {
          const expr = getDirectText(formulaNode).trim();
          hazards.add(
            'formula_detected',
            `Formula detected in "${sheetLabel}" cell ${displayRef}${expr ? ` (=${expr})` : ''}`,
          );
        }

        const cellType = cellNode.attrs.t;
        const vNode = getFirstChildElement(cellNode, 'v');
        const vText = vNode ? getDirectText(vNode) : '';

        let cellValue = '';
        if (cellType === 's') {
          const trimmed = vText.trim();
          if (trimmed !== '') {
            const ssIdx = /^\d+$/.test(trimmed) ? Number.parseInt(trimmed, 10) : Number.NaN;
            if (
              !Number.isInteger(ssIdx) ||
              ssIdx < 0 ||
              ssIdx >= sharedStrings.length
            ) {
              hazards.add(
                'invalid_xlsx',
                `Shared string index ${trimmed} out of bounds at ${displayRef}`,
              );
              continue;
            }
            cellValue = sharedStrings[ssIdx] ?? '';
          }
        } else if (cellType === 'inlineStr') {
          const isNode = getFirstChildElement(cellNode, 'is');
          cellValue = isNode ? extractRichStringText(isNode) : '';
        } else if (cellType === 'str') {
          cellValue = vText;
        } else if (cellType === 'b') {
          const normalized = vText.trim().toLowerCase();
          cellValue = normalized === '1' || normalized === 'true' ? 'TRUE' : 'FALSE';
        } else if (cellType === 'e') {
          hazards.add(
            'formula_detected',
            `Formula error cell (${vText || 'error'}) detected in "${sheetLabel}" cell ${displayRef}`,
          );
          cellValue = vText;
        } else {
          // Numeric ('n'), ISO date ('d'), or omitted type
          cellValue = vText;
        }

        let targetRowMap = grid.get(cellRowNumber);
        if (!targetRowMap) {
          targetRowMap = new Map<number, string>();
          grid.set(cellRowNumber, targetRowMap);
        }
        targetRowMap.set(colIndex, cellValue);
      }
    }

    return grid;
  };

  const primaryGrid = parseWorksheetGrid(primarySheet.name || 'Sheet1', primarySheetBuf);

  // Also scan any extra worksheets for formulas so all hazards are reported together
  for (let i = 1; i < sheets.length; i++) {
    const extraSheet = sheets[i];
    if (!extraSheet?.partPath) continue;
    const extraBuf = getZipEntryCaseInsensitive(entries, extraSheet.partPath);
    if (extraBuf) {
      parseWorksheetGrid(extraSheet.name || `Sheet${i + 1}`, extraBuf);
    }
  }

  if (!primaryGrid) {
    return {
      ...emptyResult,
      sheetName: primarySheet.name,
    };
  }

  // Determine all non-empty rows
  const sortedRowNumbers = Array.from(primaryGrid.keys()).sort((a, b) => a - b);
  const nonEmptyRowNumbers = sortedRowNumbers.filter((rn) => {
    const rowMap = primaryGrid.get(rn);
    if (!rowMap) return false;
    for (const val of rowMap.values()) {
      if (val.trim() !== '') return true;
    }
    return false;
  });

  if (nonEmptyRowNumbers.length === 0) {
    hazards.add('empty_sheet', `Worksheet "${primarySheet.name}" contains no non-empty rows`);
    return {
      ...emptyResult,
      sheetName: primarySheet.name,
    };
  }

  // Row 1 MUST be the header row
  const headerRowMap = primaryGrid.get(1);
  if (!headerRowMap) {
    hazards.add('missing_identity_columns', 'Row 1 header row is empty or missing');
    return {
      ...emptyResult,
      sheetName: primarySheet.name,
    };
  }

  // Collect header columns in ascending column index order
  const headerEntries: Array<{ colIndex: number; rawHeader: string }> = [];
  const headerColSet = new Set<number>();
  const sortedHeaderCols = Array.from(headerRowMap.keys()).sort((a, b) => a - b);
  for (const colIndex of sortedHeaderCols) {
    const raw = (headerRowMap.get(colIndex) ?? '').trim();
    if (raw !== '') {
      headerEntries.push({ colIndex, rawHeader: raw });
      headerColSet.add(colIndex);
    }
  }

  if (headerEntries.length === 0) {
    hazards.add('missing_identity_columns', 'Row 1 contains no column headers');
    return {
      ...emptyResult,
      sheetName: primarySheet.name,
    };
  }

  // Resolve effective mapping & strictness
  // - If `opts.mapping` is provided: strictMapping defaults to `true` (reject unknown columns).
  // - If `opts.mapping` is omitted and `opts.strictMapping === true`: validate against DEFAULT_VISIT_TEMPLATE_V1.
  const effectiveMapping: TemplateColumnMapping | undefined =
    opts?.mapping ?? (opts?.strictMapping === true ? DEFAULT_VISIT_TEMPLATE_V1 : undefined);
  const strictMapping =
    opts?.strictMapping !== undefined ? opts.strictMapping : Boolean(effectiveMapping);

  const rawHeaders: string[] = [];
  const canonicalHeaders: string[] = [];
  const colIndexToCanonical = new Map<number, string>();
  const seenCanonicalHeaders = new Set<string>();

  for (const { colIndex, rawHeader } of headerEntries) {
    rawHeaders.push(rawHeader);
    let canonical: string;
    if (effectiveMapping) {
      const mapped = Object.prototype.hasOwnProperty.call(
        effectiveMapping.headerToCanonical,
        rawHeader,
      )
        ? effectiveMapping.headerToCanonical[rawHeader]
        : undefined;
      if (mapped !== undefined) {
        canonical = mapped;
      } else {
        if (strictMapping) {
          hazards.add(
            'unmapped_column_change',
            `Column "${rawHeader}" at ${columnIndexToLetters(colIndex)}1 is not declared in template "${effectiveMapping.templateId}"`,
          );
        }
        canonical = rawHeader;
      }
    } else {
      canonical = rawHeader;
    }

    if (seenCanonicalHeaders.has(canonical)) {
      hazards.add(
        'unmapped_column_change',
        `Duplicate column mapping for canonical field "${canonical}" (raw header "${rawHeader}")`,
      );
    } else {
      seenCanonicalHeaders.add(canonical);
    }

    canonicalHeaders.push(canonical);
    colIndexToCanonical.set(colIndex, canonical);
  }

  // Check mandatory identity columns (`visitId` and `companyId`)
  const hasVisitId = seenCanonicalHeaders.has('visitId');
  const hasCompanyId = seenCanonicalHeaders.has('companyId');
  if (!hasVisitId || !hasCompanyId) {
    const missing: string[] = [];
    if (!hasVisitId) missing.push('visitId');
    if (!hasCompanyId) missing.push('companyId');
    hazards.add(
      'missing_identity_columns',
      `Missing mandatory identity column(s): ${missing.join(', ')}`,
    );
  }

  // Check any additional requiredCanonicalColumns declared by mapping
  if (effectiveMapping && strictMapping) {
    for (const reqCol of effectiveMapping.requiredCanonicalColumns) {
      if (reqCol === 'visitId' || reqCol === 'companyId') continue;
      if (!seenCanonicalHeaders.has(reqCol)) {
        hazards.add(
          'unmapped_column_change',
          `Template "${effectiveMapping.templateId}" requires canonical column "${reqCol}" which is missing`,
        );
      }
    }
  }

  // Parse data rows (row >= 2)
  const dataRowNumbers = nonEmptyRowNumbers.filter((rn) => rn >= 2);
  if (dataRowNumbers.length === 0) {
    hazards.add(
      'empty_sheet',
      `Worksheet "${primarySheet.name}" contains headers but zero data rows`,
    );
    return {
      fileSha256,
      hazards,
      sheetName: primarySheet.name,
      headers: rawHeaders,
      canonicalHeaders,
      templateId: effectiveMapping?.templateId,
      rows: [],
    };
  }

  const rows: SpreadsheetRow[] = [];
  const seenIdentityKeys = new Map<string, number>();

  for (const rowNumber of dataRowNumbers) {
    const rowMap = primaryGrid.get(rowNumber);
    if (!rowMap) continue;

    // Detect non-empty data in columns with no Row-1 header
    for (const [colIndex, val] of rowMap.entries()) {
      if (!headerColSet.has(colIndex) && val.trim() !== '') {
        hazards.add(
          'unmapped_column_change',
          `Non-empty value at ${columnIndexToLetters(colIndex)}${rowNumber} has no column header in row 1`,
        );
      }
    }

    const fields: Record<string, string> = {};
    for (const { colIndex } of headerEntries) {
      const canonical = colIndexToCanonical.get(colIndex);
      if (!canonical) continue;
      fields[canonical] = rowMap.get(colIndex) ?? '';
    }

    const visitId = (fields.visitId ?? '').trim();
    const companyId = (fields.companyId ?? '').trim();
    if (hasVisitId) fields.visitId = visitId;
    if (hasCompanyId) fields.companyId = companyId;

    if (hasVisitId && hasCompanyId) {
      if (!visitId || !companyId) {
        hazards.add(
          'missing_identity_columns',
          `Row ${rowNumber} is missing non-empty visitId or companyId value`,
        );
      } else {
        const compositeKey = `${visitId}\u0000${companyId}`;
        const firstRow = seenIdentityKeys.get(compositeKey);
        if (firstRow !== undefined) {
          hazards.add(
            'duplicate_identity_key',
            `Duplicate identity key (visitId="${visitId}", companyId="${companyId}") at row ${rowNumber} (first seen at row ${firstRow})`,
          );
        } else {
          seenIdentityKeys.set(compositeKey, rowNumber);
        }
      }
    }

    rows.push({
      visitId,
      companyId,
      fields,
      originalRowNumber: rowNumber,
    });
  }

  return {
    fileSha256,
    hazards,
    sheetName: primarySheet.name,
    headers: rawHeaders,
    canonicalHeaders,
    templateId: effectiveMapping?.templateId,
    rows,
  };
}

// ---------------------------------------------------------------------------
// Public API: Parse Template Workbook
// ---------------------------------------------------------------------------

export function parseTemplateWorkbookBuffer(
  buf: Buffer,
  opts?: ParseTemplateWorkbookOptions,
): SpreadsheetParseResult {
  const inspected = inspectWorkbookBuffer(buf, opts);
  if (inspected.hazards.reasons.length > 0) {
    const result: SpreadsheetNeedsIdentification = {
      status: 'needs_identification',
      reasons: inspected.hazards.reasons,
      details: inspected.hazards.details,
      preserveBoth: true,
      fileSha256: inspected.fileSha256,
    };
    return result;
  }

  const ok: SpreadsheetParseOk = {
    status: 'ok',
    sheetName: inspected.sheetName,
    headers: inspected.headers,
    canonicalHeaders: inspected.canonicalHeaders,
    ...(inspected.templateId ? { templateId: inspected.templateId } : {}),
    rows: inspected.rows,
    fileSha256: inspected.fileSha256,
  };
  return ok;
}

export function parseTemplateWorkbook(
  filePath: string,
  opts?: ParseTemplateWorkbookOptions,
): SpreadsheetParseResult {
  let buf: Buffer;
  try {
    buf = fs.readFileSync(filePath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      status: 'needs_identification',
      reasons: ['invalid_xlsx'],
      details: [`Failed to read workbook file: ${msg}`],
      preserveBoth: true,
    };
  }
  return parseTemplateWorkbookBuffer(buf, opts);
}

// ---------------------------------------------------------------------------
// Public API: Build & Write Template Workbook (ECMA-376 OOXML)
// ---------------------------------------------------------------------------

function sanitizeSheetName(raw?: string): string {
  const cleaned = (raw ?? 'Sheet1')
    .replace(/[\\/?*[\]:]/g, '_')
    .trim()
    .slice(0, 31);
  return cleaned.length > 0 ? cleaned : 'Sheet1';
}

function formatSharedStringElement(text: string): string {
  const needsPreserve =
    text.length > 0 &&
    (/^\s|\s$/.test(text) || text.includes('\n') || text.includes('\r') || text.includes('\t'));
  const spaceAttr = needsPreserve ? ' xml:space="preserve"' : '';
  return `<si><t${spaceAttr}>${escapeXmlText(text)}</t></si>`;
}

export function buildTemplateWorkbookBuffer(input: BuildTemplateWorkbookInput): Buffer {
  const sheetName = sanitizeSheetName(input.sheetName);
  const mapping = input.mapping;

  // Resolve written raw headers and row lookup keys
  const resolvedColumns = input.headers.map((inputHeader) => {
    let rawHeader = inputHeader;
    let canonicalKey = inputHeader;

    if (mapping) {
      if (Object.prototype.hasOwnProperty.call(mapping.canonicalToHeader, inputHeader)) {
        canonicalKey = inputHeader;
        rawHeader = mapping.canonicalToHeader[inputHeader] ?? inputHeader;
      } else if (Object.prototype.hasOwnProperty.call(mapping.headerToCanonical, inputHeader)) {
        rawHeader = inputHeader;
        canonicalKey = mapping.headerToCanonical[inputHeader] ?? inputHeader;
      }
    }

    return { rawHeader, canonicalKey };
  });

  // Build deduplicated Shared Strings Table (values-only: every cell written as t="s")
  const sharedStrings: string[] = [];
  const sharedStringIndex = new Map<string, number>();
  let totalStringRefs = 0;

  const internString = (val: string): number => {
    totalStringRefs += 1;
    const existing = sharedStringIndex.get(val);
    if (existing !== undefined) return existing;
    const idx = sharedStrings.length;
    sharedStrings.push(val);
    sharedStringIndex.set(val, idx);
    return idx;
  };

  // Build <sheetData> XML
  const rowXmlParts: string[] = [];
  if (resolvedColumns.length > 0) {
    const headerCells: string[] = [];
    for (let c = 0; c < resolvedColumns.length; c++) {
      const colSpec = resolvedColumns[c];
      if (!colSpec) continue;
      const ref = `${columnIndexToLetters(c)}1`;
      const ssIdx = internString(colSpec.rawHeader);
      headerCells.push(`<c r="${ref}" s="1" t="s"><v>${ssIdx}</v></c>`);
    }
    rowXmlParts.push(`<row r="1">${headerCells.join('')}</row>`);

    for (let r = 0; r < input.rows.length; r++) {
      const rowData = input.rows[r];
      if (!rowData) continue;
      const excelRowNum = r + 2;
      const cells: string[] = [];
      for (let c = 0; c < resolvedColumns.length; c++) {
        const colSpec = resolvedColumns[c];
        if (!colSpec) continue;
        let value = '';
        if (Object.prototype.hasOwnProperty.call(rowData, colSpec.canonicalKey)) {
          value = rowData[colSpec.canonicalKey] ?? '';
        } else if (Object.prototype.hasOwnProperty.call(rowData, colSpec.rawHeader)) {
          value = rowData[colSpec.rawHeader] ?? '';
        }
        const ref = `${columnIndexToLetters(c)}${excelRowNum}`;
        const ssIdx = internString(value);
        cells.push(`<c r="${ref}" s="0" t="s"><v>${ssIdx}</v></c>`);
      }
      rowXmlParts.push(`<row r="${excelRowNum}">${cells.join('')}</row>`);
    }
  }

  const lastColLetters =
    resolvedColumns.length > 0 ? columnIndexToLetters(resolvedColumns.length - 1) : 'A';
  const lastRowNum = resolvedColumns.length > 0 ? input.rows.length + 1 : 1;
  const dimensionRef =
    resolvedColumns.length > 0 ? `A1:${lastColLetters}${lastRowNum}` : 'A1';

  const contentTypesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>' +
    '</Types>';

  const rootRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>';

  const workbookXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<bookViews><workbookView xWindow="0" yWindow="0" windowWidth="24000" windowHeight="14000"/></bookViews>' +
    `<sheets><sheet name="${escapeXmlAttr(sheetName)}" sheetId="1" r:id="rId1"/></sheets>` +
    '</workbook>';

  const workbookRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>' +
    '</Relationships>';

  const stylesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<fonts count="2">' +
    '<font><sz val="11"/><name val="Calibri"/></font>' +
    '<font><b/><sz val="11"/><name val="Calibri"/></font>' +
    '</fonts>' +
    '<fills count="2">' +
    '<fill><patternFill patternType="none"/></fill>' +
    '<fill><patternFill patternType="gray125"/></fill>' +
    '</fills>' +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="2">' +
    '<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
    '<xf numFmtId="49" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" applyNumberFormat="1"/>' +
    '</cellXfs>' +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
    '</styleSheet>';

  const sharedStringsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${totalStringRefs}" uniqueCount="${sharedStrings.length}">` +
    sharedStrings.map(formatSharedStringElement).join('') +
    '</sst>';

  const sheet1Xml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<dimension ref="${dimensionRef}"/>` +
    '<sheetViews><sheetView tabSelected="1" workbookViewId="0"/></sheetViews>' +
    '<sheetFormatPr defaultRowHeight="15"/>' +
    `<sheetData>${rowXmlParts.join('')}</sheetData>` +
    '</worksheet>';

  return buildZipBuffer([
    { name: '[Content_Types].xml', data: Buffer.from(contentTypesXml, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(rootRelsXml, 'utf8') },
    { name: 'xl/workbook.xml', data: Buffer.from(workbookXml, 'utf8') },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(workbookRelsXml, 'utf8') },
    { name: 'xl/styles.xml', data: Buffer.from(stylesXml, 'utf8') },
    { name: 'xl/sharedStrings.xml', data: Buffer.from(sharedStringsXml, 'utf8') },
    { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheet1Xml, 'utf8') },
  ]);
}

function writeBufferAtomically(filePath: string, buf: Buffer): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
  );
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    let written = 0;
    while (written < buf.length) {
      written += fs.writeSync(fd, buf, written, buf.length - written);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, filePath);
    try {
      const dirFd = fs.openSync(dir, fs.constants.O_RDONLY);
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch {
      // Directory fsync is best-effort across filesystems
    }
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore secondary close error
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function writeTemplateWorkbook(
  filePath: string,
  input: BuildTemplateWorkbookInput,
): WriteTemplateWorkbookResult {
  const buf = buildTemplateWorkbookBuffer(input);
  writeBufferAtomically(filePath, buf);
  return {
    fileSha256: sha256Hex(buf),
    byteLength: buf.byteLength,
  };
}

// ---------------------------------------------------------------------------
// Public API: Clean Single-Company Workbook Generation & Independent Audit
// ---------------------------------------------------------------------------

function normalizeAllowedCanonicalColumns(allowedCanonicalColumns: string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();

  const hasVisitId = allowedCanonicalColumns.includes('visitId');
  const hasCompanyId = allowedCanonicalColumns.includes('companyId');

  if (!hasVisitId) {
    result.push('visitId');
    seen.add('visitId');
  }
  if (!hasCompanyId) {
    result.push('companyId');
    seen.add('companyId');
  }

  for (const col of allowedCanonicalColumns) {
    const trimmed = col.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function generateCleanSingleCompanyWorkbook(
  filePath: string,
  opts: GenerateCleanSingleCompanyWorkbookOptions,
): GenerateCleanSingleCompanyWorkbookResult {
  const effectiveColumns = normalizeAllowedCanonicalColumns(opts.allowedCanonicalColumns);
  const matchingRows = opts.rows.filter((row) => row.companyId === opts.companyId);

  const projectedRows: Array<Record<string, string>> = [];
  const pageToObjectMap: Record<string, SpreadsheetIdentityKey> = {};

  for (let i = 0; i < matchingRows.length; i++) {
    const srcRow = matchingRows[i];
    if (!srcRow) continue;
    const projected: Record<string, string> = {};
    for (const col of effectiveColumns) {
      if (col === 'visitId') {
        projected.visitId = srcRow.visitId;
      } else if (col === 'companyId') {
        projected.companyId = srcRow.companyId;
      } else {
        projected[col] = srcRow.fields[col] ?? '';
      }
    }
    projectedRows.push(projected);
    pageToObjectMap[String(i + 1)] = {
      visitId: srcRow.visitId,
      companyId: srcRow.companyId,
    };
  }

  const written = writeTemplateWorkbook(filePath, {
    sheetName: opts.sheetName,
    headers: effectiveColumns,
    rows: projectedRows,
    mapping: opts.mapping,
  });

  // Independently decode and re-verify the file written to disk
  const audit = auditCleanWorkbook(filePath, {
    expectedCompanyId: opts.companyId,
    allowedCanonicalColumns: effectiveColumns,
    mapping: opts.mapping,
  });

  return {
    fileSha256: written.fileSha256,
    byteLength: written.byteLength,
    audit,
    pageToObjectMap,
  };
}

export function auditCleanWorkbook(
  filePath: string,
  opts: AuditCleanWorkbookOptions,
): CleanWorkbookAuditResult {
  let buf: Buffer;
  try {
    buf = fs.readFileSync(filePath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      clean: false,
      reasons: ['invalid_xlsx'],
      details: [`Failed to read workbook for audit: ${msg}`],
      rowCount: 0,
      headers: [],
      sha256: '',
    };
  }

  const allowedSet = new Set<string>(normalizeAllowedCanonicalColumns(opts.allowedCanonicalColumns));
  // When auditing a single-company redacted workbook with a full template mapping
  // (whose requiredCanonicalColumns may include redacted columns like quoteAmount),
  // only require the subset of requiredCanonicalColumns that are actually allowed.
  const auditMapping: TemplateColumnMapping | undefined = opts.mapping
    ? {
        ...opts.mapping,
        requiredCanonicalColumns: opts.mapping.requiredCanonicalColumns.filter(
          (col) => col === 'visitId' || col === 'companyId' || allowedSet.has(col),
        ),
      }
    : undefined;

  const inspected = inspectWorkbookBuffer(buf, {
    mapping: auditMapping,
    strictMapping: Boolean(auditMapping),
  });

  // Verify no disallowed / leaked columns exist in headers
  for (let i = 0; i < inspected.canonicalHeaders.length; i++) {
    const canonical = inspected.canonicalHeaders[i] ?? '';
    const raw = inspected.headers[i] ?? canonical;
    if (canonical && !allowedSet.has(canonical)) {
      inspected.hazards.add(
        'disallowed_column',
        `Disallowed column "${canonical}" (header "${raw}") is not permitted in clean workbook`,
      );
    }
  }

  // Verify every row strictly belongs to expectedCompanyId
  for (const row of inspected.rows) {
    if (row.companyId !== opts.expectedCompanyId) {
      inspected.hazards.add(
        'leaked_company_row',
        `Row ${row.originalRowNumber} has companyId="${row.companyId}", expected "${opts.expectedCompanyId}"`,
      );
    }
  }

  return {
    clean: inspected.hazards.reasons.length === 0,
    reasons: inspected.hazards.reasons,
    details: inspected.hazards.details,
    rowCount: inspected.rows.length,
    headers: inspected.canonicalHeaders,
    sha256: inspected.fileSha256,
  };
}
