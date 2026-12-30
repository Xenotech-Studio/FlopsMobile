#import <React/RCTBridgeModule.h>

@interface RCT_EXTERN_MODULE(FlopsWebViewInsetModule, NSObject)
RCT_EXTERN_METHOD(setObscuredBottomInset:(NSString *)nativeId
                  bottomInset:(nonnull NSNumber *)bottomInset
                  requestToken:(NSString *)requestToken
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(cancelObscuredBottomInset:(NSString *)nativeId
                  requestToken:(NSString *)requestToken)
RCT_EXTERN_METHOD(reloadWebView:(NSString *)nativeId
                  expectedInitialUrl:(NSString *)expectedInitialUrl
                  allowInitialGetReplay:(BOOL)allowInitialGetReplay
                  requestToken:(NSString *)requestToken
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(cancelReloadWebView:(NSString *)nativeId
                  requestToken:(NSString *)requestToken)
@end
