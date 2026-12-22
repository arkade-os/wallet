use super::backup::MAX_BYTES;
use std::fs::File;
use std::io::{ErrorKind, Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Runtime, WebviewWindow};
use tauri_plugin_clipboard_manager::{ClipboardExt, Error};
use zeroize::Zeroizing;

static CLIPBOARD_WRITES: AtomicUsize = AtomicUsize::new(0);

fn clipboard_failed(error: Error) -> String {
    format!("UNAVAILABLE: {error}")
}

// Linux clipboard reads must run off the UI thread to avoid a WebView ownership deadlock.
pub fn clipboard_read<R: Runtime>(app: &AppHandle<R>) -> Result<String, String> {
    app.clipboard().read_text().map_err(clipboard_failed)
}

/// Sensitive text stays out of clipboard histories and leaves the clipboard after a minute.
pub fn clipboard_write<R: Runtime>(
    app: AppHandle<R>,
    text: String,
    sensitive: bool,
) -> Result<(), String> {
    let write = CLIPBOARD_WRITES.fetch_add(1, Ordering::Relaxed) + 1;
    if !sensitive {
        return app.clipboard().write_text(text).map_err(clipboard_failed);
    }
    let text = Zeroizing::new(text);
    app.clipboard()
        .write_secret(text.as_str())
        .map_err(clipboard_failed)?;
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(60));
        let newest = CLIPBOARD_WRITES.load(Ordering::Relaxed) == write;
        // Another app may have copied something since.
        if newest && clipboard_read(&app).is_ok_and(|current| current == *text) {
            let _ = app.clipboard().clear();
        }
    });
    Ok(())
}

pub fn export_backup<R: Runtime>(
    window: &WebviewWindow<R>,
    contents: &str,
    file_name: &str,
) -> Result<(), String> {
    let destination = rfd::FileDialog::new()
        .set_parent(window)
        .set_title("Save encrypted Arkade backup")
        .add_filter("Encrypted Arkade backup", &["json"])
        .set_file_name(file_name)
        .save_file()
        .ok_or("USER_CANCELLED")?;
    // The message of the error would repeat the path.
    write_backup_file(&destination, contents)
        .map_err(|error| format!("WRITE_FAILED: {}", error.kind()))
}

pub fn import_backup<R: Runtime>(window: &WebviewWindow<R>) -> Result<String, String> {
    let source = rfd::FileDialog::new()
        .set_parent(window)
        .set_title("Open encrypted Arkade backup")
        .add_filter("Encrypted Arkade backup", &["json"])
        .pick_file()
        .ok_or("USER_CANCELLED")?;
    read_backup_file(&source)
}

fn write_backup_file(destination: &Path, contents: &str) -> std::io::Result<()> {
    let directory = destination.parent().ok_or(ErrorKind::NotFound)?;
    let mut temporary = tempfile::NamedTempFile::new_in(directory)?;
    temporary.write_all(contents.as_bytes())?;
    temporary.as_file().sync_all()?;
    temporary.persist(destination)?;
    #[cfg(unix)]
    File::open(directory)?.sync_all()?;
    Ok(())
}

fn read_backup_file(source: &Path) -> Result<String, String> {
    let mut contents = String::new();
    File::open(source)
        .and_then(|file| {
            file.take(MAX_BYTES as u64 + 1)
                .read_to_string(&mut contents)
        })
        .map_err(|error| match error.kind() {
            ErrorKind::InvalidData => "INVALID_FILE: not UTF-8".to_owned(),
            kind => format!("UNAVAILABLE: {kind}"),
        })?;
    if contents.len() > MAX_BYTES {
        return Err("INVALID_FILE: too large".into());
    }
    Ok(contents)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backups_round_trip_and_replace_atomically() {
        let directory = tempfile::tempdir().unwrap();
        let destination = directory.path().join("wallet.json");
        for contents in ["first", "second"] {
            write_backup_file(&destination, contents).unwrap();
            assert_eq!(read_backup_file(&destination).unwrap(), contents);
        }
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&destination)
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }
    }

    #[test]
    fn failed_persistence_does_not_leave_a_temporary_file() {
        let directory = tempfile::tempdir().unwrap();
        let destination = directory.path().join("existing-directory");
        std::fs::create_dir(&destination).unwrap();
        assert!(write_backup_file(&destination, "backup").is_err());
        assert!(destination.is_dir());
        assert_eq!(std::fs::read_dir(directory.path()).unwrap().count(), 1);
    }

    #[test]
    fn imports_reject_invalid_utf8_and_oversized_files() {
        let directory = tempfile::tempdir().unwrap();
        let source = directory.path().join("wallet.json");
        std::fs::write(&source, [0xff, 0xfe]).unwrap();
        assert_eq!(
            read_backup_file(&source).unwrap_err(),
            "INVALID_FILE: not UTF-8"
        );
        File::create(&source)
            .unwrap()
            .set_len(MAX_BYTES as u64 + 1)
            .unwrap();
        assert_eq!(
            read_backup_file(&source).unwrap_err(),
            "INVALID_FILE: too large"
        );
    }
}
