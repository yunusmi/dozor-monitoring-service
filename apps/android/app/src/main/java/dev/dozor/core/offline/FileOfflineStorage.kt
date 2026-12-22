package dev.dozor.core.offline

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.StandardCopyOption

/**
 * One file per slot (`<name>.json`) in [dir], a folder of the app-private `filesDir`: other apps cannot read it and backups are off in
 * the manifest. Written through a temp file and an atomic rename, so a crash leaves the old or the new content, never half.
 * All IO runs on [Dispatchers.IO].
 */
class FileOfflineStorage(private val dir: File) : OfflineStorage {

    private fun fileOf(name: String): File {
        require(SAFE_NAME.matches(name)) { "bad slot name" }
        return File(dir, "$name.json")
    }

    override suspend fun read(name: String, maxBytes: Int): String? = withContext(Dispatchers.IO) {
        val file = fileOf(name)
        if (!file.isFile) return@withContext null
        if (file.length() > maxBytes) return@withContext null // never read an oversized file into memory
        file.readText(Charsets.UTF_8)
    }

    override suspend fun write(name: String, text: String) = withContext(Dispatchers.IO) {
        if (!dir.isDirectory && !dir.mkdirs()) throw IOException("cannot create the cache folder")
        val file = fileOf(name)
        val tmp = File(dir, "$name.json.tmp")
        tmp.writeText(text, Charsets.UTF_8)
        try {
            Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
        } catch (e: IOException) {
            tmp.delete()
            throw e
        }
        Unit
    }

    override suspend fun delete(name: String) = withContext(Dispatchers.IO) {
        File(dir, "$name.json.tmp").delete()
        val file = fileOf(name)
        if (file.exists() && !file.delete()) throw IOException("cannot delete a cache file")
        Unit
    }

    private companion object {
        val SAFE_NAME = Regex("^[a-z_]{1,32}$")
    }
}
