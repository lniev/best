#import <Foundation/Foundation.h>

// Opaque, data-free protection. Only native save code with a pinned parent
// may use this veto. It never authorizes publication or opens an original.
@interface BFOriginals : NSObject
- (BOOL)allowsParent:(int)parent name:(NSString *)name existing:(int)existing;
- (void)invalidate;
@end

@interface BFDocuments : NSObject
- (instancetype)initWithHome:(NSString *)home
                   fileLimit:(size_t)fileLimit
                  inputLimit:(size_t)inputLimit;
@property(nonatomic, readonly) NSString *home;
- (BOOL)eligible:(NSURL *)url;
- (BOOL)pin:(NSURL *)url role:(NSUInteger)role;
- (NSString *)display:(NSUInteger)role;
- (BOOL)matches:(NSURL *)url role:(NSUInteger)role;
- (BOOL)confirm;
- (BOOL)current;
- (int)descriptor:(NSUInteger)role;
- (ssize_t)read:(NSUInteger)role bytes:(void *)bytes count:(size_t)count position:(off_t)position;
- (BOOL)closeRole:(NSUInteger)role;
- (BOOL)close;
@property(nonatomic, readonly) BFOriginals *originals;
@end
