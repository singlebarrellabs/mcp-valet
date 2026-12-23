import fs from "node:fs";
import path from "node:path";
import { type Catalog, loadCatalog } from "./catalog.ts";
import { filterTools, loadConfig, serverHash, type ValetConfig } from "./config.ts";
import {
  PROTOCOL_VERSION,
  readJson,
  readMetadata,
  readRuntime,
  recordedLockOwnerAlive,
} from "./daemon-control.ts";
import { errorMessage } from "./errors.ts";
import { onboardingDoctorChecks } from "./onboarding.ts";
import {
  backupsDir,
  catalogPath,
  configDir,
  configPath,
  journalPath,
  oauthDir,
  oauthStatePath,
  onboardingLockPath,
  socketPath,
  stateDir,
} from "./paths.ts";
import { isPidAlive } from "./process-info.ts";

export type DoctorCheck = { name: string; ok: boolean; message?: string };

export type GatewayIssue = {
  server: string;
  tool?: string;
  name?: string;
  reason: string;
};

export type ServerStatus = {
  enabled: boolean;
  type: "local" | "remote";
  cachedTools: number;
  catalogFresh: boolean;
  loaded: boolean;
  initialized: boolean;
  inFlight: number;
  lastError: string | null;
  failures: number;
  parkedUntil: string | null;
};

export type StatusReport = {
  daemon: {
    pid: number | null;
    socket: string;
    protocol: number;
    version: string | null;
    running?: boolean;
    config: string;
    stateDir: string;
    catalog?: string;
  };
  servers: Record<string, ServerStatus>;
  gatewayIssues: GatewayIssue[];
};

export const offlineStatus = (): StatusReport => {
  let config: ValetConfig = { servers: {} };
  try {
    config = loadConfig();
  } catch {
    config = { servers: {} };
  }
  const catalog = loadCatalog();
  const servers: Record<string, ServerStatus> = {};
  for (const [name, serverConfig] of Object.entries(config.servers)) {
    const cached = catalog.servers[name];
    const fresh = Boolean(cached && cached.hash === serverHash(serverConfig));
    servers[name] = {
      enabled: serverConfig.enabled,
      type: serverConfig.type,
      cachedTools: fresh && cached ? cached.tools.length : 0,
      catalogFresh: fresh,
      loaded: false,
      initialized: false,
      inFlight: 0,
      lastError: null,
      failures: 0,
      parkedUntil: null,
    };
  }
  const issues: GatewayIssue[] = [];
  const names = new Map<string, Array<{ server: string; tool: string }>>();
  for (const [name, serverConfig] of Object.entries(config.servers)) {
    if (serverConfig.enabled === false) continue;
    const cached = catalog.servers[name];
    if (!cached || cached.hash !== serverHash(serverConfig)) continue;
    for (const tool of filterTools(cached.tools, serverConfig)) {
      const generated = `${name}__${tool.name}`;
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(generated)) {
        issues.push({
          server: name,
          tool: tool.name,
          name: generated,
          reason: "invalid gateway tool name",
        });
        continue;
      }
      const list = names.get(generated) ?? [];
      list.push({ server: name, tool: tool.name });
      names.set(generated, list);
    }
  }
  for (const [generated, list] of names) {
    if (list.length > 1) {
      for (const item of list) {
        issues.push({
          server: item.server,
          tool: item.tool,
          name: generated,
          reason: "colliding gateway tool name",
        });
      }
    }
  }
  const metadata = readMetadata();
  const running = Boolean(metadata && isPidAlive(metadata.pid));
  return {
    daemon: {
      pid: running && metadata ? metadata.pid : null,
      socket: socketPath(),
      protocol: PROTOCOL_VERSION,
      version: running && metadata ? metadata.version : null,
      running,
      config: configPath(),
      stateDir: stateDir(),
      catalog: catalogPath(),
    },
    servers,
    gatewayIssues: issues,
  };
};

export const localDoctorChecks = (): DoctorCheck[] => {
  const checks: DoctorCheck[] = [];
  try {
    const config = loadConfig();
    checks.push({
      name: "config",
      ok: true,
      message: `${Object.keys(config.servers).length} servers`,
    });
  } catch (error) {
    checks.push({ name: "config", ok: false, message: errorMessage(error) });
  }
  const checkDirMode = (name: string, dir: string): void => {
    try {
      const mode = fs.statSync(dir).mode & 0o777;
      checks.push({ name, ok: (mode & 0o077) === 0, message: `${mode.toString(8)} ${dir}` });
    } catch (error) {
      checks.push({ name, ok: false, message: errorMessage(error) });
    }
  };
  const checkFileMode = (name: string, file: string): void => {
    if (!fs.existsSync(file)) {
      checks.push({ name, ok: true, message: "missing (not created)" });
      return;
    }
    try {
      const mode = fs.statSync(file).mode & 0o777;
      checks.push({ name, ok: (mode & 0o077) === 0, message: `${mode.toString(8)} ${file}` });
    } catch (error) {
      checks.push({ name, ok: false, message: errorMessage(error) });
    }
  };
  checkDirMode("config-dir-mode", configDir());
  checkFileMode("config-mode", configPath());
  checkDirMode("state-dir-mode", stateDir());
  if (fs.existsSync(socketPath())) {
    try {
      const mode = fs.statSync(socketPath()).mode & 0o777;
      checks.push({
        name: "socket-mode",
        ok: (mode & ~0o600) === 0,
        message: `${mode.toString(8)} ${socketPath()}`,
      });
    } catch (error) {
      checks.push({ name: "socket-mode", ok: false, message: errorMessage(error) });
    }
  } else {
    checks.push({ name: "socket-mode", ok: false, message: `socket missing ${socketPath()}` });
  }
  const catalog: Catalog = loadCatalog();
  let config: ValetConfig = { servers: {} };
  try {
    config = loadConfig();
  } catch {
    config = { servers: {} };
  }
  const stale = Object.entries(catalog.servers).filter(([name, cached]) => {
    const serverConfig = config.servers[name];
    return !serverConfig || serverHash(serverConfig) !== cached.hash;
  });
  checks.push({
    name: "catalog-hash",
    ok: stale.length === 0,
    message: stale.length ? `stale entries: ${stale.map(([name]) => name).join(", ")}` : "fresh",
  });
  const runtime = readRuntime();
  const staleRuntime = Boolean(runtime && !isPidAlive(runtime.daemonPid));
  checks.push({
    name: "runtime-metadata",
    ok: !staleRuntime,
    message: staleRuntime ? "stale runtime.json from dead daemon" : "ok",
  });
  checks.push({
    name: "write-journal",
    ok: !fs.existsSync(journalPath()),
    message: fs.existsSync(journalPath())
      ? `interrupted onboarding transaction journal present: ${journalPath()}`
      : "none",
  });
  const lockFile = onboardingLockPath();
  if (fs.existsSync(lockFile)) {
    const owner = readJson<{ pid?: number; startedAt?: string; command?: string }>(lockFile);
    const live = recordedLockOwnerAlive(owner);
    checks.push({
      name: "onboarding-lock",
      ok: !live,
      message: live
        ? `live onboarding lock pid=${owner?.pid}`
        : "stale onboarding lock (next adopt/sync recovers)",
    });
  } else {
    checks.push({ name: "onboarding-lock", ok: true, message: "none" });
  }
  const configTarget = configPath();
  try {
    const lstat = fs.lstatSync(configTarget);
    if (lstat.isSymbolicLink()) {
      const real = fs.realpathSync(configTarget);
      const target = fs.statSync(real);
      checks.push({
        name: `config-target:${configTarget}`,
        ok: target.isFile() && target.nlink <= 1,
        message: `symlink -> ${real}${target.nlink > 1 ? ` hardlinked nlink=${target.nlink}` : ""}`,
      });
    } else {
      checks.push({
        name: `config-target:${configTarget}`,
        ok: lstat.isFile() && lstat.nlink <= 1,
        message: !lstat.isFile()
          ? "not a regular file"
          : lstat.nlink > 1
            ? `hardlinked nlink=${lstat.nlink}`
            : "regular file",
      });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      checks.push({
        name: `config-target:${configTarget}`,
        ok: false,
        message: errorMessage(error),
      });
    }
  }
  for (const check of onboardingDoctorChecks()) {
    if (["onboarding-lock", "write-journal", "backups"].includes(check.name)) continue;
    if (!checks.some((existing) => existing.name === check.name)) checks.push(check);
  }
  const bdir = backupsDir();
  if (fs.existsSync(bdir)) {
    const files = fs.readdirSync(bdir).filter((file) => file.endsWith(".bak"));
    let insecure = 0;
    for (const file of files) {
      try {
        if ((fs.statSync(path.join(bdir, file)).mode & 0o077) !== 0) insecure += 1;
      } catch {
        insecure += 1;
      }
    }
    const groups = new Map<string, number>();
    for (const file of files) {
      const parts = file.split(".");
      if (parts.length < 4) continue;
      const key = parts.slice(0, -3).join(".");
      groups.set(key, (groups.get(key) ?? 0) + 1);
    }
    const over = [...groups.entries()].filter(([, count]) => count > 10);
    checks.push({
      name: "backups",
      ok: insecure === 0 && over.length === 0,
      message:
        over.length > 0
          ? `retention exceeded: ${over.map(([key, count]) => `${key}=${count}`).join(", ")}`
          : `${files.length} backup files${insecure ? `, ${insecure} insecure` : ""}`,
    });
  } else {
    checks.push({ name: "backups", ok: true, message: "none" });
  }
  const odir = oauthDir();
  if (fs.existsSync(odir)) {
    try {
      const mode = fs.statSync(odir).mode & 0o777;
      checks.push({
        name: "oauth-dir-mode",
        ok: (mode & 0o077) === 0,
        message: `${mode.toString(8)} ${odir}`,
      });
    } catch (error) {
      checks.push({ name: "oauth-dir-mode", ok: false, message: errorMessage(error) });
    }
    for (const [name, serverConfig] of Object.entries(config.servers)) {
      if (serverConfig.type !== "remote" || !serverConfig.oauth) continue;
      const file = oauthStatePath(name);
      if (!fs.existsSync(file)) continue;
      try {
        const mode = fs.statSync(file).mode & 0o777;
        checks.push({
          name: `oauth-state:${name}`,
          ok: (mode & 0o077) === 0,
          message: `${mode.toString(8)} ${file}`,
        });
      } catch (error) {
        checks.push({ name: `oauth-state:${name}`, ok: false, message: errorMessage(error) });
      }
    }
  }
  return checks;
};
