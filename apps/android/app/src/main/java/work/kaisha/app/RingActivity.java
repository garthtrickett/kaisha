package work.kaisha.app;

import android.app.Activity;
import android.app.KeyguardManager;
import android.content.Intent;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

/** Who's calling, over the lock screen. */
public class RingActivity extends Activity {
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static RingActivity shown;

    private final Runnable giveUp = this::finish;
    private TextView name;

    /** Any thread may call this. */
    static void close(String tag) {
        MAIN.post(() -> {
            if (shown != null && IncomingCall.tagIn(shown.getIntent()).equals(tag)) shown.finish();
        });
    }

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        setShowWhenLocked(true);
        setTurnScreenOn(true);
        shown = this;
        build();
        show(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        show(intent);
    }

    @Override
    protected void onDestroy() {
        if (shown == this) shown = null;
        MAIN.removeCallbacks(giveUp);
        super.onDestroy();
    }

    private void show(Intent intent) {
        name.setText(intent.getStringExtra("name"));
        MAIN.removeCallbacks(giveUp);
        MAIN.postDelayed(giveUp, IncomingCall.RING_MS);
        if (IncomingCall.ANSWER.equals(intent.getAction())) answer();
    }

    private void answer() {
        String tag = IncomingCall.tagIn(getIntent());
        IncomingCall.silence(this, tag, IncomingCall.idIn(getIntent()));
        KeyguardManager keyguard = getSystemService(KeyguardManager.class);
        if (!keyguard.isKeyguardLocked()) {
            open(tag);
            return;
        }
        // The site can't be shown over the lock screen, so Android asks to unlock first.
        keyguard.requestDismissKeyguard(this, new KeyguardManager.KeyguardDismissCallback() {
            @Override
            public void onDismissSucceeded() {
                open(tag);
            }
        });
    }

    private void open(String tag) {
        startActivity(new Intent(this, LauncherActivity.class)
            .setAction(Intent.ACTION_VIEW)
            .setData(IncomingCall.answerUrl(this, tag))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        finish();
    }

    private void build() {
        name = new TextView(this);
        name.setTextSize(34);
        name.setTextColor(Color.WHITE);
        name.setGravity(Gravity.CENTER);
        TextView about = new TextView(this);
        about.setText(R.string.call_incoming);
        about.setTextSize(18);
        about.setTextColor(Color.LTGRAY);
        about.setGravity(Gravity.CENTER);

        LinearLayout buttons = new LinearLayout(this);
        buttons.addView(button(R.string.call_decline, 0xFFC81E1E, view -> IncomingCall.decline(this, getIntent())), half());
        buttons.addView(button(R.string.call_answer, 0xFF15803D, view -> answer()), half());

        LinearLayout screen = new LinearLayout(this);
        screen.setOrientation(LinearLayout.VERTICAL);
        screen.setBackgroundColor(0xFF17171A);
        screen.setPadding(dp(16), dp(96), dp(16), dp(72));
        screen.addView(name);
        screen.addView(about);
        screen.addView(new View(this), new LinearLayout.LayoutParams(0, 0, 1)); // pushes the buttons down
        screen.addView(buttons);
        setContentView(screen);
    }

    private Button button(int text, int color, View.OnClickListener onClick) {
        Button button = new Button(this);
        button.setText(text);
        button.setAllCaps(false);
        button.setTextSize(20);
        button.setTextColor(Color.WHITE);
        button.setBackgroundTintList(ColorStateList.valueOf(color));
        button.setMinHeight(dp(72));
        button.setOnClickListener(onClick);
        return button;
    }

    private LinearLayout.LayoutParams half() {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1);
        params.setMargins(dp(8), 0, dp(8), 0);
        return params;
    }

    private int dp(int size) {
        return Math.round(size * getResources().getDisplayMetrics().density);
    }
}
