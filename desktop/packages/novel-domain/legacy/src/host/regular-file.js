import * as fs from 'node:fs'

/**
 * Read or inspect one regular file through an opened descriptor.
 *
 * POSIX uses `O_NOFOLLOW` so replacing the final path component with a symlink
 * between directory enumeration and open cannot redirect the read. Windows does
 * not expose that flag through Node; callers revalidate the full project path
 * immediately before calling this helper, and this helper then performs an
 * immediate `lstatSync` before opening. That narrows, but cannot atomically close,
 * the Windows reparse-point race. `fstatSync` verifies the opened descriptor on
 * every platform. The filesystem argument is an ordinary IO seam for deterministic
 * platform tests.
 *
 * @param {string} path - absolute file path.
 * @param {(file: {stamp: {mtimeMs: number, size: number, ino: number}, readText: () => string|null}) => unknown} use - consume the verified descriptor.
 * @param {typeof import('node:fs')} [filesystem] - filesystem operations, injectable for tests.
 * @returns {unknown|null} callback result, or `null` when the path is not a readable regular file.
 */
export function withRegularFileSync(path, use, filesystem = fs) {
  let descriptor
  let stamp
  try {
    const { O_RDONLY, O_NOFOLLOW } = filesystem.constants
    if (O_NOFOLLOW === undefined) {
      const pathStat = filesystem.lstatSync(path)
      if (!pathStat.isFile() || pathStat.isSymbolicLink()) return null
    }
    descriptor = filesystem.openSync(path, O_RDONLY | (O_NOFOLLOW ?? 0))
    const openedStat = filesystem.fstatSync(descriptor)
    if (!openedStat.isFile()) {
      closeDescriptor(filesystem, descriptor)
      return null
    }
    stamp = {
      mtimeMs: openedStat.mtimeMs,
      size: openedStat.size,
      ino: openedStat.ino,
    }
  } catch {
    if (descriptor !== undefined) closeDescriptor(filesystem, descriptor)
    return null
  }

  try {
    return use({
      stamp,
      readText() {
        try {
          return filesystem.readFileSync(descriptor, 'utf8')
        } catch {
          return null
        }
      },
    })
  } finally {
    closeDescriptor(filesystem, descriptor)
  }
}

/** @param {typeof fs} filesystem @param {number} descriptor */
function closeDescriptor(filesystem, descriptor) {
  try {
    filesystem.closeSync(descriptor)
  } catch {
    // Closing an already-released descriptor cannot change the read result.
  }
}
