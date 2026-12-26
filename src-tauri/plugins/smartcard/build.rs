fn main() {
    tauri_plugin::Builder::new(&["available", "open", "setup", "sign", "close"]).build();
}
