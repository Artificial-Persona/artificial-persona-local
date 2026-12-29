import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, utimesSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * A lock file shared by every ap-local process that uses one data folder. Each AI app starts its own
 * `ap-local mcp`, and an atomic rename alone doesn't stop two of them from reading the same version of a
 * file and overwriting each other. Whoever changes a file holds the lock from the read to the write.
 *
 * Everything under a lock is synchronous, so it is held for milliseconds.
 */

const WAIT_MS = 10_000;
/** A lock this old is abandoned, even if its process id is in use: ids are reused after a restart. */
const ABANDONED_MS = 60_000;
/** A lock file without an owner: its process stopped between creating and filling it. */
const UNOWNED_MS = 5_000;

const held = new Map();
const HOST = os.hostname();

export class StoreBusyError extends Error {
  constructor(file, cause) {
    super(`Another app is still saving to this data folder, so nothing was saved. Try again. (Lock: ${file})`, { cause });
    this.name = "StoreBusyError";
    this.code = "STORE_BUSY";
  }
}

function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Windows reports a file that is just being deleted or read by another process this way. */
function isTransient(err) {
  return process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(err?.code);
}

/** Creates the lock file, or returns false when it is there already. */
function create(file, token) {
  let fd;
  try {
    fd = openSync(file, "wx", 0o600);
  } catch (err) {
    if (err?.code === "EEXIST" || isTransient(err)) return false;
    throw err;
  }
  try {
    writeSync(fd, JSON.stringify({ token, pid: process.pid, host: HOST }));
  } finally {
    closeSync(fd);
  }
  return true;
}

function readOwner(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function isAbandoned(file) {
  let age;
  try {
    age = Date.now() - statSync(file).mtimeMs;
  } catch {
    return false; // Released in the meantime.
  }
  if (age > ABANDONED_MS) return true;
  const owner = readOwner(file);
  if (!owner?.pid) return age > UNOWNED_MS;
  if (owner.host !== HOST) return false; // Another container or computer: its process ids mean nothing here.
  try {
    process.kill(owner.pid, 0);
    return false;
  } catch (err) {
    return err?.code === "ESRCH";
  }
}

function remove(file) {
  for (let attempt = 0; ; attempt++) {
    try {
      unlinkSync(file);
      return;
    } catch (err) {
      if (err?.code === "ENOENT") return;
      if (!isTransient(err) || attempt === 50) throw err;
      pause(5);
    }
  }
}

/**
 * Clears a lock whose process is gone. Only one process may do this at a time and it looks again first.
 * Otherwise two could find the same old lock, and the slower one would delete the lock the faster one just took.
 */
function clearAbandoned(file) {
  const breaker = `${file}.clearing`;
  if (!create(breaker, "")) {
    try {
      if (Date.now() - statSync(breaker).mtimeMs > ABANDONED_MS) remove(breaker);
    } catch {
      // Gone already.
    }
    return;
  }
  try {
    if (isAbandoned(file)) remove(file);
  } finally {
    remove(breaker);
  }
}

/** Runs `fn` while holding the lock `name` of a data folder. A nested call for the same lock just runs. */
export function withLock(dataDir, name, fn, { waitMs = WAIT_MS } = {}) {
  const dir = path.join(path.resolve(dataDir), ".locks");
  const file = path.join(dir, `${name}.lock`);
  if (held.has(file)) return fn();

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const token = randomBytes(12).toString("hex");
  const deadline = Date.now() + waitMs;
  while (!create(file, token)) {
    if (isAbandoned(file)) clearAbandoned(file);
    if (Date.now() > deadline) throw new StoreBusyError(file);
    pause(2 + Math.random() * 10);
  }
  held.set(file, token);
  try {
    return fn();
  } finally {
    held.delete(file);
    if (readOwner(file)?.token === token) remove(file);
  }
}

/** Keeps a long change, such as a large import, from looking abandoned. */
export function touchLocks() {
  const now = new Date();
  for (const file of held.keys()) {
    try {
      utimesSync(file, now, now);
    } catch {
      // The lock is only advisory here: the write itself goes on.
    }
  }
}
