import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const configPath = (): string =>
  process.env.MCP_VALET_CONFIG || path.join(os.homedir(), ".config", "mcp-valet", "config.jsonc");

export const stateDir = (): string =>
  process.env.MCP_VALET_STATE_DIR || path.join(os.homedir(), ".local", "state", "mcp-valet");

export const socketPath = (): string =>
  process.env.MCP_VALET_SOCKET || path.join(stateDir(), "valet-v1.sock");

export const daemonLockPath = (): string => path.join(stateDir(), "daemon.lock");
export const launchLockPath = (): string => path.join(stateDir(), "launch.lock");
export const onboardingLockPath = (): string => path.join(stateDir(), "onboarding.lock");
export const pidPath = (): string => path.join(stateDir(), "daemon.pid");
export const metadataPath = (): string => path.join(stateDir(), "daemon.json");
export const runtimePath = (): string => path.join(stateDir(), "runtime.json");
export const journalPath = (): string => path.join(stateDir(), "write-journal.json");
export const catalogPath = (): string => path.join(stateDir(), "catalog.json");
export const logPath = (): string => path.join(stateDir(), "daemon.log");
export const backupsDir = (): string => path.join(stateDir(), "backups");
export const oauthDir = (): string => path.join(stateDir(), "oauth");
export const oauthStatePath = (server: string): string => path.join(oauthDir(), `${server}.json`);

export const configDir = (): string => path.dirname(configPath());

export const ensurePrivateDir = (dir: string): void => {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const mode = fs.statSync(dir).mode & 0o777;
  if ((mode & 0o077) !== 0) {
    throw new Error(`directory ${dir} is not private (mode ${mode.toString(8)})`);
  }
};

export const ensureParentPrivate = (file: string): void => {
  ensurePrivateDir(path.dirname(file));
};
