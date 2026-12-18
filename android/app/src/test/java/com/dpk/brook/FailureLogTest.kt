package com.dpk.brook

import org.junit.Assert.assertEquals
import org.junit.Test

class FailureLogTest {
    @Test fun keepsTheLastFiftyAndTakeClears() {
        var stored: String? = null
        val log = FailureLog({ stored }, { stored = it })
        for (i in 1..51) log.add("id$i", "why$i", i.toLong())
        val items = log.take()
        assertEquals(50, items.size)
        assertEquals("id2", items.first().id)
        assertEquals("id51", items.last().id)
        assertEquals("why51", items.last().why)
        assertEquals(0, log.take().size)
    }

    @Test fun survivesBadStoredData() {
        val log = FailureLog({ "not json" }, { })
        assertEquals(0, log.take().size)
    }
}
