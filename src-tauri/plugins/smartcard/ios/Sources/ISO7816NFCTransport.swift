import CoreNFC
import Foundation
import UIKit

// Plugin calls, tag callbacks and the lifecycle notification are serialized on the main queue.
final class ISO7816NFCTransport: NSObject, NFCTagReaderSessionDelegate {
    private let state = ReaderSessionState()
    private var reader: NFCTagReaderSession?
    private var card: NFCISO7816Tag?
    private var prompt = ""

    static var available: Bool {
        #if targetEnvironment(simulator)
        return false
        #else
        return NFCTagReaderSession.readingAvailable
        #endif
    }

    override init() {
        super.init()
        NotificationCenter.default.addObserver(self, selector: #selector(backgrounded),
            name: UIApplication.didEnterBackgroundNotification, object: nil)
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
        reader?.invalidate()
    }

    @MainActor func connect(application: String, message: String, timeoutMs: UInt64, answer: @escaping CardAnswer) {
        disconnect(success: false, message: nil)
        guard Self.available else { answer(.failure(.unavailable)); return }
        prompt = message
        state.begin(application: application, timeoutMs: timeoutMs, now: Self.now, answer: answer)
        start()
    }

    @MainActor private func start() {
        let app: ReaderSessionState.App
        switch UIApplication.shared.applicationState {
        case .active: app = .active
        case .inactive: app = .inactive
        default: app = .background
        }
        switch state.start(app, now: Self.now) {
        case .stop: return
        case .wait: later(0.1) { $0.start() }
        case .scan(let remaining):
            guard let session = NFCTagReaderSession(pollingOption: .iso14443, delegate: self, queue: .main) else {
                state.fail(.unavailable)
                return
            }
            reader = session
            session.alertMessage = prompt
            session.begin()
            later(remaining) { $0.state.fail(.absent) }
        }
    }

    func tagReaderSessionDidBecomeActive(_ session: NFCTagReaderSession) {}

    func tagReaderSession(_ session: NFCTagReaderSession, didDetect tags: [NFCTag]) {
        guard reader === session, state.phase == .scanning else { return }
        guard tags.count == 1, case let .iso7816(tag) = tags[0] else {
            _ = state.detected(count: tags.count, selected: nil)
            return
        }
        guard state.detected(count: 1, selected: tag.initialSelectedAID) else { return }
        later(10) { $0.state.fail(.absent) }
        session.connect(to: tags[0]) { [weak self] error in
            DispatchQueue.main.async { [weak self] in
                guard let self, self.reader === session, self.state.phase == .connecting else { return }
                if let error { self.commandFailed(error); return }
                self.card = tag
                self.state.connected()
            }
        }
    }

    func transmit(_ hex: String, answer: @escaping CardAnswer) {
        guard state.transmit(answer) else { return }
        guard let session = reader, let card, card.isAvailable else { state.fail(.absent); return }
        guard var command = try? RawAPDU.decode(hex) else { state.fail(.failed); return }
        defer { command.resetBytes(in: command.indices) }
        guard let apdu = NFCISO7816APDU(data: command) else { state.fail(.failed); return }
        later(10) { $0.state.fail(.absent) }
        card.sendCommand(apdu: apdu) { [weak self] data, sw1, sw2, error in
            DispatchQueue.main.async { [weak self] in
                guard let self, self.reader === session, self.state.phase == .sending else { return }
                if let error { self.commandFailed(error); return }
                self.state.received(data, sw1: sw1, sw2: sw2)
            }
        }
    }

    func show(_ message: String) {
        prompt = message
        reader?.alertMessage = message
    }

    func disconnect(success: Bool, message: String?) {
        let sheet = state.close(success: success, message: message)
        let session = reader
        reader = nil
        card = nil
        prompt = ""
        switch sheet {
        case .success(let text):
            if let text { session?.alertMessage = text }
            session?.invalidate()
        case .error(let text):
            session?.invalidate(errorMessage: text ?? CocoaError(.userCancelled).localizedDescription)
        }
    }

    @objc private func backgrounded() {
        state.fail(.absent)
        disconnect(success: false, message: nil)
    }

    func tagReaderSession(_ session: NFCTagReaderSession, didInvalidateWithError error: Error) {
        guard reader === session else { return }
        reader = nil
        card = nil
        let failure = Self.failure(error)
        if failure == .busy && state.retryBusy(now: Self.now) {
            later(0.4) { $0.start() }
        } else {
            state.fail(failure)
        }
    }

    private func commandFailed(_ error: Error) {
        // The delegate reports whether the system invalidated the session or the user cancelled it.
        if (error as? NFCReaderError)?.code == .readerTransceiveErrorSessionInvalidated { return }
        state.fail(Self.failure(error))
    }

    private static func failure(_ error: Error) -> ReaderFailure {
        guard let error = error as? NFCReaderError else { return .failed }
        switch error.code {
        case .readerSessionInvalidationErrorUserCanceled: return .cancelled
        case .readerSessionInvalidationErrorSystemIsBusy: return .busy
        case .readerErrorRadioDisabled: return .disabled
        case .readerErrorUnsupportedFeature, .readerErrorSecurityViolation: return .unavailable
        case .readerSessionInvalidationErrorSessionTimeout, .readerSessionInvalidationErrorSessionTerminatedUnexpectedly,
             .readerTransceiveErrorTagConnectionLost, .readerTransceiveErrorTagNotConnected,
             .readerTransceiveErrorRetryExceeded, .readerTransceiveErrorSessionInvalidated: return .absent
        default: return .failed
        }
    }

    private static var now: TimeInterval { ProcessInfo.processInfo.systemUptime }

    private func later(_ seconds: TimeInterval, _ action: @escaping @MainActor (ISO7816NFCTransport) -> Void) {
        let revision = state.revision
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds) { [weak self] in
            guard let self, self.state.revision == revision else { return }
            action(self)
        }
    }
}
