package com.github.alex40144.drivelog

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

/**
 * Foreground service that records GPS while the car is on and uploads it every minute.
 * Started at boot and whenever the app is opened.
 */
class LocationLoggerService : Service(), LocationListener {

    private lateinit var thread: HandlerThread
    private lateinit var handler: Handler
    private var lastStored: Location? = null
    private lateinit var energy: EnergyMeter

    private val uploadTick = object : Runnable {
        override fun run() {
            Uploader.uploadAll(this@LocationLoggerService)
            handler.postDelayed(this, UPLOAD_EVERY_MS)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        thread = HandlerThread("drivelog").also { it.start() }
        handler = Handler(thread.looper)
        energy = EnergyMeter(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (!hasLocationPermission(this)) {
            Log.w(TAG, "no location permission; stopping")
            stopSelf()
            return START_NOT_STICKY
        }
        startForegroundCompat()
        if (!running) {
            running = true
            val lm = getSystemService(LocationManager::class.java)
            try {
                lm.requestLocationUpdates(LocationManager.GPS_PROVIDER, MIN_TIME_MS, MIN_DISTANCE_M, this, thread.looper)
            } catch (e: SecurityException) {
                Log.e(TAG, "location permission revoked", e)
            }
            handler.postDelayed(uploadTick, UPLOAD_EVERY_MS)
        }
        // Retried here because the car-data permission may have been granted since the last start.
        handler.post { energy.start() }
        return START_STICKY
    }

    override fun onLocationChanged(location: Location) {
        // Skip poor fixes and near-duplicates while stationary.
        if (location.hasAccuracy() && location.accuracy > MAX_ACCURACY_M) return
        val prev = lastStored
        if (prev != null && location.distanceTo(prev) < MIN_DISTANCE_M && location.time - prev.time < 60_000) return
        PointStore.get(this).add(location, energy.take())
        lastStored = location
        lastFixAt = System.currentTimeMillis()
    }

    override fun onDestroy() {
        running = false
        getSystemService(LocationManager::class.java).removeUpdates(this)
        energy.stop()
        handler.removeCallbacksAndMessages(null)
        // One last upload attempt, then stop the thread.
        handler.post { Uploader.uploadAll(this); thread.quitSafely() }
        super.onDestroy()
    }

    private fun startForegroundCompat() {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "Drive logging", NotificationManager.IMPORTANCE_MIN))
        val n: Notification = NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_launcher)
            .setContentTitle("Drive Log is recording your route")
            .setOngoing(true)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .build()
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION)
        } else {
            startForeground(NOTIF_ID, n)
        }
    }

    companion object {
        private const val TAG = "DriveLog"
        private const val CHANNEL = "drivelog"
        private const val NOTIF_ID = 1
        private const val MIN_TIME_MS = 5_000L
        private const val MIN_DISTANCE_M = 10f
        private const val MAX_ACCURACY_M = 50f
        private const val UPLOAD_EVERY_MS = 60_000L

        @Volatile var running = false
            private set
        @Volatile var lastFixAt: Long = 0
            private set

        fun hasLocationPermission(ctx: Context) =
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED

        fun hasBackgroundPermission(ctx: Context) =
            ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_BACKGROUND_LOCATION) == PackageManager.PERMISSION_GRANTED

        fun start(ctx: Context) {
            if (!hasLocationPermission(ctx)) return
            try {
                ContextCompat.startForegroundService(ctx, Intent(ctx, LocationLoggerService::class.java))
            } catch (e: Exception) {
                // e.g. ForegroundServiceStartNotAllowedException when started from the background
                // without background-location permission.
                Log.w(TAG, "could not start service", e)
            }
        }
    }
}
