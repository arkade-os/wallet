import Foundation

enum ReaderFailure: String, Error {
    case unavailable = "UNAVAILABLE"
    case disabled = "DISABLED"
    case busy = "BUSY"
    case cancelled = "USER_CANCELLED"
    case absent = "ABSENT"
    case multiple = "MULTIPLE"
    case failed = "FAILED"
}

typealias CardAnswer = (Result<String, ReaderFailure>) -> Void

final class ReaderSessionState {
    enum Phase { case idle, waiting, scanning, connecting, connected, sending, failed }
    enum App { case active, inactive, background }
    enum Start: Equatable { case wait, scan(TimeInterval), stop }
    enum Sheet: Equatable { case success(String?), error(String?) }

    private(set) var phase = Phase.idle {
        didSet { revision &+= 1 }
    }
    private(set) var revision: UInt64 = 0
    private var stopped = ReaderFailure.absent
    private var pending: CardAnswer?
    private var application = ""
    private var deadline: TimeInterval = 0
    private var activeBy: TimeInterval = 0
    private var retried = false

    func begin(application: String, timeoutMs: UInt64, now: TimeInterval, answer: @escaping CardAnswer) {
        close(success: false, message: nil)
        stopped = .absent
        pending = answer
        self.application = application.uppercased()
        deadline = now + Double(timeoutMs) / 1000
        activeBy = now + 3
        retried = false
        phase = .waiting
    }

    func start(_ app: App, now: TimeInterval) -> Start {
        guard phase == .waiting else { return .stop }
        guard app != .background, now < deadline else {
            fail(.absent)
            return .stop
        }
        if app == .inactive {
            if now < activeBy { return .wait }
            fail(.busy)
            return .stop
        }
        phase = .scanning
        return .scan(deadline - now)
    }

    func retryBusy(now: TimeInterval) -> Bool {
        guard phase == .scanning, !retried, now < deadline else { return false }
        retried = true
        activeBy = now + 3
        phase = .waiting
        return true
    }

    func detected(count: Int, selected: String?) -> Bool {
        guard phase == .scanning else { return false }
        guard count == 1, !application.isEmpty, selected?.uppercased() == application else {
            fail(count > 1 ? .multiple : .absent)
            return false
        }
        phase = .connecting
        return true
    }

    func connected() {
        guard phase == .connecting else { return }
        // Core NFC selects the application itself and exposes no SELECT response bytes.
        resolve("9000")
    }

    func transmit(_ answer: @escaping CardAnswer) -> Bool {
        guard phase == .connected else {
            answer(.failure(pending == nil ? stopped : .busy))
            return false
        }
        phase = .sending
        pending = answer
        return true
    }

    func received(_ data: Data, sw1: UInt8, sw2: UInt8) {
        guard phase == .sending else { return }
        guard data.count <= 4096 else { fail(.failed); return }
        let hex = data.map { String(format: "%02x", $0) }.joined()
        resolve(hex + String(format: "%02x%02x", sw1, sw2))
    }

    private func resolve(_ reply: String) {
        let response = pending
        pending = nil
        phase = .connected
        response?(.success(reply))
    }

    func fail(_ reason: ReaderFailure) {
        guard phase != .idle, phase != .failed else { return }
        stopped = reason
        phase = .failed
        let response = pending
        pending = nil
        response?(.failure(reason))
    }

    @discardableResult
    func close(success: Bool, message: String?) -> Sheet {
        let succeeded = success && phase == .connected
        fail(.cancelled)
        phase = .idle
        return succeeded ? .success(message) : .error(message)
    }
}

enum RawAPDU {
    static func decode(_ hex: String) throws -> Data {
        let length = hex.utf8.count
        guard (8...522).contains(length), length.isMultiple(of: 2) else { throw ReaderFailure.failed }
        var command = Data(capacity: length / 2)
        var bytes = hex.utf8.makeIterator()
        while let high = bytes.next(), let low = bytes.next() {
            guard let a = digit(high), let b = digit(low) else {
                command.resetBytes(in: command.indices)
                throw ReaderFailure.failed
            }
            command.append(a << 4 | b)
        }
        return command
    }

    private static func digit(_ value: UInt8) -> UInt8? {
        switch value {
        case 48...57: return value - 48
        case 65...70: return value - 55
        case 97...102: return value - 87
        default: return nil
        }
    }
}
