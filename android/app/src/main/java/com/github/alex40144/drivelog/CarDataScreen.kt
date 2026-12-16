package com.github.alex40144.drivelog

import android.content.pm.PackageManager
import android.os.Handler
import android.os.Looper
import androidx.car.app.CarContext
import androidx.car.app.Screen
import androidx.car.app.constraints.ConstraintManager
import androidx.car.app.model.Action
import androidx.car.app.model.ActionStrip
import androidx.car.app.model.ItemList
import androidx.car.app.model.ListTemplate
import androidx.car.app.model.MessageTemplate
import androidx.car.app.model.Row
import androidx.car.app.model.Template
import androidx.core.content.ContextCompat
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import java.util.concurrent.Executors

/** Paged list of every vehicle property: live value, or "no data". Refreshes every 5 s. */
class CarDataScreen(ctx: CarContext) : Screen(ctx) {
    // Paging happens in place: pushing a screen per page would hit the host's screen-stack limit.
    private var page = 0
    private val io = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    @Volatile private var items: List<CarData.Item>? = null
    private var uploaded = false

    private val refresh = object : Runnable {
        override fun run() {
            io.execute {
                try {
                    val all = CarData.readAll(carContext)
                    items = all
                    if (!uploaded) {
                        uploaded = true
                        Uploader.uploadCarData(carContext, all) // one snapshot per screen visit
                    }
                } catch (t: Throwable) {
                    // Show the problem on screen rather than crashing the app.
                    items = listOf(CarData.Item("ERROR", 0, false, "${t.javaClass.simpleName}: ${t.message}", null))
                }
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

    private fun pageSize(): Int = try {
        carContext.getCarService(ConstraintManager::class.java)
            .getContentLimit(ConstraintManager.CONTENT_LIMIT_TYPE_LIST)
            .coerceIn(6, 100)
    } catch (e: Exception) {
        20
    }

    override fun onGetTemplate(): Template = try {
        buildTemplate()
    } catch (t: Throwable) {
        // If the host rejects the template, show why instead of crashing, and report it.
        val msg = "${t.javaClass.simpleName}: ${t.message}"
        io.execute {
            Uploader.uploadCarData(carContext, listOf(CarData.Item("TEMPLATE_ERROR", 0, false, msg, null)) + (items ?: emptyList()))
        }
        MessageTemplate.Builder(msg).setTitle("Car data error").setHeaderAction(Action.BACK).build()
    }

    private fun buildTemplate(): Template {
        val all = items
        val builder = ListTemplate.Builder().setHeaderAction(Action.BACK)
        if (all == null) return builder.setTitle("Car data").setLoading(true).build()

        val size = pageSize() - 2 // room for the previous and next rows
        val pages = maxOf(1, (all.size + size - 1) / size)
        if (page >= pages) page = pages - 1
        val slice = all.drop(page * size).take(size)
        val available = all.count { it.available }
        val list = ItemList.Builder()
        if (page > 0) {
            list.addItem(
                Row.Builder().setTitle("◀ Previous page (${page} of $pages)")
                    .setOnClickListener { page--; invalidate() }.build(),
            )
        }
        for (it in slice) {
            list.addItem(Row.Builder().setTitle(it.name.lowercase().replace('_', ' ')).addText(it.value).build())
        }
        if (page + 1 < pages) {
            list.addItem(
                Row.Builder().setTitle("Next page ▶ (${page + 2} of $pages)")
                    .setOnClickListener { page++; invalidate() }.build(),
            )
        }

        // ListTemplate's action strip allows only ONE action with a text title (ACTIONS_CONSTRAINTS_SIMPLE,
        // maxCustomTitles = 1); two titled actions throw IllegalArgumentException and crashed 0.2.0.
        // So show "Allow car data" until granted, then "Send to server".
        val missing = missingPermissions()
        val strip = ActionStrip.Builder().addAction(
            if (missing.isNotEmpty()) {
                Action.Builder().setTitle("Allow car data").setOnClickListener {
                    carContext.requestPermissions(missing) { _, _ -> invalidate() }
                }.build()
            } else {
                Action.Builder().setTitle("Send to server").setOnClickListener {
                    io.execute { Uploader.uploadCarData(carContext, CarData.readAll(carContext)) }
                }.build()
            },
        )

        return builder
            .setTitle("Car data: $available of ${all.size} readable")
            .setSingleList(list.build())
            .setActionStrip(strip.build())
            .build()
    }

    private fun missingPermissions(): List<String> =
        RUNTIME_CAR_PERMISSIONS.filter { ContextCompat.checkSelfPermission(carContext, it) != PackageManager.PERMISSION_GRANTED }

    companion object {
        /** Car permissions with "dangerous" protection: the user grants them at runtime. */
        val RUNTIME_CAR_PERMISSIONS = listOf(
            "android.car.permission.CAR_ENERGY",
            "android.car.permission.CAR_SPEED",
        )
    }
}
