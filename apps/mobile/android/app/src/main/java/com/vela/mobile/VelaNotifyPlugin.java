package com.vela.mobile;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.util.ArrayList;
import java.util.List;
import org.json.JSONObject;

/**
 * 系统通知：申请通知权限、发本地通知（可带 1-3 个操作按钮）、撤销通知。
 * 通知点击与按钮操作都会回到 MainActivity，按钮操作通过 notificationAction 事件回传 JS。
 */
@CapacitorPlugin(name = "VelaNotify", permissions = {
    @Permission(alias = VelaNotifyPlugin.PERMISSION_ALIAS, strings = { Manifest.permission.POST_NOTIFICATIONS })
})
public class VelaNotifyPlugin extends Plugin {

    static final String PERMISSION_ALIAS = "notifications";

    private static final String CHANNEL_ID = "vela_asks";
    private static final String CHANNEL_NAME = "Vela 问询";
    private static final String EXTRA_ID = "com.vela.mobile.VELA_NOTIFY_ID";
    private static final String EXTRA_KEY = "com.vela.mobile.VELA_NOTIFY_KEY";
    private static final String EXTRA_ACTION_ID = "com.vela.mobile.VELA_NOTIFY_ACTION_ID";
    private static final int MAX_ACTIONS = 3;
    private static final int ACTION_REQUEST_CODE_BASE = 1_000_000;

    /** 冷启动时按钮点击先缓存，JS 侧可通过 consumeAction 取走。 */
    private JSObject pendingAction;

    @Override
    public void load() {
        ensureChannel();
    }

    @PluginMethod
    public void requestPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || hasPermission()) {
            resolvePermission(call);
            return;
        }
        requestPermissionForAlias(PERMISSION_ALIAS, call, "permissionCallback");
    }

    @PermissionCallback
    private void permissionCallback(PluginCall call) {
        resolvePermission(call);
    }

    /** 只查询当前授权状态，不触发系统对话框。 */
    @PluginMethod
    public void hasPermission(PluginCall call) {
        resolvePermission(call);
    }

    @PluginMethod
    public void show(PluginCall call) {
        notify(call, null);
    }

    @PluginMethod
    public void showActions(PluginCall call) {
        notify(call, readActions(call));
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        Integer id = call.getInt("id");
        if (id != null) {
            NotificationManagerCompat.from(getContext()).cancel(id);
        }
        call.resolve();
    }

    /** 取走冷启动期间缓存的按钮点击（没有则返回空对象）。 */
    @PluginMethod
    public void consumeAction(PluginCall call) {
        JSObject action = pendingAction;
        pendingAction = null;
        call.resolve(action == null ? new JSObject() : action);
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        if (intent == null) {
            return;
        }
        String actionId = intent.getStringExtra(EXTRA_ACTION_ID);
        if (actionId == null || actionId.isEmpty()) {
            return;
        }
        int id = intent.getIntExtra(EXTRA_ID, 0);
        String key = intent.getStringExtra(EXTRA_KEY);
        intent.removeExtra(EXTRA_ACTION_ID);

        JSObject data = new JSObject();
        data.put("id", id);
        data.put("actionId", actionId);
        if (key != null && !key.isEmpty()) {
            data.put("key", key);
        }
        pendingAction = data;
        notifyListeners("notificationAction", data);
    }

    private void notify(PluginCall call, List<JSONObject> actions) {
        Integer rawId = call.getInt("id");
        if (rawId == null) {
            call.resolve();
            return;
        }
        int id = rawId;
        String title = call.getString("title", "");
        String body = call.getString("body", "");
        String key = call.getString("key", "");
        Context context = getContext();

        JSObject ret = new JSObject();
        if (!canPost()) {
            ret.put("shown", false);
            ret.put("reason", "blocked");
            call.resolve(ret);
            return;
        }

        try {
            ensureChannel();
            NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_vela)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setAutoCancel(true)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setContentIntent(openAppIntent(context, id, key, null, 0));

            if (actions != null) {
                for (int i = 0; i < actions.size() && i < MAX_ACTIONS; i++) {
                    JSONObject action = actions.get(i);
                    String actionId = action.optString("id", "");
                    if (actionId.isEmpty()) {
                        continue;
                    }
                    String label = action.optString("label", actionId);
                    builder.addAction(0, label, openAppIntent(context, id, key, actionId, i + 1));
                }
            }

            NotificationManagerCompat.from(context).notify(id, builder.build());
            ret.put("shown", true);
        } catch (SecurityException e) {
            ret.put("shown", false);
            ret.put("reason", "blocked");
        } catch (Exception e) {
            ret.put("shown", false);
            ret.put("reason", describe(e));
        }
        call.resolve(ret);
    }

    private PendingIntent openAppIntent(Context context, int id, String key, String actionId, int slot) {
        Intent intent = new Intent(context, MainActivity.class);
        intent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        intent.putExtra(EXTRA_ID, id);
        if (key != null && !key.isEmpty()) {
            intent.putExtra(EXTRA_KEY, key);
        }
        if (actionId != null) {
            intent.putExtra(EXTRA_ACTION_ID, actionId);
        }
        int requestCode = Math.abs(id) % ACTION_REQUEST_CODE_BASE * 10 + slot;
        return PendingIntent.getActivity(
            context,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }

    private List<JSONObject> readActions(PluginCall call) {
        JSArray raw = call.getArray("actions");
        if (raw == null) {
            return null;
        }
        List<JSONObject> actions = new ArrayList<>();
        for (int i = 0; i < raw.length() && actions.size() < MAX_ACTIONS; i++) {
            JSONObject item = raw.optJSONObject(i);
            if (item != null) {
                actions.add(item);
            }
        }
        return actions;
    }

    private void ensureChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }
        NotificationManager manager = (NotificationManager) getContext().getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null || manager.getNotificationChannel(CHANNEL_ID) != null) {
            return;
        }
        NotificationChannel channel = new NotificationChannel(CHANNEL_ID, CHANNEL_NAME, NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription("Vela 需要你确认的问题");
        manager.createNotificationChannel(channel);
    }

    private void resolvePermission(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("granted", hasPermission());
        call.resolve(ret);
    }

    private boolean hasPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            return true;
        }
        return ContextCompat.checkSelfPermission(getContext(), Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED;
    }

    private boolean canPost() {
        return hasPermission() && NotificationManagerCompat.from(getContext()).areNotificationsEnabled();
    }

    private static String describe(Exception e) {
        String message = e.getMessage();
        if (message == null || message.isEmpty()) {
            return e.getClass().getSimpleName();
        }
        return message;
    }
}
