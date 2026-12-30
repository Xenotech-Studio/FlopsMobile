import Foundation
import UIKit
import WebKit

/// Exposes iOS 26+ `WKWebView.obscuredContentInsets` to CoBrowser without patching
/// `node_modules/react-native-webview` or classifying webpages via DOM heuristics.
///
/// Safety guarantees:
/// 1. Targets a strictly unique opaque `nativeID` (`RCTViewComponentView.nativeId`) minted
///    per `(ownerIdentity, instanceIdentity)` WebView mount — never leaks account/session/URL
///    strings into `accessibilityIdentifier` and never collides across remounts/tabs;
/// 2. Every request carries its own unique `requestToken`. Cancelling by `(nativeId, requestToken)`
///    cancels ONLY that matching in-flight request (so a timed-out older request can NEVER cancel
///    a newer active request on the same `nativeId`). Passing an empty `requestToken` cancels any
///    in-flight request for `nativeId` (used on unmount / revocation / cross-account teardown);
/// 3. Scans only active foreground UIWindowScene window(s) and requires an unambiguous single
///    attached host view + single attached descendant `WKWebView` (fails closed on ambiguity);
/// 4. Returns an explicit verification receipt (`applied`, `appliedBottom`, `reason`, `requestToken`)
///    by reading back `webView.obscuredContentInsets.bottom` so JS only switches to the 48pt dual
///    inset strategy after native confirmation, and can perform a verified rollback to `0` before
///    reverting to 96pt `contentInset` fallback (preventing inset stacking).
@objc(FlopsWebViewInsetModule)
final class FlopsWebViewInsetModule: NSObject {
  private struct PendingRequest {
    let token: String
    let resolve: RCTPromiseResolveBlock
  }

  /// Accessed exclusively on the main queue.
  private var pendingById: [String: PendingRequest] = [:]

  private static let nativeIdSelector = NSSelectorFromString("nativeId")

  @objc static func requiresMainQueueSetup() -> Bool {
    return false
  }

  @objc func constantsToExport() -> [AnyHashable: Any]! {
    var supported = false
    if #available(iOS 26.0, *) {
      supported = true
    }
    return [
      "isObscuredContentInsetsSupported": supported,
      "isNativeReloadSupported": true,
    ]
  }

  /// Cancels an in-flight request on `nativeId`.
  /// - When `requestToken` is non-empty: cancels ONLY if the active pending request matches that exact token.
  /// - When `requestToken` is empty: cancels any in-flight request on `nativeId` (instance teardown).
  @objc(cancelObscuredBottomInset:requestToken:)
  func cancelObscuredBottomInset(_ nativeId: String, requestToken: String) {
    let trimmedId = nativeId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedId.isEmpty else { return }
    let trimmedToken = requestToken.trimmingCharacters(in: .whitespacesAndNewlines)
    DispatchQueue.main.async {
      guard let pending = self.pendingById[trimmedId] else { return }
      if !trimmedToken.isEmpty && pending.token != trimmedToken {
        // Older timed-out request must never cancel a newer request on the same nativeId.
        return
      }
      self.settlePendingOnMain(
        nativeId: trimmedId,
        expectedToken: pending.token,
        payload: [
          "applied": false,
          "appliedBottom": 0,
          "reason": "cancelled",
          "requestToken": pending.token,
        ]
      )
    }
  }

  @objc(setObscuredBottomInset:bottomInset:requestToken:resolver:rejecter:)
  func setObscuredBottomInset(
    _ nativeId: String,
    bottomInset: NSNumber,
    requestToken: String,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter _reject: @escaping RCTPromiseRejectBlock
  ) {
    let trimmedToken = requestToken.trimmingCharacters(in: .whitespacesAndNewlines)
    let safeToken = trimmedToken.isEmpty ? UUID().uuidString : trimmedToken

    guard #available(iOS 26.0, *) else {
      resolve([
        "applied": false,
        "appliedBottom": 0,
        "reason": "unsupported",
        "requestToken": safeToken,
      ])
      return
    }
    let trimmedId = nativeId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedId.isEmpty else {
      resolve([
        "applied": false,
        "appliedBottom": 0,
        "reason": "empty_id",
        "requestToken": safeToken,
      ])
      return
    }
    let rawBottom = bottomInset.doubleValue
    let clampedBottom: CGFloat = rawBottom.isFinite ? max(0.0, min(400.0, CGFloat(rawBottom))) : 0.0

    DispatchQueue.main.async {
      // Supersede any older in-flight retry for the same nativeId so promises never leak.
      if let prev = self.pendingById[trimmedId] {
        self.settlePendingOnMain(
          nativeId: trimmedId,
          expectedToken: prev.token,
          payload: [
            "applied": false,
            "appliedBottom": 0,
            "reason": "cancelled",
            "requestToken": prev.token,
          ]
        )
      }
      self.pendingById[trimmedId] = PendingRequest(token: safeToken, resolve: resolve)
      self.attemptApplyOnMain(
        nativeId: trimmedId,
        bottom: clampedBottom,
        token: safeToken,
        retriesRemaining: 6
      )
    }
  }

  /// Authoritative, zero-remount native reload for a strictly matched attached `WKWebView`.
  ///
  /// Uses WebKit's real `backForwardList.currentItem` and `WKWebView.reload()` return value
  /// instead of guessing commit state from JS `onLoadEnd`:
  /// - If a document has actually committed (`currentItem != nil`), calls `[webView reload]`
  ///   in-place (preserving instance identity, cookies, history, and subresource state);
  /// - Only when NO document has ever committed (`currentItem == nil`, e.g. initial uncommitted
  ///   provisional load or failed initial load) or `reload()` returns `nil`, falls back to
  ///   `[webView loadRequest:]` with the validated http(s) `fallbackUrl` on the SAME `WKWebView`.
  @objc(reloadWebView:fallbackUrl:requestToken:resolver:rejecter:)
  func reloadWebView(
    _ nativeId: String,
    fallbackUrl: String,
    requestToken: String,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter _reject: @escaping RCTPromiseRejectBlock
  ) {
    let trimmedToken = requestToken.trimmingCharacters(in: .whitespacesAndNewlines)
    let safeToken = trimmedToken.isEmpty ? UUID().uuidString : trimmedToken
    let trimmedId = nativeId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedId.isEmpty else {
      resolve([
        "reloaded": false,
        "method": "none",
        "reason": "empty_id",
        "requestToken": safeToken,
      ])
      return
    }
    let trimmedFallback = fallbackUrl.trimmingCharacters(in: .whitespacesAndNewlines)

    DispatchQueue.main.async {
      switch Self.locateUniqueAttachedWebView(forNativeId: trimmedId) {
      case .found(let webView):
        if webView.backForwardList.currentItem != nil, webView.reload() != nil {
          resolve([
            "reloaded": true,
            "method": "wkwebview_reload",
            "reason": "ok",
            "requestToken": safeToken,
          ])
          return
        }
        guard let validUrl = Self.validatedHttpUrl(from: trimmedFallback) else {
          if webView.reload() != nil {
            resolve([
              "reloaded": true,
              "method": "wkwebview_reload",
              "reason": "ok",
              "requestToken": safeToken,
            ])
          } else {
            resolve([
              "reloaded": false,
              "method": "none",
              "reason": "invalid_url",
              "requestToken": safeToken,
            ])
          }
          return
        }
        let req = URLRequest(url: validUrl, cachePolicy: .reloadIgnoringLocalCacheData)
        webView.load(req)
        resolve([
          "reloaded": true,
          "method": "wkwebview_load_request",
          "reason": "ok",
          "requestToken": safeToken,
        ])

      case .ambiguousTarget:
        resolve([
          "reloaded": false,
          "method": "none",
          "reason": "ambiguous_target",
          "requestToken": safeToken,
        ])

      case .ambiguousWebView:
        resolve([
          "reloaded": false,
          "method": "none",
          "reason": "ambiguous_webview",
          "requestToken": safeToken,
        ])

      case .hostNotFound:
        resolve([
          "reloaded": false,
          "method": "none",
          "reason": "not_found",
          "requestToken": safeToken,
        ])

      case .webViewNotFound:
        resolve([
          "reloaded": false,
          "method": "none",
          "reason": "webview_not_found",
          "requestToken": safeToken,
        ])
      }
    }
  }

  private static func validatedHttpUrl(from raw: String) -> URL? {
    guard !raw.isEmpty, let comps = URLComponents(string: raw) else { return nil }
    guard let scheme = comps.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
      return nil
    }
    guard let host = comps.host, !host.isEmpty else { return nil }
    if comps.user != nil || comps.password != nil { return nil }
    return comps.url
  }

  private func settlePendingOnMain(
    nativeId: String,
    expectedToken: String,
    payload: [String: Any]
  ) {
    guard let pending = pendingById[nativeId], pending.token == expectedToken else { return }
    pendingById.removeValue(forKey: nativeId)
    pending.resolve(payload)
  }

  @available(iOS 26.0, *)
  private func attemptApplyOnMain(
    nativeId: String,
    bottom: CGFloat,
    token: String,
    retriesRemaining: Int
  ) {
    guard pendingById[nativeId]?.token == token else {
      return
    }

    switch Self.locateUniqueAttachedWebView(forNativeId: nativeId) {
    case .found(let webView):
      var next = webView.obscuredContentInsets
      if abs(next.bottom - bottom) > 0.5 {
        next.bottom = bottom
        webView.obscuredContentInsets = next
      }
      let actualBottom = Double(webView.obscuredContentInsets.bottom)
      let verified = abs(actualBottom - Double(bottom)) <= 0.5
      settlePendingOnMain(
        nativeId: nativeId,
        expectedToken: token,
        payload: [
          "applied": verified,
          "appliedBottom": verified ? actualBottom : actualBottom,
          "reason": verified ? "ok" : "verify_mismatch",
          "requestToken": token,
        ]
      )
      return

    case .ambiguousTarget:
      settlePendingOnMain(
        nativeId: nativeId,
        expectedToken: token,
        payload: [
          "applied": false,
          "appliedBottom": 0,
          "reason": "ambiguous_target",
          "requestToken": token,
        ]
      )
      return

    case .ambiguousWebView:
      settlePendingOnMain(
        nativeId: nativeId,
        expectedToken: token,
        payload: [
          "applied": false,
          "appliedBottom": 0,
          "reason": "ambiguous_webview",
          "requestToken": token,
        ]
      )
      return

    case .hostNotFound:
      if retriesRemaining > 0 {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) {
          self.attemptApplyOnMain(
            nativeId: nativeId,
            bottom: bottom,
            token: token,
            retriesRemaining: retriesRemaining - 1
          )
        }
      } else {
        settlePendingOnMain(
          nativeId: nativeId,
          expectedToken: token,
          payload: [
            "applied": false,
            "appliedBottom": 0,
            "reason": "not_found",
            "requestToken": token,
          ]
        )
      }
      return

    case .webViewNotFound:
      if retriesRemaining > 0 {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) {
          self.attemptApplyOnMain(
            nativeId: nativeId,
            bottom: bottom,
            token: token,
            retriesRemaining: retriesRemaining - 1
          )
        }
      } else {
        settlePendingOnMain(
          nativeId: nativeId,
          expectedToken: token,
          payload: [
            "applied": false,
            "appliedBottom": 0,
            "reason": "webview_not_found",
            "requestToken": token,
          ]
        )
      }
      return
    }
  }

  private enum TargetLookupResult {
    case found(WKWebView)
    case hostNotFound
    case webViewNotFound
    case ambiguousTarget
    case ambiguousWebView
  }

  /// Searches ONLY active foreground UIWindowScene windows (key window prioritized), collecting
  /// ALL matches to fail closed on ambiguity instead of mutating an arbitrary first match.
  private static func candidateForegroundWindows() -> [UIWindow] {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
    let activeScenes = scenes.filter { $0.activationState == .foregroundActive }
    let targetScenes = activeScenes.isEmpty
      ? scenes.filter { $0.activationState == .foregroundInactive }
      : activeScenes

    var windows: [UIWindow] = []
    for scene in targetScenes {
      let visible = scene.windows.filter { !$0.isHidden && $0.alpha > 0.01 }
      let keyWindows = visible.filter { $0.isKeyWindow }
      let otherWindows = visible.filter { !$0.isKeyWindow }
      windows.append(contentsOf: keyWindows)
      windows.append(contentsOf: otherWindows)
    }
    return windows
  }

  private static func locateUniqueAttachedWebView(forNativeId target: String) -> TargetLookupResult {
    let windows = candidateForegroundWindows()
    guard !windows.isEmpty else { return .hostNotFound }

    var hostMatches: [UIView] = []
    for window in windows {
      collectViews(withNativeId: target, in: window, into: &hostMatches)
      if hostMatches.count > 1 {
        return .ambiguousTarget
      }
    }

    guard let host = hostMatches.first, let hostWindow = host.window else {
      return .hostNotFound
    }

    var webViews: [WKWebView] = []
    collectDescendantWKWebViews(in: host, expectedWindow: hostWindow, into: &webViews)
    if webViews.count > 1 {
      return .ambiguousWebView
    }
    guard let webView = webViews.first else {
      return .webViewNotFound
    }
    return .found(webView)
  }

  private static func readNativeId(of view: UIView) -> String? {
    guard view.responds(to: nativeIdSelector) else { return nil }
    guard let unmanaged = view.perform(nativeIdSelector) else { return nil }
    return unmanaged.takeUnretainedValue() as? String
  }

  private static func collectViews(
    withNativeId target: String,
    in view: UIView,
    into results: inout [UIView]
  ) {
    if view.window != nil, readNativeId(of: view) == target {
      results.append(view)
      if results.count > 1 { return }
    }
    for sub in view.subviews {
      collectViews(withNativeId: target, in: sub, into: &results)
      if results.count > 1 { return }
    }
  }

  private static func collectDescendantWKWebViews(
    in view: UIView,
    expectedWindow: UIWindow,
    into results: inout [WKWebView]
  ) {
    if let wv = view as? WKWebView, wv.window === expectedWindow {
      results.append(wv)
      if results.count > 1 { return }
    }
    for sub in view.subviews {
      collectDescendantWKWebViews(in: sub, expectedWindow: expectedWindow, into: &results)
      if results.count > 1 { return }
    }
  }
}
