/* Optional syscall count for a sync-scale fixture. One stderr line per sync of
 * an app or protocol SQLite file. Build with cc -O2 -dynamiclib on Darwin, or
 * cc -O2 -shared -fPIC -ldl on Linux. On Linux the same fixture hook counts
 * bytes sent and received through the socket APIs in shared memory. */
#ifndef __APPLE__
#define _GNU_SOURCE
#include <dlfcn.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <sys/socket.h>
#endif
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static void report(int fd, const char *call, int result) {
    char path[PATH_MAX];
#ifdef __APPLE__
    if (fcntl(fd, F_GETPATH, path) < 0) return;
#else
    char link[64];
    snprintf(link, sizeof(link), "/proc/self/fd/%d", fd);
    ssize_t size = readlink(link, path, sizeof(path) - 1);
    if (size < 0) return;
    path[size] = '\0';
#endif
    const char *leaf = strrchr(path, '/');
    if (leaf == NULL) return;
    if (!strncmp(leaf + 1, "krnl.db", 7) || !strncmp(leaf + 1, "sync.db", 7))
        dprintf(STDERR_FILENO, "M_SCALE_FSYNC %s %s %d\n", leaf + 1, call, result);
}

#ifdef __APPLE__
static int fixture_fsync(int fd) {
    int result = fsync(fd);
    int saved = errno;
    report(fd, "fsync", result);
    errno = saved;
    return result;
}

__attribute__((used, section("__DATA,__interpose")))
static const struct { const void *replacement; const void *original; } fixture_interpose = {
    (const void *)fixture_fsync, (const void *)fsync
};
#else
static int (*real_fsync)(int);
static int (*real_fdatasync)(int);
static ssize_t (*real_send)(int, const void *, size_t, int);
static ssize_t (*real_recv)(int, void *, size_t, int);
static ssize_t (*real_sendto)(int, const void *, size_t, int, const struct sockaddr *, socklen_t);
static ssize_t (*real_recvfrom)(int, void *, size_t, int, struct sockaddr *, socklen_t *);
static ssize_t (*real_sendmsg)(int, const struct msghdr *, int);
static ssize_t (*real_recvmsg)(int, struct msghdr *, int);
static int (*real_sendmmsg)(int, struct mmsghdr *, unsigned int, int);
static int (*real_recvmmsg)(int, struct mmsghdr *, unsigned int, int, struct timespec *);
static _Atomic uint64_t *network;

__attribute__((constructor))
static void fixture_init(void) {
    real_fsync = dlsym(RTLD_NEXT, "fsync");
    real_fdatasync = dlsym(RTLD_NEXT, "fdatasync");
    real_send = dlsym(RTLD_NEXT, "send");
    real_recv = dlsym(RTLD_NEXT, "recv");
    real_sendto = dlsym(RTLD_NEXT, "sendto");
    real_recvfrom = dlsym(RTLD_NEXT, "recvfrom");
    real_sendmsg = dlsym(RTLD_NEXT, "sendmsg");
    real_recvmsg = dlsym(RTLD_NEXT, "recvmsg");
    real_sendmmsg = dlsym(RTLD_NEXT, "sendmmsg");
    real_recvmmsg = dlsym(RTLD_NEXT, "recvmmsg");
    const char *path = getenv("KRNL_SCALE_NET_COUNTERS");
    if (!path) return;
    int fd = open(path, O_RDWR | O_CLOEXEC);
    if (fd == -1) return;
    void *map = mmap(NULL, 2 * sizeof(*network), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    close(fd);
    if (map != MAP_FAILED) network = map;
}

static void record_bytes(int received, ssize_t bytes) {
    if (network && bytes > 0) atomic_fetch_add_explicit(&network[received], (uint64_t)bytes, memory_order_relaxed);
}

ssize_t send(int fd, const void *data, size_t size, int flags) {
    ssize_t result = real_send(fd, data, size, flags);
    record_bytes(0, result);
    return result;
}

ssize_t recv(int fd, void *data, size_t size, int flags) {
    ssize_t result = real_recv(fd, data, size, flags);
    record_bytes(1, result);
    return result;
}

ssize_t sendto(int fd, const void *data, size_t size, int flags, const struct sockaddr *addr, socklen_t len) {
    ssize_t result = real_sendto(fd, data, size, flags, addr, len);
    record_bytes(0, result);
    return result;
}

ssize_t recvfrom(int fd, void *data, size_t size, int flags, struct sockaddr *addr, socklen_t *len) {
    ssize_t result = real_recvfrom(fd, data, size, flags, addr, len);
    record_bytes(1, result);
    return result;
}

ssize_t sendmsg(int fd, const struct msghdr *msg, int flags) {
    ssize_t result = real_sendmsg(fd, msg, flags);
    record_bytes(0, result);
    return result;
}

ssize_t recvmsg(int fd, struct msghdr *msg, int flags) {
    ssize_t result = real_recvmsg(fd, msg, flags);
    record_bytes(1, result);
    return result;
}

int sendmmsg(int fd, struct mmsghdr *msg, unsigned int count, int flags) {
    int result = real_sendmmsg(fd, msg, count, flags);
    for (int i = 0; i < result; ++i) record_bytes(0, msg[i].msg_len);
    return result;
}

int recvmmsg(int fd, struct mmsghdr *msg, unsigned int count, int flags, struct timespec *timeout) {
    int result = real_recvmmsg(fd, msg, count, flags, timeout);
    for (int i = 0; i < result; ++i) record_bytes(1, msg[i].msg_len);
    return result;
}

int fsync(int fd) {
    int result = real_fsync(fd);
    int saved = errno;
    report(fd, "fsync", result);
    errno = saved;
    return result;
}

int fdatasync(int fd) {
    int result = real_fdatasync(fd);
    int saved = errno;
    report(fd, "fdatasync", result);
    errno = saved;
    return result;
}
#endif
