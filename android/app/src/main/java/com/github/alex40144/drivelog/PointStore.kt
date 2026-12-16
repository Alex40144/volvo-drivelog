package com.github.alex40144.drivelog

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.location.Location

/** Local queue of GPS fixes waiting to be uploaded. Survives the car going to sleep. */
class PointStore private constructor(context: Context) :
    SQLiteOpenHelper(context, "points.db", null, 2) {

    data class Point(
        val t: Long, val lat: Double, val lon: Double,
        val acc: Float?, val speed: Float?, val bearing: Float?, val alt: Double?,
        val e: EnergyMeter.Sample?,
    )

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """CREATE TABLE points (
                 t INTEGER PRIMARY KEY, lat REAL NOT NULL, lon REAL NOT NULL,
                 acc REAL, speed REAL, bearing REAL, alt REAL)""",
        )
        addEnergyColumns(db)
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        if (oldVersion < 2) addEnergyColumns(db)
    }

    private fun addEnergyColumns(db: SQLiteDatabase) {
        for (col in ENERGY_COLS) db.execSQL("ALTER TABLE points ADD COLUMN $col REAL")
    }

    fun add(l: Location, e: EnergyMeter.Sample?) {
        val v = ContentValues().apply {
            put("t", l.time)
            put("lat", l.latitude)
            put("lon", l.longitude)
            if (l.hasAccuracy()) put("acc", l.accuracy)
            if (l.hasSpeed()) put("speed", l.speed)
            if (l.hasBearing()) put("bearing", l.bearing)
            if (l.hasAltitude()) put("alt", l.altitude)
            e?.whOut?.let { put("wh_out", it) }
            e?.whIn?.let { put("wh_in", it) }
            e?.powerW?.let { put("power_w", it) }
            e?.batteryWh?.let { put("battery_wh", it) }
            e?.speedKmh?.let { put("car_speed_kmh", it) }
            e?.fuelMl?.let { put("fuel_ml", it) }
        }
        writableDatabase.insertWithOnConflict("points", null, v, SQLiteDatabase.CONFLICT_IGNORE)
    }

    fun oldest(limit: Int): List<Point> =
        readableDatabase.rawQuery(
            "SELECT t, lat, lon, acc, speed, bearing, alt, ${ENERGY_COLS.joinToString()} FROM points ORDER BY t LIMIT ?",
            arrayOf(limit.toString()),
        ).use { c ->
            buildList {
                while (c.moveToNext()) {
                    add(
                        Point(
                            c.getLong(0), c.getDouble(1), c.getDouble(2),
                            if (c.isNull(3)) null else c.getFloat(3),
                            if (c.isNull(4)) null else c.getFloat(4),
                            if (c.isNull(5)) null else c.getFloat(5),
                            if (c.isNull(6)) null else c.getDouble(6),
                            EnergyMeter.Sample(
                                d(c, 7), d(c, 8), d(c, 9), d(c, 10), d(c, 11), d(c, 12),
                            ),
                        ),
                    )
                }
            }
        }

    fun deleteUpTo(t: Long) {
        writableDatabase.delete("points", "t <= ?", arrayOf(t.toString()))
    }

    fun count(): Long =
        readableDatabase.rawQuery("SELECT count(*) FROM points", null).use { c -> if (c.moveToFirst()) c.getLong(0) else 0 }

    private fun d(c: android.database.Cursor, i: Int): Double? = if (c.isNull(i)) null else c.getDouble(i)

    companion object {
        private val ENERGY_COLS = listOf("wh_out", "wh_in", "power_w", "battery_wh", "car_speed_kmh", "fuel_ml")

        @Volatile private var instance: PointStore? = null
        fun get(context: Context): PointStore =
            instance ?: synchronized(this) { instance ?: PointStore(context.applicationContext).also { instance = it } }
    }
}
