package com.dpk.brook

// Songs the player skipped because they would not play, kept until the web UI reads them
// (it reports them to the server, which tells the user). Plain text, one "id<TAB>why<TAB>at"
// per line, so it needs no JSON library and survives anything odd in storage.
data class Failure(val id: String, val why: String, val at: Long)

class FailureLog(private val load: () -> String?, private val save: (String) -> Unit) {
    @Synchronized fun add(id: String, why: String, at: Long) {
        val items = read() + Failure(clean(id), clean(why), at)
        write(items.takeLast(MAX))
    }

    @Synchronized fun take(): List<Failure> {
        val items = read()
        if (items.isNotEmpty()) save("")
        return items
    }

    private fun read(): List<Failure> = (load() ?: "").lines().mapNotNull { line ->
        val parts = line.split('\t')
        if (parts.size != 3 || parts[0].isEmpty()) null
        else parts[2].toLongOrNull()?.let { Failure(parts[0], parts[1], it) }
    }

    private fun write(items: List<Failure>) = save(items.joinToString("\n") { "${it.id}\t${it.why}\t${it.at}" })

    private fun clean(s: String) = s.replace('\t', ' ').replace('\n', ' ').take(200)

    companion object { const val MAX = 50 }
}
