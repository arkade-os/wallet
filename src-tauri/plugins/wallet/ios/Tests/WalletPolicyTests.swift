import Foundation
import XCTest
@testable import tauri_plugin_wallet

final class WalletPolicyTests: XCTestCase {
    func testOnlyOpaqueEncryptedWalletSlotsAreAcceptedWithByteLimits() throws {
        for key in ["encrypted_mnemonic", "encrypted_private_key"] {
            XCTAssertEqual(try WalletPolicy.secretData(key: key, value: "encrypted").count, 9)
        }
        XCTAssertThrowsError(try WalletPolicy.secretData(key: "mnemonic", value: "test"))
        XCTAssertThrowsError(try WalletPolicy.secretData(key: "encrypted_mnemonic", value: ""))
        let boundary = String(repeating: "🦊", count: 640)
        XCTAssertEqual(try WalletPolicy.secretData(key: "encrypted_mnemonic", value: boundary).count, 2_560)
        XCTAssertThrowsError(try WalletPolicy.secretData(key: "encrypted_mnemonic", value: boundary + "a"))
    }

    func testBackupTextIsStrictUTF8AndBounded() throws {
        XCTAssertEqual(try WalletPolicy.backupText(Data("backup".utf8)), "backup")
        XCTAssertThrowsError(try WalletPolicy.backupText(Data([0xff, 0xfe])))
        XCTAssertThrowsError(try WalletPolicy.backupText(Data(repeating: 32, count: WalletPolicy.backupLimit + 1)))
    }

    func testNativeAuthorityOnlyAvailableToBundledOrigin() {
        for raw in ["tauri://localhost/", "https://tauri.localhost/", "http://tauri.localhost/"] {
            XCTAssertTrue(WalletPolicy.trustedOrigin(URL(string: raw)), raw)
        }
        for raw in ["https://arkade.money/", "tauri://localhost:3002/", "tauri://user@localhost/",
                    "https://tauri.localhost.evil/", "http://127.0.0.1:3002/", "http://localhost:3002/"] {
            XCTAssertFalse(WalletPolicy.trustedOrigin(URL(string: raw)), raw)
        }
        XCTAssertFalse(WalletPolicy.trustedOrigin(nil))
    }
}
