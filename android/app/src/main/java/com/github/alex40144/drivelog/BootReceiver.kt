package com.github.alex40144.drivelog

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Starts logging when the car's head unit boots (or after an app update). */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        LocationLoggerService.start(context)
    }
}
