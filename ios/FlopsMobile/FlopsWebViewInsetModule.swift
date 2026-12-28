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
/// 2. Scans only active foreground UIWindowScene window(s) and requires an unambiguous single
///    attached host view + single attached descendant `WKWebView` (fails closed on ambiguity);
/// 3. Supports explicit cancellation (`cancelObscuredBottomInset`) on unmount / auth revocation /
///    cross-account switch / remount, immediately settling superseded promises;
/// 4. Returns an explicit verification receipt (`applied`, `appliedBottom`, `reason`) by reading
///    back `webView.obscuredContentInsets.bottom` so JS only switches to the 48pt dual inset
///    strategy after native confirmation, and cleanly falls back to 96pt otherwise.
@objc(FlopsWebViewInsetModule)
final class FlopsWebViewInsetModule: NSObject {
  private struct PendingRequest {
    let generation: UInt64
    let resolve: RCTPromiseResolveBlock
  }

  /// Accessed exclusively on the main queue.
  private var generationById: [String: UInt64] = [:]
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
    ]
  }

  @objc(cancelObscuredBottomInset:)
  func cancelObscuredBottomInset(_ nativeId: String) {
    let trimmed = nativeId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    DispatchQueue.main.async {
      let nextGen = (self.generationById[trimmed] ?? 0) &+ 1
      self.generationById[trimmed] = nextGen
      self.settlePendingOnMain(
        nativeId: trimmed,
        payload: [
          "applied": false,
          "appliedBottom": 0,
          "reason": "cancelled",
        ]
      )
    }
  }

  @objc(setObscuredBottomInset:bottomInset:resolver:rejecter:)
  func setObscuredBottomInset(
    _ nativeId: String,
    bottomInset: NSNumber,
    resolver resolve: @escaping RCTPromiseResolveBlock,
    rejecter _reject: @escaping RCTPromiseRejectBlock
  ) {
    guard #available(iOS 26.0, *) else {
      resolve([
        "applied": false,
        "appliedBottom": 0,
        "reason": "unsupported",
      ])
      return
    }
    let trimmed = nativeId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      resolve([
        "applied": false,
        "appliedBottom": 0,
        "reason": "empty_id",
      ])
      return
    }
    let rawBottom = bottomInset.doubleValue
    let clampedBottom: CGFloat = rawBottom.isFinite ? max(0.0, min(400.0, CGFloat(rawBottom))) : 0.0

    DispatchQueue.main.async {
      // Cancel any superseded in-flight retry for the same nativeId so promises never leak.
      self.settlePendingOnMain(
        nativeId: trimmed,
        payload: [
          "applied": false,
          "appliedBottom": 0,
          "reason": "cancelled",
        ]
      )
      let nextGen = (self.generationById[trimmed] ?? 0) &+ 1
      self.generationById[trimmed] = nextGen
      self.pendingById[trimmed] = PendingRequest(generation: nextGen, resolve: resolve)
      self.attemptApplyOnMain(
        nativeId: trimmed,
        bottom: clampedBottom,
        generation: nextGen,
        retriesRemaining: 6
      )
    }
  }

  private func settlePendingOnMain(nativeId: String, payload: [String: Any]) {
    guard let pending = pendingById.removeValue(forKey: nativeId) else { return }
    pending.resolve(payload)
  }

  @available(iOS 26.0, *)
  private func attemptApplyOnMain(
    nativeId: String,
    bottom: CGFloat,
    generation: UInt64,
    retriesRemaining: Int
  ) {
    guard generationById[nativeId] == generation,
          pendingById[nativeId]?.generation == generation else {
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
        payload: [
          "applied": verified,
          "appliedBottom": verified ? actualBottom : 0,
          "reason": verified ? "ok" : "verify_mismatch",
        ]
      )
      return

    case .ambiguousTarget:
      settlePendingOnMain(
        nativeId: nativeId,
        payload: [
          "applied": false,
          "appliedBottom": 0,
          "reason": "ambiguous_target",
        ]
      )
      return

    case .ambiguousWebView:
      settlePendingOnMain(
        nativeId: nativeId,
        payload: [
          "applied": false,
          "appliedBottom": 0,
          "reason": "ambiguous_webview",
        ]
      )
      return

    case .hostNotFound:
      if retriesRemaining > 0 {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) {
          self.attemptApplyOnMain(
            nativeId: nativeId,
            bottom: bottom,
            generation: generation,
            retriesRemaining: retriesRemaining - 1
          )
        }
      } else {
        settlePendingOnMain(
          nativeId: nativeId,
          payload: [
            "applied": false,
            "appliedBottom": 0,
            "reason": "not_found",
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
            generation: generation,
            retriesRemaining: retriesRemaining - 1
          )
        }
      } else {
        settlePendingOnMain(
          nativeId: nativeId,
          payload: [
            "applied": false,
            "appliedBottom": 0,
            "reason": "webview_not_found",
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
