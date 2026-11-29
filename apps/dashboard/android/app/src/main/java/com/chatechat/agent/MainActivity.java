package com.chatechat.agent;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.Ringtone;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.provider.Settings;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.activity.OnBackPressedCallback;
import androidx.core.app.ActivityCompat;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;
import com.getcapacitor.BridgeActivity;
import com.google.firebase.FirebaseApp;
import com.google.firebase.messaging.FirebaseMessaging;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

public class MainActivity extends BridgeActivity {

    public static final String CHANNEL_ID = "chatechat_messages";
    public static final String CHANNEL_NAME = "Messages (မက်ဆေ့ခ်ျများ)";
    public static final String CHANNEL_DESC = "Customer messages, floating popups, lock-screen alerts and sounds";
    private static int notificationCounter = 1000;

    public static final String PREFS_NAME = "chatechat_native_prefs";
    public static final String PREF_BASE_URL = "pref_base_url";
    public static final String PREF_ORG_ID = "pref_org_id";
    public static final String PREF_AUTH_TOKEN = "pref_auth_token";
    public static final String PREF_FCM_TOKEN = "pref_fcm_token";

    private ScheduledExecutorService backgroundPoller = null;
    private static final Set<String> seenMessageIds = Collections.synchronizedSet(new HashSet<>());
    private static final Set<String> notifiedMessageIds = Collections.synchronizedSet(new HashSet<>());
    private static final Map<String, Long> recentContentNotifications = Collections.synchronizedMap(new HashMap<>());
    private static final Object notificationLock = new Object();
    private volatile boolean isInitialPollComplete = false;
    private static volatile boolean isAppInForeground = false;

    // In-App Auto-Update state
    private volatile boolean isUpdateCheckRunning = false;
    private volatile boolean isDownloadingUpdate = false;
    private volatile long lastUpdateCheckTime = 0L;
    private volatile File pendingUpdateApkFile = null;
    private volatile String pendingUpdateVersionName = null;
    private volatile boolean pendingInstallAfterPermission = false;

    public class NativeAudioInterface {

        @JavascriptInterface
        public void startBackgroundSync(String baseUrl, String organizationId, String authToken) {
            if (baseUrl != null && !baseUrl.trim().isEmpty()) {
                saveSetting(PREF_BASE_URL, baseUrl.trim());
            }
            if (organizationId != null && !organizationId.trim().isEmpty()) {
                String newOrg = organizationId.trim();
                String prevOrg = getSetting(PREF_ORG_ID, "");
                if (!newOrg.equals(prevOrg)) {
                    synchronized (notificationLock) {
                        seenMessageIds.clear();
                        notifiedMessageIds.clear();
                        recentContentNotifications.clear();
                        isInitialPollComplete = false;
                    }
                    saveSetting(PREF_ORG_ID, newOrg);
                }
            }
            if (authToken != null && !authToken.trim().isEmpty()) {
                saveSetting(PREF_AUTH_TOKEN, authToken.trim());
            }
            initFcmIfAvailable();
            startNativePoller();
        }

        @JavascriptInterface
        public void startBackgroundSync(String baseUrl, String organizationId) {
            startBackgroundSync(baseUrl, organizationId, null);
        }

        @JavascriptInterface
        public boolean isFcmActive() {
            return !getSetting(PREF_FCM_TOKEN, "").trim().isEmpty();
        }

        @JavascriptInterface
        public void clearAuthSession() {
            saveSetting(PREF_AUTH_TOKEN, "");
        }

        @JavascriptInterface
        public String getAppVersionName() {
            return getInstalledVersionName();
        }

        @JavascriptInterface
        public long getAppVersionCode() {
            return getInstalledVersionCode();
        }

        @JavascriptInterface
        public void checkForAppUpdate(boolean manual) {
            checkForUpdateAsync(manual);
        }

        @JavascriptInterface
        public void installDownloadedUpdate() {
            if (pendingUpdateApkFile != null && pendingUpdateApkFile.exists()) {
                runOnUiThread(() -> launchApkInstaller(pendingUpdateApkFile));
            } else {
                checkForUpdateAsync(true);
            }
        }

        @JavascriptInterface
        public void showNotificationWithId(String messageId, String title, String message) {
            triggerNotification(messageId, title, message);
        }

        @JavascriptInterface
        public void showNotification(String title, String message) {
            triggerNotification(null, title, message);
        }

        @JavascriptInterface
        public void playNotificationSound() {
            triggerNotification(null, "ChateChat", "မက်ဆေ့ခ်ျအသစ် ရောက်ရှိလာပါသည် (New Message)");
        }

        @JavascriptInterface
        public void markMessageSeen(String messageId) {
            if (messageId != null && !messageId.trim().isEmpty()) {
                String clean = messageId.trim();
                synchronized (notificationLock) {
                    seenMessageIds.add(clean);
                    notifiedMessageIds.add(clean);
                }
            }
        }

        @JavascriptInterface
        public boolean copyToClipboard(String text) {
            try {
                ClipboardManager clipboard = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                if (clipboard != null) {
                    ClipData clip = ClipData.newPlainText("ChateChat Message", text != null ? text : "");
                    clipboard.setPrimaryClip(clip);
                    return true;
                }
            } catch (Exception ignored) {}
            return false;
        }

        @JavascriptInterface
        public void vibrate(long ms) {
            doVibrate(ms);
        }

        @JavascriptInterface
        public void requestNotificationPermission() {
            promptNotificationPermission();
        }

        @JavascriptInterface
        public void requestBatteryOptimizationExemption() {
            promptIgnoreBatteryOptimization();
        }
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        createNotificationChannel();
        promptNotificationPermission();
        setupNativeInterface();
        initFcmIfAvailable();
        startNativePoller();

        // Schedule automatic in-app update check 2.5s after launch
        Executors.newSingleThreadScheduledExecutor().schedule(
                () -> checkForUpdateAsync(false),
                2500,
                TimeUnit.MILLISECONDS
        );

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView webView = getBridge() != null ? getBridge().getWebView() : null;
                if (webView != null) {
                    webView.evaluateJavascript(
                        "(function(){ try { return typeof window.__chatechatHandleBack === 'function' ? window.__chatechatHandleBack() : false; } catch(e) { return false; } })()",
                        value -> {
                            if (!"true".equals(value)) {
                                moveTaskToBack(true);
                            }
                        }
                    );
                } else {
                    moveTaskToBack(true);
                }
            }
        });
    }

    @Override
    public void onStart() {
        super.onStart();
        setupNativeInterface();
        startNativePoller();
    }

    @Override
    public void onResume() {
        super.onResume();
        isAppInForeground = true;
        setupNativeInterface();
        startNativePoller();

        if (pendingInstallAfterPermission && pendingUpdateApkFile != null && pendingUpdateApkFile.exists()) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || getPackageManager().canRequestPackageInstalls()) {
                pendingInstallAfterPermission = false;
                launchApkInstaller(pendingUpdateApkFile);
                return;
            }
        }

        if (System.currentTimeMillis() - lastUpdateCheckTime > 15 * 60 * 1000L) {
            checkForUpdateAsync(false);
        }
    }

    @Override
    public void onPause() {
        super.onPause();
        isAppInForeground = false;
        // Keep WebView timers running if possible and ensure poller stays active during screen lock
        try {
            WebView webView = getBridge() != null ? getBridge().getWebView() : null;
            if (webView != null) {
                webView.resumeTimers();
            }
        } catch (Exception ignored) {}
        startNativePoller();
    }

    private String getInstalledVersionName() {
        try {
            PackageInfo pInfo = getPackageManager().getPackageInfo(getPackageName(), 0);
            return pInfo.versionName != null ? pInfo.versionName : "1.2.0";
        } catch (Exception ignored) {
            return "1.2.0";
        }
    }

    private long getInstalledVersionCode() {
        try {
            PackageInfo pInfo = getPackageManager().getPackageInfo(getPackageName(), 0);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                return pInfo.getLongVersionCode();
            }
            return pInfo.versionCode;
        } catch (Exception ignored) {
            return 3L;
        }
    }

    private void notifyWebUpdateState(String status, String versionName, int progress, String message) {
        try {
            JSONObject json = new JSONObject();
            json.put("status", status);
            json.put("versionName", versionName != null ? versionName : "");
            json.put("progress", progress);
            json.put("message", message != null ? message : "");
            final String script = "try{ window.__chatechatOnUpdateEvent && window.__chatechatOnUpdateEvent(" + json.toString() + "); }catch(e){}";
            runOnUiThread(() -> {
                try {
                    WebView webView = getBridge() != null ? getBridge().getWebView() : null;
                    if (webView != null) {
                        webView.evaluateJavascript(script, null);
                    }
                } catch (Exception ignored) {}
            });
        } catch (Exception ignored) {}
    }

    private void checkForUpdateAsync(boolean manual) {
        if (isUpdateCheckRunning || isDownloadingUpdate) {
            return;
        }
        isUpdateCheckRunning = true;
        lastUpdateCheckTime = System.currentTimeMillis();

        Executors.newSingleThreadExecutor().execute(() -> {
            HttpURLConnection conn = null;
            HttpURLConnection dlConn = null;
            try {
                String baseUrl = getSetting(PREF_BASE_URL, "https://chatechat.onrender.com");
                if (baseUrl.endsWith("/")) {
                    baseUrl = baseUrl.substring(0, baseUrl.length() - 1);
                }

                URL url = new URL(baseUrl + "/api/v1/app/version?t=" + System.currentTimeMillis());
                conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod("GET");
                conn.setConnectTimeout(6000);
                conn.setReadTimeout(6000);
                conn.setRequestProperty("Accept", "application/json");
                conn.setRequestProperty("Cache-Control", "no-cache");

                if (conn.getResponseCode() != 200) {
                    if (manual) {
                        notifyWebUpdateState("error", getInstalledVersionName(), 0, "Update စစ်ဆေးမှု မအောင်မြင်ပါ (Server မအားလပ်သေးပါ)");
                    }
                    return;
                }

                BufferedReader reader = new BufferedReader(new InputStreamReader(conn.getInputStream()));
                StringBuilder sb = new StringBuilder();
                String line;
                while ((line = reader.readLine()) != null) {
                    sb.append(line);
                }
                reader.close();

                JSONObject verJson = new JSONObject(sb.toString());
                long serverVersionCode = verJson.optLong("versionCode", 0L);
                String serverVersionName = verJson.optString("versionName", "1.1.0");
                String apkUrl = verJson.optString("apkUrl", baseUrl + "/download/apk");
                if (apkUrl == null || apkUrl.trim().isEmpty()) {
                    apkUrl = baseUrl + "/download/apk";
                }

                long currentCode = getInstalledVersionCode();
                if (serverVersionCode <= currentCode) {
                    if (manual) {
                        notifyWebUpdateState("up_to_date", getInstalledVersionName(), 100, "နောက်ဆုံးဗားရှင်း (v" + getInstalledVersionName() + ") ဖြစ်နေပါပြီ");
                    }
                    return;
                }

                File updatesDir = new File(getCacheDir(), "updates");
                if (!updatesDir.exists()) {
                    updatesDir.mkdirs();
                }

                File targetApk = new File(updatesDir, "ChateChat-v" + serverVersionCode + ".apk");
                if (targetApk.exists() && targetApk.length() > 500_000L) {
                    pendingUpdateApkFile = targetApk;
                    pendingUpdateVersionName = serverVersionName;
                    notifyWebUpdateState("ready", serverVersionName, 100, "ဗားရှင်းသစ် v" + serverVersionName + " အသင့်ဖြစ်ပါပြီ (Data မပျောက်ပါ)");
                    runOnUiThread(() -> launchApkInstaller(targetApk));
                    return;
                }

                isDownloadingUpdate = true;
                pendingUpdateVersionName = serverVersionName;
                notifyWebUpdateState("downloading", serverVersionName, 0, "Update အသစ် v" + serverVersionName + " ကို ဒေါင်းလုဒ်ဆွဲနေပါသည်...");

                URL dlUrl = new URL(apkUrl);
                dlConn = (HttpURLConnection) dlUrl.openConnection();
                dlConn.setInstanceFollowRedirects(true);
                dlConn.setRequestMethod("GET");
                dlConn.setConnectTimeout(15000);
                dlConn.setReadTimeout(30000);

                if (dlConn.getResponseCode() != 200) {
                    if (manual) {
                        notifyWebUpdateState("error", serverVersionName, 0, "APK ဒေါင်းလုဒ်ဆွဲရာတွင် အမှားအယွင်းရှိနေပါသည်");
                    }
                    return;
                }

                long contentLength = dlConn.getContentLengthLong();
                File tempFile = new File(updatesDir, "ChateChat-v" + serverVersionCode + ".tmp");
                if (tempFile.exists()) tempFile.delete();

                InputStream in = dlConn.getInputStream();
                FileOutputStream out = new FileOutputStream(tempFile);
                byte[] buffer = new byte[16384];
                int bytesRead;
                long totalRead = 0;
                int lastNotifiedPct = -1;
                boolean validZipHeader = false;
                boolean firstChunk = true;

                while ((bytesRead = in.read(buffer)) != -1) {
                    if (firstChunk) {
                        firstChunk = false;
                        if (bytesRead >= 2 && buffer[0] == 'P' && buffer[1] == 'K') {
                            validZipHeader = true;
                        }
                    }
                    out.write(buffer, 0, bytesRead);
                    totalRead += bytesRead;
                    if (contentLength > 0) {
                        int pct = (int) ((totalRead * 100L) / contentLength);
                        if (pct >= lastNotifiedPct + 5 || pct == 100) {
                            lastNotifiedPct = pct;
                            notifyWebUpdateState("downloading", serverVersionName, pct, "Update v" + serverVersionName + " ဒေါင်းလုဒ်ဆွဲနေသည် (" + pct + "%)...");
                        }
                    }
                }
                out.flush();
                out.close();
                in.close();

                if (!validZipHeader || tempFile.length() < 500_000L) {
                    tempFile.delete();
                    if (manual) {
                        notifyWebUpdateState("error", serverVersionName, 0, "ဒေါင်းလုဒ်ရရှိသော ဖိုင်မပြည့်စုံပါ");
                    }
                    return;
                }

                // Clean older update APKs
                File[] existingFiles = updatesDir.listFiles();
                if (existingFiles != null) {
                    for (File f : existingFiles) {
                        if (!f.equals(tempFile) && f.getName().endsWith(".apk")) {
                            f.delete();
                        }
                    }
                }

                if (targetApk.exists()) targetApk.delete();
                if (tempFile.renameTo(targetApk)) {
                    pendingUpdateApkFile = targetApk;
                    notifyWebUpdateState("ready", serverVersionName, 100, "ဗားရှင်းသစ် v" + serverVersionName + " ဒေါင်းလုဒ်ပြီးပါပြီ (Data မပျောက်ပါ)");
                    runOnUiThread(() -> launchApkInstaller(targetApk));
                }
            } catch (Exception e) {
                if (manual) {
                    notifyWebUpdateState("error", getInstalledVersionName(), 0, "Update စစ်ဆေး၍ မရပါ: " + e.getMessage());
                }
            } finally {
                isDownloadingUpdate = false;
                isUpdateCheckRunning = false;
                if (conn != null) conn.disconnect();
                if (dlConn != null) dlConn.disconnect();
            }
        });
    }

    private void launchApkInstaller(File apkFile) {
        try {
            if (apkFile == null || !apkFile.exists()) return;

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !getPackageManager().canRequestPackageInstalls()) {
                pendingInstallAfterPermission = true;
                notifyWebUpdateState(
                        "permission_required",
                        pendingUpdateVersionName,
                        100,
                        "Update တပ်ဆင်ရန် 'Allow from this source' ကို ခွင့်ပြုပေးပါ (အကောင့်/Data မပျောက်ပါ)"
                );
                Intent permIntent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES);
                permIntent.setData(Uri.parse("package:" + getPackageName()));
                startActivity(permIntent);
                return;
            }

            Uri apkUri = FileProvider.getUriForFile(this, getPackageName() + ".fileprovider", apkFile);
            Intent installIntent = new Intent(Intent.ACTION_VIEW);
            installIntent.setDataAndType(apkUri, "application/vnd.android.package-archive");
            installIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(installIntent);
        } catch (Exception e) {
            notifyWebUpdateState("error", pendingUpdateVersionName, 0, "Installer ဖွင့်၍မရပါ: " + e.getMessage());
        }
    }

    private void saveSetting(String key, String value) {
        try {
            SharedPreferences prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            prefs.edit().putString(key, value).apply();
        } catch (Exception ignored) {}
    }

    private String getSetting(String key, String defaultValue) {
        try {
            SharedPreferences prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            return prefs.getString(key, defaultValue);
        } catch (Exception ignored) {
            return defaultValue;
        }
    }

    private void promptNotificationPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                ActivityCompat.requestPermissions(this, new String[]{Manifest.permission.POST_NOTIFICATIONS}, 1001);
            }
        }
    }

    private void promptIgnoreBatteryOptimization() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            try {
                PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
                if (pm != null && !pm.isIgnoringBatteryOptimizations(getPackageName())) {
                    Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
                    intent.setData(Uri.parse("package:" + getPackageName()));
                    startActivity(intent);
                }
            } catch (Exception ignored) {}
        }
    }

    private void createNotificationChannel() {
        createNotificationChannel(this);
    }

    public static void createNotificationChannel(Context ctx) {
        if (ctx == null) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Uri soundUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
            AudioAttributes audioAttributes = new AudioAttributes.Builder()
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION_COMMUNICATION_INSTANT)
                    .build();

            NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID,
                    CHANNEL_NAME,
                    NotificationManager.IMPORTANCE_HIGH
            );
            channel.setDescription(CHANNEL_DESC);
            channel.enableVibration(true);
            channel.setVibrationPattern(new long[]{0, 250, 100, 300});
            channel.enableLights(true);
            channel.setLockscreenVisibility(NotificationCompat.VISIBILITY_PUBLIC);
            channel.setSound(soundUri, audioAttributes);

            NotificationManager manager = ctx.getSystemService(NotificationManager.class);
            if (manager != null) {
                manager.createNotificationChannel(channel);
            }
        }
    }

    private void initFcmIfAvailable() {
        try {
            if (FirebaseApp.getApps(this).isEmpty()) {
                return;
            }
            FirebaseMessaging.getInstance().getToken().addOnSuccessListener(token -> {
                if (token == null || token.trim().isEmpty()) return;
                String cleanToken = token.trim();
                saveSetting(PREF_FCM_TOKEN, cleanToken);
                registerFcmTokenWithBackendAsync(getApplicationContext(), cleanToken);
                final String script = "try{ window.__chatechatOnFcmToken && window.__chatechatOnFcmToken(" + JSONObject.quote(cleanToken) + "); }catch(e){}";
                runOnUiThread(() -> {
                    try {
                        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
                        if (webView != null) {
                            webView.evaluateJavascript(script, null);
                        }
                    } catch (Exception ignored) {}
                });
            });
        } catch (Throwable ignored) {}
    }

    public static void registerFcmTokenWithBackendAsync(Context ctx, String fcmToken) {
        if (ctx == null || fcmToken == null || fcmToken.trim().isEmpty()) return;
        final Context appCtx = ctx.getApplicationContext();
        final String cleanToken = fcmToken.trim();
        Executors.newSingleThreadExecutor().execute(() -> {
            HttpURLConnection conn = null;
            try {
                SharedPreferences prefs = appCtx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
                String authToken = prefs.getString(PREF_AUTH_TOKEN, "").trim();
                if (authToken.isEmpty()) return;

                String baseUrl = prefs.getString(PREF_BASE_URL, "https://chatechat.onrender.com").trim();
                if (baseUrl.endsWith("/")) {
                    baseUrl = baseUrl.substring(0, baseUrl.length() - 1);
                }
                String orgId = prefs.getString(PREF_ORG_ID, "").trim();

                JSONObject payload = new JSONObject();
                payload.put("token", cleanToken);
                payload.put("platform", "ANDROID");
                payload.put("deviceName", Build.MODEL != null ? Build.MODEL : "Android");
                if (!orgId.isEmpty()) {
                    payload.put("organizationId", orgId);
                }

                URL url = new URL(baseUrl + "/api/v1/push/register");
                conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod("POST");
                conn.setConnectTimeout(6000);
                conn.setReadTimeout(6000);
                conn.setDoOutput(true);
                conn.setRequestProperty("Authorization", "Bearer " + authToken);
                conn.setRequestProperty("Content-Type", "application/json");
                conn.setRequestProperty("Accept", "application/json");

                byte[] bytes = payload.toString().getBytes(StandardCharsets.UTF_8);
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(bytes);
                }
                conn.getResponseCode();
            } catch (Exception ignored) {
            } finally {
                if (conn != null) conn.disconnect();
            }
        });
    }

    public static void showFcmNotification(Context ctx, String messageId, String title, String message) {
        dispatchNotification(ctx, isAppInForeground, messageId, title, message);
    }

    private synchronized void startNativePoller() {
        if (backgroundPoller != null && !backgroundPoller.isShutdown()) {
            return;
        }
        backgroundPoller = Executors.newSingleThreadScheduledExecutor();
        backgroundPoller.scheduleWithFixedDelay(this::checkServerForInboundMessages, 3, 10, TimeUnit.SECONDS);
    }

    private void checkServerForInboundMessages() {
        HttpURLConnection conn = null;
        try {
            if (!getSetting(PREF_FCM_TOKEN, "").trim().isEmpty()) {
                return;
            }
            String authToken = getSetting(PREF_AUTH_TOKEN, "").trim();
            if (authToken.isEmpty()) {
                return;
            }

            String baseUrl = getSetting(PREF_BASE_URL, "https://chatechat.onrender.com");
            String orgId = getSetting(PREF_ORG_ID, "");
            if (baseUrl.endsWith("/")) {
                baseUrl = baseUrl.substring(0, baseUrl.length() - 1);
            }

            StringBuilder urlBuilder = new StringBuilder(baseUrl)
                    .append("/api/v1/webhooks/telegram/chats");
            if (!orgId.isEmpty()) {
                urlBuilder.append("?organizationId=").append(Uri.encode(orgId));
            }

            URL url = new URL(urlBuilder.toString());
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(4000);
            conn.setReadTimeout(4000);
            conn.setRequestProperty("Accept", "application/json");
            conn.setRequestProperty("Authorization", "Bearer " + authToken);

            int code = conn.getResponseCode();
            if (code == 401) {
                return;
            }
            if (code == 200) {
                BufferedReader reader = new BufferedReader(new InputStreamReader(conn.getInputStream()));
                StringBuilder response = new StringBuilder();
                String line;
                while ((line = reader.readLine()) != null) {
                    response.append(line);
                }
                reader.close();

                JSONObject root = new JSONObject(response.toString());
                if (root.has("chats")) {
                    JSONObject chats = root.getJSONObject("chats");
                    Iterator<String> keys = chats.keys();

                    while (keys.hasNext()) {
                        String key = keys.next();
                        JSONObject chatEntry = chats.getJSONObject(key);
                        if (chatEntry.has("messages")) {
                            JSONArray messages = chatEntry.getJSONArray("messages");
                            for (int i = 0; i < messages.length(); i++) {
                                JSONObject msg = messages.getJSONObject(i);
                                String msgId = msg.optString("id", "");
                                String senderType = msg.optString("senderType", "");

                                if (!msgId.isEmpty() && "CUSTOMER".equalsIgnoreCase(senderType)) {
                                    boolean shouldNotify = false;
                                    synchronized (notificationLock) {
                                        if (!seenMessageIds.contains(msgId)) {
                                            seenMessageIds.add(msgId);
                                            if (!isInitialPollComplete) {
                                                notifiedMessageIds.add(msgId);
                                            } else if (!notifiedMessageIds.contains(msgId)) {
                                                shouldNotify = true;
                                            }
                                        }
                                    }
                                    if (shouldNotify) {
                                        String content = msg.optString("content", "မက်ဆေ့ခ်ျအသစ် ရောက်ရှိလာပါသည်");
                                        String senderName = "Customer (Telegram)";
                                        if (chatEntry.has("conv") && chatEntry.getJSONObject("conv").has("customer")) {
                                            JSONObject cust = chatEntry.getJSONObject("conv").getJSONObject("customer");
                                            senderName = cust.optString("name", senderName);
                                        }
                                        triggerNotification(msgId, senderName, content);
                                    }
                                }
                            }
                        }
                    }
                    isInitialPollComplete = true;
                }
            }
        } catch (Exception ignored) {
            // Background network fluctuation / offline handling
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private void triggerNotification(String messageId, String title, String message) {
        dispatchNotification(this, isAppInForeground, messageId, title, message);
    }

    public static void dispatchNotification(Context ctx, boolean inForeground, String messageId, String title, String message) {
        if (ctx == null) return;
        try {
            String cleanId = messageId != null ? messageId.trim() : "";
            String cleanTitle = (title != null && !title.trim().isEmpty()) ? title.trim() : "ChateChat";
            String cleanMsg = (message != null && !message.trim().isEmpty()) ? message.trim() : "မက်ဆေ့ခ်ျအသစ် ရောက်ရှိလာပါသည်";

            synchronized (notificationLock) {
                if (!cleanId.isEmpty()) {
                    if (notifiedMessageIds.contains(cleanId)) {
                        return;
                    }
                    if (notifiedMessageIds.size() > 2000) {
                        notifiedMessageIds.clear();
                    }
                    notifiedMessageIds.add(cleanId);
                    seenMessageIds.add(cleanId);
                }

                long now = System.currentTimeMillis();
                Iterator<Map.Entry<String, Long>> it = recentContentNotifications.entrySet().iterator();
                while (it.hasNext()) {
                    if (now - it.next().getValue() > 60000L) {
                        it.remove();
                    }
                }
                String contentKey = cleanTitle + "|" + cleanMsg;
                Long lastSameTime = recentContentNotifications.get(contentKey);
                if (lastSameTime != null && (now - lastSameTime) < 10000L) {
                    return;
                }
                recentContentNotifications.put(contentKey, now);
            }

            createNotificationChannel(ctx);

            // 1. Wake CPU & screen when device is locked/backgrounded
            if (!inForeground) {
                PowerManager pm = (PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
                if (pm != null) {
                    try {
                        PowerManager.WakeLock wakeLock = pm.newWakeLock(
                                PowerManager.SCREEN_BRIGHT_WAKE_LOCK |
                                PowerManager.ACQUIRE_CAUSES_WAKEUP |
                                PowerManager.ON_AFTER_RELEASE,
                                "ChateChat:LockScreenWakeLock"
                        );
                        wakeLock.acquire(4000);
                    } catch (Exception ignored) {}
                }
            }

            // 2. Prepare PendingIntent to open app on tap
            Intent intent = new Intent(ctx, MainActivity.class);
            intent.setFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                flags |= PendingIntent.FLAG_IMMUTABLE;
            }
            PendingIntent pendingIntent = PendingIntent.getActivity(ctx, 0, intent, flags);

            Uri defaultSoundUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);

            // 3. Build Heads-Up Floating & Lock-screen Notification
            NotificationCompat.Builder builder = new NotificationCompat.Builder(ctx, CHANNEL_ID)
                    .setSmallIcon(R.mipmap.ic_launcher)
                    .setContentTitle(cleanTitle)
                    .setContentText(cleanMsg)
                    .setStyle(new NotificationCompat.BigTextStyle().bigText(cleanMsg))
                    .setPriority(NotificationCompat.PRIORITY_MAX)
                    .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                    .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                    .setDefaults(NotificationCompat.DEFAULT_ALL)
                    .setSound(defaultSoundUri)
                    .setVibrate(new long[]{0, 250, 100, 300})
                    .setAutoCancel(true)
                    .setContentIntent(pendingIntent)
                    .setFullScreenIntent(pendingIntent, true);

            NotificationManagerCompat notificationManager = NotificationManagerCompat.from(ctx);
            boolean postedNotification = false;
            if (ActivityCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED || Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
                int notifId = !cleanId.isEmpty() ? Math.abs(cleanId.hashCode()) : notificationCounter++;
                notificationManager.notify(notifId, builder.build());
                postedNotification = true;
            }

            // 4. On Android 8.0+, NotificationChannel handles sound & vibration once when posted.
            // Only fall back to manual Ringtone + Vibrator if notification could not be posted or pre-Oreo.
            if (!postedNotification || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
                try {
                    if (defaultSoundUri != null) {
                        Ringtone r = RingtoneManager.getRingtone(ctx.getApplicationContext(), defaultSoundUri);
                        if (r != null) {
                            r.play();
                        }
                    }
                } catch (Exception ignored) {}
                doVibrate(ctx, 250);
            }

        } catch (Exception e) {
            e.printStackTrace();
        }
    }

    private void doVibrate(long ms) {
        doVibrate(this, ms);
    }

    private static void doVibrate(Context ctx, long ms) {
        if (ctx == null) return;
        try {
            Vibrator v = (Vibrator) ctx.getSystemService(Context.VIBRATOR_SERVICE);
            if (v != null && v.hasVibrator()) {
                long duration = ms > 0 ? ms : 250;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    v.vibrate(VibrationEffect.createOneShot(duration, VibrationEffect.DEFAULT_AMPLITUDE));
                } else {
                    v.vibrate(duration);
                }
            }
        } catch (Exception ignored) {}
    }

    private void setupNativeInterface() {
        try {
            if (getBridge() != null && getBridge().getWebView() != null) {
                WebView webView = getBridge().getWebView();
                WebSettings settings = webView.getSettings();
                settings.setMediaPlaybackRequiresUserGesture(false);
                webView.addJavascriptInterface(new NativeAudioInterface(), "AndroidNativeAudio");
            }
        } catch (Exception e) {
            e.printStackTrace();
        }
    }
}
