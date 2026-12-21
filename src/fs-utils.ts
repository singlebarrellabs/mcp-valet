import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ensurePrivateDir } from "./paths.ts";

export const assertPrivateMode = (file: string, mode: number): void => {
  const actual = fs.statSync(file).mode & 0o777;
  if ((actual & ~mode) !== 0) {
    throw new Error(`${file} has insecure mode ${actual.toString(8)}`);
  }
};

export const chmodPrivate = (file: string, mode = 0o600): void => {
  fs.chmodSync(file, mode);
  assertPrivateMode(file, mode);
};

export const ensureDirExists = (dir: string): void => {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
};

export const writeFileAtomicTarget = (file: string, data: string | Buffer): void => {
  const dir = path.dirname(file);
  ensureDirExists(dir);
  const temp = path.join(
    dir,
    `.${path.basename(file)}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`,
  );
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    fs.chmodSync(temp, 0o600);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(temp, file);
    chmodPrivate(file, 0o600);
  } catch (error) {
    try {
      fs.unlinkSync(temp);
    } catch {
      /* temp may already be gone */
    }
    throw error;
  }
};

export const writeFileAtomicPrivate = (file: string, data: string | Buffer): void => {
  ensurePrivateDir(path.dirname(file));
  writeFileAtomicTarget(file, data);
};

export const writePrivateExclusive = (file: string, data: string | Buffer): void => {
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    fs.writeFileSync(fd, data);
    fs.chmodSync(file, 0o600);
  } finally {
    fs.closeSync(fd);
  }
};
