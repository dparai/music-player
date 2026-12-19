package com.dpk.brook

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RetryPolicyTest {
    @Test fun firstFourSixteenRetriesSecondSkips() {
        val p = RetryPolicy()
        assertTrue(p.on416("a"))
        assertFalse(p.on416("a"))
        assertTrue(p.on416("b"))
        p.reset("a")
        assertTrue(p.on416("a"))
    }
}
