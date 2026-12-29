// No path, command, requirement string or approval flag is accepted from JS.
#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#include <errno.h>
#include <fcntl.h>
#include <libproc.h>
#include <node_api.h>
#include <stdbool.h>
#include <stdint.h>
#include <string.h>
#include <sys/acl.h>
#include <sys/attr.h>
#include <sys/file.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <sys/vnode.h>
#include <unistd.h>
#if !defined(__arm64__)
#error native Apple Silicon builds only
#endif

#define APP "/Library/Best/Best.app"
#define MAIN APP "/Contents/MacOS/Best"
#define TOOL APP "/Contents/Helpers/BestReader"
#define BRIDGE APP "/Contents/Frameworks/BestReader.node"
extern int sandbox_check(pid_t, const char *, int, ...);

static bool main_process(void) {
    char name[PROC_PIDPATHINFO_MAXSIZE];
    struct statfs fs;
    return geteuid() != 0 && getuid() == geteuid() &&
           proc_pidpath(getpid(), name, sizeof name) > 0 && !strcmp(name, MAIN) &&
           !statfs(APP, &fs) && (fs.f_flags & MNT_LOCAL) && !strcmp(fs.f_fstypename, "apfs");
}

static bool team(napi_env env, napi_value value, char out[11]) {
    size_t size;
    if (napi_get_value_string_utf8(env, value, NULL, 0, &size) != napi_ok || size != 10 ||
        napi_get_value_string_utf8(env, value, out, 11, &size) != napi_ok || size != 10)
        return false;
    return strspn(out, "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789") == 10;
}

static bool hardened(SecStaticCodeRef code, bool helper, CFDataRef *cd) {
    CFDictionaryRef info = NULL;
    if (SecCodeCopySigningInformation(code, kSecCSSigningInformation, &info) != errSecSuccess)
        return false;
    CFNumberRef flags = CFDictionaryGetValue(info, kSecCodeInfoFlags);
    CFDataRef hash = CFDictionaryGetValue(info, kSecCodeInfoUnique);
    CFDictionaryRef rights = CFDictionaryGetValue(info, kSecCodeInfoEntitlementsDict);
    int bits = 0;
    bool ok = flags && CFGetTypeID(flags) == CFNumberGetTypeID() &&
              CFNumberGetValue(flags, kCFNumberIntType, &bits) &&
              (bits & kSecCodeSignatureRuntime) && !(bits & kSecCodeSignatureAdhoc) && hash &&
              CFGetTypeID(hash) == CFDataGetTypeID() && CFDataGetLength(hash) >= 20;
    if (rights && ok) {
        ok = CFGetTypeID(rights) == CFDictionaryGetTypeID() &&
             (!helper || !CFDictionaryGetCount(rights)) &&
             !CFDictionaryContainsKey(rights, CFSTR("com.apple.security.get-task-allow")) &&
             !CFDictionaryContainsKey(rights,
                                      CFSTR("com.apple.security.cs.disable-library-validation")) &&
             !CFDictionaryContainsKey(
                 rights, CFSTR("com.apple.security.cs.allow-dyld-environment-variables"));
    }
    if (ok && cd)
        *cd = CFRetain(hash);
    CFRelease(info);
    return ok;
}

static SecRequirementRef requirement(const char *identifier, const char *issuer) {
    CFStringRef text = CFStringCreateWithFormat(
        NULL, NULL,
        CFSTR("anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists "
              "and certificate leaf[field.1.2.840.113635.100.6.1.13] exists "
              "and certificate leaf[subject.OU] = \"%s\" and identifier \"%s\" and notarized"),
        issuer, identifier);
    SecRequirementRef req = NULL;
    if (!text)
        return NULL;
    OSStatus status = SecRequirementCreateWithString(text, 0, &req);
    CFRelease(text);
    return status == errSecSuccess ? req : NULL;
}

static bool verify(const char *path, const char *identifier, const char *issuer, SecCodeRef running,
                   bool nested) {
    CFURLRef url = CFURLCreateFromFileSystemRepresentation(NULL, (const UInt8 *)path,
                                                           (CFIndex)strlen(path), nested);
    SecRequirementRef req = requirement(identifier, issuer);
    SecStaticCodeRef disk = NULL;
    CFDataRef expected = NULL, actual = NULL;
    SecCSFlags flags = kSecCSStrictValidate | kSecCSCheckAllArchitectures | kSecCSNoNetworkAccess;
    if (nested)
        flags |= kSecCSCheckNestedCode;
    bool ok = req && url && SecStaticCodeCreateWithPath(url, 0, &disk) == errSecSuccess &&
              SecStaticCodeCheckValidity(disk, flags, req) == errSecSuccess &&
              hardened(disk, !nested, &expected);
    if (ok && running) {
        ok = SecCodeCheckValidity(running, kSecCSNoNetworkAccess, req) == errSecSuccess &&
             hardened((SecStaticCodeRef)running, !nested, &actual) && CFEqual(expected, actual);
    }
    if (actual)
        CFRelease(actual);
    if (expected)
        CFRelease(expected);
    if (disk)
        CFRelease(disk);
    if (req)
        CFRelease(req);
    if (url)
        CFRelease(url);
    return ok;
}

// A writable ACL can permit replacement even when POSIX mode bits do not.
static bool read_only_acl(const char *path) {
    acl_t acl = acl_get_link_np(path, ACL_TYPE_EXTENDED);
    if (!acl) {
        // macOS reports ENOENT both for a missing file and for no extended
        // ACL. Require a successful no-follow query of the existing object.
        if (errno != ENOENT)
            return false;
        struct attrlist list = {.bitmapcount = ATTR_BIT_MAP_COUNT,
                                .commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_OBJTYPE |
                                              ATTR_CMN_EXTENDED_SECURITY};
        struct {
            uint32_t length;
            attribute_set_t returned;
            uint32_t type;
            attrreference_t ref;
        } attrs = {0};
        return getattrlist(path, &list, &attrs, sizeof attrs, FSOPT_NOFOLLOW) == 0 &&
               (attrs.returned.commonattr & ATTR_CMN_OBJTYPE) &&
               (attrs.type == VREG || attrs.type == VDIR) &&
               !(attrs.returned.commonattr & ATTR_CMN_EXTENDED_SECURITY);
    }
    bool ok = false;
    acl_entry_t entry;
    for (int i = 0; i <= ACL_MAX_ENTRIES; i++) {
        if (acl_get_entry(acl, i, &entry) != 0) {
            ok = errno == EINVAL;
            break;
        }
        acl_tag_t tag;
        acl_permset_mask_t mask;
        if (acl_get_tag_type(entry, &tag) != 0 || acl_get_permset_mask_np(entry, &mask) != 0)
            break;
        if (tag == ACL_EXTENDED_DENY)
            continue;
        if (tag != ACL_EXTENDED_ALLOW ||
            (mask & (ACL_WRITE_DATA | ACL_DELETE | ACL_APPEND_DATA | ACL_DELETE_CHILD |
                     ACL_WRITE_ATTRIBUTES | ACL_WRITE_EXTATTRIBUTES | ACL_WRITE_SECURITY |
                     ACL_CHANGE_OWNER)))
            break;
    }
    acl_free(acl);
    return ok;
}

static bool protected_tree(void) {
    const char *paths[] = {"/Library",
                           "/Library/Best",
                           APP,
                           APP "/Contents",
                           APP "/Contents/MacOS",
                           APP "/Contents/Frameworks",
                           APP "/Contents/Helpers",
                           APP "/Contents/Resources",
                           APP "/Contents/Resources/app.asar",
                           MAIN,
                           BRIDGE,
                           TOOL};
    for (size_t i = 0; i < sizeof paths / sizeof paths[0]; ++i) {
        if (!read_only_acl(paths[i]))
            return false;
    }
    return true;
}

static bool trusted(const char *host, const char *reader) {
    SecCodeRef self = NULL;
    if (!main_process() || !protected_tree() || SecCodeCopySelf(0, &self) != errSecSuccess)
        return false;
    bool ok = verify(APP, "com.best.desktop", host, self, true) &&
              verify(BRIDGE, "com.best.desktop.reader-verifier", host, NULL, false) &&
              verify(TOOL, "com.best.desktop.reader", reader, NULL, false);
    CFRelease(self);
    return ok;
}

static bool lock_state(const char *image, bool held) {
    int fd = open(image, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
    if (fd < 0)
        return false;
    int result = flock(fd, LOCK_EX | LOCK_NB);
    bool ok = held ? (result != 0 && errno == EWOULDBLOCK) : (result == 0);
    return close(fd) == 0 && ok;
}

static bool idle(void) { return main_process() && lock_state(TOOL, false); }

// Wait only for the exact child returned on the same launch stack. Descriptor
// three is the reader's own locked image, opened after sandbox and limit checks.
static bool confined(pid_t pid, const char *image) {
    struct proc_bsdinfo info;
    struct vnode_fdinfowithpath data;
    char path[PROC_PIDPATHINFO_MAXSIZE];
    if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof info) != (int)sizeof info ||
        info.pbi_ppid != (uint32_t)getpid() || info.pbi_uid != getuid() ||
        proc_pidpath(pid, path, sizeof path) <= 0 || strcmp(path, image) ||
        proc_pidfdinfo(pid, 3, PROC_PIDFDVNODEPATHINFO, &data, sizeof data) != (int)sizeof data ||
        strcmp(data.pvip.vip_path, image) || !lock_state(image, true))
        return false;
    return sandbox_check(pid, "network-outbound", 0) == 1 &&
           sandbox_check(pid, "network-bind", 0) == 1 &&
           sandbox_check(pid, "process-fork", 0) == 1 &&
           sandbox_check(pid, "file-write-data", 0) == 1;
}

static bool child(pid_t pid, const char *issuer) {
    if (!main_process() || pid <= 1)
        return false;
    unsigned tries = 0;
    while (!confined(pid, TOOL)) {
        if (++tries >= 400)
            return false;
        usleep(2000);
    }
    CFNumberRef number = CFNumberCreate(NULL, kCFNumberIntType, &pid);
    if (!number)
        return false;
    const void *keys[] = {kSecGuestAttributePid}, *values[] = {number};
    CFDictionaryRef query = CFDictionaryCreate(
        NULL, keys, values, 1, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
    SecCodeRef guest = NULL;
    bool ok = query && SecCodeCopyGuestWithAttributes(NULL, query, 0, &guest) == errSecSuccess &&
              verify(TOOL, "com.best.desktop.reader", issuer, guest, false) && confined(pid, TOOL);
    if (guest)
        CFRelease(guest);
    if (query)
        CFRelease(query);
    CFRelease(number);
    return ok;
}

static napi_value boolean(napi_env env, bool ok) {
    napi_value v = NULL;
    napi_get_boolean(env, ok, &v);
    return v;
}
static napi_value check_release(napi_env env, napi_callback_info info) {
    napi_value args[2];
    char host[11], reader[11];
    size_t count = 2;
    return boolean(env, napi_get_cb_info(env, info, &count, args, NULL, NULL) == napi_ok &&
                            count == 2 && team(env, args[0], host) && team(env, args[1], reader) &&
                            trusted(host, reader));
}
static napi_value check_child(napi_env env, napi_callback_info info) {
    napi_value args[2];
    char reader[11];
    int32_t pid;
    size_t count = 2;
    return boolean(env, napi_get_cb_info(env, info, &count, args, NULL, NULL) == napi_ok &&
                            count == 2 && napi_get_value_int32(env, args[0], &pid) == napi_ok &&
                            team(env, args[1], reader) && child(pid, reader));
}
static napi_value check_idle(napi_env env, napi_callback_info info) {
    (void)info;
    return boolean(env, idle());
}
NAPI_MODULE_INIT() {
    const napi_property_descriptor methods[] = {
        {"verify", NULL, check_release, NULL, NULL, NULL, napi_default, NULL},
        {"accept", NULL, check_child, NULL, NULL, NULL, napi_default, NULL},
        {"idle", NULL, check_idle, NULL, NULL, NULL, napi_default, NULL},
    };
    if (napi_define_properties(env, exports, 3, methods) != napi_ok)
        return NULL;
    return exports;
}
