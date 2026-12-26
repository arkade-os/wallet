fn main() {
    tauri_plugin::Builder::new(&["available", "open", "setup", "sign", "close"])
        .android_path("android")
        .ios_path("ios")
        .build();
}
