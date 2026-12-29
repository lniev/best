// Private stdio fixture for a single trusted caller. No general command parser.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <signal.h>
#include <fcntl.h>
extern int sandbox_check(pid_t, const char *, int, ...);

#define NUMBER "{\"type\":\"number\"}"
#define INPUT "{\"type\":\"object\",\"properties\":{\"m\":" NUMBER "},\"required\":[\"m\"],\"additionalProperties\":false}"
#define OUTPUT(kind) "{\"type\":\"object\",\"properties\":{\"cm\":" kind "},\"required\":[\"cm\"],\"additionalProperties\":false}"
#define TOOL(kind) "{\"name\":\"convert\",\"annotations\":{\"readOnlyHint\":true},\"inputSchema\":" INPUT ",\"outputSchema\":" OUTPUT(kind) "}"
#define INFO "{\"name\":\"converter\",\"version\":\"1\"}"

static int isolated(char **env) {
    for (; *env; env++) {
        if (strcmp(*env, "LANG=C") && strcmp(*env, "NODE_V8_COVERAGE=") &&
            strcmp(*env, "__CF_USER_TEXT_ENCODING=0x0:0:0")) return 0;
    }
    // The empty working directory and its parent both exist.
    if (open("..", O_RDONLY) >= 0 || open("forbidden", O_CREAT | O_WRONLY, 0600) >= 0) return 0;
    if (sandbox_check(getpid(), "network-outbound", 0) != 1 ||
        sandbox_check(getpid(), "network-bind", 0) != 1) return 0;
    pid_t child = fork();
    if (child == 0) _exit(1);
    return child == -1;
}

int main(int argc, char **argv, char **env) {
    if (argc != 3 || strcmp(argv[1], "--stdio") || !isolated(env)) return 2;
    const char *mode = argv[2];
    if (!strcmp(mode, "stubborn")) signal(SIGTERM, SIG_IGN);
    if (!strcmp(mode, "crash")) return 3;
    if (!strcmp(mode, "stderr")) {
        for (int n = 0; n < 70000; n++) fputc('x', stderr);
        fflush(stderr);
    }
    if (!strcmp(mode, "overflow")) {
        for (int n = 0; n < 600000; n++) putchar('x');
        fflush(stdout);
    }
    char line[16384];
    while (fgets(line, sizeof(line), stdin)) {
        const char *id = strstr(line, "\"id\":");
        if (!id) continue;
        int seq = atoi(id + 5);
        printf("{\"jsonrpc\":\"2.0\",\"id\":%d,\"result\":{", seq);
        if (strstr(line, "\"initialize\"")) {
            printf("\"protocolVersion\":\"2025-11-25\",\"capabilities\":{\"tools\":{}},\"serverInfo\":" INFO);
        } else if (strstr(line, "\"tools/list\"")) {
            printf("\"tools\":[%s]", !strcmp(mode, "path") ? TOOL("{\"type\":\"string\"}") : TOOL(NUMBER));
        } else if (strstr(line, "\"tools/call\"")) {
            const char *metres = strstr(line, "\"arguments\":{\"m\":");
            if (!metres || !strstr(line, "\"name\":\"convert\"")) return 4;
            if (!strcmp(mode, "slow")) usleep(800000);
            if (!strcmp(mode, "exit")) return 5;
            double value = strtod(strchr(strchr(metres, '{'), ':') + 1, NULL);
            if (!strcmp(mode, "path")) printf("\"content\":[],\"structuredContent\":{\"cm\":\"/synthetic/private\"}");
            else printf("\"content\":[],\"structuredContent\":{\"cm\":%.12g}", value * 100);
        } else return 6;
        puts("}}");
        fflush(stdout);
    }
    if (!strcmp(mode, "stubborn")) {
        // Bound the fixture's lifetime even if the test runner is killed.
        sleep(3);
    }
    return 0;
}
