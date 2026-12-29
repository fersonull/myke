package com.myke.mobile;

import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.net.URI;
import java.security.SecureRandom;
import java.security.cert.X509Certificate;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.ByteString;

@CapacitorPlugin(name = "MykeWs")
public class MykeWsPlugin extends Plugin {
    private final AtomicInteger connGen = new AtomicInteger(0);
    private volatile WebSocket activeSocket = null;
    private OkHttpClient lanClient = null;
    private OkHttpClient defaultClient = null;

    static boolean isPrivateLanHost(String host) {
        if (host == null || host.isEmpty()) return false;
        String h = host.toLowerCase();
        if (h.equals("localhost") || h.equals("127.0.0.1") || h.equals("::1")) {
            return true;
        }
        String[] parts = h.split("\\.");
        if (parts.length != 4) return false;
        try {
            int a = Integer.parseInt(parts[0]);
            int b = Integer.parseInt(parts[1]);
            int c = Integer.parseInt(parts[2]);
            int d = Integer.parseInt(parts[3]);
            if (a < 0 || a > 255 || b < 0 || b > 255 || c < 0 || c > 255 || d < 0 || d > 255) {
                return false;
            }
            if (a == 10) return true;
            if (a == 192 && b == 168) return true;
            if (a == 172 && b >= 16 && b <= 31) return true;
            if (a == 127) return true;
            return false;
        } catch (NumberFormatException ignored) {
            return false;
        }
    }

    private synchronized OkHttpClient getClientForHost(String host) throws Exception {
        if (isPrivateLanHost(host)) {
            if (lanClient == null) {
                X509TrustManager lanTrustManager = new X509TrustManager() {
                    @Override
                    public void checkClientTrusted(X509Certificate[] chain, String authType) {}

                    @Override
                    public void checkServerTrusted(X509Certificate[] chain, String authType) {}

                    @Override
                    public X509Certificate[] getAcceptedIssuers() {
                        return new X509Certificate[0];
                    }
                };
                SSLContext sslContext = SSLContext.getInstance("TLS");
                sslContext.init(null, new TrustManager[] { lanTrustManager }, new SecureRandom());

                lanClient = new OkHttpClient.Builder()
                    .sslSocketFactory(sslContext.getSocketFactory(), lanTrustManager)
                    .hostnameVerifier((hostname, session) -> isPrivateLanHost(hostname))
                    .connectTimeout(8, TimeUnit.SECONDS)
                    .readTimeout(0, TimeUnit.MILLISECONDS)
                    .pingInterval(15, TimeUnit.SECONDS)
                    .build();
            }
            return lanClient;
        }

        if (defaultClient == null) {
            defaultClient = new OkHttpClient.Builder()
                .connectTimeout(8, TimeUnit.SECONDS)
                .readTimeout(0, TimeUnit.MILLISECONDS)
                .pingInterval(15, TimeUnit.SECONDS)
                .build();
        }
        return defaultClient;
    }

    @PluginMethod
    public void connect(PluginCall call) {
        String url = call.getString("url");
        if (url == null || url.isEmpty()) {
            call.reject("Missing url");
            return;
        }

        int gen = connGen.incrementAndGet();
        closeActiveSocket();

        try {
            URI uri = URI.create(url);
            OkHttpClient client = getClientForHost(uri.getHost());
            Request request = new Request.Builder().url(url).build();

            activeSocket = client.newWebSocket(request, new WebSocketListener() {
                @Override
                public void onOpen(WebSocket webSocket, Response response) {
                    if (connGen.get() != gen) {
                        webSocket.close(1000, "superseded");
                        return;
                    }
                    notifyListeners("wsOpen", new JSObject());
                }

                @Override
                public void onMessage(WebSocket webSocket, String text) {
                    if (connGen.get() != gen) return;
                    JSObject payload = new JSObject();
                    payload.put("data", text);
                    notifyListeners("wsMessage", payload);
                }

                @Override
                public void onClosing(WebSocket webSocket, int code, String reason) {
                    webSocket.close(1000, null);
                }

                @Override
                public void onClosed(WebSocket webSocket, int code, String reason) {
                    if (connGen.get() != gen) return;
                    activeSocket = null;
                    JSObject payload = new JSObject();
                    payload.put("code", code);
                    payload.put("reason", reason);
                    notifyListeners("wsClose", payload);
                }

                @Override
                public void onFailure(WebSocket webSocket, Throwable t, Response response) {
                    if (connGen.get() != gen) return;
                    activeSocket = null;
                    JSObject err = new JSObject();
                    err.put("message", t.getMessage() != null ? t.getMessage() : "Connection failed");
                    notifyListeners("wsError", err);
                    notifyListeners("wsClose", new JSObject());
                }
            });

            call.resolve();
        } catch (Exception e) {
            call.reject(e.getMessage() != null ? e.getMessage() : "Failed to connect");
        }
    }

    @PluginMethod
    public void disconnect(PluginCall call) {
        connGen.incrementAndGet();
        closeActiveSocket();
        call.resolve();
    }

    @PluginMethod
    public void sendText(PluginCall call) {
        String data = call.getString("data");
        WebSocket ws = activeSocket;
        if (ws != null && data != null) {
            ws.send(data);
        }
        call.resolve();
    }

    @PluginMethod
    public void sendBinary(PluginCall call) {
        String b64 = call.getString("base64");
        WebSocket ws = activeSocket;
        if (ws != null && b64 != null) {
            byte[] bytes = Base64.decode(b64, Base64.DEFAULT);
            ws.send(ByteString.of(bytes));
        }
        call.resolve();
    }

    private void closeActiveSocket() {
        WebSocket ws = activeSocket;
        activeSocket = null;
        if (ws != null) {
            try {
                ws.close(1000, "client closed");
            } catch (Exception ignored) {}
        }
    }

    @Override
    protected void handleOnDestroy() {
        connGen.incrementAndGet();
        closeActiveSocket();
        super.handleOnDestroy();
    }
}
