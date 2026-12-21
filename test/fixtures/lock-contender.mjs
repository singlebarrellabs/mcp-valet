import fs from "node:fs";
import { acquireExclusiveLock } from "../../dist/daemon-control.js";

const file = process.env.LOCK_FILE;
const log = process.env.RESULT_LOG;
const append = (line) => fs.appendFileSync(log, `${line}\n`, { mode: 0o600 });
const lock = acquireExclusiveLock(file);
if (lock) {
  append(`winner ${process.pid}`);
  setTimeout(() => {
    lock.release();
    process.exit(0);
  }, 250);
} else {
  append(`loser ${process.pid}`);
  process.exit(2);
}
