package app.phonerelay

import android.app.KeyguardManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.ResolveInfo
import android.provider.AlarmClock
import android.provider.Settings
import org.json.JSONArray
import org.json.JSONObject
import java.util.Calendar

/** A failure whose message is meant to be read by the assistant on the other end. */
class CommandException(message: String) : Exception(message)

/** The things the relay can ask this phone to do. */
object Commands {

    fun run(context: Context, name: String, args: JSONObject): JSONObject = when (name) {
        "set_alarm" -> setAlarm(context, args)
        "open_app" -> openApp(context, args)
        "list_apps" -> listApps(context)
        else -> throw CommandException("This version of the Phone Relay app does not know the command \"$name\". Update the app.")
    }

    /** Android only lets a background service start activities when this permission is granted. */
    fun canStartActivities(context: Context): Boolean = Settings.canDrawOverlays(context)

    private fun requireCanStartActivities(context: Context) {
        if (!canStartActivities(context)) {
            throw CommandException(
                "The Phone Relay app is not allowed to open other apps yet. On the phone, open Phone Relay and grant \"Display over other apps\"."
            )
        }
    }

    private fun isLocked(context: Context): Boolean =
        context.getSystemService(KeyguardManager::class.java).isKeyguardLocked

    private val weekdays = mapOf(
        "mon" to Calendar.MONDAY, "tue" to Calendar.TUESDAY, "wed" to Calendar.WEDNESDAY,
        "thu" to Calendar.THURSDAY, "fri" to Calendar.FRIDAY, "sat" to Calendar.SATURDAY,
        "sun" to Calendar.SUNDAY,
    )

    private fun setAlarm(context: Context, args: JSONObject): JSONObject {
        val hour = args.optInt("hour", -1)
        val minute = args.optInt("minute", -1)
        if (hour !in 0..23 || minute !in 0..59) throw CommandException("hour must be 0-23 and minute 0-59.")
        requireCanStartActivities(context)

        val intent = Intent(AlarmClock.ACTION_SET_ALARM)
            .putExtra(AlarmClock.EXTRA_HOUR, hour)
            .putExtra(AlarmClock.EXTRA_MINUTES, minute)
            .putExtra(AlarmClock.EXTRA_SKIP_UI, true)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        args.optString("label").takeIf { it.isNotEmpty() }?.let { intent.putExtra(AlarmClock.EXTRA_MESSAGE, it) }
        args.optJSONArray("days")?.let { days ->
            val list = ArrayList<Int>()
            for (i in 0 until days.length()) {
                list += weekdays[days.optString(i)] ?: throw CommandException("Unknown weekday \"${days.optString(i)}\".")
            }
            if (list.isNotEmpty()) intent.putExtra(AlarmClock.EXTRA_DAYS, list)
        }

        if (intent.resolveActivity(context.packageManager) == null) {
            throw CommandException("No clock app on this phone accepts alarm requests.")
        }
        context.startActivity(intent)
        return JSONObject()
            .put("status", "Alarm request for %02d:%02d handed to the clock app.".format(hour, minute))
            .put("phoneLocked", isLocked(context))
    }

    private fun launcherActivities(context: Context): List<ResolveInfo> =
        context.packageManager.queryIntentActivities(
            Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER), 0
        )

    private fun listApps(context: Context): JSONObject {
        val pm = context.packageManager
        val apps = launcherActivities(context)
            .map { it.loadLabel(pm).toString() to it.activityInfo.packageName }
            .distinct()
            .sortedBy { it.first.lowercase() }
        val array = JSONArray()
        for ((label, pkg) in apps) array.put(JSONObject().put("name", label).put("package", pkg))
        return JSONObject().put("apps", array)
    }

    private fun openApp(context: Context, args: JSONObject): JSONObject {
        val wanted = args.optString("app").trim()
        if (wanted.isEmpty()) throw CommandException("Say which app to open.")
        requireCanStartActivities(context)

        val pm = context.packageManager
        val all = launcherActivities(context)
        val label = { info: ResolveInfo -> info.loadLabel(pm).toString() }
        val matches = all.filter { it.activityInfo.packageName == wanted }
            .ifEmpty { all.filter { label(it).equals(wanted, ignoreCase = true) } }
            .ifEmpty { all.filter { label(it).contains(wanted, ignoreCase = true) } }

        if (matches.isEmpty()) throw CommandException("No app named \"$wanted\" is installed. Use list_apps to see the names.")
        if (matches.map { it.activityInfo.packageName }.distinct().size > 1) {
            val names = matches.joinToString(", ") { "${label(it)} (${it.activityInfo.packageName})" }
            throw CommandException("\"$wanted\" matches several apps: $names. Ask again with the package name.")
        }

        val target = matches.first()
        val intent = Intent(Intent.ACTION_MAIN)
            .addCategory(Intent.CATEGORY_LAUNCHER)
            .setComponent(ComponentName(target.activityInfo.packageName, target.activityInfo.name))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
        context.startActivity(intent)
        return JSONObject()
            .put("status", "Opened ${label(target)}.")
            .put("package", target.activityInfo.packageName)
            .put("phoneLocked", isLocked(context))
    }
}
