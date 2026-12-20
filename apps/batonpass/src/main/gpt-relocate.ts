import fs from 'node:fs';

/** Standard Apple APFS Container GUID (UEFI mixed-endian canonical form). */
export const APPLE_APFS_GUID = '7C3457EF-0000-11AA-AA11-00306543ECAC';
/** Standard Apple APFS Recovery Partition GUID (`Rcvry`, UEFI mixed-endian canonical form). */
export const APPLE_APFS_RECOVERY_GUID = '52637672-7900-11AA-AA11-00306543ECAC';
const ZERO_GUID = '00000000-0000-0000-0000-000000000000';

const GPT_SIGNATURE = Buffer.from('EFI PART', 'ascii');
const CANDIDATE_SECTOR_SIZES = [512, 4096] as const;
const MIN_HEADER_SIZE = 92;
const MAX_PARTITION_ENTRIES = 1024;
const MIN_ENTRY_SIZE = 128;
const MAX_ENTRY_SIZE = 512;
const MAX_RECOVERY_PARTITION_BYTES = 16n * 1024n * 1024n * 1024n; // 16 GiB safety cap
export const MIN_TRAILING_FREE_BYTES_FOR_RELOCATE = 256 * 1024 * 1024; // 256 MiB threshold
const COPY_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MiB reverse-copy chunk
const SPARSE_SUBBLOCK_BYTES = 64 * 1024; // 64 KiB sparse zero-skip granularity
const ALIGN_BYTES = 4096; // 4 KiB APFS block alignment

// Standard IEEE 802.3 CRC32 lookup table (polynomial 0xEDB88320)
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

/** Computes standard IEEE 802.3 CRC32 (unsigned 32-bit integer) matching UEFI GPT specification. */
export function computeCrc32(buf: Uint8Array, start = 0, end = buf.length): number {
  let crc = 0xffffffff;
  for (let i = start; i < end; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Encodes a canonical UUID string (`XXXXXXXX-XXXX-XXXX-XXXX-XXXXXXXXXXXX`) to 16-byte UEFI mixed-endian GUID. */
export function encodeUefiGuid(guid: string): Buffer {
  const clean = guid.trim().toUpperCase();
  const m = /^([0-9A-F]{8})-([0-9A-F]{4})-([0-9A-F]{4})-([0-9A-F]{4})-([0-9A-F]{12})$/.exec(clean);
  if (!m) {
    throw new Error(`Invalid GUID format: "${guid}"`);
  }
  const out = Buffer.alloc(16);
  // Data1 (4B LE), Data2 (2B LE), Data3 (2B LE)
  out.writeUInt32LE(Number.parseInt(m[1]!, 16) >>> 0, 0);
  out.writeUInt16LE(Number.parseInt(m[2]!, 16), 4);
  out.writeUInt16LE(Number.parseInt(m[3]!, 16), 6);
  // Data4 (8B BE as-is)
  const d4 = Buffer.from(m[4]! + m[5]!, 'hex');
  d4.copy(out, 8);
  return out;
}

/** Decodes a 16-byte UEFI mixed-endian GUID slice into canonical uppercase UUID string. */
export function decodeUefiGuid(buf: Buffer, offset = 0): string {
  if (offset < 0 || offset + 16 > buf.length) {
    throw new Error('Buffer too small to decode 16-byte UEFI GUID');
  }
  const d1 = buf.readUInt32LE(offset).toString(16).padStart(8, '0');
  const d2 = buf.readUInt16LE(offset + 4).toString(16).padStart(4, '0');
  const d3 = buf.readUInt16LE(offset + 6).toString(16).padStart(4, '0');
  const d4a = buf.subarray(offset + 8, offset + 10).toString('hex');
  const d4b = buf.subarray(offset + 10, offset + 16).toString('hex');
  return `${d1}-${d2}-${d3}-${d4a}-${d4b}`.toUpperCase();
}

export interface GptPartitionInfo {
  index: number;
  typeGuid: string;
  uniqueGuid: string;
  firstLBA: bigint;
  lastLBA: bigint;
  attributes: bigint;
  name: string;
}

export interface GptRecoveryLayoutInfo {
  validGpt: boolean;
  sectorSize: number;
  totalBytes: number;
  apfsPartition?: GptPartitionInfo;
  recoveryPartition?: GptPartitionInfo;
  trailingFreeBytes: number;
  needsRecoveryRelocation: boolean;
}

export interface GptRelocationResult {
  relocated: boolean;
  sectorSize: number;
  oldFirstLBA: bigint;
  newFirstLBA: bigint;
  freedGapBytes: number;
}

interface ParsedPrimaryGpt {
  sectorSize: number;
  totalSectors: bigint;
  headerSize: number;
  headerBuf: Buffer;
  myLBA: bigint;
  backupLBA: bigint;
  firstUsableLBA: bigint;
  lastUsableLBA: bigint;
  entriesStartLBA: bigint;
  numEntries: number;
  entrySize: number;
  entriesSectors: bigint;
  entriesBuf: Buffer;
  activePartitions: GptPartitionInfo[];
}

function readExactAt(fd: number, buf: Buffer, length: number, position: bigint): boolean {
  if (position < 0n || position > BigInt(Number.MAX_SAFE_INTEGER)) {
    return false;
  }
  let done = 0;
  let pos = Number(position);
  while (done < length) {
    const n = fs.readSync(fd, buf, done, length - done, pos);
    if (n <= 0) return false;
    done += n;
    pos += n;
  }
  return true;
}

function writeExactAt(fd: number, buf: Buffer, length: number, position: bigint): void {
  if (position < 0n || position > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`Disk write offset out of safe range: ${position.toString()}`);
  }
  let done = 0;
  let pos = Number(position);
  while (done < length) {
    const n = fs.writeSync(fd, buf, done, length - done, pos);
    if (n <= 0) {
      throw new Error(`Short write at byte offset ${pos}`);
    }
    done += n;
    pos += n;
  }
}

function isAllZeroRange(buf: Buffer, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    if (buf[i] !== 0) return false;
  }
  return true;
}

function decodeUtf16LeName(buf: Buffer, offset: number, maxBytes: number): string {
  const slice = buf.subarray(offset, offset + maxBytes);
  let end = slice.length;
  for (let i = 0; i + 1 < slice.length; i += 2) {
    if (slice[i] === 0 && slice[i + 1] === 0) {
      end = i;
      break;
    }
  }
  return slice.subarray(0, end).toString('utf16le');
}

function tryParsePrimaryGpt(
  fd: number,
  totalBytes: bigint,
  sectorSize: number,
): ParsedPrimaryGpt | null {
  const sectorBig = BigInt(sectorSize);
  if (totalBytes < sectorBig * 6n) return null;
  const totalSectors = totalBytes / sectorBig;

  const headerBuf = Buffer.alloc(sectorSize);
  if (!readExactAt(fd, headerBuf, sectorSize, sectorBig)) {
    return null;
  }
  if (!headerBuf.subarray(0, 8).equals(GPT_SIGNATURE)) {
    return null;
  }

  const headerSize = headerBuf.readUInt32LE(12);
  if (headerSize < MIN_HEADER_SIZE || headerSize > sectorSize) {
    return null;
  }

  // Verify Primary GPT Header CRC32 with bytes [16..20) zeroed
  const storedHeaderCrc = headerBuf.readUInt32LE(16);
  if (headerBuf.readUInt32LE(20) !== 0) {
    return null;
  }
  const headerCopy = Buffer.from(headerBuf.subarray(0, headerSize));
  headerCopy.writeUInt32LE(0, 16);
  if (computeCrc32(headerCopy) !== storedHeaderCrc) {
    return null;
  }

  const myLBA = headerBuf.readBigUInt64LE(24);
  if (myLBA !== 1n) {
    return null;
  }
  const backupLBA = headerBuf.readBigUInt64LE(32);
  const firstUsableLBA = headerBuf.readBigUInt64LE(40);
  const lastUsableLBA = headerBuf.readBigUInt64LE(48);
  const entriesStartLBA = headerBuf.readBigUInt64LE(72);
  const numEntries = headerBuf.readUInt32LE(80);
  const entrySize = headerBuf.readUInt32LE(84);
  const storedEntriesCrc = headerBuf.readUInt32LE(88);

  if (numEntries < 1 || numEntries > MAX_PARTITION_ENTRIES) {
    return null;
  }
  if (entrySize < MIN_ENTRY_SIZE || entrySize > MAX_ENTRY_SIZE || entrySize % 8 !== 0) {
    return null;
  }

  const entriesBytes = numEntries * entrySize;
  const entriesSectors = (BigInt(entriesBytes) + sectorBig - 1n) / sectorBig;
  if (entriesStartLBA < 2n || entriesStartLBA + entriesSectors > totalSectors) {
    return null;
  }
  if (firstUsableLBA < entriesStartLBA + entriesSectors || lastUsableLBA < firstUsableLBA) {
    return null;
  }
  if (lastUsableLBA >= totalSectors) {
    return null;
  }

  const entriesBuf = Buffer.alloc(entriesBytes);
  if (!readExactAt(fd, entriesBuf, entriesBytes, entriesStartLBA * sectorBig)) {
    return null;
  }
  if (computeCrc32(entriesBuf) !== storedEntriesCrc) {
    return null;
  }

  const activePartitions: GptPartitionInfo[] = [];
  for (let i = 0; i < numEntries; i++) {
    const off = i * entrySize;
    const typeGuid = decodeUefiGuid(entriesBuf, off);
    if (typeGuid === ZERO_GUID) continue;
    const uniqueGuid = decodeUefiGuid(entriesBuf, off + 16);
    const firstLBA = entriesBuf.readBigUInt64LE(off + 32);
    const lastLBA = entriesBuf.readBigUInt64LE(off + 40);
    const attributes = entriesBuf.readBigUInt64LE(off + 48);
    const name = decodeUtf16LeName(entriesBuf, off + 56, Math.min(72, entrySize - 56));
    if (firstLBA < firstUsableLBA || lastLBA < firstLBA || lastLBA > lastUsableLBA) {
      return null;
    }
    activePartitions.push({
      index: i,
      typeGuid,
      uniqueGuid,
      firstLBA,
      lastLBA,
      attributes,
      name,
    });
  }

  activePartitions.sort((a, b) => (a.firstLBA < b.firstLBA ? -1 : a.firstLBA > b.firstLBA ? 1 : 0));
  for (let i = 1; i < activePartitions.length; i++) {
    if (activePartitions[i - 1]!.lastLBA >= activePartitions[i]!.firstLBA) {
      // Overlapping existing partitions -> fail closed
      return null;
    }
  }

  return {
    sectorSize,
    totalSectors,
    headerSize,
    headerBuf,
    myLBA,
    backupLBA,
    firstUsableLBA,
    lastUsableLBA,
    entriesStartLBA,
    numEntries,
    entrySize,
    entriesSectors,
    entriesBuf,
    activePartitions,
  };
}

function parsePrimaryGptAuto(fd: number, totalBytes: bigint): ParsedPrimaryGpt | null {
  for (const sectorSize of CANDIDATE_SECTOR_SIZES) {
    const parsed = tryParsePrimaryGpt(fd, totalBytes, sectorSize);
    if (parsed) return parsed;
  }
  return null;
}

interface RelocationPlan {
  apfsPartition: GptPartitionInfo;
  recoveryPartition: GptPartitionInfo;
  newBackupLBA: bigint;
  newBackupEntriesLBA: bigint;
  newLastUsableLBA: bigint;
  newFirstLBA: bigint;
  newLastLBA: bigint;
  partSectors: bigint;
  trailingFreeBytes: number;
  freedGapBytes: number;
  needsRelocation: boolean;
}

function computeRelocationPlan(gpt: ParsedPrimaryGpt): RelocationPlan | null {
  const { activePartitions, sectorSize, totalSectors, entriesSectors, firstUsableLBA } = gpt;
  if (activePartitions.length < 2) return null;

  const recoveryPartition = activePartitions[activePartitions.length - 1]!;
  const apfsPartition = activePartitions[activePartitions.length - 2]!;
  if (
    recoveryPartition.typeGuid !== APPLE_APFS_RECOVERY_GUID ||
    apfsPartition.typeGuid !== APPLE_APFS_GUID
  ) {
    return null;
  }

  const sectorBig = BigInt(sectorSize);
  const newBackupLBA = totalSectors - 1n;
  const newBackupEntriesLBA = newBackupLBA - entriesSectors;
  const newLastUsableLBA = newBackupEntriesLBA - 1n;
  if (newLastUsableLBA <= firstUsableLBA || newBackupEntriesLBA <= firstUsableLBA) {
    return null;
  }

  const partSectors = recoveryPartition.lastLBA - recoveryPartition.firstLBA + 1n;
  const partBytes = partSectors * sectorBig;
  if (partSectors <= 0n || partBytes > MAX_RECOVERY_PARTITION_BYTES) {
    return null;
  }

  const alignSectors = BigInt(Math.max(1, Math.floor(ALIGN_BYTES / sectorSize)));
  const rawNewFirstLBA = newLastUsableLBA - partSectors + 1n;
  const newFirstLBA = (rawNewFirstLBA / alignSectors) * alignSectors;
  const newLastLBA = newFirstLBA + partSectors - 1n;

  const trailingSectors =
    newLastUsableLBA > recoveryPartition.lastLBA ? newLastUsableLBA - recoveryPartition.lastLBA : 0n;
  const trailingFreeBytesBig = trailingSectors * sectorBig;
  const trailingFreeBytes =
    trailingFreeBytesBig > BigInt(Number.MAX_SAFE_INTEGER)
      ? Number.MAX_SAFE_INTEGER
      : Number(trailingFreeBytesBig);

  const canShiftForward =
    newFirstLBA > recoveryPartition.firstLBA &&
    newFirstLBA > apfsPartition.lastLBA &&
    newLastLBA <= newLastUsableLBA;

  const needsRelocation =
    canShiftForward && trailingFreeBytes >= MIN_TRAILING_FREE_BYTES_FOR_RELOCATE;

  const freedGapBytesBig = canShiftForward
    ? (newFirstLBA - recoveryPartition.firstLBA) * sectorBig
    : 0n;
  const freedGapBytes =
    freedGapBytesBig > BigInt(Number.MAX_SAFE_INTEGER)
      ? Number.MAX_SAFE_INTEGER
      : Number(freedGapBytesBig);

  return {
    apfsPartition,
    recoveryPartition,
    newBackupLBA,
    newBackupEntriesLBA,
    newLastUsableLBA,
    newFirstLBA,
    newLastLBA,
    partSectors,
    trailingFreeBytes,
    freedGapBytes,
    needsRelocation,
  };
}

/**
 * Inspects a raw VM disk image (`O_RDONLY | O_NOFOLLOW`) in milliseconds (reads only primary GPT header & entries)
 * to determine whether a trailing `Apple_APFS_Recovery` partition blocks APFS container expansion (`-69519`).
 * Fail-closed: returns `validGpt: false, needsRecoveryRelocation: false` on any invalid/non-GPT/symlink image.
 */
export function inspectGptRecoveryLayout(diskPath: string): GptRecoveryLayoutInfo {
  const empty: GptRecoveryLayoutInfo = {
    validGpt: false,
    sectorSize: 512,
    totalBytes: 0,
    trailingFreeBytes: 0,
    needsRecoveryRelocation: false,
  };

  let fd: number | null = null;
  try {
    const lst = fs.lstatSync(diskPath);
    if (lst.isSymbolicLink() || !lst.isFile()) return empty;
    if (typeof process.getuid === 'function' && lst.uid !== process.getuid()) return empty;

    fd = fs.openSync(diskPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return empty;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return empty;

    const totalBytes = st.size;
    const gpt = parsePrimaryGptAuto(fd, BigInt(totalBytes));
    if (!gpt) {
      return { ...empty, totalBytes };
    }

    const plan = computeRelocationPlan(gpt);
    if (!plan) {
      return {
        validGpt: true,
        sectorSize: gpt.sectorSize,
        totalBytes,
        trailingFreeBytes: 0,
        needsRecoveryRelocation: false,
      };
    }

    return {
      validGpt: true,
      sectorSize: gpt.sectorSize,
      totalBytes,
      apfsPartition: plan.apfsPartition,
      recoveryPartition: plan.recoveryPartition,
      trailingFreeBytes: plan.trailingFreeBytes,
      needsRecoveryRelocation: plan.needsRelocation,
    };
  } catch {
    return empty;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/**
 * Losslessly relocates a trailing `Apple_APFS_Recovery` partition to the 4 KiB-aligned end of an expanded
 * raw GPT disk image via an already-verified `O_RDWR | O_NOFOLLOW` file descriptor (#176).
 *
 * Crash-safe & overlap-safe invariants:
 * - Validates Primary GPT Header CRC32 & Partition Entries CRC32 before touching any byte (fail-closed).
 * - Copies recovery partition in 4 MiB chunks from HIGH offset to LOW offset (100% overlap-safe).
 * - Preserves APFS sparseness at 64 KiB granularity without risking stale data or Backup GPT residue:
 *   skips writing an all-zero source sub-block ONLY after reading the destination sub-block and verifying
 *   it is already all-zero; dense non-zero sub-blocks coalesce into single 4 MiB sequential writes.
 * - Calls `fsyncSync(fd)` AFTER data copy completes BEFORE mutating GPT metadata.
 * - Writes Backup Entries -> Backup Header -> Primary Entries -> Primary Header -> Protective MBR -> `fsyncSync(fd)`.
 */
export function relocateTrailingRecoveryPartitionInFd(
  fd: number,
  totalBytes: number,
): GptRelocationResult {
  const noOp = (sectorSize = 512, oldFirstLBA = 0n): GptRelocationResult => ({
    relocated: false,
    sectorSize,
    oldFirstLBA,
    newFirstLBA: oldFirstLBA,
    freedGapBytes: 0,
  });

  if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
    return noOp();
  }
  const fdSt = fs.fstatSync(fd);
  if (!fdSt.isFile() || fdSt.size < totalBytes) {
    return noOp();
  }
  const totalBytesBig = BigInt(Math.trunc(totalBytes));
  const gpt = parsePrimaryGptAuto(fd, totalBytesBig);
  if (!gpt) {
    return noOp();
  }

  const plan = computeRelocationPlan(gpt);
  if (!plan || !plan.needsRelocation) {
    return noOp(gpt.sectorSize, plan?.recoveryPartition.firstLBA ?? 0n);
  }

  const sectorBig = BigInt(gpt.sectorSize);
  const oldFirstLBA = plan.recoveryPartition.firstLBA;
  const oldStartByte = oldFirstLBA * sectorBig;
  const newStartByte = plan.newFirstLBA * sectorBig;
  const totalPartBytes = plan.partSectors * sectorBig;

  // 1. Reverse chunk copy (HIGH -> LOW) so overlapping src/dst ranges never clobber unread data.
  //    Preserves APFS sparseness at 64 KiB granularity while guaranteeing bit-exact output:
  //    a zero sub-block is skipped ONLY after verifying the destination sub-block is already all-zero
  //    (so overlapping non-zero data and stale pre-repairDisk Backup GPT sectors are always zeroed).
  const chunkCapBig = BigInt(COPY_CHUNK_BYTES);
  const srcBuf = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  const dstCheckBuf = Buffer.allocUnsafe(COPY_CHUNK_BYTES);

  let remaining = totalPartBytes;
  while (remaining > 0n) {
    const chunkLenBig = remaining > chunkCapBig ? chunkCapBig : remaining;
    const relStart = remaining - chunkLenBig;
    const chunkLen = Number(chunkLenBig);
    const srcPos = oldStartByte + relStart;
    const dstPos = newStartByte + relStart;

    if (!readExactAt(fd, srcBuf, chunkLen, srcPos)) {
      throw new Error(`Failed reading recovery partition chunk at byte ${srcPos.toString()}`);
    }

    let dstLoaded = false;
    let dstLoadOk = false;
    const ensureDstLoaded = (): boolean => {
      if (!dstLoaded) {
        dstLoaded = true;
        dstLoadOk = readExactAt(fd, dstCheckBuf, chunkLen, dstPos);
      }
      return dstLoadOk;
    };

    // Coalesce contiguous dirty 64 KiB sub-blocks so dense data still writes in a single 4 MiB syscall
    let runStart = -1;
    for (let off = 0; off < chunkLen; off += SPARSE_SUBBLOCK_BYTES) {
      const end = Math.min(off + SPARSE_SUBBLOCK_BYTES, chunkLen);
      let needWrite = true;
      if (isAllZeroRange(srcBuf, off, end)) {
        if (ensureDstLoaded() && isAllZeroRange(dstCheckBuf, off, end)) {
          needWrite = false;
        }
      }
      if (needWrite) {
        if (runStart < 0) runStart = off;
      } else if (runStart >= 0) {
        writeExactAt(fd, srcBuf.subarray(runStart, off), off - runStart, dstPos + BigInt(runStart));
        runStart = -1;
      }
    }
    if (runStart >= 0) {
      writeExactAt(
        fd,
        srcBuf.subarray(runStart, chunkLen),
        chunkLen - runStart,
        dstPos + BigInt(runStart),
      );
    }

    remaining = relStart;
  }

  // 2. Flush relocated partition data to stable storage BEFORE mutating any GPT pointer!
  fs.fsyncSync(fd);

  // 3. Update Recovery partition entry LBA range & recompute Partition Entries CRC32
  const updatedEntries = Buffer.from(gpt.entriesBuf);
  const recEntryOffset = plan.recoveryPartition.index * gpt.entrySize;
  updatedEntries.writeBigUInt64LE(plan.newFirstLBA, recEntryOffset + 32);
  updatedEntries.writeBigUInt64LE(plan.newLastLBA, recEntryOffset + 40);
  const newEntriesCrc = computeCrc32(updatedEntries);

  // 4. Construct Backup GPT Header (at newBackupLBA)
  const backupHeader = Buffer.from(gpt.headerBuf);
  backupHeader.fill(0, gpt.headerSize);
  backupHeader.writeBigUInt64LE(plan.newBackupLBA, 24); // MyLBA
  backupHeader.writeBigUInt64LE(1n, 32); // BackupLBA
  backupHeader.writeBigUInt64LE(plan.newLastUsableLBA, 48); // LastUsableLBA
  backupHeader.writeBigUInt64LE(plan.newBackupEntriesLBA, 72); // PartitionEntryLBA
  backupHeader.writeUInt32LE(newEntriesCrc, 88); // PartitionEntryArrayCRC32
  backupHeader.writeUInt32LE(0, 16);
  const backupHeaderCrc = computeCrc32(backupHeader, 0, gpt.headerSize);
  backupHeader.writeUInt32LE(backupHeaderCrc, 16);

  // 5. Construct Primary GPT Header (at LBA 1)
  const primaryHeader = Buffer.from(gpt.headerBuf);
  primaryHeader.fill(0, gpt.headerSize);
  primaryHeader.writeBigUInt64LE(1n, 24); // MyLBA
  primaryHeader.writeBigUInt64LE(plan.newBackupLBA, 32); // BackupLBA
  primaryHeader.writeBigUInt64LE(plan.newLastUsableLBA, 48); // LastUsableLBA
  primaryHeader.writeBigUInt64LE(gpt.entriesStartLBA, 72); // PartitionEntryLBA
  primaryHeader.writeUInt32LE(newEntriesCrc, 88); // PartitionEntryArrayCRC32
  primaryHeader.writeUInt32LE(0, 16);
  const primaryHeaderCrc = computeCrc32(primaryHeader, 0, gpt.headerSize);
  primaryHeader.writeUInt32LE(primaryHeaderCrc, 16);

  // 6. Commit Backup Entries -> Backup Header -> Primary Entries -> Primary Header
  writeExactAt(fd, updatedEntries, updatedEntries.length, plan.newBackupEntriesLBA * sectorBig);
  writeExactAt(fd, backupHeader, backupHeader.length, plan.newBackupLBA * sectorBig);
  writeExactAt(fd, updatedEntries, updatedEntries.length, gpt.entriesStartLBA * sectorBig);
  writeExactAt(fd, primaryHeader, primaryHeader.length, sectorBig);

  // 7. Update LBA 0 Protective MBR 0xEE partition sizeInLBA = min(0xFFFFFFFF, totalSectors - 1)
  const mbrBuf = Buffer.alloc(gpt.sectorSize);
  if (
    readExactAt(fd, mbrBuf, gpt.sectorSize, 0n) &&
    mbrBuf[510] === 0x55 &&
    mbrBuf[511] === 0xaa
  ) {
    let mbrChanged = false;
    const mbrSectors =
      gpt.totalSectors - 1n > 0xffffffffn ? 0xffffffff : Number(gpt.totalSectors - 1n);
    for (let i = 0; i < 4; i++) {
      const partOff = 446 + i * 16;
      if (mbrBuf[partOff + 4] === 0xee) {
        mbrBuf.writeUInt32LE(mbrSectors >>> 0, partOff + 12);
        mbrChanged = true;
      }
    }
    if (mbrChanged) {
      writeExactAt(fd, mbrBuf, mbrBuf.length, 0n);
    }
  }

  // 8. Final fsync so GPT headers, entries & protective MBR are durable
  fs.fsyncSync(fd);

  return {
    relocated: true,
    sectorSize: gpt.sectorSize,
    oldFirstLBA,
    newFirstLBA: plan.newFirstLBA,
    freedGapBytes: plan.freedGapBytes,
  };
}
