#include <node_api.h>
#import "Picker.h"

napi_value BFExportSession(napi_env env, BFDocuments *documents, BFPicker *picker,
                           NSWindow *window);

// Veto only. The save provider must authenticate and pin its own target
// independently and repeat this check at publication. Use -1 for absence.
BOOL BFMaySave(napi_env env, napi_value token, int parent, NSString *name, int existing);
