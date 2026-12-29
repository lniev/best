#import <AppKit/AppKit.h>
#import "Documents.h"

typedef NS_ENUM(int, BFChoice) { BFRefused, BFCancelled, BFSelected };
typedef void (^BFCompletion)(BFChoice choice);

@interface BFPicker : NSObject <NSOpenSavePanelDelegate>
- (instancetype)initWithDocuments:(BFDocuments *)documents;
- (void)chooseIn:(NSWindow *)window completion:(BFCompletion)completion;
- (void)cancel;
@end
