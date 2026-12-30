package com.flopsmobile

import android.net.Uri
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import com.facebook.react.R as ReactR
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.UiThreadUtil
import java.util.UUID

/**
 * Authoritative, zero-remount native reload bridge for CoBrowser Android WebView.
 *
 * Mirrors iOS `FlopsWebViewInsetModule.reloadWebView`:
 * - Strictly targets a unique attached host view matching the opaque `nativeID`
 *   (`R.id.view_tag_native_id`) and fails closed on ambiguity or detachment;
 * - Uses `WebView.copyBackForwardList().currentItem` instead of guessing from JS `onLoadEnd`:
 *   - If a main document has committed (`currentItem != null` with non-blank URL), calls
 *     `webView.reload()` in-place;
 *   - Only when no document has ever committed (`currentItem == null`, e.g. uncommitted initial
 *     provisional load or failed initial load), validates the http(s) `fallbackUrl` and calls
 *     `webView.loadUrl(safeUrl)` on the SAME WebView instance (zero remount).
 */
class FlopsWebViewControlModule(private val reactContext: ReactApplicationContext) :
  ReactContextBaseJavaModule(reactContext) {

  override fun getName(): String = "FlopsWebViewControlModule"

  override fun getConstants(): MutableMap<String, Any> =
    hashMapOf("isNativeReloadSupported" to true)

  @ReactMethod
  fun reloadWebView(
    nativeId: String,
    fallbackUrl: String,
    requestToken: String,
    promise: Promise,
  ) {
    val safeToken = requestToken.trim().ifEmpty { UUID.randomUUID().toString() }
    val trimmedId = nativeId.trim()
    if (trimmedId.isEmpty()) {
      promise.resolve(makeReceipt(false, "none", "empty_id", safeToken))
      return
    }
    val trimmedFallback = fallbackUrl.trim()

    UiThreadUtil.runOnUiThread {
      val decorView = reactContext.currentActivity?.window?.decorView
      if (decorView == null || !decorView.isAttachedToWindow) {
        promise.resolve(makeReceipt(false, "none", "not_found", safeToken))
        return@runOnUiThread
      }

      val hostMatches = ArrayList<View>(2)
      collectViewsWithNativeId(decorView, trimmedId, hostMatches)
      if (hostMatches.size > 1) {
        promise.resolve(makeReceipt(false, "none", "ambiguous_target", safeToken))
        return@runOnUiThread
      }
      val host = hostMatches.firstOrNull()
      if (host == null || !host.isAttachedToWindow) {
        promise.resolve(makeReceipt(false, "none", "not_found", safeToken))
        return@runOnUiThread
      }

      val webViews = ArrayList<WebView>(2)
      collectDescendantWebViews(host, webViews)
      if (webViews.size > 1) {
        promise.resolve(makeReceipt(false, "none", "ambiguous_webview", safeToken))
        return@runOnUiThread
      }
      val webView = webViews.firstOrNull()
      if (webView == null || !webView.isAttachedToWindow) {
        promise.resolve(makeReceipt(false, "none", "webview_not_found", safeToken))
        return@runOnUiThread
      }

      val currentItem = try {
        webView.copyBackForwardList()?.currentItem
      } catch (_: Throwable) {
        null
      }
      val committedUrl = currentItem?.url?.trim().orEmpty()
      if (committedUrl.isNotEmpty()) {
        webView.reload()
        promise.resolve(makeReceipt(true, "android_webview_reload", "ok", safeToken))
        return@runOnUiThread
      }

      val safeUrl = validateHttpUrl(trimmedFallback)
      if (safeUrl == null) {
        promise.resolve(makeReceipt(false, "none", "invalid_url", safeToken))
        return@runOnUiThread
      }
      webView.loadUrl(safeUrl)
      promise.resolve(makeReceipt(true, "android_webview_load_url", "ok", safeToken))
    }
  }

  private fun makeReceipt(
    reloaded: Boolean,
    method: String,
    reason: String,
    requestToken: String,
  ) = Arguments.createMap().apply {
    putBoolean("reloaded", reloaded)
    putString("method", method)
    putString("reason", reason)
    putString("requestToken", requestToken)
  }

  private fun collectViewsWithNativeId(view: View, target: String, out: MutableList<View>) {
    if (view.isAttachedToWindow) {
      val tag = view.getTag(ReactR.id.view_tag_native_id)
      if (tag is String && tag == target) {
        out.add(view)
        if (out.size > 1) return
      }
    }
    if (view is ViewGroup) {
      for (i in 0 until view.childCount) {
        collectViewsWithNativeId(view.getChildAt(i), target, out)
        if (out.size > 1) return
      }
    }
  }

  private fun collectDescendantWebViews(view: View, out: MutableList<WebView>) {
    if (view is WebView && view.isAttachedToWindow) {
      out.add(view)
      if (out.size > 1) return
    }
    if (view is ViewGroup) {
      for (i in 0 until view.childCount) {
        collectDescendantWebViews(view.getChildAt(i), out)
        if (out.size > 1) return
      }
    }
  }

  private fun validateHttpUrl(raw: String): String? {
    if (raw.isEmpty()) return null
    val uri = try {
      Uri.parse(raw)
    } catch (_: Throwable) {
      return null
    }
    val scheme = uri.scheme?.lowercase() ?: return null
    if (scheme != "http" && scheme != "https") return null
    val host = uri.host ?: return null
    if (host.isBlank()) return null
    if (!uri.userInfo.isNullOrEmpty()) return null
    return raw
  }
}
