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
import java.util.ArrayDeque
import java.util.UUID

/**
 * Authoritative, at-most-once, zero-remount native reload bridge for CoBrowser Android WebView.
 *
 * Mirrors iOS `FlopsWebViewInsetModule.reloadWebView` / `cancelReloadWebView`:
 * - Synchronously tracks per-token cancellation and per-instance lifecycle invalidation sequence
 *   under `reloadStateLock`, re-checked on the UI thread immediately before touching `WebView`;
 * - Strictly targets a unique, attached, visible host view matching opaque `nativeID`
 *   (`R.id.view_tag_native_id`) and fails closed on ambiguity, detachment, or hidden ancestors;
 * - Uses `WebView.copyBackForwardList().currentItem`:
 *   - If a main document has committed (`currentItem != null` with non-blank URL), calls
 *     `webView.reload()` in-place;
 *   - When no document has committed (`currentItem == null`), ONLY replays a plain GET to
 *     `expectedInitialUrl` when `allowInitialGetReplay == true`, `expectedInitialUrl` is a valid
 *     http(s) URL without credentials, AND neither `webView.url` nor `webView.originalUrl` has
 *     diverged from `expectedInitialUrl` (ignoring `#fragment`). Otherwise fails closed with
 *     `reason = "unsafe_request_semantics"` without fabricating a GET request.
 *
 * Honest platform boundary: Android `android.webkit.WebView` does not expose RNCWebViewManager's
 * private source map on the WebView instance, so initial non-GET/header detection relies on JS
 * `allowInitialGetReplay` combined with native `webView.url` / `webView.originalUrl` checks.
 */
class FlopsWebViewControlModule(private val reactContext: ReactApplicationContext) :
  ReactContextBaseJavaModule(reactContext) {

  private val reloadStateLock = Any()
  private var nextReloadSeq: Long = 1L
  private val cancelledReloadTokens = HashSet<String>()
  private val cancelledReloadTokenOrder = ArrayDeque<String>()
  private val invalidatedBeforeSeqById = HashMap<String, Long>()

  override fun getName(): String = "FlopsWebViewControlModule"

  override fun getConstants(): MutableMap<String, Any> =
    hashMapOf(
      "isNativeReloadSupported" to true,
      "nativeReloadProtocolVersion" to 2,
    )

  @ReactMethod
  fun cancelReloadWebView(nativeId: String, requestToken: String) {
    val trimmedId = nativeId.trim()
    val trimmedToken = requestToken.trim()
    synchronized(reloadStateLock) {
      if (trimmedToken.isNotEmpty()) {
        if (cancelledReloadTokens.add(trimmedToken)) {
          cancelledReloadTokenOrder.addLast(trimmedToken)
          while (cancelledReloadTokenOrder.size > MAX_TRACKED_CANCELLED_TOKENS) {
            val evicted = cancelledReloadTokenOrder.removeFirst()
            cancelledReloadTokens.remove(evicted)
          }
        }
      } else if (trimmedId.isNotEmpty()) {
        invalidatedBeforeSeqById[trimmedId] = nextReloadSeq
      }
    }
  }

  @ReactMethod
  fun reloadWebView(
    nativeId: String,
    expectedInitialUrl: String,
    allowInitialGetReplay: Boolean,
    requestToken: String,
    promise: Promise,
  ) {
    val safeToken = requestToken.trim().ifEmpty { UUID.randomUUID().toString() }
    val trimmedId = nativeId.trim()
    if (trimmedId.isEmpty()) {
      promise.resolve(makeReceipt(false, "none", "empty_id", safeToken))
      return
    }
    val trimmedExpected = expectedInitialUrl.trim()

    val preCancelled: Boolean
    val enqueueSeq: Long
    synchronized(reloadStateLock) {
      preCancelled = cancelledReloadTokens.contains(safeToken)
      enqueueSeq = nextReloadSeq
      nextReloadSeq += 1L
    }

    if (preCancelled) {
      promise.resolve(makeReceipt(false, "none", "cancelled", safeToken))
      return
    }

    UiThreadUtil.runOnUiThread {
      val isCancelled = synchronized(reloadStateLock) {
        cancelledReloadTokens.contains(safeToken) ||
          enqueueSeq < (invalidatedBeforeSeqById[trimmedId] ?: 0L)
      }
      if (isCancelled) {
        promise.resolve(makeReceipt(false, "none", "cancelled", safeToken))
        return@runOnUiThread
      }

      val activity = reactContext.currentActivity
      if (activity == null || activity.isFinishing || activity.isDestroyed) {
        promise.resolve(makeReceipt(false, "none", "not_found", safeToken))
        return@runOnUiThread
      }
      val decorView = activity.window?.decorView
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

      if (!isViewChainVisible(webView, decorView)) {
        promise.resolve(makeReceipt(false, "none", "not_visible", safeToken))
        return@runOnUiThread
      }

      val currentItem = try {
        webView.copyBackForwardList()?.currentItem
      } catch (_: Throwable) {
        null
      }
      val committedUrl = currentItem?.url?.trim().orEmpty()
      if (committedUrl.isNotEmpty() && !committedUrl.equals("about:blank", ignoreCase = true)) {
        webView.reload()
        promise.resolve(makeReceipt(true, "android_webview_reload", "ok", safeToken))
        return@runOnUiThread
      }

      if (!allowInitialGetReplay) {
        promise.resolve(makeReceipt(false, "none", "unsafe_request_semantics", safeToken))
        return@runOnUiThread
      }
      val safeUrl = validateHttpUrl(trimmedExpected)
      if (safeUrl == null) {
        promise.resolve(makeReceipt(false, "none", "invalid_url", safeToken))
        return@runOnUiThread
      }
      val expectedKey = normalizedComparableUrlKey(safeUrl)
      if (expectedKey == null) {
        promise.resolve(makeReceipt(false, "none", "invalid_url", safeToken))
        return@runOnUiThread
      }
      val liveUrls = listOfNotNull(webView.url, webView.originalUrl)
        .map { it.trim() }
        .filter { it.isNotEmpty() && !it.equals("about:blank", ignoreCase = true) }
      for (liveUrl in liveUrls) {
        val liveKey = normalizedComparableUrlKey(liveUrl)
        if (liveKey == null || liveKey != expectedKey) {
          promise.resolve(makeReceipt(false, "none", "unsafe_request_semantics", safeToken))
          return@runOnUiThread
        }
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

  private fun isViewChainVisible(leaf: View, root: View): Boolean {
    var cur: View? = leaf
    while (cur != null) {
      if (cur.visibility != View.VISIBLE || cur.alpha <= 0.01f) {
        return false
      }
      if (cur === root) {
        return true
      }
      val parent = cur.parent
      cur = parent as? View
    }
    return false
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

  private fun normalizedComparableUrlKey(raw: String): String? {
    val uri = try {
      Uri.parse(raw)
    } catch (_: Throwable) {
      return null
    }
    val scheme = uri.scheme?.lowercase() ?: return null
    if (scheme != "http" && scheme != "https") return null
    val host = uri.host?.lowercase() ?: return null
    if (host.isBlank() || !uri.userInfo.isNullOrEmpty()) return null
    val defaultPort = if (scheme == "https") 443 else 80
    val portPart = if (uri.port != -1 && uri.port != defaultPort) ":${uri.port}" else ""
    val pathPart = uri.encodedPath?.takeIf { it.isNotEmpty() } ?: "/"
    val queryPart = uri.encodedQuery?.let { "?$it" } ?: ""
    return "$scheme://$host$portPart$pathPart$queryPart"
  }

  companion object {
    private const val MAX_TRACKED_CANCELLED_TOKENS = 512
  }
}
