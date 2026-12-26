package work.kaisha.app;

import android.Manifest;
import android.app.Notification;
import androidx.annotation.NonNull;
import androidx.annotation.RequiresPermission;
import com.google.androidbrowserhelper.trusted.DelegationService;

/** The browser hands us the site's notifications to show. One of someone calling makes the phone ring. */
public class NotificationService extends DelegationService {
    @Override
    @RequiresPermission(Manifest.permission.POST_NOTIFICATIONS)
    public boolean onNotifyNotificationWithChannel(@NonNull String tag, int id, @NonNull Notification notification, @NonNull String channelName) {
        if (IncomingCall.isRinging(tag, notification)) return IncomingCall.ring(this, tag, id, notification);
        // It was answered elsewhere, missed or called off.
        if (IncomingCall.isCall(tag)) IncomingCall.stop(this, tag, id);
        return super.onNotifyNotificationWithChannel(tag, id, notification, channelName);
    }

    @Override
    public void onCancelNotification(@NonNull String tag, int id) {
        super.onCancelNotification(tag, id);
        if (IncomingCall.isCall(tag)) IncomingCall.stop(this, tag, id);
    }
}
