package com.dragonnovel.android

import android.content.res.Configuration
import android.view.View
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import android.app.Activity
import android.webkit.WebView
import org.junit.*
import org.junit.Assert.*
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk=[34])
class WindowCompatibilityTest {
 private lateinit var controller:org.robolectric.android.controller.ActivityController<Activity>
 @Before fun setup(){controller=Robolectric.buildActivity(Activity::class.java).setup();WindowLayout.install(controller.get().window,controller.get().findViewById(android.R.id.content)){}}
 @After fun cleanup(){if(::controller.isInitialized)controller.pause().stop().destroy()}
 @Test fun `system bars cutout and keyboard share one native inset boundary`(){
  val window=controller.get().window
  assertEquals(android.view.WindowManager.LayoutParams.SOFT_INPUT_ADJUST_NOTHING,
   window.attributes.softInputMode and android.view.WindowManager.LayoutParams.SOFT_INPUT_MASK_ADJUST)
  val root=controller.get().findViewById<View>(android.R.id.content)
  fun apply(ime:Boolean){val insets=WindowInsetsCompat.Builder().setInsets(WindowInsetsCompat.Type.systemBars(),Insets.of(0,32,0,24)).setInsets(WindowInsetsCompat.Type.displayCutout(),Insets.of(28,0,0,0)).setInsets(WindowInsetsCompat.Type.ime(),Insets.of(0,0,0,if(ime)320 else 0)).setVisible(WindowInsetsCompat.Type.ime(),ime).build();ViewCompat.dispatchApplyWindowInsets(root,insets)}
  apply(false);assertEquals(32,root.paddingTop);assertEquals(28,root.paddingLeft);assertEquals(24,root.paddingBottom)
  apply(true);assertEquals(320,root.paddingBottom)
  apply(false);assertEquals(24,root.paddingBottom)
 }
 @Test fun `system font scale updates the existing WebView on configuration change`(){
  val activity=controller.get();val webView=WebView(activity);val config=Configuration(activity.resources.configuration);config.fontScale=1.5f;WindowLayout.applyTextScale(webView,config);assertEquals(150,webView.settings.textZoom)
  config.fontScale=2f;WindowLayout.applyTextScale(webView,config);assertEquals(200,webView.settings.textZoom)
 }
}
