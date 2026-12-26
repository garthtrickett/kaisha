package work.kaisha.app;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.SystemClock;
import android.service.notification.StatusBarNotification;
import android.util.Log;
import androidx.annotation.RequiresPermission;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.Person;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Turns the site's notification of a call into a phone that rings, also when it's locked. */
final class IncomingCall {
    /** The server gives up after a minute, and tells us. This is for when that doesn't arrive. */
    static final long RING_MS = 70_000;
    static final String ANSWER = "work.kaisha.app.ANSWER";
    private static final String DECLINE = "decline";
    private static final String CHANNEL = "calls";
    // How the browser writes the tag "call:<conversation>" that sw.js gives a call's notifications.
    private static final Pattern TAG = Pattern.compile("^p#https://kaisha\\.work/#1call:([a-z0-9]+)$");

    static boolean isCall(String tag) {
        return TAG.matcher(tag).matches();
    }

    /** While it rings it has two buttons, "Answer" and "Decline". */
    static boolean isRinging(String tag, Notification notification) {
        return isCall(tag) && notification.actions != null && notification.actions.length >= 2;
    }

    @RequiresPermission(Manifest.permission.POST_NOTIFICATIONS)
    static boolean ring(Context context, String tag, int id, Notification site) {
        NotificationManagerCompat manager = NotificationManagerCompat.from(context);
        if (!manager.areNotificationsEnabled()) return false;
        createChannel(context);

        CharSequence title = site.extras.getCharSequence(Notification.EXTRA_TITLE);
        String name = title == null || title.length() == 0 ? context.getString(R.string.app_name) : title.toString();
        // The browser does the declining, as it's the one that's signed in.
        Intent screen = new Intent(context, RingActivity.class)
            .setData(Uri.fromParts("call", tag, String.valueOf(id)))
            .putExtra("name", name)
            .putExtra(DECLINE, site.actions[1].actionIntent);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        PendingIntent show = PendingIntent.getActivity(context, 0, screen, flags);
        PendingIntent answer = PendingIntent.getActivity(context, 0, new Intent(screen).setAction(ANSWER), flags);
        PendingIntent decline = PendingIntent.getBroadcast(context, 0, new Intent(screen).setClass(context, DeclineReceiver.class), flags);

        Notification call = new NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(name)
            .setContentText(context.getString(R.string.call_incoming))
            .setStyle(NotificationCompat.CallStyle.forIncomingCall(new Person.Builder().setName(name).setImportant(true).build(), decline, answer))
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setTimeoutAfter(RING_MS)
            .setContentIntent(show)
            .setFullScreenIntent(show, true)
            .build();
        call.flags |= Notification.FLAG_INSISTENT; // keeps ringing
        manager.notify(tag, id, call);
        // Android 14 drops the first notification after the app was installed or updated, without telling us.
        SystemClock.sleep(500); // the browser calls us on a thread of its own
        if (!isShown(context, tag)) manager.notify(tag, id, call);
        return true;
    }

    private static boolean isShown(Context context, String tag) {
        for (StatusBarNotification shown : context.getSystemService(NotificationManager.class).getActiveNotifications()) {
            if (tag.equals(shown.getTag())) return true;
        }
        return false;
    }

    static void stop(Context context, String tag, int id) {
        silence(context, tag, id);
        RingActivity.close(tag);
    }

    static void silence(Context context, String tag, int id) {
        NotificationManagerCompat.from(context).cancel(tag, id);
    }

    // What the intents above say.

    static String tagIn(Intent intent) {
        return intent.getData().getSchemeSpecificPart();
    }

    static int idIn(Intent intent) {
        return Integer.parseInt(intent.getData().getFragment());
    }

    /** Where the site answers it. */
    static Uri answerUrl(Context context, String tag) {
        Matcher matcher = TAG.matcher(tag);
        if (!matcher.matches()) throw new IllegalArgumentException(tag);
        return Uri.parse(context.getString(R.string.site) + "#/c/" + matcher.group(1) + "/answer");
    }

    @SuppressWarnings("deprecation") // the newer way needs Android 13
    static void decline(Context context, Intent intent) {
        PendingIntent decline = intent.getParcelableExtra(DECLINE);
        try {
            if (decline != null) decline.send();
        } catch (PendingIntent.CanceledException gone) {
            Log.w("kaisha-call", gone); // then the caller hears it ring until it's missed
        }
        stop(context, tagIn(intent), idIn(intent));
    }

    /** The button in the notification. */
    public static final class DeclineReceiver extends BroadcastReceiver {
        @Override
        public void onReceive(Context context, Intent intent) {
            decline(context, intent);
        }
    }

    /** Separate from messages, so either can be changed in the phone's settings. */
    private static void createChannel(Context context) {
        NotificationChannel channel = new NotificationChannel(CHANNEL, context.getString(R.string.call_channel), NotificationManager.IMPORTANCE_HIGH);
        channel.setSound(
            RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE),
            new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build());
        channel.enableVibration(true);
        channel.setVibrationPattern(new long[] {0, 1000, 1000});
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        context.getSystemService(NotificationManager.class).createNotificationChannel(channel);
    }

    private IncomingCall() {}
}
