package com.github.alex40144.drivelog

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.location.Location

/** Local queue of GPS fixes waiting to be uploaded. Survives the car going to sleep. */
class PointStore private constructor(context: Context) :
    SQLiteOpenHelper(context, "points.db", null, 1) {

    data class Point(
        val t: Long, val lat: Double, val lon: Double,
        val acc: Float?, val speed: Float?, val bearing: Float?, val alt: Double?,
    )

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """CREATE TABLE points (
                 t INTEGER PRIMARY KEY, lat REAL NOT NULL, lon REAL NOT NULL,
                 acc REAL, speed REAL, bearing REAL, alt REAL)""",
        )
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) = Unit

    fun add(l: Location) {
        val v = ContentValues().apply {
            put("t", l.time)
            put("lat", l.latitude)
            put("lon", l.longitude)
            if (l.hasAccuracy()) put("acc", l.accuracy)
            if (l.hasSpeed()) put("speed", l.speed)
            if (l.hasBearing()) put("bearing", l.bearing)
            if (l.hasAltitude()) put("alt", l.altitude)
        }
        writableDatabase.insertWithOnConflict("points", null, v, SQLiteDatabase.CONFLICT_IGNORE)
    }

    fun oldest(limit: Int): List<Point> =
        readableDatabase.rawQuery(
            "SELECT t, lat, lon, acc, speed, bearing, alt FROM points ORDER BY t LIMIT ?",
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

    companion object {
        @Volatile private var instance: PointStore? = null
        fun get(context: Context): PointStore =
            instance ?: synchronized(this) { instance ?: PointStore(context.applicationContext).also { instance = it } }
    }
}
