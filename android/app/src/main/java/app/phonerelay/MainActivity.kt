package app.phonerelay

import android.Manifest
import android.app.Activity
import android.app.NotificationManager
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast

class MainActivity : Activity() {

    private lateinit var prefs: Prefs
    private lateinit var status: TextView
    private lateinit var serverUrl: EditText
    private lateinit var deviceToken: EditText
    private lateinit var toggle: Button
    private lateinit var overlayPermission: Button
    private lateinit var batteryPermission: Button
    private lateinit var notificationPermission: Button

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        prefs = Prefs(this)

        status = findViewById(R.id.status)
        serverUrl = findViewById(R.id.serverUrl)
        deviceToken = findViewById(R.id.deviceToken)
        toggle = findViewById(R.id.toggle)
        overlayPermission = findViewById(R.id.overlayPermission)
        batteryPermission = findViewById(R.id.batteryPermission)
        notificationPermission = findViewById(R.id.notificationPermission)

        serverUrl.setText(prefs.serverUrl)
        deviceToken.setText(prefs.deviceToken)

        toggle.setOnClickListener { if (prefs.enabled) turnOff() else turnOn() }
        overlayPermission.setOnClickListener {
            startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:$packageName")))
        }
        batteryPermission.setOnClickListener {
            startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
        }
        notificationPermission.setOnClickListener {
            if (Build.VERSION.SDK_INT >= 33 && shouldAskForNotifications()) {
                requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
            } else {
                startActivity(
                    Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
                )
            }
        }
    }

    override fun onResume() {
        super.onResume()
        RelayService.onStatusChanged = { refresh() }
        // The service does not survive a force stop; bring it back if it should be on.
        if (prefs.enabled && RelayService.status == "Off") RelayService.start(this)
        refresh()
    }

    override fun onPause() {
        RelayService.onStatusChanged = null
        super.onPause()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<String>, grantResults: IntArray) {
        askedForNotifications = true
        refresh()
    }

    private var askedForNotifications = false

    private fun shouldAskForNotifications(): Boolean =
        !askedForNotifications || shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS)

    private fun turnOn() {
        val url = serverUrl.text.toString().trim()
        val token = deviceToken.text.toString().trim()
        if (Prefs.deviceEndpoint(url) == null) {
            toast("Enter the relay's https:// address.")
            return
        }
        if (token.isEmpty()) {
            toast("Enter the device token.")
            return
        }
        prefs.serverUrl = url
        prefs.deviceToken = token
        prefs.enabled = true
        RelayService.start(this)
        refresh()
    }

    private fun turnOff() {
        prefs.enabled = false
        RelayService.stop(this)
        refresh()
    }

    private fun refresh() {
        val on = prefs.enabled
        status.text = if (on) RelayService.status else "Off"
        toggle.text = if (on) "Disconnect" else "Connect"
        serverUrl.isEnabled = !on
        deviceToken.isEnabled = !on

        show(overlayPermission, Settings.canDrawOverlays(this), "Allow display over other apps")
        show(
            batteryPermission,
            getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName),
            "Allow unrestricted battery use",
        )
        show(
            notificationPermission,
            getSystemService(NotificationManager::class.java).areNotificationsEnabled(),
            "Allow notifications",
        )
    }

    private fun show(button: Button, granted: Boolean, request: String) {
        button.text = if (granted) "Granted" else request
        button.isEnabled = !granted
    }

    private fun toast(text: String) = Toast.makeText(this, text, Toast.LENGTH_LONG).show()
}
