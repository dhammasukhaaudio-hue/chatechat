package com.chatechat.agent;

import android.content.Context;
import android.content.SharedPreferences;
import androidx.annotation.NonNull;
import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;

import java.util.Map;

public class ChateChatFirebaseMessagingService extends FirebaseMessagingService {

    @Override
    public void onNewToken(@NonNull String token) {
        super.onNewToken(token);
        try {
            SharedPreferences prefs = getApplicationContext().getSharedPreferences(
                    MainActivity.PREFS_NAME,
                    Context.MODE_PRIVATE
            );
            prefs.edit().putString(MainActivity.PREF_FCM_TOKEN, token).apply();
            MainActivity.registerFcmTokenWithBackendAsync(getApplicationContext(), token);
        } catch (Exception ignored) {}
    }

    @Override
    public void onMessageReceived(@NonNull RemoteMessage remoteMessage) {
        super.onMessageReceived(remoteMessage);
        try {
            Map<String, String> data = remoteMessage.getData();
            String messageId = data.get("messageId");
            String title = data.get("title");
            String body = data.get("body");

            if ((title == null || title.trim().isEmpty()) && remoteMessage.getNotification() != null) {
                title = remoteMessage.getNotification().getTitle();
            }
            if ((body == null || body.trim().isEmpty()) && remoteMessage.getNotification() != null) {
                body = remoteMessage.getNotification().getBody();
            }

            MainActivity.showFcmNotification(getApplicationContext(), messageId, title, body);
        } catch (Exception ignored) {}
    }
}
