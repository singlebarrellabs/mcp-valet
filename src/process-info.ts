import { execFileSync } from "node:child_process";

export type ProcessInfo = {
  pid: number;
  pgid: number;
  command: string;
  startTime: string;
};

export const isPidAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export const getProcessInfo = (pid: number): ProcessInfo | null => {
  if (!isPidAlive(pid)) return null;
  try {
    const raw = execFileSync(
      "ps",
      ["-o", "pid=", "-o", "pgid=", "-o", "lstart=", "-o", "command=", "-p", String(pid)],
      { encoding: "utf8", timeout: 2000 },
    ).trim();
    if (!raw) return null;
    const match = raw.match(
      /^(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/,
    );
    if (!match) return null;
    return {
      pid: Number(match[1]),
      pgid: Number(match[2]),
      startTime: match[3].replace(/\s+/g, " "),
      command: match[4].trim(),
    };
  } catch {
    return null;
  }
};

export const processMatches = (recorded: {
  pid: number;
  pgid?: number;
  command: string;
  startedAt?: string;
  startTime?: string;
}): ProcessInfo | null => {
  const info = getProcessInfo(recorded.pid);
  if (!info) return null;
  if (recorded.pgid !== undefined && info.pgid !== recorded.pgid) return null;
  if (!recorded.command || info.command !== recorded.command) return null;
  const recordedStart = recorded.startedAt ?? recorded.startTime;
  if (!recordedStart || info.startTime !== recordedStart) return null;
  return info;
};

export const signalProcessGroup = (pid: number, pgid: number, signal: NodeJS.Signals): void => {
  try {
    if (pgid === pid && pgid > 1) process.kill(-pgid, signal);
    else process.kill(pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      /* already gone */
    }
  }
};
