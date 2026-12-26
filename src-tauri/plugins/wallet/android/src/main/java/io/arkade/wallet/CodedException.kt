package io.arkade.wallet

/** The page gets the code. The class name of the cause goes to the log. */
internal class CodedException(val code: String, cause: Exception? = null) : Exception(code, cause)
