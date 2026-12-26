import Foundation
import XCTest
@testable import tauri_plugin_smartcard

final class ReaderSessionStateTests: XCTestCase {
    private let state = ReaderSessionState()
    private let aid = "5361746f43686970"
    private var answers = [Result<String, ReaderFailure>]()

    private func record(_ answer: Result<String, ReaderFailure>) {
        answers.append(answer)
    }

    private func begin() {
        state.begin(application: aid, timeoutMs: 45000, now: 0, answer: record)
    }

    private func scan() {
        begin()
        XCTAssertEqual(state.start(.active, now: 1), .scan(44))
    }

    private func connect() {
        scan()
        XCTAssertTrue(state.detected(count: 1, selected: aid.uppercased()))
        state.connected()
        XCTAssertEqual(answers.last, .success("9000"))
    }

    func testWaitingForThePreviousSheetToLeaveUsesTheOriginalDeadline() {
        begin()
        XCTAssertEqual(state.start(.inactive, now: 0), .wait)
        XCTAssertEqual(state.start(.inactive, now: 2), .wait)
        XCTAssertEqual(state.start(.active, now: 2.5), .scan(42.5))
        XCTAssertTrue(state.retryBusy(now: 3))
        XCTAssertEqual(state.start(.inactive, now: 3.5), .wait)
        XCTAssertEqual(state.start(.active, now: 4), .scan(41))
        XCTAssertFalse(state.retryBusy(now: 5))
        state.fail(.busy)
        XCTAssertEqual(answers, [.failure(.busy)])
    }

    func testInactiveAndBackgroundHaveDifferentLimits() {
        begin()
        XCTAssertEqual(state.start(.inactive, now: 3), .stop)
        begin()
        XCTAssertEqual(state.start(.background, now: 0), .stop)
        begin()
        XCTAssertEqual(state.start(.active, now: 45), .stop)
        XCTAssertEqual(answers, [.failure(.busy), .failure(.absent), .failure(.absent)])
    }

    func testRejectsMultipleTagsOtherApplicationsAndNonISOTags() {
        scan()
        XCTAssertFalse(state.detected(count: 2, selected: aid))
        XCTAssertEqual(state.close(success: false, message: "One card"), .error("One card"))
        scan()
        XCTAssertFalse(state.detected(count: 1, selected: "A000000001"))
        scan()
        XCTAssertFalse(state.detected(count: 1, selected: nil))
        XCTAssertEqual(answers, [.failure(.multiple), .failure(.absent), .failure(.absent)])
    }

    func testLateTagAndTimeoutCannotSettleACancelledConnection() {
        scan()
        let scanRevision = state.revision
        XCTAssertTrue(state.detected(count: 1, selected: aid))
        XCTAssertNotEqual(state.revision, scanRevision)
        XCTAssertFalse(state.retryBusy(now: 2))
        XCTAssertFalse(state.detected(count: 1, selected: aid))
        XCTAssertEqual(state.close(success: false, message: "Cancelled"), .error("Cancelled"))
        state.connected()
        state.fail(.absent)
        XCTAssertFalse(state.detected(count: 1, selected: aid))
        XCTAssertEqual(answers, [.failure(.cancelled)])
    }

    func testNewRequestCancelsAnUnfinishedOpenOrSendExactlyOnce() {
        begin()
        connect()
        XCTAssertTrue(state.transmit(record))
        begin()
        state.received(Data(), sw1: 0x90, sw2: 0)
        XCTAssertEqual(answers, [.failure(.cancelled), .success("9000"), .failure(.cancelled)])
    }

    func testUserCancellationStaysDistinctFromAnAbsentCardUntilNextOpen() {
        connect()
        state.fail(.cancelled)
        state.fail(.absent)
        XCTAssertFalse(state.transmit(record))
        state.close(success: false, message: nil)
        XCTAssertFalse(state.transmit(record))
        connect()
        state.fail(.absent)
        XCTAssertFalse(state.transmit(record))
        XCTAssertEqual(answers, [.success("9000"), .failure(.cancelled), .failure(.cancelled),
                                 .success("9000"), .failure(.absent)])
    }

    func testInvalidationSettlesTheCommandEvenIfNoReplyComes() {
        connect()
        XCTAssertTrue(state.transmit(record))
        state.fail(.absent)
        state.received(Data([0x12]), sw1: 0x90, sw2: 0)
        XCTAssertEqual(state.close(success: true, message: nil), .error(nil))
        XCTAssertEqual(answers, [.success("9000"), .failure(.absent)])
    }

    func testOneSendAtATimeAndAStatusWordAfterTheData() {
        connect()
        XCTAssertTrue(state.transmit(record))
        let sending = state.revision
        XCTAssertFalse(state.transmit(record))
        state.received(Data([0, 0xab]), sw1: 0x9c, sw2: 2)
        XCTAssertTrue(state.transmit(record))
        XCTAssertNotEqual(state.revision, sending)
        state.received(Data(), sw1: 0x90, sw2: 0)
        XCTAssertEqual(state.close(success: true, message: "Signed"), .success("Signed"))
        XCTAssertEqual(answers, [.success("9000"), .failure(.busy), .success("00ab9c02"), .success("9000")])
    }

    func testHexDecodingPreservesCommandBytes() throws {
        XCTAssertEqual(try RawAPDU.decode("b03C000000"), Data([0xb0, 0x3c, 0, 0, 0]))
        for invalid in ["", "b03c", "000000000", "b03cXX0000", String(repeating: "00", count: 262)] {
            XCTAssertThrowsError(try RawAPDU.decode(invalid))
        }
    }
}
