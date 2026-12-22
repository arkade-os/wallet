use super::{allowed_key, UNAVAILABLE};
use std::{ptr, slice};
use windows_sys::Win32::{
    Foundation::{GetLastError, ERROR_NOT_FOUND},
    Security::Credentials::{
        CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE,
        CRED_TYPE_GENERIC,
    },
};
use zeroize::Zeroizing;

fn target(namespace: &str, key: &str) -> Vec<u16> {
    format!("ArkadeWallet:{namespace}:{key}\0")
        .encode_utf16()
        .collect()
}

pub fn secret_get(namespace: &str, key: &str) -> Result<Option<String>, String> {
    allowed_key(key)?;
    let target = target(namespace, key);
    let mut credential: *mut CREDENTIALW = ptr::null_mut();
    unsafe {
        if CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut credential) == 0 {
            return if GetLastError() == ERROR_NOT_FOUND {
                Ok(None)
            } else {
                Err(UNAVAILABLE.into())
            };
        }
        let stored = &*credential;
        let result = if stored.CredentialBlobSize as usize <= super::SECRET_LIMIT
            && !stored.CredentialBlob.is_null()
        {
            String::from_utf8(
                slice::from_raw_parts(stored.CredentialBlob, stored.CredentialBlobSize as usize)
                    .to_vec(),
            )
            .map(Some)
            .map_err(|_| UNAVAILABLE.into())
        } else {
            Err(UNAVAILABLE.into())
        };
        if !stored.CredentialBlob.is_null() {
            ptr::write_bytes(stored.CredentialBlob, 0, stored.CredentialBlobSize as usize);
        }
        CredFree(credential.cast());
        result
    }
}

pub fn secret_set(namespace: &str, key: &str, value: &[u8]) -> Result<(), String> {
    allowed_key(key)?;
    if value.is_empty() || value.len() > super::SECRET_LIMIT {
        return Err("UNAVAILABLE: invalid wallet secret size".into());
    }
    let mut target = target(namespace, key);
    let mut value = Zeroizing::new(value.to_vec());
    let mut user = [0u16];
    let credential = CREDENTIALW {
        Type: CRED_TYPE_GENERIC,
        TargetName: target.as_mut_ptr(),
        CredentialBlobSize: value.len() as u32,
        CredentialBlob: value.as_mut_ptr(),
        Persist: CRED_PERSIST_LOCAL_MACHINE,
        UserName: user.as_mut_ptr(),
        ..Default::default()
    };
    if unsafe { CredWriteW(&credential, 0) } == 0 {
        return Err(UNAVAILABLE.into());
    }
    Ok(())
}

pub fn secret_remove(namespace: &str, key: &str) -> Result<(), String> {
    allowed_key(key)?;
    let target = target(namespace, key);
    if unsafe { CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0) } == 0
        && unsafe { GetLastError() } != ERROR_NOT_FOUND
    {
        return Err(UNAVAILABLE.into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_credentials_round_trip_replace_and_remove() {
        let namespace = format!(
            "native-plugin-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let key = "encrypted_mnemonic";
        assert_eq!(secret_get(&namespace, key).unwrap(), None);
        secret_set(&namespace, key, b"test-encrypted-ciphertext").unwrap();
        assert_eq!(
            secret_get(&namespace, key).unwrap().as_deref(),
            Some("test-encrypted-ciphertext")
        );
        assert!(secret_set(&namespace, key, &vec![0; super::super::SECRET_LIMIT + 1]).is_err());
        assert_eq!(
            secret_get(&namespace, key).unwrap().as_deref(),
            Some("test-encrypted-ciphertext")
        );
        secret_set(&namespace, key, b"replacement-ciphertext").unwrap();
        assert_eq!(
            secret_get(&namespace, key).unwrap().as_deref(),
            Some("replacement-ciphertext")
        );
        secret_remove(&namespace, key).unwrap();
        assert_eq!(secret_get(&namespace, key).unwrap(), None);
        secret_remove(&namespace, key).unwrap();
    }

    #[test]
    fn windows_credentials_reject_unsupported_keys_before_access() {
        let namespace = format!("native-plugin-test-invalid-{}", std::process::id());
        for key in ["", "password", "ENCRYPTED_MNEMONIC", "encrypted_mnemonic\0"] {
            assert_eq!(
                secret_get(&namespace, key),
                Err("UNAVAILABLE: unsupported wallet secret".into())
            );
            assert_eq!(
                secret_set(&namespace, key, b"not-seen"),
                Err("UNAVAILABLE: unsupported wallet secret".into())
            );
            assert_eq!(
                secret_remove(&namespace, key),
                Err("UNAVAILABLE: unsupported wallet secret".into())
            );
        }
    }
}
