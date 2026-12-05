import CoreHaptics
import Foundation
import UIKit

/// Single-impulse specification for Pinned conversation Stage 1 lift.
/// Primary path uses UIKit's hardware-calibrated `.rigid` single impact (`intensity: 1.0`,
/// pre-warmed on finger-down 260ms before Stage 1, zero audio, single pulse) for a firmer,
/// crisper snap than raw high-sharpness Core Haptics transients or dull `.heavy` thuds.
/// Core Haptics (`playsHapticsOnly = true`, `sharpness: 1.0`) is kept as secondary spec.
enum PinLiftHapticSpec {
  static let intensity: Float = 1.0
  static let sharpness: Float = 1.0
  static let relativeTime: TimeInterval = 0
}

protocol PinLiftCoreHapticsBackend: AnyObject {
  var supportsHaptics: Bool { get }
  func prepare() throws
  func trigger() throws
}

protocol PinLiftFallbackBackend: AnyObject {
  func prepare()
  func trigger()
}

final class SystemCoreHapticsBackend: PinLiftCoreHapticsBackend {
  private var engine: CHHapticEngine?
  private var player: CHHapticPatternPlayer?
  private var isStarted = false

  var supportsHaptics: Bool {
    CHHapticEngine.capabilitiesForHardware().supportsHaptics
  }

  static func makeLiftPattern(
    intensity: Float = PinLiftHapticSpec.intensity,
    sharpness: Float = PinLiftHapticSpec.sharpness
  ) throws -> CHHapticPattern {
    let clampedIntensity = max(0.0, min(1.0, intensity))
    let clampedSharpness = max(0.0, min(1.0, sharpness))
    let event = CHHapticEvent(
      eventType: .hapticTransient,
      parameters: [
        CHHapticEventParameter(parameterID: .hapticIntensity, value: clampedIntensity),
        CHHapticEventParameter(parameterID: .hapticSharpness, value: clampedSharpness),
      ],
      relativeTime: PinLiftHapticSpec.relativeTime
    )
    return try CHHapticPattern(events: [event], parameters: [])
  }

  private func ensureEngineAndPlayer() throws -> (CHHapticEngine, CHHapticPatternPlayer) {
    if let existingEngine = engine {
      if !isStarted {
        try existingEngine.start()
        isStarted = true
      }
      if let existingPlayer = player {
        return (existingEngine, existingPlayer)
      }
      let pattern = try Self.makeLiftPattern()
      let createdPlayer = try existingEngine.makePlayer(with: pattern)
      player = createdPlayer
      return (existingEngine, createdPlayer)
    }

    let createdEngine = try CHHapticEngine()
    // Must be configured before start(): never process audio events or contend with AVAudioSession.
    createdEngine.playsHapticsOnly = true
    createdEngine.isAutoShutdownEnabled = true
    createdEngine.stoppedHandler = { [weak self] _ in
      DispatchQueue.main.async {
        self?.isStarted = false
      }
    }
    createdEngine.resetHandler = { [weak self] in
      DispatchQueue.main.async {
        self?.isStarted = false
        self?.player = nil
      }
    }
    try createdEngine.start()
    isStarted = true

    let pattern = try Self.makeLiftPattern()
    let createdPlayer = try createdEngine.makePlayer(with: pattern)
    engine = createdEngine
    player = createdPlayer
    return (createdEngine, createdPlayer)
  }

  func prepare() throws {
    guard supportsHaptics else { return }
    _ = try ensureEngineAndPlayer()
  }

  func trigger() throws {
    guard supportsHaptics else { return }
    let (_, activePlayer) = try ensureEngineAndPlayer()
    try activePlayer.start(atTime: CHHapticTimeImmediate)
  }
}

final class SystemUIImpactFallbackBackend: PinLiftFallbackBackend {
  private lazy var generator = UIImpactFeedbackGenerator(style: .rigid)

  func prepare() {
    generator.prepare()
  }

  func trigger() {
    generator.impactOccurred(intensity: 1.0)
    generator.prepare()
  }
}

final class PinLiftHapticsController {
  static let shared = PinLiftHapticsController(
    coreBackend: SystemCoreHapticsBackend(),
    fallbackBackend: SystemUIImpactFallbackBackend(),
    preferRigidImpact: true
  )

  private let coreBackend: PinLiftCoreHapticsBackend
  private let fallbackBackend: PinLiftFallbackBackend
  private let preferRigidImpact: Bool

  init(
    coreBackend: PinLiftCoreHapticsBackend,
    fallbackBackend: PinLiftFallbackBackend,
    preferRigidImpact: Bool = true
  ) {
    self.coreBackend = coreBackend
    self.fallbackBackend = fallbackBackend
    self.preferRigidImpact = preferRigidImpact
  }

  func preparePinLift() {
    if preferRigidImpact {
      fallbackBackend.prepare()
      return
    }
    if coreBackend.supportsHaptics {
      do {
        try coreBackend.prepare()
        return
      } catch {
        // Fall through to UIKit rigid impact preparation if Core Haptics is unavailable.
      }
    }
    fallbackBackend.prepare()
  }

  func triggerPinLift() {
    if preferRigidImpact {
      fallbackBackend.trigger()
      return
    }
    if coreBackend.supportsHaptics {
      do {
        try coreBackend.trigger()
        return
      } catch {
        // Single-shot fallback only when Core Haptics fails; never fires both.
      }
    }
    fallbackBackend.trigger()
  }
}

#if canImport(React)
import React

@objc(FlopsHapticsModule)
final class FlopsHapticsModule: NSObject {
  @objc static func requiresMainQueueSetup() -> Bool { false }

  @objc func preparePinLift() {
    DispatchQueue.main.async {
      PinLiftHapticsController.shared.preparePinLift()
    }
  }

  @objc func triggerPinLift() {
    DispatchQueue.main.async {
      PinLiftHapticsController.shared.triggerPinLift()
    }
  }
}
#endif
