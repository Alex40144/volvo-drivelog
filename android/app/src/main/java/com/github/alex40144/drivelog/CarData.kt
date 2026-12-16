package com.github.alex40144.drivelog

import android.car.Car
import android.car.VehiclePropertyIds
import android.car.hardware.CarPropertyValue
import android.car.hardware.property.CarPropertyManager
import android.content.Context
import java.lang.reflect.Modifier

/**
 * Reads every vehicle property defined by Android (VehiclePropertyIds) and reports
 * which ones this app can see on this car, with their current values.
 */
object CarData {
    data class Item(val name: String, val id: Int, val available: Boolean, val value: String, val raw: Any?)

    /** Every property id Android defines, by name (taken from VehiclePropertyIds by reflection). */
    val allIds: List<Pair<String, Int>> by lazy {
        VehiclePropertyIds::class.java.fields
            .filter { Modifier.isStatic(it.modifiers) && it.type == Int::class.javaPrimitiveType && it.name != "INVALID" }
            .map { it.name to it.getInt(null) }
            .sortedBy { it.first }
    }

    @Volatile private var car: Car? = null

    private fun manager(ctx: Context): CarPropertyManager? = try {
        val c = car ?: Car.createCar(ctx.applicationContext).also { car = it }
        c?.getCarManager(Car.PROPERTY_SERVICE) as? CarPropertyManager
    } catch (t: Throwable) {
        null
    }

    fun readAll(ctx: Context): List<Item> {
        val cpm = manager(ctx) ?: return allIds.map { (n, id) -> Item(n, id, false, "no data (car service unavailable)", null) }
        return allIds.map { (name, id) -> read(cpm, name, id) }
            .sortedWith(compareBy({ !it.available }, { it.name }))
    }

    private fun read(cpm: CarPropertyManager, name: String, id: Int): Item {
        val cfg = try {
            cpm.getCarPropertyConfig(id)
        } catch (e: Throwable) {
            null
        } ?: return Item(name, id, false, "no data", null)

        val areas = cfg.areaIds.takeIf { it.isNotEmpty() } ?: intArrayOf(0)
        val parts = mutableListOf<String>()
        var firstRaw: Any? = null
        for (area in areas) {
            val text = try {
                val v: CarPropertyValue<Any>? = cpm.getProperty(id, area)
                when {
                    v == null -> "no data"
                    v.status != CarPropertyValue.STATUS_AVAILABLE -> "unavailable"
                    else -> {
                        if (firstRaw == null) firstRaw = v.value
                        format(id, v.value)
                    }
                }
            } catch (e: SecurityException) {
                "no permission"
            } catch (e: Throwable) {
                "error: ${e.javaClass.simpleName}"
            }
            parts += if (areas.size > 1) "${areaLabel(area)}=$text" else text
        }
        return Item(name, id, firstRaw != null, parts.joinToString(", "), firstRaw)
    }

    private fun areaLabel(area: Int) = "0x" + Integer.toHexString(area)

    /** Friendlier units for the properties we care most about; raw values otherwise. */
    fun format(id: Int, value: Any?): String = when {
        value == null -> "null"
        id == VehiclePropertyIds.EV_BATTERY_INSTANTANEOUS_CHARGE_RATE && value is Number ->
            "%.2f kW".format(value.toFloat() / 1_000_000f)
        (id == VehiclePropertyIds.EV_BATTERY_LEVEL || id == VehiclePropertyIds.INFO_EV_BATTERY_CAPACITY) && value is Number ->
            "%.2f kWh".format(value.toFloat() / 1000f)
        id == VehiclePropertyIds.FUEL_LEVEL && value is Number -> "%.1f L".format(value.toFloat() / 1000f)
        id == VehiclePropertyIds.INFO_FUEL_CAPACITY && value is Number -> "%.1f L".format(value.toFloat() / 1000f)
        id == VehiclePropertyIds.PERF_VEHICLE_SPEED && value is Number -> "%.1f km/h".format(value.toFloat() * 3.6f)
        id == VehiclePropertyIds.RANGE_REMAINING && value is Number -> "%.1f km".format(value.toFloat() / 1000f)
        id == VehiclePropertyIds.ENV_OUTSIDE_TEMPERATURE && value is Number -> "%.1f °C".format(value.toFloat())
        value is IntArray -> value.contentToString()
        value is FloatArray -> value.contentToString()
        value is LongArray -> value.contentToString()
        value is ByteArray -> "${value.size} bytes"
        value is Array<*> -> value.contentToString()
        else -> value.toString()
    }
}
