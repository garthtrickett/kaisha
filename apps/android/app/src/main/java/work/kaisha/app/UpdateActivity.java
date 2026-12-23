package work.kaisha.app;

import android.app.Activity;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageInstaller;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.view.Gravity;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/** Downloads the latest version and hands it to Android, which asks before installing it. */
public class UpdateActivity extends Activity {
    // Fixed here: other apps and pages can open this screen, but not say what it installs.
    private static final String LATEST = "https://github.com/garthtrickett/kaisha/releases/download/android-apk/kaisha.apk";
    private static final String RESULT = "work.kaisha.app.UPDATE_RESULT";

    private TextView status;
    private Button button;
    private boolean busy;

    private final BroadcastReceiver result = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            int code = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
            if (code == PackageInstaller.STATUS_PENDING_USER_ACTION) {
                startActivity(confirmation(intent));
                show(R.string.update_confirm, false);
            } else if (code != PackageInstaller.STATUS_SUCCESS) { // after a success this version is gone
                show(code == PackageInstaller.STATUS_FAILURE_ABORTED ? R.string.update_ready : R.string.update_failed, true);
            }
        }
    };

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        int gap = Math.round(24 * getResources().getDisplayMetrics().density);
        status = new TextView(this);
        status.setTextSize(18);
        status.setGravity(Gravity.CENTER);
        button = new Button(this);
        button.setText(R.string.update_button);
        button.setOnClickListener(view -> update());
        LinearLayout screen = new LinearLayout(this);
        screen.setOrientation(LinearLayout.VERTICAL);
        screen.setGravity(Gravity.CENTER);
        screen.setPadding(gap, gap, gap, gap);
        screen.addView(status);
        screen.addView(button, new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        setContentView(screen);

        IntentFilter filter = new IntentFilter(RESULT);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) registerReceiver(result, filter, RECEIVER_NOT_EXPORTED);
        else registerReceiver(result, filter);
        show(R.string.update_ready, true);
        update();
    }

    @Override
    protected void onDestroy() {
        unregisterReceiver(result);
        super.onDestroy();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        update();
    }

    private void show(int text, boolean canStart) {
        busy = !canStart;
        status.setText(text);
        button.setEnabled(canStart);
    }

    private void update() {
        if (busy) return;
        if (!getPackageManager().canRequestPackageInstalls()) {
            show(R.string.update_allow, true);
            startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getPackageName())));
            return;
        }
        show(R.string.update_downloading, false);
        new Thread(() -> {
            try {
                install();
            } catch (IOException | RuntimeException error) {
                android.util.Log.w("kaisha-update", error);
                runOnUiThread(() -> show(R.string.update_failed, true));
            }
        }).start();
    }

    /** Android checks at the end that it's signed with the same key as this version. */
    private void install() throws IOException {
        PackageInstaller installer = getPackageManager().getPackageInstaller();
        for (PackageInstaller.SessionInfo old : installer.getMySessions()) installer.abandonSession(old.getSessionId());

        PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        params.setAppPackageName(getPackageName());
        int id = installer.createSession(params);
        HttpURLConnection connection = (HttpURLConnection) new URL(LATEST).openConnection();
        connection.setConnectTimeout(30_000);
        connection.setReadTimeout(60_000);
        try (PackageInstaller.Session session = installer.openSession(id)) {
            if (connection.getResponseCode() != HttpURLConnection.HTTP_OK) throw new IOException("HTTP " + connection.getResponseCode());
            try (InputStream in = connection.getInputStream(); OutputStream out = session.openWrite("kaisha.apk", 0, -1)) {
                byte[] bytes = new byte[16384];
                for (int n; (n = in.read(bytes)) != -1; ) out.write(bytes, 0, n);
                session.fsync(out);
            }
            Intent callback = new Intent(RESULT).setPackage(getPackageName());
            // Android fills in how it went, so it has to be mutable.
            int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S ? PendingIntent.FLAG_MUTABLE : 0);
            session.commit(PendingIntent.getBroadcast(this, id, callback, flags).getIntentSender());
        } catch (IOException | RuntimeException error) {
            installer.abandonSession(id);
            throw error;
        } finally {
            connection.disconnect();
        }
    }

    @SuppressWarnings("deprecation") // the newer way needs Android 13
    private static Intent confirmation(Intent intent) {
        return intent.getParcelableExtra(Intent.EXTRA_INTENT);
    }
}
