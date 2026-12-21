import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DaemonClient, sendRawDaemonRequest } from "./daemon-ipc.ts";
import { errorMessage, ValetError } from "./errors.ts";
import { chmodPrivate, writeFileAtomicPrivate, writePrivateExclusive } from "./fs-utils.ts";
import {
  daemonLockPath,
  ensurePrivateDir,
  launchLockPath,
  logPath,
  metadataPath,
  runtimePath,
  socketPath,
  stateDir,
} from "./paths.ts";
import { getProcessInfo, isPidAlive, processMatches, signalProcessGroup } from "./process-info.ts";

export const PROTOCOL_VERSION = 1;

export type DaemonMetadata = {
  pid: number;
  pgid?: number;
  command?: string;
  version: string;
  protocol: number;
  socket: string;
  startedAt: string;
};

export type RuntimeEntry = {
  server: string;
  key: string;
  pid: number;
  pgid: number;
  command: string;
  startedAt: string;
};

export type RuntimeFile = {
  daemonPid: number;
  entries: RuntimeEntry[];
};

export type PingResult = {
  ok: true;
  protocol: number;
  version: string;
  pid: number;
};

export const readJson = <T>(file: string): T | null => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
};

export const readMetadata = (): DaemonMetadata | null => readJson<DaemonMetadata>(metadataPath());

export const writeMetadata = (metadata: DaemonMetadata): void => {
  writeFileAtomicPrivate(metadataPath(), JSON.stringify(metadata, null, 2));
};

export const readRuntime = (): RuntimeFile | null => readJson<RuntimeFile>(runtimePath());

export const writeRuntime = (runtime: RuntimeFile): void => {
  writeFileAtomicPrivate(runtimePath(), JSON.stringify(runtime, null, 2));
};

export const pingDaemon = async (
  target = socketPath(),
  timeoutMs = 1000,
): Promise<PingResult | null> => {
  try {
    const response = await sendRawDaemonRequest(target, { id: 1, op: "ping" }, timeoutMs);
    if (!response?.result?.ok) return null;
    return response.result as PingResult;
  } catch {
    return null;
  }
};

const waitForLiveDaemon = async (
  target: string,
  timeoutMs: number,
  acceptedProtocol = PROTOCOL_VERSION,
): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ping = await pingDaemon(target, 500);
    if (ping?.protocol === acceptedProtocol) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
};

export const removeFileIfExists = (file: string): void => {
  try {
    fs.unlinkSync(file);
  } catch {
    /* already gone */
  }
};

export const shutdownOldDaemon = async (target: string): Promise<void> => {
  const metadata = readMetadata();
  if (!metadata) {
    if (fs.existsSync(target)) {
      throw new ValetError("MCP_DAEMON_INCOMPATIBLE", "old daemon socket has no metadata");
    }
    return;
  }
  if (metadata.socket !== target) return;
  if (!metadata.startedAt || !metadata.command) {
    throw new ValetError("MCP_DAEMON_INCOMPATIBLE", "old daemon identity is incomplete");
  }
  const liveInfo = getProcessInfo(metadata.pid);
  const verified = liveInfo
    ? processMatches({
        pid: metadata.pid,
        pgid: metadata.pgid,
        command: metadata.command,
        startedAt: metadata.startedAt,
      })
    : null;
  if (!liveInfo || !verified) {
    throw new ValetError("MCP_DAEMON_INCOMPATIBLE", "old daemon identity could not be verified");
  }
  try {
    await sendRawDaemonRequest(target, { id: 1, op: "shutdown" }, 1000);
  } catch {
    /* fall back to SIGTERM after identity check */
  }
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && isPidAlive(metadata.pid)) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (isPidAlive(metadata.pid)) {
    signalProcessGroup(liveInfo.pid, liveInfo.pgid, "SIGTERM");
    const hardDeadline = Date.now() + 3000;
    while (Date.now() < hardDeadline && isPidAlive(metadata.pid)) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  if (isPidAlive(metadata.pid)) {
    throw new ValetError(
      "MCP_DAEMON_INCOMPATIBLE",
      "old daemon did not exit after verified shutdown",
    );
  }
  removeFileIfExists(metadataPath());
  removeFileIfExists(target);
};

export const cleanupOrphanedUpstreams = async (): Promise<number> => {
  const runtime = readRuntime();
  if (!runtime || runtime.daemonPid === process.pid) return 0;
  if (isPidAlive(runtime.daemonPid)) return 0;
  let cleaned = 0;
  for (const entry of runtime.entries ?? []) {
    const info = processMatches({
      pid: entry.pid,
      pgid: entry.pgid,
      command: entry.command,
      startedAt: entry.startedAt,
    });
    if (!info) {
      try {
        fs.appendFileSync(
          logPath(),
          `${new Date().toISOString()} skipping unverifiable orphan pid=${entry.pid} server=${entry.server}\n`,
          { mode: 0o600 },
        );
        fs.chmodSync(logPath(), 0o600);
      } catch {
        /* logging is best effort */
      }
      continue;
    }
    signalProcessGroup(entry.pid, entry.pgid, "SIGTERM");
    const deadline = Date.now() + 500;
    while (Date.now() < deadline && isPidAlive(entry.pid)) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (isPidAlive(entry.pid)) signalProcessGroup(entry.pid, entry.pgid, "SIGKILL");
    cleaned += 1;
  }
  removeFileIfExists(runtimePath());
  return cleaned;
};

export type LockHandle = { file: string; release: () => void };

type LockRecord = {
  pid: number;
  startedAt: string;
  command: string;
  token: string;
};

const lockOwner = (): LockRecord => {
  const info = getProcessInfo(process.pid);
  return {
    pid: process.pid,
    startedAt: info?.startTime ?? "",
    command: info?.command ?? "",
    token: crypto.randomUUID(),
  };
};

export const recordedLockOwnerAlive = (
  owner: {
    pid?: number;
    startedAt?: string;
    command?: string;
  } | null,
): boolean => {
  if (!owner?.pid || !isPidAlive(owner.pid)) return false;
  if (owner.startedAt) {
    const info = getProcessInfo(owner.pid);
    if (!info) return isPidAlive(owner.pid);
    if (info.startTime !== owner.startedAt) return false;
    if (owner.command && info.command !== owner.command) return false;
  }
  return true;
};

const readLockHolder = (file: string): { record: LockRecord | null; live: boolean } => {
  if (!fs.existsSync(file)) return { record: null, live: false };
  const record = readJson<LockRecord>(file);
  if (record?.pid && Number.isInteger(record.pid) && record.pid > 1) {
    return { record, live: recordedLockOwnerAlive(record) };
  }
  // A file that cannot be parsed may be mid-creation by another process. Treat only
  // recently created unknown files as live; older corrupt locks are reclaimable.
  try {
    const age = Date.now() - fs.statSync(file).mtimeMs;
    if (age < 2000) return { record: null, live: true };
  } catch {
    /* file vanished */
  }
  return { record: null, live: false };
};

const syncSleep = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

const tryAcquireReclaimGuard = (file: string): string | null => {
  const guard = `${file}.reclaim`;
  try {
    fs.mkdirSync(guard, { mode: 0o700 });
    fs.chmodSync(guard, 0o700);
    return guard;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    try {
      const age = Date.now() - fs.statSync(guard).mtimeMs;
      if (age > 30_000) fs.rmdirSync(guard);
    } catch {
      /* guard changed or already gone */
    }
    return null;
  }
};

export const acquireExclusiveLock = (
  file: string,
  onLiveOwner?: (owner: { pid: number; startedAt?: string }) => never,
): LockHandle | null => {
  ensurePrivateDir(path.dirname(file));
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const owner = lockOwner();
    try {
      writePrivateExclusive(file, JSON.stringify(owner));
      return {
        file,
        release: () => {
          const current = readJson<LockRecord>(file);
          if (current?.token === owner.token) removeFileIfExists(file);
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const holder = readLockHolder(file);
      if (holder.live) {
        if (onLiveOwner && holder.record?.pid) {
          onLiveOwner({ pid: holder.record.pid, startedAt: holder.record.startedAt });
        }
        return null;
      }
      const guard = tryAcquireReclaimGuard(file);
      if (!guard) {
        syncSleep(10);
        continue;
      }
      try {
        const recheck = readLockHolder(file);
        if (recheck.live) {
          if (onLiveOwner && recheck.record?.pid) {
            onLiveOwner({ pid: recheck.record.pid, startedAt: recheck.record.startedAt });
          }
          return null;
        }
        removeFileIfExists(file);
      } finally {
        try {
          fs.rmdirSync(guard);
        } catch {
          /* guard already gone */
        }
      }
    }
  }
  return null;
};

const resolveCli = (): { path: string; args: string[] } => {
  const base = new URL(".", import.meta.url);
  const js = new URL("./cli.js", base);
  if (fs.existsSync(js)) return { path: decodeURIComponent(js.pathname), args: [] };
  const ts = new URL("./cli.ts", base);
  return {
    path: decodeURIComponent(ts.pathname),
    args: ["--experimental-strip-types", decodeURIComponent(ts.pathname)],
  };
};

const spawnDaemon = (): void => {
  const cli = resolveCli();
  const args = cli.args.length > 0 ? [...cli.args, "daemon"] : [cli.path, "daemon"];
  const child = spawn(process.execPath, args, {
    cwd: stateDir(),
    env: process.env,
    detached: true,
    stdio: "ignore",
  });
  child.unref();
};

const liveLockOwner = (file: string): { pid: number; startedAt?: string } | null => {
  const holder = readLockHolder(file);
  if (!holder.live) return null;
  return { pid: holder.record?.pid ?? 0, startedAt: holder.record?.startedAt };
};

export const ensureDaemon = async (timeoutMs = 5000): Promise<string> => {
  const target = socketPath();
  ensurePrivateDir(stateDir());
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const ping = await pingDaemon(target, 500);
    if (ping?.protocol === PROTOCOL_VERSION) return target;
    if (ping) {
      await shutdownOldDaemon(target);
      continue;
    }
    const held = liveLockOwner(launchLockPath()) ?? liveLockOwner(daemonLockPath());
    if (held) {
      const start = Date.now();
      let sawPing = false;
      while (Date.now() - start < 5000) {
        const probe = await pingDaemon(target, 300);
        if (probe) {
          sawPing = true;
          if (probe.protocol === PROTOCOL_VERSION) return target;
          await shutdownOldDaemon(target);
          break;
        }
        const stillHeld = liveLockOwner(daemonLockPath()) ?? liveLockOwner(launchLockPath());
        if (!stillHeld) break;
        await sleep(100);
      }
      if (!sawPing) {
        const probe = await pingDaemon(target, 300);
        if (probe?.protocol === PROTOCOL_VERSION) return target;
        if (probe) {
          await shutdownOldDaemon(target);
          continue;
        }
        if (liveLockOwner(daemonLockPath()) ?? liveLockOwner(launchLockPath())) {
          throw new ValetError(
            "MCP_DAEMON_UNRESPONSIVE",
            "another process holds the daemon lock but its socket did not open within 5 seconds",
          );
        }
        continue;
      }
      continue;
    }
    const launchLock = acquireExclusiveLock(launchLockPath());
    if (!launchLock) {
      if (await waitForLiveDaemon(target, timeoutMs)) return target;
      continue;
    }
    try {
      spawnDaemon();
      if (await waitForLiveDaemon(target, timeoutMs)) return target;
    } finally {
      launchLock.release();
    }
  }
  throw new ValetError("MCP_DAEMON_UNAVAILABLE", "valet daemon did not become available");
};

export const connectDaemon = async (): Promise<DaemonClient> => {
  const target = await ensureDaemon();
  const client = new DaemonClient(target);
  await client.connect();
  const ping = (await client.request("ping")) as PingResult;
  if (ping?.protocol !== PROTOCOL_VERSION) {
    client.close();
    throw new ValetError("MCP_DAEMON_INCOMPATIBLE", "connected daemon protocol mismatch");
  }
  return client;
};

export const runtimeAdd = (entry: RuntimeEntry): void => {
  const current = readRuntime();
  const entries = current?.entries ?? [];
  const next = entries.filter((item) => !(item.server === entry.server && item.key === entry.key));
  next.push(entry);
  writeRuntime({ daemonPid: process.pid, entries: next });
};

export const runtimeRemove = (server: string, key: string, pid?: number): void => {
  const current = readRuntime();
  if (!current) return;
  const entries = current.entries.filter((item) => {
    if (item.server !== server || item.key !== key) return true;
    if (pid !== undefined && item.pid !== pid) return true;
    return false;
  });
  writeRuntime({ daemonPid: process.pid, entries });
};

export const runtimeClear = (): void => {
  removeFileIfExists(runtimePath());
};

export const ownStartTime = (): string => getProcessInfo(process.pid)?.startTime ?? "";

export const lockPath = daemonLockPath;
export const verifyMetadataIdentity = (metadata: DaemonMetadata): boolean => {
  const info = getProcessInfo(metadata.pid);
  if (!info) return false;
  if (info.startTime !== metadata.startedAt) return false;
  if (metadata.pgid !== undefined && info.pgid !== metadata.pgid) return false;
  if (metadata.command !== undefined && info.command !== metadata.command) return false;
  return true;
};

export const ensureLockPrivate = (file: string): void => {
  chmodPrivate(file, 0o600);
};

export const describeError = errorMessage;
