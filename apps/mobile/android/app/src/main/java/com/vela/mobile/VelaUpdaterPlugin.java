package com.vela.mobile;

import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * 自托管 APK 更新：读取版本信息、下载并触发系统安装。
 */
@CapacitorPlugin(name = "VelaUpdater")
public class VelaUpdaterPlugin extends Plugin {

    private static final String CACHE_DIR_NAME = "updates";
    private static final String APK_PREFIX = "vela-update-";
    private static final int CONNECT_TIMEOUT_MS = 15000;
    private static final int READ_TIMEOUT_MS = 30000;
    private static final long PROGRESS_INTERVAL_MS = 120L;
    private static final int MAX_REDIRECTS = 3;

    private ExecutorService executor;
    private Handler mainHandler;
    private volatile Session current;

    private final class Session {

        final PluginCall call;
        final AtomicBoolean done = new AtomicBoolean(false);
        volatile HttpURLConnection connection;
        volatile Future<?> task;

        Session(PluginCall call) {
            this.call = call;
        }
    }

    @Override
    public void load() {
        executor = Executors.newSingleThreadExecutor(runnable -> {
            Thread thread = new Thread(runnable, "vela-updater");
            thread.setDaemon(true);
            return thread;
        });
        mainHandler = new Handler(Looper.getMainLooper());
    }

    @Override
    protected void handleOnDestroy() {
        cancelCurrent("页面已关闭，安装包下载已取消");
        if (executor != null) {
            executor.shutdownNow();
            executor = null;
        }
        super.handleOnDestroy();
    }

    @SuppressWarnings("deprecation")
    @PluginMethod
    public void appInfo(PluginCall call) {
        try {
            Context context = getContext();
            PackageManager pm = context.getPackageManager();
            PackageInfo info = readPackageInfo(pm, context.getPackageName());
            long versionCode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P ? info.getLongVersionCode() : (long) info.versionCode;

            JSObject ret = new JSObject();
            ret.put("versionCode", versionCode);
            ret.put("versionName", info.versionName == null ? "" : info.versionName);
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("读取应用版本信息失败：" + describe(e));
        }
    }

    @PluginMethod
    public void install(PluginCall call) {
        String url = call.getString("url");
        String sha256 = call.getString("sha256");
        Integer versionCode = call.getInt("versionCode");

        if (url == null || !url.trim().toLowerCase(Locale.ROOT).startsWith("https://")) {
            call.resolve(errorResult("安装包地址无效：只支持 https 链接"));
            return;
        }
        if (sha256 == null || !sha256.trim().matches("[0-9a-fA-F]{64}")) {
            call.resolve(errorResult("安装包校验值无效：sha256 必须是 64 位十六进制字符串"));
            return;
        }
        if (versionCode == null || versionCode <= 0) {
            call.resolve(errorResult("版本号无效：versionCode 必须为正整数"));
            return;
        }
        if (executor == null) {
            call.resolve(errorResult("更新服务已关闭，请重新打开应用后重试"));
            return;
        }

        // 同一时间只保留一个下载任务，新请求会中断旧任务
        cancelCurrent("上一次安装包下载已被新的安装请求取消");

        Session session = new Session(call);
        current = session;
        final String finalUrl = url.trim();
        final String expectedSha256 = sha256.trim().toLowerCase(Locale.ROOT);
        final int finalVersionCode = versionCode;

        session.task = executor.submit(() -> download(session, finalUrl, expectedSha256, finalVersionCode));
    }

    private void download(Session session, String url, String expectedSha256, int versionCode) {
        File dir = new File(getContext().getCacheDir(), CACHE_DIR_NAME);
        File partFile = new File(dir, APK_PREFIX + versionCode + ".apk.part");
        File apkFile = new File(dir, APK_PREFIX + versionCode + ".apk");

        try {
            if (!dir.exists() && !dir.mkdirs()) {
                fail(session, "无法创建下载目录，请检查存储空间");
                return;
            }
            removeOldApks(dir);
            deleteQuietly(partFile);

            HttpURLConnection connection = openConnection(session, url);
            if (connection == null) {
                return;
            }
            session.connection = connection;

            int status = connection.getResponseCode();
            if (status != HttpURLConnection.HTTP_OK) {
                fail(session, "下载失败：服务器返回 HTTP " + status);
                return;
            }

            long total = connection.getContentLengthLong();
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            long received = 0L;
            long lastNotifyAt = 0L;
            int lastPercent = -1;

            try (
                InputStream in = new BufferedInputStream(connection.getInputStream());
                FileOutputStream out = new FileOutputStream(partFile)
            ) {
                byte[] buffer = new byte[64 * 1024];
                int read;
                while ((read = in.read(buffer)) != -1) {
                    if (Thread.currentThread().isInterrupted() || session.done.get()) {
                        throw new InterruptedException("cancelled");
                    }
                    out.write(buffer, 0, read);
                    digest.update(buffer, 0, read);
                    received += read;

                    if (total > 0) {
                        int percent = (int) Math.min(100L, received * 100L / total);
                        long now = System.currentTimeMillis();
                        if (percent != lastPercent && (percent == 100 || now - lastNotifyAt >= PROGRESS_INTERVAL_MS)) {
                            lastPercent = percent;
                            lastNotifyAt = now;
                            emitProgress(session, percent);
                        }
                    }
                }
                out.flush();
            }

            if (total > 0 && received != total) {
                deleteQuietly(partFile);
                fail(session, "下载不完整（已收到 " + received + " / " + total + " 字节），请重试");
                return;
            }

            String actualSha256 = toHex(digest.digest());
            if (!actualSha256.equals(expectedSha256)) {
                deleteQuietly(partFile);
                fail(session, "安装包校验失败（SHA-256 不匹配），已删除下载文件");
                return;
            }

            deleteQuietly(apkFile);
            if (!partFile.renameTo(apkFile)) {
                deleteQuietly(partFile);
                fail(session, "保存安装包失败，请检查存储空间后重试");
                return;
            }

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !getContext().getPackageManager().canRequestPackageInstalls()) {
                deleteQuietly(apkFile);
                fail(session, "未获得「安装未知应用」权限，请到系统设置中允许 Vela 安装应用后重试");
                return;
            }

            startInstaller(session, apkFile, versionCode);
        } catch (InterruptedException e) {
            deleteQuietly(partFile);
            fail(session, "安装包下载已取消");
        } catch (Exception e) {
            deleteQuietly(partFile);
            fail(session, "下载失败：" + describe(e));
        } finally {
            HttpURLConnection connection = session.connection;
            session.connection = null;
            if (connection != null) {
                try {
                    connection.disconnect();
                } catch (Exception ignored) {
                    // 断开连接失败无需处理
                }
            }
            if (current == session) {
                current = null;
            }
        }
    }

    /** 打开连接并手动跟随重定向，确保最终地址仍是 https。 */
    private HttpURLConnection openConnection(Session session, String url) throws Exception {
        String target = url;
        for (int hop = 0; hop <= MAX_REDIRECTS; hop++) {
            if (Thread.currentThread().isInterrupted() || session.done.get()) {
                throw new InterruptedException("cancelled");
            }
            HttpURLConnection connection = (HttpURLConnection) new URL(target).openConnection();
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(CONNECT_TIMEOUT_MS);
            connection.setReadTimeout(READ_TIMEOUT_MS);
            connection.setRequestProperty("Accept", "application/octet-stream");
            session.connection = connection;

            int status = connection.getResponseCode();
            boolean redirect = status == 301 || status == 302 || status == 303 || status == 307 || status == 308;
            if (!redirect) {
                return connection;
            }

            String location = connection.getHeaderField("Location");
            try {
                connection.disconnect();
            } catch (Exception ignored) {
                // ignore
            }
            session.connection = null;

            if (location == null || location.isEmpty()) {
                fail(session, "下载失败：服务器返回重定向但未提供目标地址");
                return null;
            }

            target = new URL(new URL(target), location).toString();
            if (!target.toLowerCase(Locale.ROOT).startsWith("https://")) {
                fail(session, "下载失败：服务器重定向到非 https 地址，已阻止");
                return null;
            }
        }
        fail(session, "下载失败：重定向次数过多");
        return null;
    }

    private void startInstaller(Session session, File apkFile, int versionCode) {
        post(() -> {
            if (session.done.get()) {
                return;
            }
            try {
                Context context = getContext();
                Uri uri = FileProvider.getUriForFile(context, context.getPackageName() + ".fileprovider", apkFile);
                Intent intent = new Intent(Intent.ACTION_VIEW);
                intent.setDataAndType(uri, "application/vnd.android.package-archive");
                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(intent);

                if (session.done.compareAndSet(false, true)) {
                    JSObject ret = new JSObject();
                    ret.put("ok", true);
                    ret.put("versionCode", versionCode);
                    session.call.resolve(ret);
                }
            } catch (ActivityNotFoundException e) {
                deleteQuietly(apkFile);
                fail(session, "未找到可用的系统安装程序，无法继续安装");
            } catch (Exception e) {
                deleteQuietly(apkFile);
                fail(session, "启动系统安装程序失败：" + describe(e));
            }
        });
    }

    private void cancelCurrent(String reason) {
        Session session = current;
        current = null;
        if (session == null) {
            return;
        }
        Future<?> task = session.task;
        if (task != null) {
            task.cancel(true);
        }
        HttpURLConnection connection = session.connection;
        session.connection = null;
        if (connection != null) {
            try {
                connection.disconnect();
            } catch (Exception ignored) {
                // ignore
            }
        }
        if (session.done.compareAndSet(false, true)) {
            session.call.resolve(errorResult(reason));
        }
    }

    private void emitProgress(Session session, int percent) {
        if (session.done.get()) {
            return;
        }
        JSObject data = new JSObject();
        data.put("percent", percent);
        post(() -> {
            if (!session.done.get()) {
                notifyListeners("downloadProgress", data);
            }
        });
    }

    private void fail(Session session, String reason) {
        if (!session.done.compareAndSet(false, true)) {
            return;
        }
        session.call.resolve(errorResult(reason));
    }

    private static JSObject errorResult(String reason) {
        JSObject ret = new JSObject();
        ret.put("ok", false);
        ret.put("error", reason);
        return ret;
    }

    private void post(Runnable runnable) {
        Handler handler = mainHandler;
        if (handler == null) {
            runnable.run();
            return;
        }
        handler.post(runnable);
    }

    private void removeOldApks(File dir) {
        File[] files = dir.listFiles();
        if (files == null) {
            return;
        }
        for (File file : files) {
            String name = file.getName();
            if (name.startsWith(APK_PREFIX) && (name.endsWith(".apk") || name.endsWith(".part"))) {
                deleteQuietly(file);
            }
        }
    }

    private static void deleteQuietly(File file) {
        if (file != null && file.exists()) {
            //noinspection ResultOfMethodCallIgnored
            file.delete();
        }
    }

    @SuppressWarnings("deprecation")
    private static PackageInfo readPackageInfo(PackageManager pm, String packageName) throws PackageManager.NameNotFoundException {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return pm.getPackageInfo(packageName, PackageManager.PackageInfoFlags.of(0L));
        }
        return pm.getPackageInfo(packageName, 0);
    }

    private static String toHex(byte[] bytes) {
        StringBuilder builder = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            builder.append(Character.forDigit((b >> 4) & 0xF, 16));
            builder.append(Character.forDigit(b & 0xF, 16));
        }
        return builder.toString();
    }

    private static String describe(Exception e) {
        String message = e.getMessage();
        if (message == null || message.isEmpty()) {
            return e.getClass().getSimpleName();
        }
        return message;
    }
}
