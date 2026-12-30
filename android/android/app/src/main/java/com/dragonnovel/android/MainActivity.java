package com.dragonnovel.android;

import com.getcapacitor.BridgeActivity;
import android.os.Bundle;
import android.content.Intent;
import android.content.res.Configuration;
import android.util.Log;
import androidx.core.splashscreen.SplashScreen;
import androidx.activity.OnBackPressedCallback;

public class MainActivity extends BridgeActivity {
    private Intent creationLink;

    @Override public void onCreate(Bundle state) {
        SplashScreen.installSplashScreen(this);
        rememberCreationLink(getIntent());
        registerPlugin(DragonBridgePlugin.class);
        super.onCreate(state);
        if (getBridge() == null) {
            setContentView(R.layout.startup_error);
            findViewById(R.id.retry_startup).setOnClickListener(view -> recreate());
        }
        WindowLayout.install(getWindow(), findViewById(android.R.id.content), keyboard -> {
            if (getBridge() != null) getBridge().triggerWindowJSEvent("dragonViewport", "{\"keyboard\":" + keyboard + "}");
        });
        applyTextScale(getResources().getConfiguration());
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override public void handleOnBackPressed() {
                if (getBridge() != null) getBridge().triggerWindowJSEvent("dragonBack");
                else finish();
            }
        });
    }
    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (rememberCreationLink(intent) && getBridge() != null) {
            getBridge().triggerWindowJSEvent("dragonCreationLink");
        }
    }

    private boolean rememberCreationLink(Intent intent) {
        if (intent == null || !CreationNotifications.OPEN.equals(intent.getAction())) return false;
        String projectId = intent.getStringExtra(CreationNotifications.PROJECT);
        String jobId = intent.getStringExtra(CreationNotifications.JOB);
        if (!validCreationId(projectId) || !validCreationId(jobId)) return false;
        creationLink = new Intent()
            .putExtra(CreationNotifications.PROJECT, projectId)
            .putExtra(CreationNotifications.JOB, jobId);
        intent.removeExtra(CreationNotifications.PROJECT);
        intent.removeExtra(CreationNotifications.JOB);
        return true;
    }

    private boolean validCreationId(String value) {
        return value != null && value.matches("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}");
    }

    Intent takeCreationLink() {
        Intent link = creationLink;
        creationLink = null;
        return link;
    }
    @Override public void onStart() {
        super.onStart();
        CreationNotifications.INSTANCE.setActivityVisible(true);
    }
    @Override public void onStop() {
        CreationNotifications.INSTANCE.setActivityVisible(false);
        super.onStop();
    }
    @Override protected void load() {
        try {
            super.load();
        } catch (RuntimeException | LinkageError error) {
            Log.e("DragonNovel", "Unable to start Android WebView", error);
            bridge = null;
        }
    }

    private void applyTextScale(Configuration config) {
        if (getBridge() != null && getBridge().getWebView() != null) {
            WindowLayout.applyTextScale(getBridge().getWebView(), config);
        }
    }
    @Override public void onConfigurationChanged(Configuration config) {
        super.onConfigurationChanged(config);
        applyTextScale(config);
    }
}

