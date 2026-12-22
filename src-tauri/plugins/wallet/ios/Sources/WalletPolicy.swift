import Foundation

enum WalletPolicyError: Error {
    case invalidSecret
    case invalidBackup
}

enum WalletPolicy {
    static let secretLimit = 2_560
    static let backupLimit = 32 * 1_024 * 1_024

    static func validateSecretKey(_ key: String) throws {
        guard key == "encrypted_mnemonic" || key == "encrypted_private_key" else {
            throw WalletPolicyError.invalidSecret
        }
    }

    static func secretData(key: String, value: String) throws -> Data {
        try validateSecretKey(key)
        let data = Data(value.utf8)
        guard !data.isEmpty, data.count <= secretLimit else { throw WalletPolicyError.invalidSecret }
        return data
    }

    static func backupText(_ data: Data) throws -> String {
        guard data.count <= backupLimit, let contents = String(data: data, encoding: .utf8) else {
            throw WalletPolicyError.invalidBackup
        }
        return contents
    }

    static func trustedOrigin(_ url: URL?) -> Bool {
        guard let url = url, let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.user == nil, components.password == nil, components.port == nil else { return false }
        let scheme = components.scheme?.lowercased()
        let host = components.host?.lowercased()
        return (scheme == "tauri" && host == "localhost")
            || (["http", "https"].contains(scheme ?? "") && host == "tauri.localhost")
    }

    static func allowedIntent(_ raw: String) -> Bool {
        guard !raw.isEmpty, raw.utf8.count <= 6_000,
              !raw.unicodeScalars.contains(where: { $0.value <= 32 || $0.value == 127 }),
              let decoded = raw.removingPercentEncoding,
              !decoded.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }),
              let components = URLComponents(string: raw), components.user == nil,
              components.password == nil, let scheme = components.scheme?.lowercased() else { return false }
        if scheme == "bitcoin" || scheme == "lightning" {
            guard let colon = raw.firstIndex(of: ":") else { return false }
            let payload = raw[raw.index(after: colon)...]
            return !payload.isEmpty && !payload.hasPrefix("/")
        }
        if scheme == "arkade" || scheme == "web+arkade" {
            return components.port == nil && ["send", "connect"].contains(components.host?.lowercased() ?? "")
        }
        return scheme == "https" && components.host?.lowercased() == "arkade.money"
            && (components.port == nil || components.port == 443)
            && (components.percentEncodedPath.isEmpty || components.percentEncodedPath == "/")
    }
}
