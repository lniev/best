#import "Documents.h"
#include <fcntl.h>
#include <sys/attr.h>
#include <sys/event.h>
#include <sys/mount.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/xattr.h>
#include <unistd.h>

// Apply only on the thread actually doing I/O, including asynchronous pread.
// A lost policy or cleanup proof permanently retires this selection.
static BOOL localIO(BOOL *clean, BOOL (^work)(void)) {
  const int type = IOPOL_TYPE_VFS_MATERIALIZE_DATALESS_FILES, scope = IOPOL_SCOPE_THREAD;
  int old = getiopolicy_np(type, scope);
  if (old < 0 || setiopolicy_np(type, scope, IOPOL_MATERIALIZE_DATALESS_FILES_OFF)) return NO;
  BOOL ok = NO;
  @try {
    ok = getiopolicy_np(type, scope) == IOPOL_MATERIALIZE_DATALESS_FILES_OFF && work();
  } @finally {
    if (setiopolicy_np(type, scope, old) || getiopolicy_np(type, scope) != old) *clean = NO;
  }
  return ok && *clean;
}

static BOOL same(struct stat a, struct stat b) {
  return a.st_dev == b.st_dev && a.st_ino == b.st_ino;
}

static BOOL unchanged(struct stat a, struct stat b) {
  return same(a, b) && a.st_gen == b.st_gen && a.st_size == b.st_size && a.st_mode == b.st_mode &&
         a.st_nlink == b.st_nlink && a.st_flags == b.st_flags && a.st_uid == b.st_uid &&
         a.st_gid == b.st_gid && a.st_ctimespec.tv_sec == b.st_ctimespec.tv_sec &&
         a.st_ctimespec.tv_nsec == b.st_ctimespec.tv_nsec &&
         a.st_mtimespec.tv_sec == b.st_mtimespec.tv_sec &&
         a.st_mtimespec.tv_nsec == b.st_mtimespec.tv_nsec;
}

static BOOL localVolume(int fd) {
  struct statfs fs;
  return !fstatfs(fd, &fs) && (fs.f_flags & MNT_LOCAL) &&
         !(fs.f_flags & (MNT_AUTOMOUNTED | MNT_UNION)) && !strcmp(fs.f_fstypename, "apfs");
}

// Foundation may return no ubiquitous-item value on ordinary local files.
// Require affirmative kernel metadata for every directory, not a nil URL key.
static BOOL directDirectory(int fd) {
  struct attrlist request = {.bitmapcount = ATTR_BIT_MAP_COUNT,
                             .commonattr = ATTR_CMN_RETURNED_ATTRS,
                             .dirattr = ATTR_DIR_MOUNTSTATUS,
                             .forkattr = ATTR_CMNEXT_EXT_FLAGS};
  struct __attribute__((packed, aligned(4))) {
    uint32_t length;
    attribute_set_t returned;
    uint32_t mount;
    uint64_t flags;
  } result = {0};
  return fgetattrlist(fd, &request, &result, sizeof(result), FSOPT_ATTR_CMN_EXTENDED) == 0 &&
         result.length == sizeof(result) && (result.returned.dirattr & ATTR_DIR_MOUNTSTATUS) &&
         (result.returned.forkattr & ATTR_CMNEXT_EXT_FLAGS) &&
         !(result.mount & DIR_MNTSTATUS_TRIGGER) &&
         !(result.flags & (EF_IS_SYNC_ROOT | EF_IS_SYNTHETIC));
}

static NSString *pathOf(int fd) {
  char path[MAXPATHLEN];
  if (fcntl(fd, F_GETPATH, path) < 0) return nil;
  return [NSString stringWithUTF8String:path];
}

static BOOL sameName(NSString *a, NSString *b) {
  return a && b && [a caseInsensitiveCompare:b] == NSOrderedSame;
}

static BOOL safeName(NSString *name) {
  if (!name.length || [name isEqual:@"."] || [name isEqual:@".."] ||
      [name isEqual:@"..namedfork"] || [name containsString:@"/"] || [name containsString:@":"] ||
      [name rangeOfCharacterFromSet:NSCharacterSet.controlCharacterSet].location != NSNotFound)
    return NO;
  const char *bytes = name.fileSystemRepresentation;
  return bytes && [[[NSString stringWithUTF8String:bytes] precomposedStringWithCanonicalMapping]
                      isEqual:name.precomposedStringWithCanonicalMapping];
}

static BOOL plainFile(struct stat st) {
  return S_ISREG(st.st_mode) && st.st_nlink == 1 && st.st_size >= 0 && st.st_ino &&
         !(st.st_flags & SF_DATALESS);
}

static BOOL noAlias(int fd) {
  unsigned char attrs[32];
  ssize_t n = fgetxattr(fd, XATTR_FINDERINFO_NAME, attrs, sizeof(attrs), 0, 0);
  return n < 0 ? errno == ENOATTR : n == sizeof(attrs) && !(attrs[8] & 0x80);
}

static BOOL watch(int queue, int fd, unsigned int mask) {
  struct kevent event;
  EV_SET(&event, fd, EVFILT_VNODE, EV_ADD | EV_CLEAR, mask, 0, NULL);
  return kevent(queue, &event, 1, NULL, 0, NULL) == 0;
}

@interface BFFile : NSObject {
 @public
  int fd;
  int parent;
  int queue;
  struct stat identity;
  struct stat directory;
  NSString *path;
  BOOL clean;
  BOOL stale;
}
- (BOOL)hold:(NSURL *)url home:(NSString *)home limit:(size_t)limit;
- (BOOL)check;
- (BOOL)finish;
@end

@implementation BFFile
- (instancetype)init {
  if ((self = [super init])) {
    fd = parent = queue = -1;
    clean = YES;
  }
  return self;
}

- (BOOL)hold:(NSURL *)url home:(NSString *)home limit:(size_t)limit {
  path = [url.path copy];
  NSString *relative = [path substringFromIndex:home.length + 1];
  NSArray<NSString *> *parts = [relative componentsSeparatedByString:@"/"];
  for (NSString *name in parts)
    if (!safeName(name)) return NO;
  const int flags = O_RDONLY | O_NOFOLLOW_ANY | O_CLOEXEC | O_NONBLOCK | O_NOCTTY;
  parent = open(home.fileSystemRepresentation, flags | O_DIRECTORY);
  if (parent < 0 || !directDirectory(parent) || !localVolume(parent) || fstat(parent, &directory) ||
      ![pathOf(parent).precomposedStringWithCanonicalMapping
          isEqual:home.precomposedStringWithCanonicalMapping] ||
      (directory.st_flags & SF_DATALESS))
    return NO;
  // Never resolve user-supplied absolute paths or crawl a directory. Walk
  // one component at a time beneath the trusted home, on the same volume.
  for (NSUInteger i = 0; i < parts.count; i++) {
    const char *name = parts[i].fileSystemRepresentation;
    struct stat before;
    if (fstatat(parent, name, &before, AT_SYMLINK_NOFOLLOW) || before.st_dev != directory.st_dev ||
        (before.st_flags & SF_DATALESS))
      return NO;
    if (i + 1 == parts.count) {
      if (!plainFile(before) || (uint64_t)before.st_size > limit) return NO;
      fd = openat(parent, name, flags | O_RESOLVE_BENEATH | O_UNIQUE);
      if (fd < 0 || fstat(fd, &identity) || !unchanged(before, identity) || !localVolume(fd) ||
          !noAlias(fd))
        return NO;
    } else {
      if (!S_ISDIR(before.st_mode)) return NO;
      int next = openat(parent, name, flags | O_DIRECTORY | O_RESOLVE_BENEATH);
      if (next < 0) return NO;
      if (close(parent)) clean = NO;
      parent = next;
      if (!clean || fstat(parent, &directory) || !same(before, directory) ||
          !directDirectory(parent) || !localVolume(parent))
        return NO;
    }
  }
  if (![pathOf(fd).precomposedStringWithCanonicalMapping
          isEqual:path.precomposedStringWithCanonicalMapping])
    return NO;
  queue = kqueue();
  unsigned int moves = NOTE_RENAME | NOTE_DELETE | NOTE_REVOKE;
  if (queue < 0 || fcntl(queue, F_SETFD, FD_CLOEXEC) || !watch(queue, parent, moves) ||
      !watch(queue, fd, moves | NOTE_WRITE | NOTE_EXTEND | NOTE_LINK | NOTE_ATTRIB))
    return NO;
  return [self check];
}

- (BOOL)check {
  if (!clean || stale || queue < 0 || fd < 0 || parent < 0) return NO;
  struct stat now, location;
  struct kevent event;
  struct timespec zero = {0, 0};
  int flags = fcntl(fd, F_GETFL), descriptor = fcntl(fd, F_GETFD);
  if (flags < 0 || descriptor < 0 || (flags & O_ACCMODE) != O_RDONLY ||
      !(descriptor & FD_CLOEXEC) || !directDirectory(parent) || fstat(fd, &now) ||
      !unchanged(now, identity) ||
      ![pathOf(fd).precomposedStringWithCanonicalMapping
          isEqual:path.precomposedStringWithCanonicalMapping] ||
      fstatat(parent, path.lastPathComponent.fileSystemRepresentation, &location,
              AT_SYMLINK_NOFOLLOW) ||
      !unchanged(location, identity) || kevent(queue, NULL, 0, &event, 1, &zero) != 0)
    stale = YES;
  return !stale;
}

- (BOOL)finish {
  int *descriptors[] = {&queue, &fd, &parent};
  for (int i = 0; i < 3; i++) {
    int old = *descriptors[i];
    *descriptors[i] = -1;
    if (old >= 0 && close(old)) clean = NO;
  }
  path = nil;
  return clean;
}
- (void)dealloc {
  [self finish];
}
@end

@interface BFOriginals ()
- (instancetype)initWithFiles:(NSArray<BFFile *> *)files;
@end

@implementation BFOriginals {
  struct stat _files[2], _parents[2];
  NSString *_paths[2];
  BOOL _active;
}
- (instancetype)initWithFiles:(NSArray<BFFile *> *)files {
  if ((self = [super init])) {
    for (int i = 0; i < 2; i++) {
      _paths[i] = [files[i]->path copy];
      _files[i] = files[i]->identity;
      _parents[i] = files[i]->directory;
    }
    _active = YES;
  }
  return self;
}
- (void)invalidate {
  _active = NO;
  for (int i = 0; i < 2; i++) _paths[i] = nil;
  memset(_files, 0, sizeof(_files));
  memset(_parents, 0, sizeof(_parents));
}
- (BOOL)allowsParent:(int)parent name:(NSString *)name existing:(int)existing {
  if (!_active || !safeName(name) || existing < -1) return NO;
  struct stat dir, target;
  NSString *base = pathOf(parent);
  if (!base || fstat(parent, &dir) || !S_ISDIR(dir.st_mode) || !localVolume(parent) ||
      !directDirectory(parent) || (dir.st_flags & SF_DATALESS))
    return NO;
  if (existing >= 0 && (fstat(existing, &target) || !plainFile(target) || !localVolume(existing) ||
                        !noAlias(existing)))
    return NO;
  for (int i = 0; i < 2; i++) {
    if ((existing >= 0 && same(_files[i], target)) ||
        sameName([base stringByAppendingPathComponent:name], _paths[i]) ||
        (same(dir, _parents[i]) && sameName(name, _paths[i].lastPathComponent)))
      return NO;
  }
  return YES;
}
@end

@implementation BFDocuments {
  NSString *_home;
  NSArray<BFFile *> *_files;
  size_t _fileLimit, _inputLimit;
  NSUInteger _count;
  BOOL _confirmed, _clean, _ended;
}
- (instancetype)initWithHome:(NSString *)home
                   fileLimit:(size_t)fileLimit
                  inputLimit:(size_t)inputLimit {
  if ((self = [super init])) {
    _home = [home copy];
    _fileLimit = fileLimit;
    _inputLimit = inputLimit;
    _files = @[ [BFFile new], [BFFile new] ];
    _clean = YES;
  }
  return self;
}
- (NSString *)home {
  return _home;
}
// AppKit can supply object references in the enablement and validation
// callbacks. Resolve only their current path, never aliases or symlinks.
- (NSURL *)panelPath:(NSURL *)url {
  if (_ended || !_clean || !url.isFileURL || url.host.length || url.user || url.password ||
      url.port || url.query || url.fragment)
    return nil;
  if (!url.isFileReferenceURL) return url;
  __block NSURL *path;
  BOOL ok = localIO(&_clean, ^BOOL {
    path = url.filePathURL;
    return path.isFileURL && !path.isFileReferenceURL && !path.host.length && !path.query &&
           !path.fragment;
  });
  return ok ? path : nil;
}

// Resolve a fresh reference from the pinned path, not from a possibly
// cached callback URL. Recheck the descriptor after that lookup.
- (BOOL)matchesReference:(NSURL *)url file:(BFFile *)file {
  if (!url.isFileReferenceURL) return YES;
  NSURL *fresh = [NSURL fileURLWithPath:file->path isDirectory:NO].fileReferenceURL;
  return [fresh isEqual:url] && [file check];
}

- (BOOL)eligible:(NSURL *)url {
  url = [self panelPath:url];
  if (!url || !_home.isAbsolutePath || _home.length <= 1 ||
      ![url.path hasPrefix:[_home stringByAppendingString:@"/"]])
    return NO;
  NSString *relative = [url.path substringFromIndex:_home.length + 1];
  for (NSString *part in [relative componentsSeparatedByString:@"/"]) {
    if (!safeName(part)) return NO;
    NSString *component = part.lowercaseString;
    if ([@[ @"cloudstorage", @"mobile documents", @"fileprovider", @"icloud drive" ]
            containsObject:component] ||
        [component hasSuffix:@".icloud"])
      return NO;
  }
  return [@[ @"txt", @"md", @"markdown" ] containsObject:relative.pathExtension.lowercaseString];
}
- (BOOL)pin:(NSURL *)url role:(NSUInteger)role {
  if (_ended || !_clean || role != _count || role >= 2) return NO;
  NSURL *path = [self panelPath:url];
  if (!path || ![self eligible:path]) return NO;
  BFFile *file = _files[role];
  BOOL ok = localIO(&_clean, ^BOOL {
    if (![file hold:path home:self->_home limit:self->_fileLimit] || ![self matchesReference:url
                                                                                        file:file])
      return NO;
    if (role == 0) return (uint64_t)file->identity.st_size <= self->_inputLimit;
    BFFile *first = self->_files[0];
    return [first check] && !same(first->identity, file->identity) &&
           (uint64_t)file->identity.st_size <= self->_inputLimit - first->identity.st_size;
  });
  if (!ok) {
    [self close];
    return NO;
  }
  _count++;
  return YES;
}
- (NSString *)display:(NSUInteger)role {
  return role < _count && !_ended ? [_files[role]->path substringFromIndex:_home.length + 1] : nil;
}
- (BOOL)matches:(NSURL *)url role:(NSUInteger)role {
  if (_ended || !_clean || role >= _count) return NO;
  NSURL *path = [self panelPath:url];
  BFFile *file = _files[role];
  return path && [self eligible:path] && [path.path isEqual:file->path] && localIO(&_clean, ^BOOL {
           return [file check] && [self matchesReference:url file:file];
         });
}
- (BOOL)confirmedObjects {
  if (_ended || !_clean || _count != 2) return NO;
  return localIO(&_clean, ^BOOL {
    return [self->_files[0] check] && [self->_files[1] check];
  });
}
- (BOOL)confirm {
  if (_confirmed || ![self confirmedObjects]) return NO;
  _originals = [[BFOriginals alloc] initWithFiles:_files];
  _confirmed = YES;
  return YES;
}
- (BOOL)current {
  return _confirmed && [self confirmedObjects];
}
- (int)descriptor:(NSUInteger)role {
  return _confirmed && role < 2 ? _files[role]->fd : -1;
}
- (ssize_t)read:(NSUInteger)role bytes:(void *)bytes count:(size_t)count position:(off_t)position {
  if (!_confirmed || _ended || role >= 2 || !bytes || !count || count > 65536 || position < 0 ||
      (uint64_t)position + count > (uint64_t)_files[role]->identity.st_size)
    return -1;
  __block ssize_t n = -1;
  BOOL ok = localIO(&_clean, ^BOOL {
    if (![self->_files[0] check] || ![self->_files[1] check]) return NO;
    n = pread(self->_files[role]->fd, bytes, count, position);
    return n > 0 && [self->_files[0] check] && [self->_files[1] check];
  });
  if (!ok) {
    memset(bytes, 0, count);
    return -1;
  }
  return n;
}
- (BOOL)closeRole:(NSUInteger)role {
  return role < 2 && [_files[role] finish];
}
- (BOOL)close {
  _ended = YES;
  for (BFFile *file in _files)
    if (![file finish]) _clean = NO;
  _home = nil;
  return _clean;
}
- (void)dealloc {
  [self close];
}
@end
