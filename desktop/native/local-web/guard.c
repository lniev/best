// This object is linked into the one approved service. It neither resolves
// another program nor opens any network endpoint.
#include <errno.h>
#include <fcntl.h>
#include <mach-o/dyld.h>
#include <pthread.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <unistd.h>

extern int web_service_main(void);
extern int sandbox_check(pid_t, const char *, int, ...);

static pid_t owner;

static void *watch_owner(void *unused) {
    (void)unused;
    while (getppid() == owner)
        usleep(250000);
    _Exit(77);
}

static bool cap(int resource, rlim_t max) {
    struct rlimit old;
    if (getrlimit(resource, &old))
        return false;
    if (old.rlim_max < max)
        max = old.rlim_max;
    struct rlimit limit = {max, max};
    return setrlimit(resource, &limit) == 0;
}

int main(int argc, char **argv, char **env) {
    owner = getppid();
    if (argc != 1 || owner <= 1)
        return 70;
    const char *denied[] = {"network-outbound", "network-bind", "process-fork", "file-write-data"};
    for (size_t i = 0; i < sizeof denied / sizeof denied[0]; ++i)
        if (sandbox_check(getpid(), denied[i], 0) != 1)
            return 70;
    for (; *env; env++) {
        if (strcmp(*env, "LANG=C") && strcmp(*env, "NODE_V8_COVERAGE=") &&
            strcmp(*env, "__CF_USER_TEXT_ENCODING=0x0:0:0"))
            return 71;
    }
    int count = getdtablesize();
    if (count <= 3)
        return 72;
    for (int fd = 0; fd < 3; fd++) {
        struct stat st;
        if (fstat(fd, &st) || (!S_ISFIFO(st.st_mode) && !S_ISSOCK(st.st_mode)))
            return 72;
    }
    for (int fd = 3; fd < count; fd++)
        if (fcntl(fd, F_GETFD) != -1 || errno != EBADF)
            return 72;
    if (!cap(RLIMIT_CPU, 10) || !cap(RLIMIT_CORE, 0) || !cap(RLIMIT_FSIZE, 0) ||
        !cap(RLIMIT_NOFILE, 4))
        return 73;
    char path[4096];
    uint32_t size = sizeof path;
    if (_NSGetExecutablePath(path, &size) || strcmp(path, argv[0]))
        return 74;
    pthread_t watcher;
    if (pthread_create(&watcher, NULL, watch_owner, NULL) || pthread_detach(watcher))
        return 75;
    // Shared occupancy permits isolated views. Recovery requires an exclusive
    // probe on this exact inode after all known children have been reaped.
    int fd = open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
    if (fd != 3 || flock(fd, LOCK_SH | LOCK_NB) || getppid() != owner)
        return 76;
    return web_service_main();
}
