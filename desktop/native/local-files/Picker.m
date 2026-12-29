#import "Picker.h"
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>

@implementation BFPicker {
  BFDocuments *_documents;
  __weak NSWindow *_owner;
  NSOpenPanel *_panel;
  NSAlert *_review;
  BFCompletion _completion;
  id _observer;
  NSUInteger _role;
  BOOL _cancelled;
  BOOL _validated;
}

- (instancetype)initWithDocuments:(BFDocuments *)documents {
  if ((self = [super init])) _documents = documents;
  return self;
}

- (BOOL)live {
  return _completion && !_cancelled && NSThread.isMainThread && NSApp.active && _owner &&
         _owner.visible && !_owner.miniaturized && _owner.onActiveSpace;
}

- (void)finish:(BFChoice)choice {
  BFCompletion completion = _completion;
  if (!completion) return;
  _completion = nil;
  _panel.delegate = nil;
  _panel = nil;
  _review = nil;
  if (_observer) [NSNotificationCenter.defaultCenter removeObserver:_observer];
  _observer = nil;
  completion(_cancelled ? BFCancelled : choice);
}

- (void)cancel {
  if (!_completion || _cancelled) return;
  _cancelled = YES;
  if (_panel)
    [_panel cancel:nil];
  else if (_review)
    [_owner endSheet:_review.window returnCode:NSModalResponseCancel];
  else
    [self finish:BFCancelled];
}

- (void)chooseIn:(NSWindow *)window completion:(BFCompletion)completion {
  if (!NSThread.isMainThread || !window.keyWindow || window.attachedSheet || _completion ||
      _cancelled) {
    completion(BFRefused);
    return;
  }
  _owner = window;
  _completion = [completion copy];
  __weak BFPicker *weakSelf = self;
  _observer = [NSNotificationCenter.defaultCenter addObserverForName:NSWindowWillCloseNotification
                                                              object:window
                                                               queue:nil
                                                          usingBlock:^(__unused NSNotification *n) {
                                                            [weakSelf cancel];
                                                          }];
  [self openRole];
}

// This metadata filter never authorizes reads. Pin and recheck at Open.
- (BOOL)panel:(id)sender shouldEnableURL:(NSURL *)url {
  if (sender != _panel || ![self live] || !url.isFileURL || url.host.length) return NO;
  NSString *home = _documents.home;
  if (url.hasDirectoryPath) {
    NSString *path = url.path;
    if ([path isEqual:home]) return YES;
    if (![path hasPrefix:[home stringByAppendingString:@"/"]]) return NO;
    return [_documents eligible:[url URLByAppendingPathComponent:@"item.txt" isDirectory:NO]];
  }
  return [_documents eligible:url];
}

- (BOOL)panel:(id)sender validateURL:(NSURL *)url error:(NSError **)outError {
  if (sender == _panel && [self live] && [_documents eligible:url]) {
    // Pin at the user's Open action, before Cocoa delivers the final URL.
    // Never acquire a replacement from a later path-only callback.
    if (_validated) return [_documents matches:url role:_role];
    _validated = [_documents pin:url role:_role];
    if (_validated) return YES;
    dispatch_async(dispatch_get_main_queue(), ^{
      if (self->_panel == sender) [self->_panel cancel:nil];
    });
  }
  if (outError)
    *outError = [NSError errorWithDomain:NSCocoaErrorDomain
                                    code:NSFileReadNoPermissionError
                                userInfo:@{
                                  NSLocalizedDescriptionKey :
                                      @"请选择已保存在本机个人目录中的 TXT 或 Markdown 文件。"
                                }];
  return NO;
}

- (void)openRole {
  if (![self live] || _owner.attachedSheet) {
    [self finish:BFRefused];
    return;
  }
  NSOpenPanel *panel = NSOpenPanel.openPanel;
  _validated = NO;
  _panel = panel;
  panel.delegate = self;
  panel.message = _role ? @"选择新版文档（2/2）" : @"选择原版文档（1/2）";
  panel.prompt = _role ? @"选为新版" : @"选为原版";
  panel.canDownloadUbiquitousContents = NO;
  panel.canResolveUbiquitousConflicts = NO;
  panel.resolvesAliases = NO;
  panel.allowsMultipleSelection = NO;
  panel.canCreateDirectories = NO;
  panel.treatsFilePackagesAsDirectories = NO;
  NSMutableArray<UTType *> *types = [NSMutableArray arrayWithObject:UTTypePlainText];
  for (NSString *extension in @[ @"md", @"markdown" ]) {
    UTType *type = [UTType typeWithFilenameExtension:extension];
    if (type) [types addObject:type];
  }
  panel.allowedContentTypes = types;
  panel.canChooseDirectories = NO;
  panel.canChooseFiles = YES;
  panel.directoryURL = [NSURL fileURLWithPath:_documents.home isDirectory:YES];
  [panel beginSheetModalForWindow:_owner
                completionHandler:^(NSModalResponse response) {
                  if (panel != self->_panel) return;
                  panel.delegate = nil;
                  self->_panel = nil;
                  if (response == NSModalResponseCancel || self->_cancelled) {
                    [self finish:BFCancelled];
                    return;
                  }
                  if (response != NSModalResponseOK || ![self live] || panel.URLs.count != 1 ||
                      !self->_validated ||
                      ![self->_documents matches:panel.URLs.firstObject role:self->_role]) {
                    [self finish:BFRefused];
                    return;
                  }
                  self->_role++;
                  dispatch_async(dispatch_get_main_queue(), ^{
                    if (!self->_completion) return;
                    if (self->_role == 2)
                      [self review];
                    else
                      [self openRole];
                  });
                }];
}

- (void)review {
  if (![self live] || _owner.attachedSheet) {
    [self finish:BFRefused];
    return;
  }
  NSAlert *alert = [NSAlert new];
  _review = alert;
  alert.messageText = @"确认原版和新版";
  alert.informativeText =
      [NSString stringWithFormat:@"原版　~/%@\n新版　~/%@\n\n仅在本机只读对比这两份文档。",
                                 [_documents display:0], [_documents display:1]];
  [alert addButtonWithTitle:@"确认并对比"];
  [alert addButtonWithTitle:@"取消"];
  [alert
      beginSheetModalForWindow:_owner
             completionHandler:^(NSModalResponse response) {
               self->_review = nil;
               if (response != NSAlertFirstButtonReturn) {
                 [self finish:BFCancelled];
                 return;
               }
               [self finish:([self live] && [self->_documents confirm]) ? BFSelected : BFRefused];
             }];
}
@end
