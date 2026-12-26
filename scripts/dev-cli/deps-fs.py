"""Directory operations missing from node:fs. Called with isolated Python."""
import ctypes
import errno
import fcntl
import os
import signal
import sys


def main(operation, source, target):
    if operation in ('read', 'write'):
        signal.alarm(60)
        fcntl.flock(3, fcntl.LOCK_SH if operation == 'read' else fcntl.LOCK_EX)
        return
    libc = ctypes.CDLL(None, use_errno=True)
    if sys.platform == 'darwin':
        if operation == 'clone':
            result = libc.clonefile(source, target, 0)
        else:
            # sys/stdio.h: RENAME_SWAP, RENAME_EXCL
            result = libc.renamex_np(source, target, {'swap': 2, 'publish': 4}[operation])
    elif sys.platform == 'linux':
        # AT_FDCWD and RENAME_EXCHANGE / RENAME_NOREPLACE, respectively.
        flag = {'swap': 2, 'publish': 1}[operation]
        result = libc.renameat2(-100, source, -100, target, flag)
    else:
        raise OSError(errno.ENOTSUP, os.strerror(errno.ENOTSUP))
    if result != 0:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))


if __name__ == '__main__':
    try:
        main(sys.argv[1], os.fsencode(sys.argv[2]), os.fsencode(sys.argv[3]))
    except FileExistsError:
        sys.exit(errno.EEXIST)
