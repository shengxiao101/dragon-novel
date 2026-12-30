package com.dragonnovel.android;

import android.content.res.Configuration;
import android.os.Build;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.WebView;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import java.util.function.Consumer;

/** One inset owner for WebView: bars, display cutout and keyboard must not be added twice. */
final class WindowLayout {
    static void install(Window window, View content, Consumer<Boolean> keyboardChanged) {
        // Android 10 needs the platform resize. Newer devices deliver IME insets
        // with adjustNothing so a vendor resize cannot duplicate this padding.
        boolean handlesIme = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R;
        window.setSoftInputMode(handlesIme ? WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING
                : WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        WindowCompat.setDecorFitsSystemWindows(window, !handlesIme);
        ViewCompat.setOnApplyWindowInsetsListener(content, (view, insets) -> {
            Insets bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            Insets ime = insets.getInsets(WindowInsetsCompat.Type.ime());
            if (handlesIme) {
                view.setPadding(bars.left, bars.top, bars.right, Math.max(bars.bottom, ime.bottom));
            }
            if (handlesIme) keyboardChanged.accept(insets.isVisible(WindowInsetsCompat.Type.ime()));
            return WindowInsetsCompat.CONSUMED;
        });
        ViewCompat.requestApplyInsets(content);
    }
    static void applyTextScale(WebView view, Configuration config) {
        view.getSettings().setTextZoom(Math.round(config.fontScale * 100));
    }
}
