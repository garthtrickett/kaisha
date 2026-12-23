package work.kaisha.app;

import android.net.Uri;

/** Opens the site, and tells it which version of the app it's in, so it can offer a newer one. */
public class LauncherActivity extends com.google.androidbrowserhelper.trusted.LauncherActivity {
    @Override
    protected Uri getLaunchingUrl() {
        return super.getLaunchingUrl().buildUpon()
            .appendQueryParameter("android", String.valueOf(BuildConfig.VERSION_CODE))
            .build();
    }
}
