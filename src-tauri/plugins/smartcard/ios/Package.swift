// swift-tools-version:5.7
import PackageDescription

let package = Package(
    name: "tauri-plugin-smartcard",
    platforms: [.iOS(.v15)],
    products: [.library(name: "tauri-plugin-smartcard", type: .static, targets: ["tauri-plugin-smartcard"])],
    dependencies: [.package(name: "Tauri", path: "../.tauri/tauri-api")],
    targets: [
        .target(name: "tauri-plugin-smartcard", dependencies: [.byName(name: "Tauri")], path: "Sources"),
        .testTarget(name: "SmartcardTests", dependencies: ["tauri-plugin-smartcard"], path: "Tests"),
    ]
)
