package dev.dozor.incidents.queue

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.StandardCopyOption

/** Where the serialized queue lives. One string in, one string out; the queue does the rest. */
interface QueueStorage {
    suspend fun read(): String?
    suspend fun write(text: String)
    suspend fun clear()
}

/**
 * A file in the app-private directory (`filesDir`): other apps cannot read it, and backups are off in the manifest.
 * Written through a temp file and an atomic rename, so a crash leaves the old or the new content, never half.
 * All IO runs on [Dispatchers.IO].
 */
class FileQueueStorage(private val file: File) : QueueStorage {

    override suspend fun read(): String? = withContext(Dispatchers.IO) {
        if (file.exists()) file.readText(Charsets.UTF_8) else null
    }

    override suspend fun write(text: String) = withContext(Dispatchers.IO) {
        val tmp = File(file.parentFile, file.name + ".tmp")
        tmp.writeText(text, Charsets.UTF_8)
        try {
            Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
        } catch (e: IOException) {
            tmp.delete()
            throw e
        }
        Unit
    }

    override suspend fun clear() = withContext(Dispatchers.IO) {
        File(file.parentFile, file.name + ".tmp").delete()
        if (file.exists() && !file.delete()) throw IOException("cannot delete the queue file")
        Unit
    }
}
