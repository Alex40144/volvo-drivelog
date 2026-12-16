package com.github.alex40144.drivelog

import android.app.Application
import java.io.File
import java.io.PrintWriter
import java.io.StringWriter
import java.net.HttpURLConnection
import java.net.URL
import org.json.JSONObject

/**
 * Saves the stack trace of any crash to a file, and sends it to the server
 * (/api/crash) the next time the app starts, since we can't see the car's logcat.
 */
class DriveLogApp : Application() {
    override fun onCreate() {
        super.onCreate()
        val crashFile = File(filesDir, "last-crash.txt")
        val previous = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, e ->
            try {
                val sw = StringWriter()
                e.printStackTrace(PrintWriter(sw))
                crashFile.writeText("version ${BuildConfig.VERSION_NAME}, thread ${thread.name}\n$sw")
            } catch (_: Throwable) {
            }
            previous?.uncaughtException(thread, e)
        }
        if (crashFile.exists()) {
            Thread {
                if (send(crashFile.readText())) crashFile.delete()
            }.start()
        }
    }

    private fun send(text: String): Boolean = try {
        val url = URL(BuildConfig.INGEST_URL.replace(Regex("/api/points/?$"), "/api/crash"))
        val conn = url.openConnection() as HttpURLConnection
        try {
            conn.requestMethod = "POST"
            conn.connectTimeout = 15_000
            conn.readTimeout = 15_000
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            conn.setRequestProperty("Authorization", "Bearer ${BuildConfig.INGEST_TOKEN}")
            conn.outputStream.use { it.write(JSONObject().put("text", text.take(20_000)).toString().toByteArray()) }
            conn.responseCode == 200
        } finally {
            conn.disconnect()
        }
    } catch (_: Throwable) {
        false
    }
}
