package dev.dozor.core.offline

import java.io.IOException

/** Slots in a map; deletes and writes can be made to fail. */
class MemoryOfflineStorage : OfflineStorage {
    val files = LinkedHashMap<String, String>()
    var failDelete = false
    var failWrite = false
    var writes = 0

    override suspend fun read(name: String, maxBytes: Int): String? =
        files[name]?.takeIf { it.toByteArray(Charsets.UTF_8).size <= maxBytes }

    override suspend fun write(name: String, text: String) {
        if (failWrite) throw IOException("disk full")
        writes += 1
        files[name] = text
    }

    override suspend fun delete(name: String) {
        if (failDelete) throw IOException("cannot delete")
        files.remove(name)
    }
}
