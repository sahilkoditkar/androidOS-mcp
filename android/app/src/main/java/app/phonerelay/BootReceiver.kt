package app.phonerelay

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Brings the connection back after a reboot or an app update, if the user had it on. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED && intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
        if (Prefs(context).enabled) RelayService.start(context)
    }
}
