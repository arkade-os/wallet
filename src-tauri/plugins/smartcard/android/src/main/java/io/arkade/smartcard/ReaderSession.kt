package io.arkade.smartcard

import java.util.concurrent.Executor

internal interface Reader {
    fun enable(found: (Card) -> Unit)
    fun disable()
}

internal interface Card {
    fun connect(timeoutMs: Int)
    fun transceive(command: ByteArray): ByteArray
    fun close()
}

internal interface Answer {
    fun resolve(reply: String)
    fun reject(code: String)
}

// State transitions run on the main thread. A close must be able to interrupt blocked card I/O.
internal class ReaderSession(
    private val io: Executor,
    private val main: Executor,
    private val now: () -> Long,
    private val schedule: (Runnable, Long) -> Unit,
    private val cancel: (Runnable) -> Unit,
) {
    private var reader: Reader? = null
    @Volatile private var card: Card? = null
    private var pending: Answer? = null
    private var expiry: Runnable? = null
    private var lastSelection: String? = null
    private var deadline = 0L

    fun connect(device: Reader, application: String, timeoutMs: Long, answer: Answer) {
        close()
        reader = device
        pending = answer
        try {
            require(application.length in 10..32 && timeoutMs >= 0)
            val aid = application.hexToByteArray()
            val select = byteArrayOf(0, 0xA4.toByte(), 4, 0, aid.size.toByte()) + aid
            deadline = Math.addExact(now(), timeoutMs)
            device.enable { tag ->
                if (reader === device && card == null) {
                    if (now() >= deadline) expireScan()
                    else {
                        card = tag
                        exchange(tag, select.copyOf(), selecting = true)
                    }
                }
            }
            if (card == null && reader === device) waitForCard()
        } catch (_: Exception) {
            close("FAILED")
        }
    }

    private fun waitForCard() {
        val remaining = deadline - now()
        if (remaining <= 0) expireScan() else arm(remaining, ::expireScan)
    }

    private fun expireScan() {
        // Rust interprets the last SELECT status, including a card with NFC switched off.
        val last = lastSelection
        val response = pending
        if (last != null) pending = null
        close("ABSENT")
        if (last != null) response?.resolve(last)
    }

    fun transmit(command: String, answer: Answer) {
        if (pending != null) return answer.reject("BUSY")
        val tag = card ?: return answer.reject("ABSENT")
        val bytes = try {
            require(command.length in 8..522)
            command.hexToByteArray()
        } catch (_: IllegalArgumentException) {
            return answer.reject("FAILED")
        }
        pending = answer
        exchange(tag, bytes, selecting = false)
    }

    private fun exchange(tag: Card, command: ByteArray, selecting: Boolean) {
        arm(10_000) { close("ABSENT") }
        io.execute {
            val reply = try {
                if (card !== tag) return@execute
                if (selecting) tag.connect(10_000)
                if (card !== tag) {
                    tag.close()
                    return@execute
                }
                val bytes = tag.transceive(command)
                try { bytes.toHexString() } finally { bytes.fill(0) }
            } catch (_: Exception) {
                null
            } finally {
                command.fill(0)
            }
            main.execute {
                if (card === tag) {
                    disarm()
                    when {
                        reply == null -> close("ABSENT")
                        selecting && !reply.endsWith("9000") -> {
                            lastSelection = reply
                            releaseCard()
                            waitForCard()
                        }
                        else -> {
                            val answer = pending
                            pending = null
                            answer?.resolve(reply)
                        }
                    }
                }
            }
        }
    }

    private fun arm(ms: Long, action: () -> Unit) {
        disarm()
        val task = object : Runnable {
            override fun run() {
                if (expiry === this) action()
            }
        }
        expiry = task
        schedule(task, ms)
    }

    private fun disarm() {
        expiry?.let(cancel)
        expiry = null
    }

    private fun releaseCard() {
        val tag = card ?: return
        card = null
        io.execute { runCatching { tag.close() } }
    }

    fun close(code: String = "USER_CANCELLED") {
        disarm()
        val device = reader
        reader = null
        lastSelection = null
        val answer = pending
        pending = null
        releaseCard()
        runCatching { device?.disable() }
        answer?.reject(code)
    }
}
