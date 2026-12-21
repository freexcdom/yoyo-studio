// @effect-diagnostics nodeBuiltinImport:off -- node:sqlite and node:fs read external Antigravity logs without mutating them.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

// Cap snapshot copies of an active external WAL database so a runaway log cannot fill temp storage.
const MAX_WAL_SNAPSHOT_FILE_BYTES = 128 * 1024 * 1024;
// SQLite rollback journal header magic + page count live in the first 28 bytes; PERSIST zeroes them when inactive.
const SQLITE_ROLLBACK_JOURNAL_HEADER_BYTES = 28;
// Main SQLite header covers file change counter (bytes 24..27) and version-valid-for (bytes 92..95).
const SQLITE_MAIN_HEADER_BYTES = 96;
// SQLite WAL header (32 bytes) includes magic, checkpoint sequence, salt1 (16..19), salt2 (20..23), and checksums.
const SQLITE_WAL_HEADER_BYTES = 32;
const SQLITE_WAL_FRAME_HEADER_BYTES = 24;
const SQLITE_WAL_MAGIC_LE = 0x377f0682;
const SQLITE_WAL_MAGIC_BE = 0x377f0683;
const SQLITE_WAL_FORMAT_VERSION = 3007000;
const MAX_WAL_SNAPSHOT_ATTEMPTS = 2;

function walChecksumStep(
  view: DataView,
  offset: number,
  byteLength: number,
  initialS0: number,
  initialS1: number,
  littleEndian: boolean,
): readonly [number, number] {
  let s0 = initialS0 >>> 0;
  let s1 = initialS1 >>> 0;
  for (let index = offset; index < offset + byteLength; index += 8) {
    const x0 = view.getUint32(index, littleEndian);
    const x1 = view.getUint32(index + 4, littleEndian);
    s0 = (s0 + x0 + s1) >>> 0;
    s1 = (s1 + x1 + s0) >>> 0;
  }
  return [s0, s1] as const;
}

/**
 * Verifies a non-empty SQLite WAL snapshot's header and current-generation frame checksums in memory
 * so a corrupted WAL cannot make SQLite silently fall back to reading stale rows from the main DB.
 */
function verifyWalIntegrity(walBytes: Uint8Array, file: string): void {
  if (walBytes.byteLength < SQLITE_WAL_HEADER_BYTES) {
    throw new Error(
      `Antigravity SQLite WAL header is truncated (${walBytes.byteLength} B): ${file}`,
    );
  }
  const view = new DataView(walBytes.buffer, walBytes.byteOffset, walBytes.byteLength);
  const magic = view.getUint32(0, false);
  let littleEndian: boolean;
  if (magic === SQLITE_WAL_MAGIC_LE) {
    littleEndian = true;
  } else if (magic === SQLITE_WAL_MAGIC_BE) {
    littleEndian = false;
  } else {
    throw new Error(`Antigravity SQLite WAL has invalid magic 0x${magic.toString(16)}: ${file}`);
  }
  const formatVersion = view.getUint32(4, false);
  if (formatVersion !== SQLITE_WAL_FORMAT_VERSION) {
    throw new Error(`Antigravity SQLite WAL has unsupported format ${formatVersion}: ${file}`);
  }
  const pageSize = view.getUint32(8, false);
  if (pageSize < 512 || pageSize > 65_536 || (pageSize & (pageSize - 1)) !== 0) {
    throw new Error(`Antigravity SQLite WAL has invalid page size ${pageSize}: ${file}`);
  }
  const expectedHdrS0 = view.getUint32(24, false);
  const expectedHdrS1 = view.getUint32(28, false);
  const [hdrS0, hdrS1] = walChecksumStep(view, 0, 24, 0, 0, littleEndian);
  if (hdrS0 !== expectedHdrS0 || hdrS1 !== expectedHdrS1) {
    throw new Error(`Antigravity SQLite WAL header checksum mismatch: ${file}`);
  }

  const frameSize = SQLITE_WAL_FRAME_HEADER_BYTES + pageSize;
  const framesByteLength = walBytes.byteLength - SQLITE_WAL_HEADER_BYTES;
  if (framesByteLength % frameSize !== 0) {
    throw new Error(
      `Antigravity SQLite WAL frame region is truncated (${framesByteLength} B for frameSize=${frameSize}): ${file}`,
    );
  }
  const checkpointSequence = view.getUint32(12, false);
  const headerSalt1 = view.getUint32(16, false);
  const headerSalt2 = view.getUint32(20, false);
  let s0 = hdrS0;
  let s1 = hdrS1;
  let inOldTail = false;
  let checkedFirstMismatchChecksum = false;
  for (
    let frameOffset = SQLITE_WAL_HEADER_BYTES, frameIndex = 0;
    frameOffset < walBytes.byteLength;
    frameOffset += frameSize, frameIndex += 1
  ) {
    const frameSalt1 = view.getUint32(frameOffset + 8, false);
    const frameSalt2 = view.getUint32(frameOffset + 12, false);
    const salt1Matches = frameSalt1 === headerSalt1;
    const salt2Matches = frameSalt2 === headerSalt2;
    if (salt1Matches !== salt2Matches) {
      throw new Error(
        `Antigravity SQLite WAL frame ${frameIndex} has half-matching salt at offset ${frameOffset}: ${file}`,
      );
    }
    if (salt1Matches && salt2Matches) {
      if (inOldTail) {
        throw new Error(
          `Antigravity SQLite WAL frame ${frameIndex} matched current salt after an earlier mismatch at offset ${frameOffset}: ${file}`,
        );
      }
      [s0, s1] = walChecksumStep(view, frameOffset, 8, s0, s1, littleEndian);
      [s0, s1] = walChecksumStep(
        view,
        frameOffset + SQLITE_WAL_FRAME_HEADER_BYTES,
        pageSize,
        s0,
        s1,
        littleEndian,
      );
      const expectedS0 = view.getUint32(frameOffset + 16, false);
      const expectedS1 = view.getUint32(frameOffset + 20, false);
      if (s0 !== expectedS0 || s1 !== expectedS1) {
        throw new Error(
          `Antigravity SQLite WAL frame ${frameIndex} checksum mismatch at offset ${frameOffset}: ${file}`,
        );
      }
      continue;
    }

    if (checkpointSequence === 0 && frameIndex === 0) {
      throw new Error(
        `Antigravity SQLite WAL frame 0 salt mismatch while checkpointSequence is 0: ${file}`,
      );
    }
    // Frame checksums exclude salt bytes: if the first mismatched frame chains off the current
    // running checksum, it was written in this generation with corrupted salt bytes.
    if (!checkedFirstMismatchChecksum) {
      checkedFirstMismatchChecksum = true;
      const [probeS0, probeS1] = walChecksumStep(view, frameOffset, 8, s0, s1, littleEndian);
      const [finalProbeS0, finalProbeS1] = walChecksumStep(
        view,
        frameOffset + SQLITE_WAL_FRAME_HEADER_BYTES,
        pageSize,
        probeS0,
        probeS1,
        littleEndian,
      );
      const expectedS0 = view.getUint32(frameOffset + 16, false);
      const expectedS1 = view.getUint32(frameOffset + 20, false);
      if (finalProbeS0 === expectedS0 && finalProbeS1 === expectedS1) {
        throw new Error(
          `Antigravity SQLite WAL frame ${frameIndex} checksum chains from current generation despite salt mismatch at offset ${frameOffset}: ${file}`,
        );
      }
    }
    inOldTail = true;
  }
}

function statNonLinkedFile(filePath: string): NodeFS.Stats | undefined {
  try {
    const stat = NodeFS.lstatSync(filePath);
    if (!stat.isFile()) {
      throw new Error(`Refusing to read non-regular SQLite file: ${filePath}`);
    }
    return stat;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

function readHeaderBytes(filePath: string, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0);
  const buffer = Buffer.alloc(length);
  const fd = NodeFS.openSync(filePath, "r");
  try {
    const bytesRead = NodeFS.readSync(fd, buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    NodeFS.closeSync(fd);
  }
}

interface MainDbFingerprint {
  readonly size: number;
  readonly mtimeMs: number;
  readonly changeCounter: Buffer;
  readonly versionValidFor: Buffer;
}

interface WalFingerprint {
  readonly size: number;
  readonly mtimeMs: number;
  readonly header: Buffer;
}

function readMainDbFingerprint(filePath: string): MainDbFingerprint {
  const stat = statNonLinkedFile(filePath);
  if (stat === undefined) {
    throw new Error(`Antigravity SQLite database is missing: ${filePath}`);
  }
  const header = readHeaderBytes(filePath, Math.min(SQLITE_MAIN_HEADER_BYTES, stat.size));
  return {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    changeCounter: Buffer.from(header.subarray(24, 28)),
    versionValidFor: Buffer.from(header.subarray(92, 96)),
  };
}

function mainFingerprintsEqual(left: MainDbFingerprint, right: MainDbFingerprint): boolean {
  return (
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.changeCounter.equals(right.changeCounter) &&
    left.versionValidFor.equals(right.versionValidFor)
  );
}

function readWalFingerprint(walPath: string): WalFingerprint | undefined {
  const stat = statNonLinkedFile(walPath);
  if (stat === undefined) return undefined;
  const header = readHeaderBytes(walPath, Math.min(SQLITE_WAL_HEADER_BYTES, stat.size));
  return {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    header: Buffer.from(header),
  };
}

function walFingerprintsEqual(left: WalFingerprint, right: WalFingerprint): boolean {
  return (
    left.size === right.size && left.mtimeMs === right.mtimeMs && left.header.equals(right.header)
  );
}

/**
 * Returns true when a rollback `-journal` has any non-zero byte in its header (active/hot journal),
 * meaning the main DB may hold uncommitted cache-spilled pages that `immutable=1` would misread.
 */
function hasActiveRollbackJournal(journalPath: string): boolean {
  const journalStat = statNonLinkedFile(journalPath);
  if (journalStat === undefined || journalStat.size === 0) return false;
  const header = readHeaderBytes(
    journalPath,
    Math.min(SQLITE_ROLLBACK_JOURNAL_HEADER_BYTES, journalStat.size),
  );
  for (let index = 0; index < header.length; index += 1) {
    if (header[index] !== 0) return true;
  }
  return false;
}

/**
 * Reads an external SQLite database without ever creating, modifying, or checkpointing `-wal`/`-shm`
 * in the source directory (including on Windows where plain `{ readOnly: true }` touches WAL sidecars).
 */
export function withAntigravitySqliteReadOnly<A>(
  file: string,
  read: (database: NodeSqlite.DatabaseSync) => A,
  options?: { readonly onAfterMainCopy?: () => void },
): A {
  const walPath = `${file}-wal`;
  const journalPath = `${file}-journal`;

  for (let attempt = 0; attempt < MAX_WAL_SNAPSHOT_ATTEMPTS; attempt += 1) {
    const walBefore = readWalFingerprint(walPath);
    if (walBefore === undefined || walBefore.size === 0) {
      if (hasActiveRollbackJournal(journalPath)) {
        throw new Error(`Refusing immutable read while rollback journal is active: ${journalPath}`);
      }
      const mainBefore = readMainDbFingerprint(file);
      // immutable=1 guarantees SQLite never creates or touches -wal/-shm in the source directory.
      const uri = `${NodeURL.pathToFileURL(file).href}?mode=ro&immutable=1`;
      const database = new NodeSqlite.DatabaseSync(uri, { readOnly: true });
      let result: A;
      try {
        result = read(database);
      } finally {
        database.close();
      }
      const walAfter = statNonLinkedFile(walPath);
      if ((walAfter !== undefined && walAfter.size > 0) || hasActiveRollbackJournal(journalPath)) {
        throw new Error(
          `Antigravity SQLite journal or WAL activated during immutable read: ${file}`,
        );
      }
      const mainAfter = readMainDbFingerprint(file);
      if (!mainFingerprintsEqual(mainBefore, mainAfter)) {
        throw new Error(`Antigravity SQLite database changed during immutable read: ${file}`);
      }
      return result;
    }

    if (hasActiveRollbackJournal(journalPath)) {
      throw new Error(`Refusing WAL snapshot while rollback journal is active: ${journalPath}`);
    }
    const mainBefore = readMainDbFingerprint(file);
    if (
      mainBefore.size > MAX_WAL_SNAPSHOT_FILE_BYTES ||
      walBefore.size > MAX_WAL_SNAPSHOT_FILE_BYTES
    ) {
      throw new Error(`Antigravity SQLite snapshot exceeds size cap: ${file}`);
    }
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agy-sqlite-ro-"));
    try {
      const tempDb = NodePath.join(tempDir, "snapshot.db");
      // Copy only main DB + -wal; never read or touch the source -shm file.
      NodeFS.copyFileSync(file, tempDb);
      options?.onAfterMainCopy?.();
      NodeFS.copyFileSync(walPath, `${tempDb}-wal`);
      const mainAfter = readMainDbFingerprint(file);
      const walAfter = readWalFingerprint(walPath);
      const consistent =
        !hasActiveRollbackJournal(journalPath) &&
        mainFingerprintsEqual(mainBefore, mainAfter) &&
        walAfter !== undefined &&
        walFingerprintsEqual(walBefore, walAfter);
      if (!consistent) {
        if (attempt + 1 < MAX_WAL_SNAPSHOT_ATTEMPTS) continue;
        throw new Error(`Antigravity SQLite WAL snapshot changed during copy: ${file}`);
      }
      verifyWalIntegrity(NodeFS.readFileSync(`${tempDb}-wal`), file);
      const database = new NodeSqlite.DatabaseSync(tempDb, { readOnly: true });
      try {
        database.exec("PRAGMA busy_timeout = 100");
        return read(database);
      } finally {
        database.close();
      }
    } finally {
      NodeFS.rmSync(tempDir, { recursive: true, force: true });
    }
  }
  throw new Error(`Antigravity SQLite WAL snapshot failed to stabilize: ${file}`);
}
