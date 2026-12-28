import Foundation
import UIKit
import WebKit

/// Exposes iOS 26+ `WKWebView.obscuredContentInsets` to CoBrowser without patching
/// `node_modules/react-native-webview` or classifying webpages via DOM heuristics.
///
/// On iOS 26+, setting `obscuredContentInsets.bottom` to the floating TabIndicator
/// height keeps the `WKWebView` frame aligned to the chat drawer top edge (so scrolling
/// pages continue rendering behind the floating pill & gradient) while shrinking the
/// CSS layout viewport (`height: 100%`, `100vh`/`100dvh`, `position: fixed; bottom: 0`)
/// above the pill — matching iOS 26 Safari behavior universally across all websites.
/// On iOS 15–18, `isObscuredContentInsetsSupported` is `false` and calls are safe no-ops.
@objc(FlopsWebViewInsetModule)
final class FlopsWebViewInsetModule: NSObject {
  /// Accessed exclusively on the main queue to cancel stale retries when inset changes rapidly.
  private var generationByIdentifier: [String: UInt64] = [:]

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

  @objc(setObscuredBottomInset:bottomInset:)
  func setObscuredBottomInset(_ viewIdentifier: String, bottomInset: NSNumber) {
    guard #available(iOS 26.0, *) else { return }
    let trimmed = viewIdentifier.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    let clampedBottom = max(0.0, min(400.0, CGFloat(bottomInset.doubleValue)))
    DispatchQueue.main.async {
      let nextGen = (self.generationByIdentifier[trimmed] ?? 0) &+ 1
      self.generationByIdentifier[trimmed] = nextGen
      self.applyOnMain(
        identifier: trimmed,
        bottom: clampedBottom,
        generation: nextGen,
        retriesRemaining: 5
      )
    }
  }

  @available(iOS 26.0, *)
  private func applyOnMain(
    identifier: String,
    bottom: CGFloat,
    generation: UInt64,
    retriesRemaining: Int
  ) {
    guard self.generationByIdentifier[identifier] == generation else { return }
    if let host = Self.findView(withAccessibilityIdentifier: identifier),
       let webView = Self.findDescendantWKWebView(in: host) {
      var next = webView.obscuredContentInsets
      if abs(next.bottom - bottom) > 0.5 {
        next.bottom = bottom
        webView.obscuredContentInsets = next
      }
      return
    }
    if retriesRemaining > 0 {
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) {
        self.applyOnMain(
          identifier: identifier,
          bottom: bottom,
          generation: generation,
          retriesRemaining: retriesRemaining - 1
        )
      }
    }
  }

  private static func findView(withAccessibilityIdentifier target: String) -> UIView? {
    for scene in UIApplication.shared.connectedScenes {
      guard let windowScene = scene as? UIWindowScene else { continue }
      for window in windowScene.windows {
        if let found = searchAccessibilityIdentifier(target, in: window) {
          return found
        }
      }
    }
    return nil
  }

  private static func searchAccessibilityIdentifier(_ target: String, in view: UIView) -> UIView? {
    if view.accessibilityIdentifier == target {
      return view
    }
    for sub in view.subviews {
      if let found = searchAccessibilityIdentifier(target, in: sub) {
        return found
      }
    }
    return nil
  }

  private static func findDescendantWKWebView(in view: UIView) -> WKWebView? {
    if let wv = view as? WKWebView {
      return wv
    }
    for sub in view.subviews {
      if let found = findDescendantWKWebView(in: sub) {
        return found
      }
    }
    return nil
  }
}
