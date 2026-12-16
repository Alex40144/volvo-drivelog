package com.github.alex40144.drivelog

import android.car.Car
import android.car.VehiclePropertyIds
import android.car.hardware.CarPropertyValue
import android.car.hardware.property.CarPropertyManager
import android.content.Context
import android.util.Log

/**
 * Integrates the battery's instantaneous power into energy drawn (driving) and energy put back
 * (regen, or charging), and reads battery level, speed and fuel for each GPS point.
 *
 * EV_BATTERY_INSTANTANEOUS_CHARGE_RATE is in mW: positive into the battery, negative out of it.
 * Every stored point carries the Wh drawn and returned since the previous point, so the server
 * only has to add them up; nothing is lost if a point is skipped or the service restarts.
 */
class EnergyMeter(private val context: Context) {

    data class Sample(
        val whOut: Double?, val whIn: Double?, val powerW: Double?,
        val batteryWh: Double?, val speedKmh: Double?, val fuelMl: Double?,
    )

    private var car: Car? = null
    private var cpm: CarPropertyManager? = null
    private var subscribed = false

    private var lastPowerMw: Float? = null
    private var lastPowerAtNs: Long = 0
    private var whOut = 0.0
    private var whIn = 0.0

    private val callback = object : CarPropertyManager.CarPropertyEventCallback {
        override fun onChangeEvent(value: CarPropertyValue<*>) {
            if (value.status != CarPropertyValue.STATUS_AVAILABLE) return
            val mw = (value.value as? Number)?.toFloat() ?: return
            synchronized(this@EnergyMeter) { integrate(mw, value.timestamp) }
        }

        override fun onErrorEvent(propId: Int, zone: Int) = Unit
    }

    /** Left-rectangle integration: the previous power held until this sample. */
    private fun integrate(mw: Float, atNs: Long) {
        val prev = lastPowerMw
        if (prev != null && atNs > lastPowerAtNs) {
            val hours = (atNs - lastPowerAtNs) / 3.6e12
            // Ignore gaps over 5 minutes (car asleep, callback paused) rather than guess.
            // Shorter gaps are fine: the car may only report power when it changes.
            if (hours < 5.0 / 60) {
                val wh = prev / 1000.0 * hours
                if (wh < 0) whOut += -wh else whIn += wh
            }
        }
        lastPowerMw = mw
        lastPowerAtNs = atNs
    }

    fun start() {
        if (subscribed) return
        try {
            val c = car ?: Car.createCar(context.applicationContext).also { car = it }
            val m = c?.getCarManager(Car.PROPERTY_SERVICE) as? CarPropertyManager ?: return
            cpm = m
            val id = VehiclePropertyIds.EV_BATTERY_INSTANTANEOUS_CHARGE_RATE
            val cfg = m.getCarPropertyConfig(id) ?: run { Log.i(TAG, "battery power not exposed"); return }
            val rate = cfg.maxSampleRate.takeIf { it > 0f }?.coerceAtMost(10f) ?: CarPropertyManager.SENSOR_RATE_ONCHANGE
            subscribed = m.registerCallback(callback, id, rate)
            Log.i(TAG, "battery power subscribed at $rate Hz: $subscribed")
        } catch (e: SecurityException) {
            Log.w(TAG, "no CAR_ENERGY permission yet")
        } catch (t: Throwable) {
            Log.w(TAG, "could not subscribe to battery power", t)
        }
    }

    fun stop() {
        try {
            if (subscribed) cpm?.unregisterCallback(callback)
        } catch (_: Throwable) {
        }
        subscribed = false
    }

    /** Values for the next stored point; resets the energy counters. */
    @Synchronized
    fun take(): Sample {
        if (!subscribed) start()
        // Count the time since the last power event at that power, in case the car only reports
        // changes (steady cruising would otherwise be missed until the next change).
        lastPowerMw?.let { integrate(it, android.os.SystemClock.elapsedRealtimeNanos()) }
        val m = cpm
        val out = if (subscribed) whOut else null
        val inn = if (subscribed) whIn else null
        whOut = 0.0
        whIn = 0.0
        return Sample(
            whOut = out,
            whIn = inn,
            powerW = lastPowerMw?.let { it / 1000.0 },
            batteryWh = m?.let { read(it, VehiclePropertyIds.EV_BATTERY_LEVEL) },
            speedKmh = m?.let { read(it, VehiclePropertyIds.PERF_VEHICLE_SPEED) }?.let { it * 3.6 },
            fuelMl = m?.let { read(it, VehiclePropertyIds.FUEL_LEVEL) },
        )
    }

    private fun read(m: CarPropertyManager, id: Int): Double? = try {
        val v: CarPropertyValue<Any>? = m.getProperty(id, 0)
        if (v != null && v.status == CarPropertyValue.STATUS_AVAILABLE) (v.value as? Number)?.toDouble() else null
    } catch (_: Throwable) {
        null
    }

    companion object {
        private const val TAG = "DriveLogEnergy"
    }
}
