// swift-tools-version: 6.0

import PackageDescription

// The Kuro Code iPhone app. Built and installed with xtool (https://github.com/xtool-org/xtool):
//   xtool dev
let package = Package(
    name: "K3Labs",
    platforms: [
        .iOS(.v17),
        .macOS(.v14),
    ],
    products: [
        // xtool bundles this library product as the app.
        .library(name: "K3Labs", targets: ["K3Labs"]),
    ],
    targets: [
        .target(
            name: "K3Labs",
            resources: [.process("Resources")],
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
    ]
)
