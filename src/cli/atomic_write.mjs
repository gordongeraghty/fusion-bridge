import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

function lstatIfPresent(fsImpl, filePath) {
  try {
    return fsImpl.lstatSync(filePath);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

function unlinkIfPresent(fsImpl, filePath) {
  try {
    fsImpl.unlinkSync(filePath);
  } catch {
    // Ignore ENOENT or cleanup failure so the original write error surfaces.
  }
}

function chmodBestEffort(fsImpl, filePath, mode) {
  if (mode === null) {
    return;
  }
  try {
    fsImpl.chmodSync(filePath, mode);
  } catch {
    // Best-effort permission preservation across filesystems/OSes.
  }
}

function writeExclusiveTemp(fsImpl, tempPath, data, writeOpts, mode) {
  try {
    fsImpl.writeFileSync(tempPath, data, writeOpts);
  } catch (err) {
    if (!err || err.code !== "EEXIST") {
      unlinkIfPresent(fsImpl, tempPath);
    }
    throw err;
  }
  chmodBestEffort(fsImpl, tempPath, mode);
}

/**
 * Writes content to targetPath via a same-directory temp file and atomic rename.
 * Creates `${targetPath}.bak` only when targetPath already exists, preserving file mode where feasible.
 * Refuses symbolic links at targetPath or `${targetPath}.bak` and rolls back backup state on failure.
 * @param {string} targetPath
 * @param {string | Buffer} content
 * @param {{ encoding?: BufferEncoding, fsImpl?: typeof fs }} [options]
 * @returns {{ targetPath: string, backupPath: string | null }}
 */
export function writeFileAtomicWithBackup(targetPath, content, options = {}) {
  const encoding = options.encoding ?? "utf8";
  const fsImpl = options.fsImpl ?? fs;
  const resolvedTarget = path.resolve(targetPath);
  const backupCandidate = `${resolvedTarget}.bak`;
  const dir = path.dirname(resolvedTarget);
  fsImpl.mkdirSync(dir, { recursive: true });

  const targetLstat = lstatIfPresent(fsImpl, resolvedTarget);
  if (targetLstat?.isSymbolicLink()) {
    throw new Error(`Refusing to write through symbolic link: ${resolvedTarget}`);
  }
  const backupLstat = lstatIfPresent(fsImpl, backupCandidate);
  if (backupLstat?.isSymbolicLink()) {
    throw new Error(`Refusing to write backup through symbolic link: ${backupCandidate}`);
  }

  const existed = targetLstat !== null;
  const priorBackupExisted = backupLstat !== null;
  const mode = existed ? targetLstat.mode & 0o777 : null;
  const priorBackupMode = priorBackupExisted ? backupLstat.mode & 0o777 : null;

  const uniqueSuffix = `${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  const tmpPath = path.join(
    dir,
    `.${path.basename(resolvedTarget)}.${uniqueSuffix}.tmp`
  );
  const backupTmpPath = `${backupCandidate}.${uniqueSuffix}.tmp`;
  const prevBackupTmpPath = `${backupCandidate}.prev.${uniqueSuffix}.tmp`;

  let createdTmp = false;
  let createdBackupTmp = false;
  let createdPrevBackupTmp = false;
  let backupSwapped = false;
  let committed = false;
  let backupPath = null;

  try {
    const writeOpts = {
      flag: "wx",
      ...(Buffer.isBuffer(content) ? {} : { encoding }),
      ...(mode !== null ? { mode } : {}),
    };
    writeExclusiveTemp(fsImpl, tmpPath, content, writeOpts, mode);
    createdTmp = true;

    if (existed) {
      if (priorBackupExisted) {
        const priorBackupWriteOpts = {
          flag: "wx",
          ...(priorBackupMode !== null ? { mode: priorBackupMode } : {}),
        };
        writeExclusiveTemp(
          fsImpl,
          prevBackupTmpPath,
          fsImpl.readFileSync(backupCandidate),
          priorBackupWriteOpts,
          priorBackupMode
        );
        createdPrevBackupTmp = true;
      }

      const backupWriteOpts = {
        flag: "wx",
        ...(mode !== null ? { mode } : {}),
      };
      writeExclusiveTemp(
        fsImpl,
        backupTmpPath,
        fsImpl.readFileSync(resolvedTarget),
        backupWriteOpts,
        mode
      );
      createdBackupTmp = true;

      fsImpl.renameSync(backupTmpPath, backupCandidate);
      createdBackupTmp = false;
      backupSwapped = true;
      backupPath = backupCandidate;
    }

    fsImpl.renameSync(tmpPath, resolvedTarget);
    createdTmp = false;
    committed = true;
    return { targetPath: resolvedTarget, backupPath };
  } catch (err) {
    if (!committed && backupSwapped) {
      if (priorBackupExisted && createdPrevBackupTmp) {
        try {
          fsImpl.renameSync(prevBackupTmpPath, backupCandidate);
          createdPrevBackupTmp = false;
        } catch {
          try {
            if (!lstatIfPresent(fsImpl, backupCandidate)?.isSymbolicLink()) {
              fsImpl.writeFileSync(backupCandidate, fsImpl.readFileSync(prevBackupTmpPath));
              chmodBestEffort(fsImpl, backupCandidate, priorBackupMode);
            }
          } catch {
            // Preserve the original write error.
          }
        }
      } else if (!priorBackupExisted) {
        unlinkIfPresent(fsImpl, backupCandidate);
      }
    }
    throw err;
  } finally {
    if (createdTmp) {
      unlinkIfPresent(fsImpl, tmpPath);
    }
    if (createdBackupTmp) {
      unlinkIfPresent(fsImpl, backupTmpPath);
    }
    if (createdPrevBackupTmp) {
      unlinkIfPresent(fsImpl, prevBackupTmpPath);
    }
  }
}
