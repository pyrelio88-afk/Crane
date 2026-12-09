// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "CraneKit",
    platforms: [.macOS(.v13), .iOS(.v16)],
    products: [.library(name: "CraneKit", targets: ["CraneKit"])],
    targets: [
        .target(name: "CraneKit"),
        .testTarget(name: "CraneKitTests", dependencies: ["CraneKit"]),
    ]
)
