package io.arkade.smartcard

import java.io.IOException
import java.util.ArrayDeque
import org.junit.Assert.*
import org.junit.Test

class ReaderSessionTest {
    private val io = ArrayDeque<Runnable>()
    private val main = ArrayDeque<Runnable>()
    private var now = 0L
    private var alarm: Runnable? = null
    private var delay = 0L
    private val session = ReaderSession(io::addLast, main::addLast, { now },
        { task, ms -> alarm = task; delay = ms }, { if (alarm === it) alarm = null })

    private class Device : Reader {
        lateinit var tap: (Card) -> Unit
        var disabled = 0
        override fun enable(found: (Card) -> Unit) { tap = found }
        override fun disable() { disabled++ }
    }

    private class Tag(var reply: String = "9000") : Card {
        val commands = mutableListOf<String>()
        var timeout = 0
        var closed = false
        override fun connect(timeoutMs: Int) { timeout = timeoutMs }
        override fun transceive(command: ByteArray): ByteArray {
            assertEquals(10_000, timeout)
            commands.add(command.toHexString())
            if (reply == "lost") throw IOException()
            return reply.hexToByteArray()
        }
        override fun close() { closed = true }
    }

    private class Result : Answer {
        val values = mutableListOf<String>()
        override fun resolve(reply: String) { values.add(reply) }
        override fun reject(code: String) { values.add(code) }
        fun only(value: String) = assertEquals(listOf(value), values)
    }

    private val reader = Device()
    private val opening = Result()
    private val aid = "5361746f43686970"
    private fun open() = session.connect(reader, aid, 100, opening)
    private fun drain() {
        while (io.isNotEmpty() || main.isNotEmpty()) (io.poll() ?: main.remove()).run()
    }

    @Test fun firstTagWinsAndTheScanTimerCannotInterruptItsSelection() {
        open()
        val scanTimer = alarm!!
        val first = Tag("01029000")
        val second = Tag()
        now = 99
        reader.tap(first)
        reader.tap(second)
        assertEquals(10_000L, delay)
        now = 101
        scanTimer.run()
        drain()
        opening.only("01029000")
        assertNull(alarm)
        reader.tap(second)
        drain()
        assertEquals(listOf("00a4040008$aid"), first.commands)
        assertTrue(second.commands.isEmpty())
        session.close()
        drain()
        assertTrue(first.closed)
        assertEquals(1, reader.disabled)
    }

    @Test fun failedEnableLeavesNoReaderOrTimer() {
        var disabled = false
        val broken = object : Reader {
            override fun enable(found: (Card) -> Unit) { throw IllegalStateException() }
            override fun disable() { disabled = true }
        }
        session.connect(broken, aid, 100, opening)
        opening.only("FAILED")
        assertTrue(disabled)
        assertNull(alarm)
    }

    @Test fun otherCardsAreReleasedAndTheLastStatusReachesRust() {
        open()
        val other = Tag("6a82")
        reader.tap(other)
        now = 35
        drain()
        assertTrue(other.closed)
        assertEquals(65L, delay)
        val disabled = Tag("9c48")
        reader.tap(disabled)
        drain()
        assertTrue(disabled.closed)
        assertTrue(opening.values.isEmpty())
        now = 100
        alarm!!.run()
        opening.only("9c48")
        assertEquals(1, reader.disabled)
        val send = Result()
        session.transmit("b03c000000", send)
        send.only("ABSENT")
    }

    @Test fun aMatchingCardCanFollowADifferentCard() {
        open()
        reader.tap(Tag("6a82"))
        drain()
        reader.tap(Tag())
        drain()
        opening.only("9000")
        assertNull(alarm)
        assertEquals(0, reader.disabled)
    }

    @Test fun lateTagsAndTimersCannotReachTheNextReader() {
        open()
        val late = Tag()
        val timer = alarm!!
        val next = Device()
        val answer = Result()
        session.connect(next, aid, 50, answer)
        opening.only("USER_CANCELLED")
        reader.tap(late)
        timer.run()
        drain()
        assertTrue(late.commands.isEmpty())
        assertTrue(answer.values.isEmpty())
        alarm!!.run()
        answer.only("ABSENT")
        assertEquals(1, next.disabled)
    }

    @Test fun cancelDuringSelectionSettlesOnceEvenWhenTheReplyIsAlreadyPosted() {
        open()
        val tag = Tag()
        reader.tap(tag)
        io.remove().run()
        session.close()
        session.close()
        drain()
        opening.only("USER_CANCELLED")
        assertEquals(1, reader.disabled)
        assertTrue(tag.closed)
    }

    @Test fun lostCardAndConcurrentSendDoNotReplayACommand() {
        open()
        val tag = Tag()
        reader.tap(tag)
        drain()
        val first = Result()
        val second = Result()
        tag.reply = "lost"
        session.transmit("b03c000000", first)
        session.transmit("b03c000000", second)
        drain()
        first.only("ABSENT")
        second.only("BUSY")
        assertEquals(listOf("00a4040008$aid", "b03c000000"), tag.commands)
        assertTrue(tag.closed)
        assertEquals(1, reader.disabled)
    }

    @Test fun pauseAndTimeoutBothCancelAnOutstandingTransmit() {
        for (pause in listOf(false, true)) {
            val device = Device()
            session.connect(device, aid, 100, Result())
            val tag = Tag()
            device.tap(tag)
            drain()
            val answer = Result()
            session.transmit("b03c000000", answer)
            if (pause) session.close("ABSENT") else alarm!!.run()
            drain()
            answer.only("ABSENT")
            assertTrue(tag.closed)
            assertEquals(1, tag.commands.size)
        }
    }

    @Test fun transmitReturnsTheStatusWordAndDoesNotKeepAStaleTimeout() {
        open()
        val tag = Tag()
        reader.tap(tag)
        drain()
        tag.reply = "ab019c02"
        val first = Result()
        session.transmit("b03c000000", first)
        val expired = alarm!!
        drain()
        first.only("ab019c02")
        val next = Result()
        session.transmit("b03c000000", next)
        expired.run()
        session.close()
        drain()
        next.only("USER_CANCELLED")
    }
}
