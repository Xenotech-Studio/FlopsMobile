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

  /// Thread-safe cancellation & lifecycle invalidation state for `reloadWebView` / `cancelReloadWebView`.
  /// Checked synchronously on the bridge thread upon enqueue AND re-checked on the main queue
  /// immediately before mutating `WKWebView`.
  ///
  /// Honest async boundary: if a JS teardown/revocation arrives AFTER the main-queue block has
  /// already called `webView.reload()` or `webView.load(_:)`, that already-dispatched native
  /// navigation cannot be retroactively un-sent across the thread boundary (JS unmounts/destroys
  /// the WebView and ignores stale events). Anything still queued before execution IS dropped.
  private let reloadStateLock = NSLock()
  private var nextReloadSeq: UInt64 = 1
  private var cancelledReloadTokens: Set<String> = []
  private var cancelledReloadTokenOrder: [String] = []
  private var invalidatedBeforeSeqById: [String: UInt64] = [:]
  private static let maxTrackedCancelledTokens = 512

  private static let nativeIdSelector = NSSelectorFromString("nativeId")
  private static let sourceSelector = NSSelectorFromString("source")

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
      "nativeReloadProtocolVersion": 2,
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

  /// Cancels queued `reloadWebView` commands prior to main-queue execution:
  /// - Non-empty `requestToken`: cancels ONLY that exact request token (e.g. JS timeout / supersede);
  /// - Empty `requestToken`: invalidates ALL reload commands enqueued on `nativeId` prior to this
  ///   call (used on hide/background/revocation/session switch/unmount/stop), while allowing future
  ///   reloads on the same retained tab if the user later returns to it.
  @objc(cancelReloadWebView:requestToken:)
  func cancelReloadWebView(_ nativeId: String, requestToken: String) {
    let trimmedId = nativeId.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedToken = requestToken.trimmingCharacters(in: .whitespacesAndNewlines)
    reloadStateLock.lock()
    defer { reloadStateLock.unlock() }
    if !trimmedToken.isEmpty {
      if cancelledReloadTokens.insert(trimmedToken).inserted {
        cancelledReloadTokenOrder.append(trimmedToken)
        if cancelledReloadTokenOrder.count > Self.maxTrackedCancelledTokens {
          let evicted = cancelledReloadTokenOrder.removeFirst()
          cancelledReloadTokens.remove(evicted)
        }
      }
    } else if !trimmedId.isEmpty {
      invalidatedBeforeSeqById[trimmedId] = nextReloadSeq
    }
  }

  /// Authoritative, at-most-once, zero-remount native reload for a strictly matched visible `WKWebView`.
  ///
  /// Uses WebKit's real `backForwardList.currentItem` and `WKWebView.reload()` return value:
  /// - Before executing on main queue, re-verifies token/lifecycle cancellation, foreground window
  ///   attachment, unambiguous single host/WKWebView, and ancestor view visibility;
  /// - If a document has committed (`currentItem != nil`), delegates directly to `webView.reload()`
  ///   (preserving WebKit's own method/headers/body/redirect semantics); never fabricates a GET over
  ///   a committed entry if `reload()` returns `nil`;
  /// - When NO document has committed (`currentItem == nil`), ONLY replays a plain GET to
  ///   `expectedInitialUrl` if ALL fail-closed semantics checks pass:
  ///     1) `allowInitialGetReplay == true` (JS confirmed plain GET source and zero provisional
  ///        redirect / form-submit divergence);
  ///     2) Valid http(s) `expectedInitialUrl` with non-empty host and no credentials;
  ///     3) Enclosing `RNCWebViewImpl.source` (when present) confirms no `html`, no non-GET `method`,
  ///        no `body`, no `headers`, and `uri` matching `expectedInitialUrl`;
  ///     4) Live `webView.url` (when non-nil and not `about:blank`) matches `expectedInitialUrl`
  ///        ignoring `#fragment` (rejects uncommitted 302/307/308 redirect divergence).
  ///   Otherwise fails closed with `reason: "unsafe_request_semantics"` without issuing any request.
  @objc(reloadWebView:expectedInitialUrl:allowInitialGetReplay:requestToken:resolver:rejecter:)
  func reloadWebView(
    _ nativeId: String,
    expectedInitialUrl: String,
    allowInitialGetReplay: Bool,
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
    let trimmedExpected = expectedInitialUrl.trimmingCharacters(in: .whitespacesAndNewlines)

    reloadStateLock.lock()
    let preCancelled = cancelledReloadTokens.contains(safeToken)
    let enqueueSeq = nextReloadSeq
    nextReloadSeq += 1
    reloadStateLock.unlock()

    if preCancelled {
      resolve([
        "reloaded": false,
        "method": "none",
        "reason": "cancelled",
        "requestToken": safeToken,
      ])
      return
    }

    DispatchQueue.main.async {
      self.reloadStateLock.lock()
      let isCancelled =
        self.cancelledReloadTokens.contains(safeToken)
        || enqueueSeq < (self.invalidatedBeforeSeqById[trimmedId] ?? 0)
      self.reloadStateLock.unlock()

      if isCancelled {
        resolve([
          "reloaded": false,
          "method": "none",
          "reason": "cancelled",
          "requestToken": safeToken,
        ])
        return
      }

      switch Self.locateUniqueAttachedHostAndWebView(forNativeId: trimmedId) {
      case .found(let host, let webView):
        guard Self.isViewChainVisible(webView) else {
          resolve([
            "reloaded": false,
            "method": "none",
            "reason": "not_visible",
            "requestToken": safeToken,
          ])
          return
        }

        if let currentItem = webView.backForwardList.currentItem {
          let committedUrl = currentItem.url.absoluteString.trimmingCharacters(in: .whitespacesAndNewlines)
          if !committedUrl.isEmpty && committedUrl.lowercased() != "about:blank" {
            if webView.reload() != nil {
              Self.deliverReloadReceipt([
                "reloaded": true,
                "method": "wkwebview_reload",
                "reason": "ok",
                "requestToken": safeToken,
              ], via: resolve)
            } else {
              Self.deliverReloadReceipt([
                "reloaded": false,
                "method": "none",
                "reason": "reload_unavailable",
                "requestToken": safeToken,
              ], via: resolve)
            }
            return
          }
        }

        // Branch B: currentItem == nil (uncommitted provisional load or failed initial load).
        // Never fabricate a GET when request semantics cannot be proven identical to the original
        // plain-GET initial load (e.g. POST/body/headers/html source or provisional redirect).
        guard allowInitialGetReplay else {
          resolve([
            "reloaded": false,
            "method": "none",
            "reason": "unsafe_request_semantics",
            "requestToken": safeToken,
          ])
          return
        }
        guard let validUrl = Self.validatedHttpUrl(from: trimmedExpected) else {
          resolve([
            "reloaded": false,
            "method": "none",
            "reason": "invalid_url",
            "requestToken": safeToken,
          ])
          return
        }
        if let nativeSource = Self.findEnclosingSourceDictionary(from: webView, upTo: host) {
          guard Self.isPlainGetSource(nativeSource, matching: validUrl) else {
            resolve([
              "reloaded": false,
              "method": "none",
              "reason": "unsafe_request_semantics",
              "requestToken": safeToken,
            ])
            return
          }
        }
        if let liveUrl = webView.url {
          let liveAbs = liveUrl.absoluteString.trimmingCharacters(in: .whitespacesAndNewlines)
          if !liveAbs.isEmpty && liveAbs.lowercased() != "about:blank" {
            guard Self.urlsMatchIgnoringFragment(liveUrl, validUrl) else {
              resolve([
                "reloaded": false,
                "method": "none",
                "reason": "unsafe_request_semantics",
                "requestToken": safeToken,
              ])
              return
            }
          }
        }

        let req = URLRequest(url: validUrl, cachePolicy: .reloadIgnoringLocalCacheData)
        webView.load(req)
        Self.deliverReloadReceipt([
          "reloaded": true,
          "method": "wkwebview_load_request",
          "reason": "ok",
          "requestToken": safeToken,
        ], via: resolve)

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

  /// Delivers a reload receipt immediately in production Release builds.
  /// Only in DEBUG or isolated builds explicitly compiled with `-DFLOPS_COBROWSER_RELOAD_TEST_HOOKS`,
  /// honors a strictly bounded `FLOPS_TEST_RELOAD_RECEIPT_DELAY_MS` (1..5000ms) environment variable
  /// so end-to-end XCUITests can exercise the real Hermes JS timeout chain against real WKWebView.
  private static func deliverReloadReceipt(
    _ payload: [String: Any],
    via resolve: @escaping RCTPromiseResolveBlock
  ) {
#if DEBUG || FLOPS_COBROWSER_RELOAD_TEST_HOOKS
    if let raw = ProcessInfo.processInfo.environment["FLOPS_TEST_RELOAD_RECEIPT_DELAY_MS"],
       let parsed = Int(raw.trimmingCharacters(in: .whitespacesAndNewlines)),
       parsed > 0
    {
      let clampedMs = min(parsed, 5000)
      DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(clampedMs)) {
        resolve(payload)
      }
      return
    }
#endif
    resolve(payload)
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

  private static func normalizedComparableUrlKey(from url: URL) -> String? {
    guard let comps = URLComponents(url: url, resolvingAgainstBaseURL: true),
          let scheme = comps.scheme?.lowercased(),
          scheme == "http" || scheme == "https",
          let host = comps.host?.lowercased(),
          !host.isEmpty,
          comps.user == nil,
          comps.password == nil
    else {
      return nil
    }
    let defaultPort = scheme == "https" ? 443 : 80
    let portPart: String
    if let port = comps.port, port != defaultPort {
      portPart = ":\(port)"
    } else {
      portPart = ""
    }
    let pathPart = comps.percentEncodedPath.isEmpty ? "/" : comps.percentEncodedPath
    let queryPart = comps.percentEncodedQuery.map { "?\($0)" } ?? ""
    return "\(scheme)://\(host)\(portPart)\(pathPart)\(queryPart)"
  }

  private static func urlsMatchIgnoringFragment(_ lhs: URL, _ rhs: URL) -> Bool {
    guard let a = normalizedComparableUrlKey(from: lhs),
          let b = normalizedComparableUrlKey(from: rhs)
    else {
      return false
    }
    return a == b
  }

  private static func readSourceDictionary(of view: UIView) -> NSDictionary? {
    guard view.responds(to: sourceSelector),
          let method = class_getInstanceMethod(type(of: view), sourceSelector)
    else {
      return nil
    }
    let retType = method_copyReturnType(method)
    defer { free(retType) }
    guard retType.pointee == CChar(UInt8(ascii: "@")) else { return nil }
    guard let unmanaged = view.perform(sourceSelector) else { return nil }
    return unmanaged.takeUnretainedValue() as? NSDictionary
  }

  private static func findEnclosingSourceDictionary(
    from webView: WKWebView,
    upTo host: UIView
  ) -> NSDictionary? {
    var cur: UIView? = webView.superview
    while let view = cur {
      if let dict = readSourceDictionary(of: view) {
        return dict
      }
      if view === host {
        break
      }
      cur = view.superview
    }
    return nil
  }

  private static func isPlainGetSource(_ dict: NSDictionary, matching expectedUrl: URL) -> Bool {
    if let html = dict["html"] as? String,
       !html.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    {
      return false
    }
    if let method = dict["method"] as? String {
      let trimmed = method.trimmingCharacters(in: .whitespacesAndNewlines)
      if !trimmed.isEmpty && trimmed.uppercased() != "GET" {
        return false
      }
    }
    if let bodyStr = dict["body"] as? String, !bodyStr.isEmpty {
      return false
    }
    if let bodyData = dict["body"] as? Data, !bodyData.isEmpty {
      return false
    }
    if let headersDict = dict["headers"] as? NSDictionary, headersDict.count > 0 {
      return false
    }
    if let headersArr = dict["headers"] as? NSArray, headersArr.count > 0 {
      return false
    }
    guard let rawUri = dict["uri"] as? String,
          let sourceUrl = validatedHttpUrl(from: rawUri.trimmingCharacters(in: .whitespacesAndNewlines))
    else {
      return false
    }
    return urlsMatchIgnoringFragment(sourceUrl, expectedUrl)
  }

  private static func isViewChainVisible(_ leaf: UIView) -> Bool {
    var cur: UIView? = leaf
    while let view = cur {
      if view.isHidden || view.alpha <= 0.01 {
        return false
      }
      if view is UIWindow {
        return true
      }
      cur = view.superview
    }
    return false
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
    case .found(_, let webView):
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
    case found(UIView, WKWebView)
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

  private static func locateUniqueAttachedHostAndWebView(
    forNativeId target: String
  ) -> TargetLookupResult {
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
    return .found(host, webView)
  }

  private static func locateUniqueAttachedWebView(forNativeId target: String) -> TargetLookupResult {
    return locateUniqueAttachedHostAndWebView(forNativeId: target)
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
