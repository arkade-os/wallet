#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

# The app package links UIKit and Tauri. Exercise the same session code without an iOS SDK.
swift package --package-path "$root" dump-package >/dev/null
mkdir "$work/Sources"
cp "$root/Sources/ReaderSessionState.swift" "$work/Sources/"
cp -R "$root/Tests" "$work/Tests"
cat >"$work/Package.swift" <<'SWIFT'
// swift-tools-version:5.7
import PackageDescription
let package = Package(name: "tauri-plugin-smartcard", targets: [
    .target(name: "tauri-plugin-smartcard", path: "Sources"),
    .testTarget(name: "SmartcardTests", dependencies: ["tauri-plugin-smartcard"], path: "Tests"),
])
SWIFT
swift test --package-path "$work"
