/**
 * Crash-safe file replacement for the store adapters (#403).
 *
 * writeFileAtomicSync(file, text) writes a temp beside the target, fsyncs it,
 * and renames it over the target. On this path readers see the old bytes or
 * the complete new bytes. Callers keep building the exact bytes and keep
 * their own mkdirSync. Previously in-place writers, and the auth store, opt
 * into the in-place fallback; other writers do not.
 *
 *   writeFileAtomicSync(file, JSON.stringify(record, null, "\t"));
 *   writeFileAtomicSync(AUTH_FILE, text, { mode: 0o600 }); // secrets
 *   removeLeftoverTemps(file); // after deleting `file`
 *
 * Limits:
 *  - The rename path protects against process interruption during writes.
 *    The folder is not fsynced: this is not a power-loss durability guarantee.
 *  - No locking: two writers of one file still race, and the last one wins.
 *  - Some targets can't be renamed over. A file bind-mounted on its own (Docker
 *    `./auth.json:/app/auth.json`) gives EBUSY or EXDEV; Windows refuses files
 *    another process holds open (antivirus, the Search indexer, backup tools)
 *    with EBUSY, EPERM or EACCES. The rename is retried for about 100 ms,
 *    blocking the thread (not for EXDEV, which waiting can't clear). If it
 *    still fails, only callers with allowInPlaceFallback save in place (the
 *    pre-#403 interruption risk), and never through a symlink.
 *    The fsynced temp stays until that write lands, and is kept if it fails
 *    midway. Other callers throw, leaving the old file untouched.
 *  - Rename replaces the named path, including a symlink, not its referent.
 *  - Crashes can leave `<file>.tmp-<uuid>` beside the target. Store listings
 *    only read names ending in .json or .md, so they skip it.
 *  - New files get `mode` (default 0o666 minus umask), not the old file's.
 */

import fs from "node:fs"; // default import on purpose: tests patch fs.renameSync on this object, namespace imports would not see it
import path from "node:path";
import { randomUUID } from "node:crypto";

const TEMP_MARKER = ".tmp-";
const RENAME_RETRY_MS = 100;

/** Replace `file` with `text` (UTF-8). Throws on failure, with the old file
 *  untouched, except when the in-place fallback fails midway: then the temp
 *  file beside it keeps the complete new bytes. */
export function writeFileAtomicSync(file: string, text: string, options?: { mode?: number; allowInPlaceFallback?: boolean }): void {
	const tmp = `${file}${TEMP_MARKER}${randomUUID()}`;
	let target: number;
	try {
		const fd = fs.openSync(tmp, "wx", options?.mode ?? 0o666);
		try {
			if (options?.mode !== undefined) fs.fchmodSync(fd, options.mode); // umask may have cleared bits of the create mode
			fs.writeFileSync(fd, text, "utf-8");
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		// `file` goes to renameSync exactly as given: test fault hooks match on it.
		if (renameRetryingSync(tmp, file, options?.allowInPlaceFallback ?? false)) return;
		target = fs.openSync(file, "w", options?.mode ?? 0o666); // can't be replaced: save in place, as before #403
	} catch (error) {
		removeTemp(tmp); // the target was not touched
		throw error;
	}
	try {
		if (options?.mode !== undefined) tightenMode(target, options.mode, file); // an existing file keeps its old mode otherwise
		fs.writeFileSync(target, text, "utf-8"); // if this fails, the temp is kept: it is the only complete copy
	} finally {
		fs.closeSync(target);
	}
	console.warn(`[store] ${file} is held open or mounted and can't be replaced; saved it in place`);
	removeTemp(tmp);
}

/** Delete temp files that crashes left beside `file`. Call it after deleting `file`,
 *  or leftovers would keep the deleted record's newest bytes on disk. */
export function removeLeftoverTemps(file: string): void {
	const prefix = `${path.basename(file)}${TEMP_MARKER}`;
	let names: string[];
	try {
		names = fs.readdirSync(path.dirname(file));
	} catch (error) {
		// No folder means no leftovers. Anything else is reported, not thrown:
		// the record itself is already deleted.
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn(`[store] could not look for temp files beside ${file}:`, error);
		return;
	}
	for (const name of names) if (name.startsWith(prefix)) removeTemp(path.join(path.dirname(file), name));
}

/** True when the rename landed. False only when the caller allows the
 *  in-place fallback and the target can't be renamed over. */
function renameRetryingSync(tmp: string, file: string, allowInPlaceFallback: boolean): boolean {
	const deadline = Date.now() + RENAME_RETRY_MS;
	for (let delay = 5; ; delay = Math.min(delay * 2, 40)) {
		try {
			fs.renameSync(tmp, file);
			return true;
		} catch (error) {
			if (!isBlockedRename(error, file)) throw error;
			if ((error as NodeJS.ErrnoException).code === "EXDEV" || Date.now() >= deadline) {
				// Opening a symlink with "w" would truncate its referent instead of
				// replacing the named path. Retrying may succeed; fallback must not.
				if (allowInPlaceFallback && !fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
				throw error;
			}
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay); // sleep without spinning
		}
	}
}

/** Rename errors that a mount point (EBUSY, EXDEV) or, on Windows, a held
 *  handle (on the target, or on the fresh temp file when scanners open it)
 *  explains. Elsewhere EPERM and EACCES are real permission errors. Read-only
 *  files or folders at the target are never retried or saved around. */
function isBlockedRename(error: unknown, file: string): boolean {
	const code = (error as NodeJS.ErrnoException).code;
	const windowsHeld = process.platform === "win32" && (code === "EPERM" || code === "EACCES");
	if (code !== "EBUSY" && code !== "EXDEV" && !windowsHeld) return false;
	let stat: fs.Stats | undefined;
	try {
		stat = fs.statSync(file, { throwIfNoEntry: false });
	} catch {
		return false; // can't tell: report the rename error itself
	}
	if (!stat) return true; // no target yet: the handle is on the temp file
	return stat.isFile() && (stat.mode & 0o200) !== 0;
}

function tightenMode(fd: number, mode: number, file: string): void {
	try {
		fs.fchmodSync(fd, mode);
	} catch (error) {
		// Not the file's owner (some mounts). The bytes still have to be written: the file is already truncated.
		console.warn(`[store] could not set the permissions of ${file}; check them:`, (error as NodeJS.ErrnoException).code);
	}
}

function removeTemp(tmp: string): void {
	try {
		fs.unlinkSync(tmp); // not rmSync: on Node 25 for Windows it silently skips paths with non-ASCII characters
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn(`[store] could not remove temp file ${tmp}:`, error); // harmless: listings skip it
	}
}
