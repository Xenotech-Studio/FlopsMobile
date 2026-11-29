import Foundation
import Photos
import UIKit

// Shared with the native simulator probe; no read-library access or custom albums.
enum PhotoLibraryWriteError: String, Error {
  case denied = "PHOTO_PERMISSION_DENIED"
  case restricted = "PHOTO_PERMISSION_RESTRICTED"
  case invalidFile = "PHOTO_INVALID_FILE"
  case writeFailed = "PHOTO_WRITE_FAILED"
}

enum PhotoLibraryWriter {
  static func authorize(_ completion: @escaping (PhotoLibraryWriteError?) -> Void) {
    func finish(_ status: PHAuthorizationStatus) {
      switch status {
      case .authorized, .limited: completion(nil)
      case .restricted: completion(.restricted)
      default: completion(.denied)
      }
    }
    let status = PHPhotoLibrary.authorizationStatus(for: .addOnly)
    if status == .notDetermined {
      DispatchQueue.main.async {
        PHPhotoLibrary.requestAuthorization(for: .addOnly, handler: finish)
      }
    } else {
      finish(status)
    }
  }

  static func save(path: String, completion: @escaping (PhotoLibraryWriteError?) -> Void) {
    let url = URL(fileURLWithPath: path).standardizedFileURL.resolvingSymlinksInPath()
    let cache = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
      .standardizedFileURL.resolvingSymlinksInPath()
    guard url.path.hasPrefix(cache.path + "/"),
          url.deletingLastPathComponent().lastPathComponent.hasPrefix("image-share-"),
          UIImage(contentsOfFile: url.path) != nil else {
      completion(.invalidFile)
      return
    }
    authorize { error in
      guard error == nil else { completion(error); return }
      PHPhotoLibrary.shared().performChanges({
        let request = PHAssetCreationRequest.forAsset()
        request.addResource(with: .photo, fileURL: url, options: nil)
      }, completionHandler: { success, _ in
        // Do not propagate native errors containing paths or other private details.
        completion(success ? nil : .writeFailed)
      })
    }
  }
}

#if canImport(React)
import React

@objc(FlopsPhotoLibrary)
final class FlopsPhotoLibrary: NSObject {
  @objc static func requiresMainQueueSetup() -> Bool { false }

  @objc(authorize:rejecter:)
  func authorize(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
    PhotoLibraryWriter.authorize { error in
      if let error { reject(error.rawValue, "Photo library access unavailable", nil) }
      else { resolve(true) }
    }
  }

  @objc(save:resolver:rejecter:)
  func save(_ path: String, resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
    PhotoLibraryWriter.save(path: path) { error in
      if let error { reject(error.rawValue, "Photo library save failed", nil) }
      else { resolve(true) }
    }
  }
}
#endif
