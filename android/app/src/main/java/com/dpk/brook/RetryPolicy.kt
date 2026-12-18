package com.dpk.brook

// A 416 means the player asked for bytes past the end of the file: the length it has (from the
// phone's cache or an old size guess) is wrong. The first time for a song, drop the cached copy
// and fetch it fresh; a second 416 for the same song is a real problem, and the song is skipped.
class RetryPolicy {
    private val tried = HashSet<String>()

    @Synchronized fun on416(mediaId: String): Boolean = tried.add(mediaId)

    @Synchronized fun reset(mediaId: String) { tried.remove(mediaId) }
}
