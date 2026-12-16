package com.github.alex40144.drivelog

import android.content.Context
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/** Sends queued points to the server in batches; deletes them only after a 200. */
object Uploader {
    private const val TAG = "DriveLogUpload"
    private const val BATCH = 500

    @Volatile var lastResult: String = "Not uploaded yet"
        private set

    /** Returns true if the queue is now empty. Call from a background thread. */
    @Synchronized
    fun uploadAll(context: Context): Boolean {
        if (BuildConfig.INGEST_URL.isBlank() || BuildConfig.INGEST_TOKEN.isBlank()) {
            lastResult = "No server configured in local.properties"
            return false
        }
        val store = PointStore.get(context)
        var sent = 0
        while (true) {
            val batch = store.oldest(BATCH)
            if (batch.isEmpty()) {
                if (sent > 0) lastResult = "Uploaded $sent points at ${java.time.LocalTime.now().withNano(0)}"
                return true
            }
            val ok = try {
                post(batch)
            } catch (e: Exception) {
                Log.w(TAG, "upload failed", e)
                lastResult = "Upload failed: ${e.javaClass.simpleName}"
                false
            }
            if (!ok) return false
            store.deleteUpTo(batch.last().t)
            sent += batch.size
        }
    }

    /** Sends one snapshot of every readable car property to /api/cardata. */
    fun uploadCarData(context: Context, items: List<CarData.Item>) {
        if (BuildConfig.INGEST_URL.isBlank()) return
        val arr = JSONArray()
        for (i in items) {
            arr.put(JSONObject().put("name", i.name).put("id", i.id).put("available", i.available).put("value", i.value)
                .put("raw", i.raw?.let { CarData.format(-1, it) } ?: JSONObject.NULL))
        }
        val body = JSONObject().put("t", System.currentTimeMillis()).put("items", arr).toString().toByteArray()
        try {
            val url = URL(BuildConfig.INGEST_URL.replace(Regex("/api/points/?$"), "/api/cardata"))
            val conn = url.openConnection() as HttpURLConnection
            try {
                conn.requestMethod = "POST"
                conn.connectTimeout = 15_000
                conn.readTimeout = 30_000
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json")
                conn.setRequestProperty("Authorization", "Bearer ${BuildConfig.INGEST_TOKEN}")
                conn.outputStream.use { it.write(body) }
                Log.i(TAG, "car data snapshot -> HTTP ${conn.responseCode}")
            } finally {
                conn.disconnect()
            }
        } catch (e: Exception) {
            Log.w(TAG, "car data upload failed", e)
        }
    }

    private fun post(points: List<PointStore.Point>): Boolean {
        val arr = JSONArray()
        for (p in points) {
            arr.put(JSONObject().apply {
                put("t", p.t); put("lat", p.lat); put("lon", p.lon)
                p.acc?.let { put("acc", it.toDouble()) }
                p.speed?.let { put("speed", it.toDouble()) }
                p.bearing?.let { put("bearing", it.toDouble()) }
                p.alt?.let { put("alt", it) }
                p.e?.let { e ->
                    e.whOut?.let { put("whOut", it) }
                    e.whIn?.let { put("whIn", it) }
                    e.powerW?.let { put("powerW", it) }
                    e.batteryWh?.let { put("batteryWh", it) }
                    e.speedKmh?.let { put("carSpeedKmh", it) }
                    e.fuelMl?.let { put("fuelMl", it) }
                }
            })
        }
        val body = JSONObject().put("device", "car").put("points", arr).toString().toByteArray()
        val conn = URL(BuildConfig.INGEST_URL).openConnection() as HttpURLConnection
        try {
            conn.requestMethod = "POST"
            conn.connectTimeout = 15_000
            conn.readTimeout = 30_000
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            conn.setRequestProperty("Authorization", "Bearer ${BuildConfig.INGEST_TOKEN}")
            conn.outputStream.use { it.write(body) }
            val code = conn.responseCode
            if (code != 200) {
                lastResult = "Server said HTTP $code"
                Log.w(TAG, "server returned $code")
            }
            return code == 200
        } finally {
            conn.disconnect()
        }
    }
}
