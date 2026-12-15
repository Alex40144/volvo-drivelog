package com.github.alex40144.drivelog

import android.Manifest
import android.content.Intent
import android.os.Handler
import android.os.Looper
import androidx.car.app.CarAppService
import androidx.car.app.CarContext
import androidx.car.app.Screen
import androidx.car.app.Session
import androidx.car.app.model.Action
import androidx.car.app.model.CarColor
import androidx.car.app.model.Pane
import androidx.car.app.model.PaneTemplate
import androidx.car.app.model.Row
import androidx.car.app.model.Template
import androidx.car.app.validation.HostValidator
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import java.util.concurrent.Executors

class DriveLogCarAppService : CarAppService() {
    // Personal app installed only on your own car via internal testing.
    override fun createHostValidator(): HostValidator = HostValidator.ALLOW_ALL_HOSTS_VALIDATOR

    override fun onCreateSession(): Session = object : Session() {
        override fun onCreateScreen(intent: Intent): Screen {
            LocationLoggerService.start(carContext)
            return StatusScreen(carContext)
        }
    }
}

/** One screen: is it recording, how many points are waiting, last upload, and a permission button. */
class StatusScreen(ctx: CarContext) : Screen(ctx) {
    private val io = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private var queued: Long = 0

    private val refresh = object : Runnable {
        override fun run() {
            io.execute {
                queued = PointStore.get(carContext).count()
                main.post { invalidate() }
            }
            main.postDelayed(this, 5_000)
        }
    }

    init {
        lifecycle.addObserver(object : DefaultLifecycleObserver {
            override fun onStart(owner: LifecycleOwner) { main.post(refresh) }
            override fun onStop(owner: LifecycleOwner) { main.removeCallbacks(refresh) }
            override fun onDestroy(owner: LifecycleOwner) { io.shutdown() }
        })
    }

    override fun onGetTemplate(): Template {
        val hasFine = LocationLoggerService.hasLocationPermission(carContext)
        val hasBg = LocationLoggerService.hasBackgroundPermission(carContext)
        val since = LocationLoggerService.lastFixAt
        val pane = Pane.Builder()
            .addRow(
                Row.Builder().setTitle("Recording")
                    .addText(
                        when {
                            !hasFine -> "Needs location permission"
                            LocationLoggerService.running -> "On"
                            else -> "Off (will start with the car)"
                        },
                    ).build(),
            )
            .addRow(
                Row.Builder().setTitle("Last GPS fix")
                    .addText(if (since == 0L) "None yet" else "${(System.currentTimeMillis() - since) / 1000} s ago")
                    .build(),
            )
            .addRow(Row.Builder().setTitle("Points waiting to upload").addText(queued.toString()).build())
            .addRow(Row.Builder().setTitle("Upload").addText(Uploader.lastResult).build())

        if (!hasFine || !hasBg) {
            pane.addAction(
                Action.Builder().setTitle(if (!hasFine) "Allow location" else "Allow all the time")
                    .setBackgroundColor(CarColor.BLUE)
                    .setOnClickListener {
                        val perms = if (!hasFine) {
                            listOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)
                        } else {
                            listOf(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
                        }
                        carContext.requestPermissions(perms) { _, _ ->
                            LocationLoggerService.start(carContext)
                            invalidate()
                        }
                    }.build(),
            )
        }
        // A pane allows two actions: the permission button (if needed) plus Car data.
        pane.addAction(
            Action.Builder().setTitle("Car data").setOnClickListener {
                screenManager.push(CarDataScreen(carContext))
            }.build(),
        )
        if (hasFine && hasBg) {
            pane.addAction(
                Action.Builder().setTitle("Upload now").setOnClickListener {
                    io.execute { Uploader.uploadAll(carContext); main.post { invalidate() } }
                }.build(),
            )
        }
        return PaneTemplate.Builder(pane.build()).setTitle("Drive Log").setHeaderAction(Action.APP_ICON).build()
    }
}
