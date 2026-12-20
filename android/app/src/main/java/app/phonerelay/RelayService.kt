package app.phonerelay

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * Foreground service that keeps a WebSocket open to the relay and runs the
 * commands that arrive on it. Everything except socket I/O happens on the main thread.
 */
class RelayService : Service() {

    companion object {
        private const val CHANNEL_ID = "relay"
        private const val NOTIFICATION_ID = 1
        private const val MAX_BACKOFF_MS = 60_000L

        /** Human-readable connection state, for the activity. Read and written on the main thread. */
        var status: String = "Off"
            private set
        var connected: Boolean = false
            private set
        var onStatusChanged: (() -> Unit)? = null

        fun start(context: Context) {
            context.startForegroundService(Intent(context, RelayService::class.java))
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, RelayService::class.java))
        }
    }

    private val main = Handler(Looper.getMainLooper())
    private val client = OkHttpClient.Builder()
        .pingInterval(20, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    private var socket: WebSocket? = null
    private var generation = 0 // bumps on every connect, so callbacks from old sockets are ignored
    private var backoffMs = 2_000L
    private var running = false
    private val reconnect = Runnable { connect() }

    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            main.post { if (running && !connected) connectNow() }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(CHANNEL_ID, "Relay connection", NotificationManager.IMPORTANCE_LOW)
        )
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val notification = buildNotification("Connecting…")
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
        if (!running) {
            running = true
            getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(networkCallback)
        }
        connectNow()
        return START_STICKY
    }

    override fun onDestroy() {
        if (running) getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(networkCallback)
        running = false
        generation++
        main.removeCallbacks(reconnect)
        socket?.close(1000, null)
        socket = null
        client.dispatcher.executorService.shutdown()
        setStatus("Off", isConnected = false, notify = false)
        super.onDestroy()
    }

    private fun connectNow() {
        backoffMs = 2_000L
        main.removeCallbacks(reconnect)
        connect()
    }

    private fun connect() {
        val prefs = Prefs(this)
        val endpoint = Prefs.deviceEndpoint(prefs.serverUrl)
        if (endpoint == null || prefs.deviceToken.isBlank()) {
            setStatus("Server address or device token is missing", isConnected = false)
            return
        }
        val gen = ++generation
        socket?.cancel()
        setStatus("Connecting…", isConnected = false)
        val request = Request.Builder()
            .url(endpoint)
            .header("Authorization", "Bearer ${prefs.deviceToken.trim()}")
            .build()
        socket = client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) = onMain(gen) {
                backoffMs = 2_000L
                setStatus("Connected", isConnected = true)
                webSocket.send(JSONObject().put("type", "hello").put("info", deviceInfo()).toString())
            }

            override fun onMessage(webSocket: WebSocket, text: String) = onMain(gen) {
                handleMessage(webSocket, text)
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(code, null)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = onMain(gen) {
                scheduleReconnect("Disconnected")
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = onMain(gen) {
                when (response?.code) {
                    401 -> {
                        backoffMs = MAX_BACKOFF_MS
                        scheduleReconnect("The relay rejected the device token")
                    }
                    null -> scheduleReconnect("Can't reach the relay (${t.message ?: t.javaClass.simpleName})")
                    else -> scheduleReconnect("The relay answered HTTP ${response.code}")
                }
            }
        })
    }

    private fun onMain(gen: Int, block: () -> Unit) {
        main.post { if (gen == generation && running) block() }
    }

    private fun scheduleReconnect(why: String) {
        setStatus("$why. Retrying in ${backoffMs / 1000}s", isConnected = false)
        main.removeCallbacks(reconnect)
        main.postDelayed(reconnect, backoffMs)
        backoffMs = (backoffMs * 2).coerceAtMost(MAX_BACKOFF_MS)
    }

    private fun handleMessage(webSocket: WebSocket, text: String) {
        val message = try { JSONObject(text) } catch (e: Exception) { return }
        if (message.optString("type") != "command") return
        val reply = JSONObject().put("type", "result").put("id", message.optString("id"))
        try {
            val result = Commands.run(this, message.optString("name"), message.optJSONObject("args") ?: JSONObject())
            reply.put("ok", true).put("result", result)
        } catch (e: CommandException) {
            reply.put("ok", false).put("error", e.message)
        } catch (e: Exception) {
            reply.put("ok", false).put("error", "The phone could not do that: ${e.message ?: e.javaClass.simpleName}")
        }
        webSocket.send(reply.toString())
    }

    private fun deviceInfo(): JSONObject = JSONObject()
        .put("model", "${Build.MANUFACTURER} ${Build.MODEL}")
        .put("android", Build.VERSION.RELEASE)
        .put("appVersion", BuildConfig.VERSION_NAME)
        .put("canOpenApps", Commands.canStartActivities(this))

    private fun setStatus(text: String, isConnected: Boolean, notify: Boolean = true) {
        status = text
        connected = isConnected
        if (notify) getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, buildNotification(text))
        onStatusChanged?.invoke()
    }

    private fun buildNotification(text: String): Notification {
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE
        )
        return Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_relay)
            .setContentTitle("Phone Relay")
            .setContentText(text)
            .setContentIntent(open)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .build()
    }
}
