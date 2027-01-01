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

// Makes `.bak` only if there is none, in one step, so two runs at once cannot both take it for theirs.
function copyIfAbsent(fsImpl, sourcePath, backupPath, mode) {
  try {
    fsImpl.copyFileSync(sourcePath, backupPath, fs.constants.COPYFILE_EXCL);
  } catch (err) {
    if (err?.code === "EEXIST") {
      return false;
    }
    throw err;
  }
  chmodBestEffort(fsImpl, backupPath, mode);
  return true;
}

// Windows refuses a rename for a moment while another run has the file open.
function renameWhenFree(fsImpl, from, to) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      fsImpl.renameSync(from, to);
      return;
    } catch (err) {
      if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(err?.code) || attempt >= 20) {
        throw err;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * attempt);
    }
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
 * With `keepFirstBackup`, an existing `.bak` stays as it is, and `.bak2` holds the version before this one.
 * In that mode `.bak` is created in one step that fails if it exists, and no backup is removed after a failed write.
 * For the settings files of other apps: the first `.bak` is the user's original, or a backup of their own.
 * Refuses symbolic links at targetPath or `${targetPath}.bak` and rolls back backup state on failure.
 * @param {string} targetPath
 * @param {string | Buffer} content
 * @param {{ encoding?: BufferEncoding, fsImpl?: typeof fs, keepFirstBackup?: boolean }} [options]
 * @returns {{ targetPath: string, backupPath: string | null }}
 */
export function writeFileAtomicWithBackup(targetPath, content, options = {}) {
  const encoding = options.encoding ?? "utf8";
  const fsImpl = options.fsImpl ?? fs;
  const resolvedTarget = path.resolve(targetPath);
  const keepFirst = Boolean(options.keepFirstBackup);
  // With keepFirstBackup, everything below the exclusive copy of `.bak` writes `.bak2`.
  const backupCandidate = `${resolvedTarget}${keepFirst ? ".bak2" : ".bak"}`;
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

    const madeFirst = existed && keepFirst && copyIfAbsent(fsImpl, resolvedTarget, `${resolvedTarget}.bak`, mode);
    if (madeFirst) {
      backupPath = `${resolvedTarget}.bak`;
    } else if (existed) {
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

      renameWhenFree(fsImpl, backupTmpPath, backupCandidate);
      createdBackupTmp = false;
      backupSwapped = true;
      backupPath = backupCandidate;
    }

    renameWhenFree(fsImpl, tmpPath, resolvedTarget);
    createdTmp = false;
    committed = true;
    return { targetPath: resolvedTarget, backupPath };
  } catch (err) {
    if (!committed && backupSwapped && !keepFirst) {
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
