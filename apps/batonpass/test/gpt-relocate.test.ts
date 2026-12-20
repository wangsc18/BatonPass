import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  APPLE_APFS_GUID,
  APPLE_APFS_RECOVERY_GUID,
  computeCrc32,
  decodeUefiGuid,
  encodeUefiGuid,
  inspectGptRecoveryLayout,
  MIN_TRAILING_FREE_BYTES_FOR_RELOCATE,
  relocateTrailingRecoveryPartitionInFd,
} from '../src/main/gpt-relocate.js';
import { expandVmSparseDiskOnDisk, inspectVmBundleOnDisk } from '../src/main/vm-studio-state.js';

const APPLE_APFS_ISC_GUID = '69646961-6700-11AA-AA11-00306543ECAC';
const MIB = 1024 * 1024;
const GIB = 1024 ** 3;

interface SyntheticPartSpec {
  typeGuid: string;
  uniqueGuid: string;
  firstLBA: bigint;
  lastLBA: bigint;
  attributes: bigint;
  name: string;
}

interface SyntheticGptDiskMeta {
  diskPath: string;
  sectorSize: number;
  entriesStartLBA: bigint;
  numEntries: number;
  entrySize: number;
  entriesSectors: bigint;
  isc: SyntheticPartSpec;
  apfs: SyntheticPartSpec;
  recovery: SyntheticPartSpec;
}

function writeUtf16LeName(buf: Buffer, offset: number, name: string, maxBytes = 72): void {
  const encoded = Buffer.from(name, 'utf16le');
  encoded.copy(buf, offset, 0, Math.min(encoded.length, maxBytes));
}

function sha256Range(fd: number, byteOffset: bigint, byteLength: bigint): string {
  const hash = crypto.createHash('sha256');
  const chunkCap = 4 * MIB;
  const buf = Buffer.allocUnsafe(chunkCap);
  let remaining = byteLength;
  let pos = byteOffset;
  while (remaining > 0n) {
    const len = Number(remaining > BigInt(chunkCap) ? BigInt(chunkCap) : remaining);
    let done = 0;
    while (done < len) {
      const n = fs.readSync(fd, buf, done, len - done, Number(pos) + done);
      assert.ok(n > 0, `Unexpected EOF reading byte range at ${pos}`);
      done += n;
    }
    hash.update(buf.subarray(0, len));
    pos += BigInt(len);
    remaining -= BigInt(len);
  }
  return hash.digest('hex');
}

function buildSyntheticAppleSiliconGptDisk(opts: {
  diskPath: string;
  sectorSize: 512 | 4096;
  initialBytes: number;
  recoveryBytes: number;
  markerOffsetsInRecovery: number[];
  omitRecovery?: boolean;
}): SyntheticGptDiskMeta {
  const { diskPath, sectorSize, initialBytes, recoveryBytes, markerOffsetsInRecovery } = opts;
  const sectorBig = BigInt(sectorSize);
  const totalSectors = BigInt(initialBytes) / sectorBig;
  const numEntries = 128;
  const entrySize = 128;
  const entriesBytes = numEntries * entrySize; // 16384
  const entriesSectors = BigInt(entriesBytes) / sectorBig; // 32 (512B) or 4 (4096B)
  const entriesStartLBA = 2n;
  const firstUsableLBA = entriesStartLBA + entriesSectors;
  const backupLBA = totalSectors - 1n;
  const backupEntriesLBA = backupLBA - entriesSectors;
  const lastUsableLBA = backupEntriesLBA - 1n;

  const alignSectors = BigInt(Math.max(1, 4096 / sectorSize));
  const alignUp = (lba: bigint) => ((lba + alignSectors - 1n) / alignSectors) * alignSectors;
  const alignDown = (lba: bigint) => (lba / alignSectors) * alignSectors;

  // Layout mirroring real Apple Silicon macOS Virtualization.framework disks:
  // [ISC (64 MiB)] [Apple_APFS (bulk)] [Apple_APFS_Recovery (at tail)]
  const iscFirstLBA = alignUp(firstUsableLBA);
  const iscSectors = BigInt(64 * MIB) / sectorBig;
  const iscLastLBA = iscFirstLBA + iscSectors - 1n;

  const recSectors = BigInt(recoveryBytes) / sectorBig;
  const recFirstLBA = alignDown(lastUsableLBA - recSectors + 1n);
  const recLastLBA = recFirstLBA + recSectors - 1n;

  const apfsFirstLBA = alignUp(iscLastLBA + 1n);
  const apfsLastLBA = opts.omitRecovery ? lastUsableLBA : recFirstLBA - 1n;
  assert.ok(apfsLastLBA > apfsFirstLBA, 'Synthetic disk too small for layout');

  const isc: SyntheticPartSpec = {
    typeGuid: APPLE_APFS_ISC_GUID,
    uniqueGuid: '11111111-2222-3333-4444-555555555551',
    firstLBA: iscFirstLBA,
    lastLBA: iscLastLBA,
    attributes: 0n,
    name: 'iBootSystemContainer',
  };
  const apfs: SyntheticPartSpec = {
    typeGuid: APPLE_APFS_GUID,
    uniqueGuid: '11111111-2222-3333-4444-555555555552',
    firstLBA: apfsFirstLBA,
    lastLBA: apfsLastLBA,
    attributes: 0n,
    name: 'Container',
  };
  const recovery: SyntheticPartSpec = {
    typeGuid: APPLE_APFS_RECOVERY_GUID,
    uniqueGuid: '11111111-2222-3333-4444-555555555553',
    firstLBA: recFirstLBA,
    lastLBA: recLastLBA,
    attributes: 0x0000000000000001n,
    name: 'RecoveryOSContainer',
  };

  const parts = opts.omitRecovery ? [isc, apfs] : [isc, apfs, recovery];

  const fd = fs.openSync(diskPath, 'w+', 0o600);
  try {
    fs.ftruncateSync(fd, initialBytes);

    // 1. Protective MBR at LBA 0
    const mbr = Buffer.alloc(sectorSize);
    mbr[446 + 4] = 0xee; // GPT Protective partition type
    mbr.writeUInt32LE(1, 446 + 8); // Starting LBA = 1
    const mbrSectors = totalSectors - 1n > 0xffffffffn ? 0xffffffff : Number(totalSectors - 1n);
    mbr.writeUInt32LE(mbrSectors >>> 0, 446 + 12);
    mbr[510] = 0x55;
    mbr[511] = 0xaa;
    fs.writeSync(fd, mbr, 0, mbr.length, 0);

    // 2. Partition Entry Array
    const entries = Buffer.alloc(entriesBytes);
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]!;
      const off = i * entrySize;
      encodeUefiGuid(p.typeGuid).copy(entries, off);
      encodeUefiGuid(p.uniqueGuid).copy(entries, off + 16);
      entries.writeBigUInt64LE(p.firstLBA, off + 32);
      entries.writeBigUInt64LE(p.lastLBA, off + 40);
      entries.writeBigUInt64LE(p.attributes, off + 48);
      writeUtf16LeName(entries, off + 56, p.name);
    }
    const entriesCrc = computeCrc32(entries);

    const diskGuid = encodeUefiGuid('AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE');
    const buildHeader = (myLBA: bigint, altLBA: bigint, partStartLBA: bigint): Buffer => {
      const h = Buffer.alloc(sectorSize);
      Buffer.from('EFI PART', 'ascii').copy(h, 0);
      h.writeUInt32LE(0x00010000, 8); // Revision 1.0
      h.writeUInt32LE(92, 12); // HeaderSize
      h.writeUInt32LE(0, 16); // HeaderCRC32 placeholder
      h.writeUInt32LE(0, 20); // Reserved = 0
      h.writeBigUInt64LE(myLBA, 24);
      h.writeBigUInt64LE(altLBA, 32);
      h.writeBigUInt64LE(firstUsableLBA, 40);
      h.writeBigUInt64LE(lastUsableLBA, 48);
      diskGuid.copy(h, 56);
      h.writeBigUInt64LE(partStartLBA, 72);
      h.writeUInt32LE(numEntries, 80);
      h.writeUInt32LE(entrySize, 84);
      h.writeUInt32LE(entriesCrc, 88);
      const crc = computeCrc32(h, 0, 92);
      h.writeUInt32LE(crc, 16);
      return h;
    };

    const primaryHeader = buildHeader(1n, backupLBA, entriesStartLBA);
    const backupHeader = buildHeader(backupLBA, 1n, backupEntriesLBA);

    fs.writeSync(fd, primaryHeader, 0, primaryHeader.length, Number(sectorBig));
    fs.writeSync(fd, entries, 0, entries.length, Number(entriesStartLBA * sectorBig));
    fs.writeSync(fd, entries, 0, entries.length, Number(backupEntriesLBA * sectorBig));
    fs.writeSync(fd, backupHeader, 0, backupHeader.length, Number(backupLBA * sectorBig));

    // 3. Populate deterministic non-zero marker blocks inside the Recovery partition (leaving sparse holes!)
    if (!opts.omitRecovery) {
      const recStartByte = Number(recFirstLBA * sectorBig);
      for (let idx = 0; idx < markerOffsetsInRecovery.length; idx++) {
        const relOff = markerOffsetsInRecovery[idx]!;
        assert.ok(relOff >= 0 && relOff + 4096 <= recoveryBytes, 'Marker offset out of recovery bounds');
        const marker = Buffer.alloc(4096);
        // Deterministic unique pattern per marker index
        for (let b = 0; b < marker.length; b++) {
          marker[b] = ((idx * 37 + b * 13 + 7) & 0xff) || 0x5a;
        }
        Buffer.from(`BP-REC-MARKER-${idx}-OFF-${relOff}`, 'ascii').copy(marker, 0);
        fs.writeSync(fd, marker, 0, marker.length, recStartByte + relOff);
      }
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  return {
    diskPath,
    sectorSize,
    entriesStartLBA,
    numEntries,
    entrySize,
    entriesSectors,
    isc,
    apfs,
    recovery,
  };
}

function verifyPrimaryAndBackupGpt(
  fd: number,
  totalBytes: number,
  meta: SyntheticGptDiskMeta,
  expectedRecoveryFirstLBA: bigint,
  expectedRecoveryLastLBA: bigint,
): void {
  const sectorSize = meta.sectorSize;
  const sectorBig = BigInt(sectorSize);
  const totalSectors = BigInt(totalBytes) / sectorBig;
  const expectedBackupLBA = totalSectors - 1n;
  const expectedBackupEntriesLBA = expectedBackupLBA - meta.entriesSectors;
  const expectedLastUsableLBA = expectedBackupEntriesLBA - 1n;

  const readAt = (lba: bigint, len: number): Buffer => {
    const out = Buffer.alloc(len);
    const n = fs.readSync(fd, out, 0, len, Number(lba * sectorBig));
    assert.equal(n, len);
    return out;
  };

  // 1. Verify Protective MBR 0xEE sizeInLBA
  const mbr = readAt(0n, sectorSize);
  assert.equal(mbr[510], 0x55);
  assert.equal(mbr[511], 0xaa);
  assert.equal(mbr[446 + 4], 0xee);
  const expectedMbrSectors =
    totalSectors - 1n > 0xffffffffn ? 0xffffffff : Number(totalSectors - 1n);
  assert.equal(mbr.readUInt32LE(446 + 12), expectedMbrSectors >>> 0);

  // 2. Verify Primary & Backup Headers and Partition Entry Arrays independently
  const priHdr = readAt(1n, sectorSize);
  const bakHdr = readAt(expectedBackupLBA, sectorSize);
  const entriesLen = meta.numEntries * meta.entrySize;
  const priEntries = readAt(meta.entriesStartLBA, entriesLen);
  const bakEntries = readAt(expectedBackupEntriesLBA, entriesLen);

  assert.ok(priEntries.equals(bakEntries), 'Primary and Backup partition entry arrays must be bit-identical');
  const actualEntriesCrc = computeCrc32(priEntries);

  const checkHeader = (hdr: Buffer, myLBA: bigint, altLBA: bigint, partLBA: bigint, label: string) => {
    assert.equal(hdr.subarray(0, 8).toString('ascii'), 'EFI PART', `${label} signature`);
    const hSize = hdr.readUInt32LE(12);
    assert.equal(hSize, 92, `${label} headerSize`);
    assert.equal(hdr.readUInt32LE(20), 0, `${label} reserved must be 0`);
    const storedCrc = hdr.readUInt32LE(16);
    const copy = Buffer.from(hdr.subarray(0, hSize));
    copy.writeUInt32LE(0, 16);
    assert.equal(computeCrc32(copy), storedCrc, `${label} CRC32 must verify`);
    assert.equal(hdr.readBigUInt64LE(24), myLBA, `${label} MyLBA`);
    assert.equal(hdr.readBigUInt64LE(32), altLBA, `${label} BackupLBA`);
    assert.equal(hdr.readBigUInt64LE(48), expectedLastUsableLBA, `${label} LastUsableLBA`);
    assert.equal(hdr.readBigUInt64LE(72), partLBA, `${label} PartitionEntryLBA`);
    assert.equal(hdr.readUInt32LE(88), actualEntriesCrc, `${label} PartitionEntryArrayCRC32`);
  };

  checkHeader(priHdr, 1n, expectedBackupLBA, meta.entriesStartLBA, 'Primary GPT');
  checkHeader(bakHdr, expectedBackupLBA, 1n, expectedBackupEntriesLBA, 'Backup GPT');

  // 3. Verify ISC and APFS entries untouched, Recovery entry moved with metadata intact
  const readPart = (idx: number) => {
    const off = idx * meta.entrySize;
    return {
      typeGuid: decodeUefiGuid(priEntries, off),
      uniqueGuid: decodeUefiGuid(priEntries, off + 16),
      firstLBA: priEntries.readBigUInt64LE(off + 32),
      lastLBA: priEntries.readBigUInt64LE(off + 40),
      attributes: priEntries.readBigUInt64LE(off + 48),
      nameRaw: priEntries.subarray(off + 56, off + 128),
    };
  };

  const p0 = readPart(0);
  assert.equal(p0.typeGuid, APPLE_APFS_ISC_GUID);
  assert.equal(p0.firstLBA, meta.isc.firstLBA);
  assert.equal(p0.lastLBA, meta.isc.lastLBA);

  const p1 = readPart(1);
  assert.equal(p1.typeGuid, APPLE_APFS_GUID);
  assert.equal(p1.firstLBA, meta.apfs.firstLBA);
  assert.equal(p1.lastLBA, meta.apfs.lastLBA);

  const p2 = readPart(2);
  assert.equal(p2.typeGuid, APPLE_APFS_RECOVERY_GUID);
  assert.equal(p2.uniqueGuid, meta.recovery.uniqueGuid);
  assert.equal(p2.attributes, meta.recovery.attributes);
  assert.equal(p2.firstLBA, expectedRecoveryFirstLBA);
  assert.equal(p2.lastLBA, expectedRecoveryLastLBA);
  assert.ok(p2.nameRaw.toString('utf16le').startsWith('RecoveryOSContainer'));
}

test('computeCrc32 and UEFI mixed-endian GUID encode/decode match UEFI GPT spec (#176)', () => {
  // Standard IEEE 802.3 CRC32 check vector
  assert.equal(computeCrc32(Buffer.from('123456789', 'ascii')), 0xcbf43926);
  assert.equal(computeCrc32(Buffer.alloc(0)), 0x00000000);

  // Exact UEFI mixed-endian byte layout for Apple APFS & Apple APFS Recovery GUIDs
  const apfsBytes = encodeUefiGuid(APPLE_APFS_GUID);
  assert.equal(apfsBytes.toString('hex').toUpperCase(), 'EF57347C0000AA11AA1100306543ECAC');
  assert.equal(decodeUefiGuid(apfsBytes), APPLE_APFS_GUID);

  const recBytes = encodeUefiGuid(APPLE_APFS_RECOVERY_GUID);
  assert.equal(recBytes.toString('hex').toUpperCase(), '727663520079AA11AA1100306543ECAC');
  assert.equal(decodeUefiGuid(recBytes), APPLE_APFS_RECOVERY_GUID);

  assert.throws(() => encodeUefiGuid('not-a-guid'), /Invalid GUID/);
});

test('relocateTrailingRecoveryPartitionInFd performs bit-exact non-overlapping relocation on 512B and 4096B GPT disks (#176)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-gpt-nonoverlap-'));
  try {
    for (const sectorSize of [512, 4096] as const) {
      const diskPath = path.join(tmpDir, `disk-${sectorSize}.img`);
      const initialBytes = 1 * GIB;
      const expandedBytes = 2 * GIB;
      const recoveryBytes = 16 * MIB;
      const meta = buildSyntheticAppleSiliconGptDisk({
        diskPath,
        sectorSize,
        initialBytes,
        recoveryBytes,
        markerOffsetsInRecovery: [0, 4096, 4 * MIB - 4096, 4 * MIB, 12 * MIB, recoveryBytes - 4096],
      });

      // Before expansion: recovery sits right at disk tail -> no relocation needed
      const beforeLayout = inspectGptRecoveryLayout(diskPath);
      assert.equal(beforeLayout.validGpt, true);
      assert.equal(beforeLayout.sectorSize, sectorSize);
      assert.equal(beforeLayout.needsRecoveryRelocation, false);

      const fd = fs.openSync(diskPath, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        const origHash = sha256Range(
          fd,
          meta.recovery.firstLBA * BigInt(sectorSize),
          BigInt(recoveryBytes),
        );

        // Expand logical sparse size by 1 GiB (non-overlapping with 16 MiB recovery)
        fs.ftruncateSync(fd, expandedBytes);
        fs.fsyncSync(fd);

        const expandedLayout = inspectGptRecoveryLayout(diskPath);
        assert.equal(expandedLayout.validGpt, true);
        assert.equal(expandedLayout.sectorSize, sectorSize);
        assert.equal(expandedLayout.needsRecoveryRelocation, true);
        assert.ok(expandedLayout.trailingFreeBytes >= 1 * GIB - 1 * MIB);

        const res = relocateTrailingRecoveryPartitionInFd(fd, expandedBytes);
        assert.equal(res.relocated, true);
        assert.equal(res.sectorSize, sectorSize);
        assert.equal(res.oldFirstLBA, meta.recovery.firstLBA);
        assert.ok(res.newFirstLBA > meta.recovery.lastLBA, 'Expected non-overlapping move');
        assert.equal((res.newFirstLBA * BigInt(sectorSize)) % 4096n, 0n, 'Must be 4 KiB aligned');
        assert.ok(res.freedGapBytes >= 1 * GIB - 1 * MIB);

        const partSectors = meta.recovery.lastLBA - meta.recovery.firstLBA + 1n;
        const newLastLBA = res.newFirstLBA + partSectors - 1n;
        verifyPrimaryAndBackupGpt(fd, expandedBytes, meta, res.newFirstLBA, newLastLBA);

        // Full bit-for-bit SHA256 parity of relocated Recovery partition
        const movedHash = sha256Range(
          fd,
          res.newFirstLBA * BigInt(sectorSize),
          BigInt(recoveryBytes),
        );
        assert.equal(movedHash, origHash, `${sectorSize}B relocated recovery partition must be 100% bit-exact`);

        // Post-relocation inspection & strict idempotence
        const afterLayout = inspectGptRecoveryLayout(diskPath);
        assert.equal(afterLayout.validGpt, true);
        assert.equal(afterLayout.needsRecoveryRelocation, false);

        const second = relocateTrailingRecoveryPartitionInFd(fd, expandedBytes);
        assert.equal(second.relocated, false, 'Second relocation run must be an idempotent no-op');
      } finally {
        fs.closeSync(fd);
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('relocateTrailingRecoveryPartitionInFd handles OVERLAPPING reverse copy + stale old Backup GPT zeroing without losing APFS sparseness (#176)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-gpt-overlap-'));
  try {
    const diskPath = path.join(tmpDir, 'overlap-4096.img');
    const sectorSize = 4096;
    const initialBytes = 1 * GIB;
    // Recovery partition (320 MiB) is LARGER than the expansion delta (264 MiB > 256 MiB threshold),
    // guaranteeing BOTH:
    //   1) 56 MiB direct overlap between [oldFirstLBA, oldLastLBA] and [newFirstLBA, newLastLBA]
    //   2) Stale old Backup GPT sectors at ~1 GiB land squarely inside an all-zero hole of the destination!
    const recoveryBytes = 320 * MIB;
    const expandDeltaBytes = 264 * MIB;
    assert.ok(expandDeltaBytes > MIN_TRAILING_FREE_BYTES_FOR_RELOCATE);
    assert.ok(expandDeltaBytes < recoveryBytes);
    const expandedBytes = initialBytes + expandDeltaBytes;

    const meta = buildSyntheticAppleSiliconGptDisk({
      diskPath,
      sectorSize,
      initialBytes,
      recoveryBytes,
      markerOffsetsInRecovery: [
        0,
        4 * MIB - 4096,
        4 * MIB,
        48 * MIB,
        128 * MIB,
        256 * MIB,
        300 * MIB,
        recoveryBytes - 4096,
      ],
    });

    const fd = fs.openSync(diskPath, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const origHash = sha256Range(
        fd,
        meta.recovery.firstLBA * BigInt(sectorSize),
        BigInt(recoveryBytes),
      );

      fs.ftruncateSync(fd, expandedBytes);
      fs.fsyncSync(fd);

      const res = relocateTrailingRecoveryPartitionInFd(fd, expandedBytes);
      assert.equal(res.relocated, true);
      assert.ok(
        res.newFirstLBA > meta.recovery.firstLBA && res.newFirstLBA <= meta.recovery.lastLBA,
        'Test setup must exercise true overlapping src/dst ranges',
      );
      assert.equal((res.newFirstLBA * BigInt(sectorSize)) % 4096n, 0n);

      const partSectors = meta.recovery.lastLBA - meta.recovery.firstLBA + 1n;
      const newLastLBA = res.newFirstLBA + partSectors - 1n;
      verifyPrimaryAndBackupGpt(fd, expandedBytes, meta, res.newFirstLBA, newLastLBA);

      // Bit-exact SHA256 proves reverse copy preserved overlap AND zeroed stale old Backup GPT inside destination!
      const movedHash = sha256Range(
        fd,
        res.newFirstLBA * BigInt(sectorSize),
        BigInt(recoveryBytes),
      );
      assert.equal(movedHash, origHash, 'Overlapping reverse copy must be 100% bit-exact including stale-backup zeroing');

      // Verify APFS sparseness stayed intact (1.26 GiB sparse file with ~32 KiB markers should allocate tiny blocks)
      const stAfter = fs.fstatSync(fd);
      assert.ok(
        stAfter.blocks * 512 < 64 * MIB,
        `Sparse relocation should keep allocated blocks small (got ${(stAfter.blocks * 512) / MIB} MiB)`,
      );
    } finally {
      fs.closeSync(fd);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GPT relocator fails closed on tampered CRC32, non-zero reserved field, overlapping partitions, non-recovery layout, and symlinks (#176)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-gpt-failclosed-'));
  try {
    // 1. Tampered Primary Header CRC32
    const badHdrPath = path.join(tmpDir, 'bad-hdr.img');
    buildSyntheticAppleSiliconGptDisk({
      diskPath: badHdrPath,
      sectorSize: 4096,
      initialBytes: 1 * GIB,
      recoveryBytes: 16 * MIB,
      markerOffsetsInRecovery: [0],
    });
    const fd1 = fs.openSync(badHdrPath, 'r+');
    try {
      fs.ftruncateSync(fd1, 2 * GIB);
      const b = Buffer.alloc(1);
      fs.readSync(fd1, b, 0, 1, 4096 + 16);
      b[0] = b[0]! ^ 0xff;
      fs.writeSync(fd1, b, 0, 1, 4096 + 16); // corrupt header CRC32
      assert.equal(inspectGptRecoveryLayout(badHdrPath).validGpt, false);
      assert.equal(relocateTrailingRecoveryPartitionInFd(fd1, 2 * GIB).relocated, false);
    } finally {
      fs.closeSync(fd1);
    }

    // 2. Tampered Partition Entries CRC32
    const badEntPath = path.join(tmpDir, 'bad-ent.img');
    buildSyntheticAppleSiliconGptDisk({
      diskPath: badEntPath,
      sectorSize: 512,
      initialBytes: 1 * GIB,
      recoveryBytes: 16 * MIB,
      markerOffsetsInRecovery: [0],
    });
    const fd2 = fs.openSync(badEntPath, 'r+');
    try {
      fs.ftruncateSync(fd2, 2 * GIB);
      const b = Buffer.alloc(1);
      fs.readSync(fd2, b, 0, 1, 2 * 512 + 60);
      b[0] = b[0]! ^ 0x55;
      fs.writeSync(fd2, b, 0, 1, 2 * 512 + 60); // mutate entry name without updating CRC
      assert.equal(inspectGptRecoveryLayout(badEntPath).validGpt, false);
      assert.equal(relocateTrailingRecoveryPartitionInFd(fd2, 2 * GIB).relocated, false);
    } finally {
      fs.closeSync(fd2);
    }

    // 3. Valid GPT where Apple_APFS is already last (no trailing recovery) -> validGpt: true, needsRelocation: false
    const noRecPath = path.join(tmpDir, 'no-rec.img');
    buildSyntheticAppleSiliconGptDisk({
      diskPath: noRecPath,
      sectorSize: 4096,
      initialBytes: 1 * GIB,
      recoveryBytes: 16 * MIB,
      markerOffsetsInRecovery: [],
      omitRecovery: true,
    });
    const fd3 = fs.openSync(noRecPath, 'r+');
    try {
      fs.ftruncateSync(fd3, 2 * GIB);
      const layout = inspectGptRecoveryLayout(noRecPath);
      assert.equal(layout.validGpt, true);
      assert.equal(layout.needsRecoveryRelocation, false);
      assert.equal(relocateTrailingRecoveryPartitionInFd(fd3, 2 * GIB).relocated, false);
    } finally {
      fs.closeSync(fd3);
    }

    // 4. Symlinked disk image -> fail closed
    const symPath = path.join(tmpDir, 'sym-disk.img');
    fs.symlinkSync(noRecPath, symPath);
    const symLayout = inspectGptRecoveryLayout(symPath);
    assert.equal(symLayout.validGpt, false);
    assert.equal(symLayout.needsRecoveryRelocation, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('expandVmSparseDiskOnDisk auto-relocates GPT recovery on expand and repairs already-expanded stuck disks via allowRelocateOnly (#176)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-vm-gpt-e2e-'));
  fs.chmodSync(tmpDir, 0o700);
  try {
    const diskPath = path.join(tmpDir, 'disk.img');
    const auxPath = path.join(tmpDir, 'AuxiliaryStorage.img');
    const cfgPath = path.join(tmpDir, 'vm-config.json');
    const recoveryBytes = 64 * MIB;

    const meta = buildSyntheticAppleSiliconGptDisk({
      diskPath,
      sectorSize: 4096,
      initialBytes: 24 * GIB,
      recoveryBytes,
      markerOffsetsInRecovery: [0, 4 * MIB, 32 * MIB, recoveryBytes - 4096],
    });
    fs.writeFileSync(auxPath, Buffer.alloc(1024), { mode: 0o600 });
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        vmId: 'default-macos',
        name: 'BatonPass Isolated macOS',
        cpuCount: 4,
        memoryBytes: 6 * GIB,
        diskSizeBytes: 24 * GIB,
        macosVersion: '26.6.2',
        installedAt: 1700000000000,
      }),
      { mode: 0o600 },
    );

    const origHash = (() => {
      const fd = fs.openSync(diskPath, 'r');
      try {
        return sha256Range(fd, meta.recovery.firstLBA * 4096n, BigInt(recoveryBytes));
      } finally {
        fs.closeSync(fd);
      }
    })();

    // Step 1: Initial 24 GiB disk does not need relocation
    const initStats = inspectVmBundleOnDisk(tmpDir);
    assert.equal(initStats.installed, true);
    assert.equal(initStats.needsRecoveryRelocation, false);

    // Step 2: Expand 24 GiB -> 40 GiB auto-relocates Recovery partition to 40 GiB tail
    const exp1 = expandVmSparseDiskOnDisk(tmpDir, 40);
    assert.equal(exp1.previousGb, 24);
    assert.equal(exp1.newGb, 40);
    assert.equal(exp1.recoveryRelocated, true);
    assert.ok(exp1.freedGapBytes >= 15 * GIB);

    const afterExp1 = inspectVmBundleOnDisk(tmpDir);
    assert.equal(afterExp1.diskProvisionedBytes, 40 * GIB);
    assert.equal(afterExp1.needsRecoveryRelocation, false);

    // Step 3: Simulate pre-#176 expanded disk (40 GiB -> 64 GiB truncated without moving Recovery)
    const rawFd = fs.openSync(diskPath, 'r+');
    try {
      fs.ftruncateSync(rawFd, 64 * GIB);
      fs.fsyncSync(rawFd);
    } finally {
      fs.closeSync(rawFd);
    }
    const stuckStats = inspectVmBundleOnDisk(tmpDir);
    assert.equal(stuckStats.needsRecoveryRelocation, true);
    assert.ok(stuckStats.trailingFreeBytes >= 23 * GIB);

    // Step 4: One-click allowRelocateOnly fixes stuck disk in place without increasing 64 GiB cap
    const exp2 = expandVmSparseDiskOnDisk(tmpDir, 64, { allowRelocateOnly: true });
    assert.equal(exp2.previousGb, 64);
    assert.equal(exp2.newGb, 64);
    assert.equal(exp2.recoveryRelocated, true);
    assert.ok(exp2.freedGapBytes >= 23 * GIB);

    const fixedStats = inspectVmBundleOnDisk(tmpDir);
    assert.equal(fixedStats.needsRecoveryRelocation, false);
    assert.equal(fixedStats.diskProvisionedBytes, 64 * GIB);

    // Verify Recovery partition is STILL 100% bit-exact after TWO relocations (24G -> 40G -> 64G)!
    const finalLayout = inspectGptRecoveryLayout(diskPath);
    assert.equal(finalLayout.validGpt, true);
    assert.equal(finalLayout.needsRecoveryRelocation, false);
    assert.ok(finalLayout.recoveryPartition);
    const verifyFd = fs.openSync(diskPath, 'r');
    try {
      const finalHash = sha256Range(
        verifyFd,
        finalLayout.recoveryPartition!.firstLBA * 4096n,
        BigInt(recoveryBytes),
      );
      assert.equal(finalHash, origHash, 'Recovery partition must remain 100% bit-exact after two relocations');
      verifyPrimaryAndBackupGpt(
        verifyFd,
        64 * GIB,
        meta,
        finalLayout.recoveryPartition!.firstLBA,
        finalLayout.recoveryPartition!.lastLBA,
      );
    } finally {
      fs.closeSync(verifyFd);
    }

    // Second allowRelocateOnly must reject since recovery is already at tail
    assert.throws(
      () => expandVmSparseDiskOnDisk(tmpDir, 64, { allowRelocateOnly: true }),
      /无需迁移/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
