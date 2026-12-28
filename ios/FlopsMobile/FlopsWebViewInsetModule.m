#import <React/RCTBridgeModule.h>

@interface RCT_EXTERN_MODULE(FlopsWebViewInsetModule, NSObject)
RCT_EXTERN_METHOD(setObscuredBottomInset:(NSString *)viewIdentifier bottomInset:(nonnull NSNumber *)bottomInset)
@end
