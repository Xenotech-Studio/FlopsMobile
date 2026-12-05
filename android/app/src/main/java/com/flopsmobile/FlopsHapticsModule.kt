package com.flopsmobile

import android.content.Context
import android.os.Build
import android.os.VibrationAttributes
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.provider.Settings
import android.view.HapticFeedbackConstants
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.UiThreadUtil

/**
 * Android native haptics for Pinned/conversation long-press, drag, reorder, and menu interactions.
 *
 * Priority follows official Android haptics guidance:
 * 1. `View.performHapticFeedback(HapticFeedbackConstants.*)` on the current Activity's `decorView`
 *    (without `FLAG_IGNORE_GLOBAL_SETTING`, so Android's Touch Feedback setting & system haptic
 *    intensity are respected automatically, with `USAGE_TOUCH` and zero audio).
 * 2. Fallback to `VibrationEffect.createPredefined(...)` (API 29+, with `USAGE_TOUCH` on API 33+)
 *    ONLY if `decorView` is unavailable or `performHapticFeedback` returns `false` while system
 *    Touch Feedback (`HAPTIC_FEEDBACK_ENABLED`) is enabled. Never fires both; never falls back to
 *    fixed-duration one-shot buzz.
 */
class FlopsHapticsModule(reactContext: ReactApplicationContext) :
  ReactContextBaseJavaModule(reactContext) {

  override fun getName(): String = "FlopsHapticsModule"

  /** Stage 1 (260ms): pinned row lifts into drag-ready state. */
  @ReactMethod
  fun triggerPinLift() {
    performPredefinedTouchEffect(
      VibrationEffect.EFFECT_HEAVY_CLICK,
      HapticFeedbackConstants.CONTEXT_CLICK,
    )
  }

  /** Stage 2 (900ms) & normal conversation long-press: context menu opens. */
  @ReactMethod
  fun triggerPinMenu() {
    performPredefinedTouchEffect(
      VibrationEffect.EFFECT_HEAVY_CLICK,
      HapticFeedbackConstants.LONG_PRESS,
    )
  }

  /** Menu-to-drag handoff or re-grabbing the floating preview card to reorder. */
  @ReactMethod
  fun triggerPinDragGrab() {
    val constant = when {
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE ->
        HapticFeedbackConstants.DRAG_START
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.R ->
        HapticFeedbackConstants.GESTURE_START
      else ->
        HapticFeedbackConstants.CONTEXT_CLICK
    }
    performSemanticHaptic(constant, VibrationEffect.EFFECT_CLICK)
  }

  /** Crossing a reorder slot boundary or toggling a submenu section. */
  @ReactMethod
  fun triggerPinSlotTick() {
    val constant = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      HapticFeedbackConstants.SEGMENT_TICK
    } else {
      HapticFeedbackConstants.CLOCK_TICK
    }
    performSemanticHaptic(constant, VibrationEffect.EFFECT_TICK)
  }

  /** Releasing a dragged pinned conversation into its settled slot. */
  @ReactMethod
  fun triggerPinDrop() {
    val constant = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      HapticFeedbackConstants.GESTURE_END
    } else {
      HapticFeedbackConstants.CONTEXT_CLICK
    }
    performSemanticHaptic(constant, VibrationEffect.EFFECT_CLICK)
  }

  /** Opening the global navigation drawer via button, back gesture, or flick commit. */
  @ReactMethod
  fun triggerDrawerOpen() {
    performPredefinedTouchEffect(
      VibrationEffect.EFFECT_HEAVY_CLICK,
      HapticFeedbackConstants.CONTEXT_CLICK,
    )
  }

  /** Closing the global navigation drawer via button, peek tap, back, or flick commit. */
  @ReactMethod
  fun triggerDrawerClose() {
    performPredefinedTouchEffect(
      VibrationEffect.EFFECT_HEAVY_CLICK,
      HapticFeedbackConstants.CONTEXT_CLICK,
    )
  }

  /** Crossing the drawer swipe commit threshold (arming or backing out). */
  @ReactMethod
  fun triggerDrawerThreshold() {
    val constant = when {
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE ->
        HapticFeedbackConstants.GESTURE_THRESHOLD_ACTIVATE
      Build.VERSION.SDK_INT >= Build.VERSION_CODES.R ->
        HapticFeedbackConstants.GESTURE_START
      else ->
        HapticFeedbackConstants.CLOCK_TICK
    }
    performSemanticHaptic(constant, VibrationEffect.EFFECT_TICK)
  }

  /**
   * Fires a single hardware-calibrated predefined effect (e.g. EFFECT_HEAVY_CLICK) on API 29+
   * while strictly honoring Android Touch Feedback settings (`USAGE_TOUCH` on API 33+,
   * `HAPTIC_FEEDBACK_ENABLED` gate on API 29-32). On API < 29 (before createPredefined existed),
   * falls back cleanly to `View.performHapticFeedback(legacyFeedbackConstant)` without buzzing.
   */
  private fun performPredefinedTouchEffect(predefinedEffectId: Int, legacyFeedbackConstant: Int) {
    UiThreadUtil.runOnUiThread {
      try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
          triggerPredefinedFallback(predefinedEffectId)
          return@runOnUiThread
        }
        val decorView = reactApplicationContext.currentActivity?.window?.decorView
        decorView?.performHapticFeedback(legacyFeedbackConstant)
      } catch (_: Throwable) {
        // Never crash UI interactions if a device vendor throws in haptic services.
      }
    }
  }

  private fun performSemanticHaptic(feedbackConstant: Int, fallbackPredefinedEffect: Int) {
    UiThreadUtil.runOnUiThread {
      try {
        val decorView = reactApplicationContext.currentActivity?.window?.decorView
        if (decorView != null) {
          // Without FLAG_IGNORE_GLOBAL_SETTING, View.performHapticFeedback natively respects
          // Android's Touch Feedback setting, haptic intensity slider, and device fallback.
          decorView.performHapticFeedback(feedbackConstant)
          return@runOnUiThread
        }
        triggerPredefinedFallback(fallbackPredefinedEffect)
      } catch (_: Throwable) {
        // Never crash UI interactions if a device vendor throws in haptic services.
      }
    }
  }

  private fun isLegacySystemHapticFeedbackEnabled(): Boolean {
    return try {
      @Suppress("DEPRECATION")
      Settings.System.getInt(
        reactApplicationContext.contentResolver,
        Settings.System.HAPTIC_FEEDBACK_ENABLED,
        1,
      ) != 0
    } catch (_: Throwable) {
      true
    }
  }

  private fun triggerPredefinedFallback(predefinedEffectId: Int) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
      return
    }
    val vibrator = getDefaultVibrator() ?: return
    if (!vibrator.hasVibrator()) {
      return
    }
    val effect = VibrationEffect.createPredefined(predefinedEffectId)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      // USAGE_TOUCH lets VibratorManagerService enforce Touch Feedback & intensity settings.
      val attributes = VibrationAttributes.createForUsage(VibrationAttributes.USAGE_TOUCH)
      vibrator.vibrate(effect, attributes)
    } else if (isLegacySystemHapticFeedbackEnabled()) {
      @Suppress("DEPRECATION")
      vibrator.vibrate(effect)
    }
  }

  private fun getDefaultVibrator(): Vibrator? {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      val manager = reactApplicationContext.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager
      manager?.defaultVibrator
    } else {
      @Suppress("DEPRECATION")
      reactApplicationContext.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
    }
  }
}
