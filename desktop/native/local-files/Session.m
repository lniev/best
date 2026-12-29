#import "Session.h"
#include <math.h>

@interface BFSession : NSObject
@property(nonatomic, strong) BFDocuments *documents;
@property(nonatomic, strong) BFPicker *picker;
@property(nonatomic, weak) NSWindow *window;
@property(nonatomic) BOOL started, choosing, busy, ended;
@end
@implementation BFSession
- (void)dealloc {
  [_documents.originals invalidate];
  [_documents close];
}
@end

static const napi_type_tag proofTag = {0x392255a284f24053, 0x89b9bc4b291d5232};
static const napi_type_tag sessionTag = {0xb9cf1710e7d942f6, 0x8dc040e5646c620b};
static void finalize(napi_env env, void *data, void *hint) {
  (void)env;
  (void)hint;
  CFRelease(data);
}
static napi_value wrap(napi_env env, id object, const napi_type_tag *tag) {
  napi_value value;
  if (!object || napi_create_object(env, &value) != napi_ok ||
      napi_type_tag_object(env, value, tag) != napi_ok)
    return NULL;
  void *retained = (__bridge_retained void *)object;
  if (napi_wrap(env, value, retained, finalize, NULL, NULL) != napi_ok) {
    CFRelease(retained);
    return NULL;
  }
  return value;
}
static id unwrap(napi_env env, napi_value value, const napi_type_tag *tag) {
  bool matches = false;
  void *data = NULL;
  if (napi_check_object_type_tag(env, value, tag, &matches) != napi_ok || !matches ||
      napi_unwrap(env, value, &data) != napi_ok)
    return nil;
  return (__bridge id)data;
}

BOOL BFMaySave(napi_env env, napi_value token, int parent, NSString *name, int existing) {
  BFOriginals *proof = unwrap(env, token, &proofTag);
  return [proof allowsParent:parent name:name existing:existing];
}

static napi_value number(napi_env env, int n) {
  napi_value value;
  return napi_create_int32(env, n, &value) == napi_ok ? value : NULL;
}
static napi_value string(napi_env env, const char *text) {
  napi_value value;
  return napi_create_string_utf8(env, text, NAPI_AUTO_LENGTH, &value) == napi_ok ? value : NULL;
}

static void completeChoice(napi_env env, napi_value callback, void *context, void *data) {
  (void)callback;
  if (env) napi_resolve_deferred(env, context, number(env, (int)(intptr_t)data));
}

static napi_value choose(napi_env env, BFSession *session) {
  if (session.started || session.ended || !NSThread.isMainThread) return number(env, BFRefused);
  session.started = YES;
  napi_deferred deferred;
  napi_value promise;
  napi_threadsafe_function notify;
  if (napi_create_promise(env, &deferred, &promise) != napi_ok ||
      napi_create_threadsafe_function(env, NULL, NULL, string(env, "Local document selection"), 1,
                                      1, NULL, NULL, deferred, completeChoice, &notify) != napi_ok)
    return number(env, BFRefused);
  session.choosing = YES;
  [session.picker chooseIn:session.window
                completion:^(BFChoice choice) {
                  if (!session.choosing) return;
                  session.choosing = NO;
                  napi_status status = napi_call_threadsafe_function(
                      notify, (void *)(intptr_t)choice, napi_tsfn_nonblocking);
                  if (status != napi_closing)
                    napi_release_threadsafe_function(notify, napi_tsfn_release);
                }];
  return promise;
}

// Native scratch, never a borrowed V8 pointer, crosses the worker boundary.
@interface BFRead : NSObject {
 @public
  BFSession *owner;
  napi_ref target;
  napi_deferred deferred;
  napi_async_work work;
  size_t length;
  int role;
  off_t position;
  ssize_t received;
  unsigned char bytes[65536];
}
@end
@implementation BFRead
- (void)dealloc {
  memset_s(bytes, sizeof(bytes), 0, sizeof(bytes));
}
@end

static void runRead(napi_env env, void *data) {
  (void)env;
  @autoreleasepool {
    BFRead *read = (__bridge BFRead *)data;
    read->received = [read->owner.documents read:read->role
                                           bytes:read->bytes
                                           count:read->length
                                        position:read->position];
  }
}

static BOOL slice(napi_env env, napi_value value, size_t *length, void **dst) {
  napi_typedarray_type kind;
  return napi_get_typedarray_info(env, value, &kind, length, dst, NULL, NULL) == napi_ok &&
         kind == napi_uint8_array && *dst && *length && *length <= 65536;
}

static void endRead(napi_env env, napi_status status, void *data) {
  BFRead *read = (__bridge_transfer BFRead *)data;
  napi_value value;
  void *dst = NULL;
  size_t length = 0;
  int result = -1;
  if (status == napi_ok && read->received > 0 && (size_t)read->received <= read->length &&
      napi_get_reference_value(env, read->target, &value) == napi_ok &&
      slice(env, value, &length, &dst) && length == read->length &&
      [read->owner.documents current]) {
    memcpy(dst, read->bytes, read->received);
    result = (int)read->received;
  }
  memset_s(read->bytes, sizeof(read->bytes), 0, sizeof(read->bytes));
  read->owner.busy = NO;
  napi_delete_reference(env, read->target);
  napi_delete_async_work(env, read->work);
  napi_resolve_deferred(env, read->deferred, number(env, result));
}

static napi_value beginRead(napi_env env, BFSession *session, int role, napi_value target,
                            napi_value offset) {
  size_t length;
  void *dst;
  double pos;
  if (!slice(env, target, &length, &dst) || napi_get_value_double(env, offset, &pos) != napi_ok ||
      !isfinite(pos) || pos < 0 || pos > 9007199254740991.0 || trunc(pos) != pos ||
      ![session.documents current])
    return number(env, -1);
  BFRead *read = [BFRead new];
  read->owner = session;
  read->role = role;
  read->length = length;
  read->position = (off_t)pos;
  napi_value promise;
  if (napi_create_promise(env, &read->deferred, &promise) != napi_ok) return number(env, -1);
  void *retained = (__bridge_retained void *)read;
  if (napi_create_reference(env, target, 1, &read->target) != napi_ok ||
      napi_create_async_work(env, NULL, string(env, "Read selected document"), runRead, endRead,
                             retained, &read->work) != napi_ok ||
      napi_queue_async_work(env, read->work) != napi_ok) {
    if (read->target) napi_delete_reference(env, read->target);
    if (read->work) napi_delete_async_work(env, read->work);
    CFRelease(retained);
    napi_resolve_deferred(env, read->deferred, number(env, -1));
  } else
    session.busy = YES;
  return promise;
}

typedef NS_ENUM(int, Method) {
  Choose,
  Cancel,
  Descriptor,
  Current,
  Read,
  Close,
  Finish,
  Protect,
  Destroy,
  Invalidate
};
static napi_value invoke(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t argc = 3;
    napi_value self, args[3];
    void *data = NULL;
    if (napi_get_cb_info(env, info, &argc, args, &self, &data) != napi_ok) return NULL;
    BFSession *session = unwrap(env, self, &sessionTag);
    Method method = (Method)(intptr_t)data;
    if (!session || !NSThread.isMainThread) return number(env, -1);
    if (method == Choose) return choose(env, session);
    if (method == Cancel) {
      [session.picker cancel];
      return number(env, 1);
    }
    if (method == Invalidate) {
      [session.documents.originals invalidate];
      return number(env, 1);
    }
    if (session.busy || session.choosing) return number(env, -1);
    BFDocuments *docs = session.documents;
    if (method == Destroy) {
      [docs.originals invalidate];
      session.ended = YES;
      return number(env, [docs close]);
    }
    if (method == Finish) {
      session.ended = YES;
      return number(env, [docs close]);
    }
    if (session.ended) return number(env, -1);
    if (method == Current) return number(env, [docs current]);
    if (method == Protect) {
      if (![docs current]) return number(env, -1);
      return wrap(env, docs.originals, &proofTag);
    }
    double side;
    if (argc < 1 || napi_get_value_double(env, args[0], &side) != napi_ok ||
        (side != 0 && side != 1))
      return number(env, -1);
    if (method == Descriptor) return number(env, [docs descriptor:(NSUInteger)side]);
    if (method == Close) return number(env, [docs closeRole:(NSUInteger)side]);
    if (method == Read && argc == 3) return beginRead(env, session, (int)side, args[1], args[2]);
    return number(env, -1);
  }
}

napi_value BFExportSession(napi_env env, BFDocuments *documents, BFPicker *picker,
                           NSWindow *window) {
  BFSession *session = [BFSession new];
  session.documents = documents;
  session.picker = picker;
  session.window = window;
  napi_value value = wrap(env, session, &sessionTag);
  if (!value) return NULL;
  const char *names[] = {"choose", "cancel", "descriptor", "current", "read",
                         "close",  "finish", "protect",    "destroy", "invalidate"};
  for (int i = 0; i <= Invalidate; i++) {
    napi_value fn;
    if (napi_create_function(env, names[i], NAPI_AUTO_LENGTH, invoke, (void *)(intptr_t)i, &fn) !=
            napi_ok ||
        napi_set_named_property(env, value, names[i], fn) != napi_ok)
      return NULL;
  }
  return value;
}
