// Both components must be in the single signed, digest-pinned verifier.
// Their standard Node-API entry points are renamed at compile time.
#include <node_api.h>

napi_value register_reader(napi_env env, napi_value exports);
napi_value register_files(napi_env env, napi_value exports);

NAPI_MODULE_INIT() {
  napi_value version;
  if (register_reader(env, exports) != exports ||
      register_files(env, exports) != exports ||
      napi_create_uint32(env, 1, &version) != napi_ok ||
      napi_set_named_property(env, exports, "filesVersion", version) !=
          napi_ok ||
      napi_object_freeze(env, exports) != napi_ok)
    return NULL;
  return exports;
}
