#include <math.h>
#import "Session.h"

static BOOL budget(napi_env env, napi_value value, size_t *out) {
  double n;
  if (napi_get_value_double(env, value, &n) != napi_ok || !isfinite(n) || n < 1 ||
      n > 9007199254740991.0 || trunc(n) != n)
    return NO;
  *out = (size_t)n;
  return YES;
}

static napi_value start(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    napi_value none, args[3];
    napi_get_null(env, &none);
    size_t count = 3, size = 0, fileLimit, inputLimit;
    void *data = NULL;
    if (!NSThread.isMainThread || !NSApp.active ||
        napi_get_cb_info(env, info, &count, args, NULL, NULL) != napi_ok || count != 3 ||
        napi_get_buffer_info(env, args[0], &data, &size) != napi_ok || size != sizeof(void *) ||
        !budget(env, args[1], &fileLimit) || !budget(env, args[2], &inputLimit))
      return none;
    NSWindow *owner = NSApp.keyWindow;
    // Compare with the actual key window. Never dereference supplied bytes.
    void *handle = NULL;
    memcpy(&handle, data, sizeof(handle));
    if (!owner || !owner.visible || owner.attachedSheet || !handle ||
        (__bridge void *)owner.contentView != handle)
      return none;
    BFDocuments *docs = [[BFDocuments alloc] initWithHome:NSHomeDirectory()
                                                fileLimit:fileLimit
                                               inputLimit:inputLimit];
    return BFExportSession(env, docs, [[BFPicker alloc] initWithDocuments:docs], owner);
  }
}

static napi_value initialize(napi_env env, napi_value exports) {
  napi_value fn;
  if (napi_create_function(env, "start", NAPI_AUTO_LENGTH, start, NULL, &fn) != napi_ok ||
      napi_set_named_property(env, exports, "start", fn) != napi_ok)
    return NULL;
  return exports;
}
NAPI_MODULE(local_files, initialize)
