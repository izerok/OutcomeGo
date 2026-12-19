package com.outcomego.android.data

import java.io.File
import java.net.URLDecoder

/**
 * Downloaded attachments live at `attachments/<partitionHash>/<key>/<original file name>` when
 * partitioned by space, or `attachments/<key>/<original file name>` for legacy callers.
 */
internal object AttachmentCache {
    private const val MAX_NAME_BYTES = 255
    private val encodedName = Regex("filename\\*=UTF-8''([^;]+)", RegexOption.IGNORE_CASE)
    private val plainName = Regex("filename=\"([^\"]*)\"", RegexOption.IGNORE_CASE)

    fun write(cacheDir: File, key: String, contentDisposition: String?, bytes: ByteArray): File {
        val directory = legacyDirectory(cacheDir, key)
        // Earlier versions stored the bytes directly at `attachments/<key>`.
        if (directory.isFile) directory.delete()
        directory.mkdirs()
        directory.listFiles()?.forEach { it.delete() }
        return File(directory, fileName(contentDisposition) ?: key).apply { writeBytes(bytes) }
    }

    fun find(cacheDir: File, key: String): File? =
        legacyDirectory(cacheDir, key).listFiles()?.firstOrNull { it.isFile && it.length() > 0L }

    fun write(
        cacheDir: File,
        partitionHash: String,
        key: String,
        contentDisposition: String?,
        bytes: ByteArray,
    ): File {
        val directory = partitionKeyDirectory(cacheDir, partitionHash, key)
        if (directory.isFile) directory.delete()
        directory.mkdirs()
        directory.listFiles()?.forEach { it.delete() }
        return File(directory, fileName(contentDisposition) ?: sanitizeSegment(key)).apply { writeBytes(bytes) }
    }

    fun find(cacheDir: File, partitionHash: String, key: String): File? =
        partitionKeyDirectory(cacheDir, partitionHash, key)
            .listFiles()
            ?.firstOrNull { it.isFile && it.length() > 0L }

    fun clearPartition(cacheDir: File, partitionHash: String) {
        val dir = partitionDirectory(cacheDir, partitionHash)
        if (dir.exists()) dir.deleteRecursively()
    }

    private fun legacyDirectory(cacheDir: File, key: String) =
        File(File(cacheDir, "attachments"), sanitizeSegment(key))

    private fun partitionDirectory(cacheDir: File, partitionHash: String) =
        File(File(cacheDir, "attachments"), sanitizeSegment(partitionHash))

    private fun partitionKeyDirectory(cacheDir: File, partitionHash: String, key: String) =
        File(partitionDirectory(cacheDir, partitionHash), sanitizeSegment(key))

    private fun sanitizeSegment(segment: String): String {
        val cleaned = segment.trim().replace('/', '_').replace('\\', '_').replace("\u0000", "")
        require(cleaned.isNotEmpty() && cleaned != "." && cleaned != "..") { "Invalid cache path segment." }
        return cleaned
    }

    private fun fileName(contentDisposition: String?): String? {
        val header = contentDisposition ?: return null
        val raw = encodedName.find(header)?.groupValues?.get(1)
            ?.let { runCatching { URLDecoder.decode(it.trim(), "UTF-8") }.getOrNull() }
            ?: plainName.find(header)?.groupValues?.get(1)
        val leaf = raw?.substringAfterLast('/')?.substringAfterLast('\\')?.replace("\u0000", "")
        return leaf?.takeUnless { it.isBlank() || it == "." || it == ".." }?.let(::fitToFileSystem)
    }

    /** Shortens the stem, not the extension, when a long (typically CJK) name exceeds the limit. */
    private fun fitToFileSystem(name: String): String {
        if (name.toByteArray().size <= MAX_NAME_BYTES) return name
        val dot = name.lastIndexOf('.')
        val extension = if (dot > 0 && name.length - dot <= 16) name.substring(dot) else ""
        var stem = name.dropLast(extension.length)
        while ((stem + extension).toByteArray().size > MAX_NAME_BYTES) {
            stem = stem.dropLast(if (stem.last().isLowSurrogate()) 2 else 1)
        }
        return stem + extension
    }
}
