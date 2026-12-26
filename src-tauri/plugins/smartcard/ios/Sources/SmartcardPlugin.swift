import Foundation
import Tauri

private struct Connect: Decodable {
    let application: String
    let message: String
    let timeoutMs: UInt64
}

private struct Transmit: Decodable { let command: String }
private struct Show: Decodable { let message: String }
private struct Disconnect: Decodable { let message: String?; let success: Bool }
private struct Status: Encodable { let supported: Bool; let enabled: Bool }
private struct Reply: Encodable { let reply: String }

final class SmartcardPlugin: Plugin {
    private lazy var reader = ISO7816NFCTransport()

    @objc public func nfcStatus(_ invoke: Invoke) {
        DispatchQueue.main.async {
            let available = ISO7816NFCTransport.available
            invoke.resolve(Status(supported: available, enabled: available))
        }
    }

    @objc public func connect(_ invoke: Invoke) {
        DispatchQueue.main.async {
            guard let args = try? invoke.parseArgs(Connect.self) else {
                invoke.reject("FAILED", code: "FAILED")
                return
            }
            self.reader.connect(application: args.application, message: args.message,
                                timeoutMs: args.timeoutMs, answer: Self.answer(invoke))
        }
    }

    @objc public func transmit(_ invoke: Invoke) {
        DispatchQueue.main.async {
            guard let args = try? invoke.parseArgs(Transmit.self) else {
                invoke.reject("FAILED", code: "FAILED")
                return
            }
            self.reader.transmit(args.command, answer: Self.answer(invoke))
        }
    }

    @objc public func show(_ invoke: Invoke) {
        DispatchQueue.main.async {
            if let args = try? invoke.parseArgs(Show.self) { self.reader.show(args.message) }
            invoke.resolve()
        }
    }

    @objc public func disconnect(_ invoke: Invoke) {
        DispatchQueue.main.async {
            let args = try? invoke.parseArgs(Disconnect.self)
            self.reader.disconnect(success: args?.success ?? false, message: args?.message)
            invoke.resolve()
        }
    }

    private static func answer(_ invoke: Invoke) -> CardAnswer {
        { result in
            switch result {
            case .success(let reply): invoke.resolve(Reply(reply: reply))
            case .failure(let reason): invoke.reject(reason.rawValue, code: reason.rawValue)
            }
        }
    }
}

@_cdecl("init_plugin_smartcard")
public func initPlugin() -> Plugin {
    SmartcardPlugin()
}
