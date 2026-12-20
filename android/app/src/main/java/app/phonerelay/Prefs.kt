package app.phonerelay

import android.content.Context
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/** Relay settings, kept in app-private storage (backup is disabled in the manifest). */
class Prefs(context: Context) {
    private val sp = context.getSharedPreferences("relay", Context.MODE_PRIVATE)

    var serverUrl: String
        get() = sp.getString("serverUrl", "") ?: ""
        set(value) = sp.edit().putString("serverUrl", value).apply()

    var deviceToken: String
        get() = sp.getString("deviceToken", "") ?: ""
        set(value) = sp.edit().putString("deviceToken", value).apply()

    /** Whether the user wants the connection kept up (also after a reboot). */
    var enabled: Boolean
        get() = sp.getBoolean("enabled", false)
        set(value) = sp.edit().putBoolean("enabled", value).apply()

    companion object {
        /** The relay's device endpoint for a server address the user typed, or null if it is not a valid https address. */
        fun deviceEndpoint(serverUrl: String): HttpUrl? {
            val trimmed = serverUrl.trim()
            val withScheme = if ("://" in trimmed) trimmed else "https://$trimmed"
            val url = withScheme.toHttpUrlOrNull() ?: return null
            if (!url.isHttps) return null
            return url.newBuilder().encodedPath("/device").query(null).fragment(null).build()
        }
    }
}
