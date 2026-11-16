// swift-tools-version: 5.8

// Google's MediaPipe Tasks for iOS, Vision only. Upstream (github.com/google-ai-edge/mediapipe,
// tag v1.2.3) publishes these prebuilt xcframeworks on dl.google.com through its Package.swift;
// depending on that package directly means cloning the whole 600 MB MediaPipe repo and pulling
// the Text, Audio, Retrieval and Decision binaries too. Same URLs and checksums as upstream.
import PackageDescription

let package = Package(
  name: "MediaPipeTasks",
  platforms: [.iOS(.v15)],
  products: [
    .library(name: "MediaPipeTasksVision", targets: ["MediaPipeTasksVision", "MediaPipeTasksVisionLink"]),
  ],
  targets: [
    .binaryTarget(
      name: "MediaPipeTasksCommonBinary",
      url: "https://dl.google.com/cpdc/20261111-125016/MediaPipeTasksCommon-1.2.3.xcframework.zip",
      checksum: "39990d7ff26dedeef5e0f43e7a8656ead9219b52133ae390af5e9ffcfa208b1f"),
    .binaryTarget(
      name: "MediaPipeTaskGraphsBinary",
      url: "https://dl.google.com/cpdc/20261111-125016/MediaPipeTaskGraphs-1.2.3.xcframework.zip",
      checksum: "706d2c894767e281ac5c02c27f1f4bba3c1f88b25a1a0ef51d134685ae30e05c"),
    .binaryTarget(
      name: "MediaPipeTasksVision",
      url: "https://dl.google.com/cpdc/20261111-125016/MediaPipeTasksVision-1.2.3.xcframework.zip",
      checksum: "5b420e4ce53681dbccc1b7ddcda3bd90a84d3e8c5f5b465abf02968d5155ceb1"),
    // Links the binaries the way upstream's MediaPipeTasksCommon target does. -all_load keeps the
    // linker from dropping the graphs' static calculator registrations.
    .target(
      name: "MediaPipeTasksVisionLink",
      dependencies: ["MediaPipeTasksCommonBinary", "MediaPipeTaskGraphsBinary", "MediaPipeTasksVision"],
      linkerSettings: [
        .unsafeFlags(["-Xlinker", "-all_load"]),
        .linkedLibrary("c++"),
        .linkedFramework("Accelerate"),
        .linkedFramework("AVFoundation"),
        .linkedFramework("CoreMedia"),
        .linkedFramework("CoreGraphics"),
        .linkedFramework("CoreImage"),
        .linkedFramework("CoreVideo"),
        .linkedFramework("QuartzCore"),
      ]),
  ]
)
