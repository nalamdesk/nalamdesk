/**
 * Hands SQLite `PageFile`s as its disk. One connection opens a
 * file at a time, so there is nothing to lock.
 */
import type { Sqlite3 } from './load-sqlite';
import { NotReadYet } from './disk-file';
import { MemoryFile, PAGE_SIZE, PageFile } from './page-file';

export const VFS_NAME = 'nalamdesk-pages';

/** The files of one SQLite instance, by path. */
export type FileTable = Map<string, PageFile>;

const installed = new WeakMap<object, FileTable>();

export function installPageVfs(sqlite3: Sqlite3): FileTable {
    const existing = installed.get(sqlite3);
    if (existing) return existing;

    const { capi, wasm } = sqlite3;
    const files: FileTable = new Map();
    const handles = new Map<number, PageFile>();
    let temporary = 0;

    const io = new capi.sqlite3_io_methods();
    io.$iVersion = 1;
    const vfs = new capi.sqlite3_vfs();
    vfs.$iVersion = 2;
    vfs.$szOsFile = capi.sqlite3_file.structInfo.sizeof;
    vfs.$mxPathname = 512;
    vfs.$zName = wasm.allocCString(VFS_NAME);
    const system = new capi.sqlite3_vfs(capi.sqlite3_vfs_find(null));
    vfs.$xRandomness = system.$xRandomness;
    vfs.$xSleep = system.$xSleep;
    vfs.$xCurrentTime = system.$xCurrentTime;
    vfs.$xCurrentTimeInt64 = system.$xCurrentTimeInt64;

    const ioMethods = {
        xClose(file: number) { handles.delete(file); return 0; },
        xRead(file: number, out: number, count: number, offset: number | bigint) {
            const source = handles.get(file)!;
            const from = Number(offset);
            const to = Number(out);
            const have = Math.max(0, Math.min(count, source.size - from));
            const heap = wasm.heap8u();
            try {
                if (have > 0) source.read(heap.subarray(to, to + have), from);
            } catch (error) {
                if (!(error instanceof NotReadYet)) console.warn('[sealed] a page could not be read', error);
                return capi.SQLITE_IOERR_READ;
            }
            if (have === count) return 0;
            heap.fill(0, to + have, to + count);
            return capi.SQLITE_IOERR_SHORT_READ;
        },
        xWrite(file: number, source: number, count: number, offset: number | bigint) {
            try {
                handles.get(file)!.write(wasm.heap8u().subarray(Number(source), Number(source) + count), Number(offset));
                return 0;
            } catch {
                return capi.SQLITE_IOERR_WRITE; // out of memory
            }
        },
        xTruncate(file: number, size: number | bigint) {
            try {
                handles.get(file)!.truncate(Number(size));
                return 0;
            } catch {
                return capi.SQLITE_IOERR_TRUNCATE;
            }
        },
        xSync() { return 0; },
        xFileSize(file: number, out: number) { wasm.poke(out, BigInt(handles.get(file)!.size), 'i64'); return 0; },
        xLock() { return 0; },
        xUnlock() { return 0; },
        xCheckReservedLock(_file: number, out: number) { wasm.poke(out, 0, 'i32'); return 0; },
        xFileControl() { return capi.SQLITE_NOTFOUND; },
        xSectorSize() { return PAGE_SIZE; },
        xDeviceCharacteristics() { return 0; }
    };

    const vfsMethods = {
        xOpen(_vfs: number, name: number, file: number, flags: number, outFlags: number) {
            const path = name ? wasm.cstrToJs(name) : `temporary-${++temporary}`;
            let contents = files.get(path);
            if (!contents) {
                contents = new MemoryFile();
                if (name) files.set(path, contents);
            }
            handles.set(file, contents);
            const handle = new capi.sqlite3_file(file);
            handle.$pMethods = io.pointer;
            handle.dispose();
            if (outFlags) wasm.poke(outFlags, flags, 'i32');
            return 0;
        },
        xDelete(_vfs: number, name: number) { files.delete(wasm.cstrToJs(name)); return 0; },
        xAccess(_vfs: number, name: number, _flags: number, out: number) {
            wasm.poke(out, (files.get(wasm.cstrToJs(name))?.size ?? 0) > 0 ? 1 : 0, 'i32');
            return 0;
        },
        xFullPathname(_vfs: number, name: number, size: number, out: number) {
            return wasm.cstrncpy(out, name, size) < size ? 0 : capi.SQLITE_CANTOPEN;
        },
        xGetLastError() { return 0; }
    };

    sqlite3.vfs.installVfs({ io: { struct: io, methods: ioMethods }, vfs: { struct: vfs, methods: vfsMethods } });
    installed.set(sqlite3, files);
    return files;
}
