package com.myke.mobile;

import android.util.Base64;
import android.util.Log;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.net.Socket;
import java.net.URI;
import java.security.SecureRandom;
import java.security.cert.X509Certificate;
import java.util.Collections;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLEngine;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509ExtendedTrustManager;
import okhttp3.OkHttpClient;
import okhttp3.Protocol;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.ByteString;

@CapacitorPlugin(name = "MykeWs")
public class MykeWsPlugin extends Plugin {
    private static final String TAG = "MykeWs";
    private final AtomicInteger connGen = new AtomicInteger(0);
    private volatile WebSocket activeSocket = null;
    private OkHttpClient lanClient = null;
    private OkHttpClient defaultClient = null;

    static boolean isPrivateLanHost(String host) {
        if (host == null || host.isEmpty()) return false;
        String h = host.toLowerCase();
        if (h.equals("localhost") || h.equals("127.0.0.1") || h.equals("::1") || h.endsWith(".local")) {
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
            if (a == 100 && b >= 64 && b <= 127) return true; // Tailscale / CGNAT 100.64.0.0/10
            if (a == 127) return true;
            return false;
        } catch (NumberFormatException ignored) {
            return false;
        }
    }

    private synchronized OkHttpClient getClientForHost(String host) throws Exception {
        if (isPrivateLanHost(host)) {
            if (lanClient == null) {
                X509ExtendedTrustManager lanTrustManager = new X509ExtendedTrustManager() {
                    @Override
                    public void checkClientTrusted(X509Certificate[] chain, String authType) {}

                    @Override
                    public void checkServerTrusted(X509Certificate[] chain, String authType) {}

                    @Override
                    public void checkClientTrusted(X509Certificate[] chain, String authType, Socket socket) {}

                    @Override
                    public void checkServerTrusted(X509Certificate[] chain, String authType, Socket socket) {}

                    @Override
                    public void checkClientTrusted(X509Certificate[] chain, String authType, SSLEngine engine) {}

                    @Override
                    public void checkServerTrusted(X509Certificate[] chain, String authType, SSLEngine engine) {}

                    @Override
                    public X509Certificate[] getAcceptedIssuers() {
                        return new X509Certificate[0];
                    }
                };
                SSLContext sslContext = SSLContext.getInstance("TLS");
                sslContext.init(null, new TrustManager[] { lanTrustManager }, new SecureRandom());

                lanClient = new OkHttpClient.Builder()
                    .protocols(Collections.singletonList(Protocol.HTTP_1_1))
                    .sslSocketFactory(sslContext.getSocketFactory(), lanTrustManager)
                    .hostnameVerifier((hostname, session) -> isPrivateLanHost(hostname))
                    .connectTimeout(10, TimeUnit.SECONDS)
                    .readTimeout(0, TimeUnit.MILLISECONDS)
                    .pingInterval(15, TimeUnit.SECONDS)
                    .build();
            }
            return lanClient;
        }

        if (defaultClient == null) {
            defaultClient = new OkHttpClient.Builder()
                .protocols(Collections.singletonList(Protocol.HTTP_1_1))
                .connectTimeout(10, TimeUnit.SECONDS)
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
            String host = uri.getHost();
            OkHttpClient client = getClientForHost(host);
            Request request = new Request.Builder().url(url).build();

            activeSocket = client.newWebSocket(request, new WebSocketListener() {
                @Override
                public void onOpen(WebSocket webSocket, Response response) {
                    if (connGen.get() != gen) {
                        webSocket.close(1000, "superseded");
                        return;
                    }
                    Log.i(TAG, "WebSocket opened: " + host + " (gen=" + gen + ")");
                    JSObject payload = new JSObject();
                    payload.put("gen", gen);
                    notifyListeners("wsOpen", payload);
                }

                @Override
                public void onMessage(WebSocket webSocket, String text) {
                    if (connGen.get() != gen) return;
                    JSObject payload = new JSObject();
                    payload.put("gen", gen);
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
                    payload.put("gen", gen);
                    payload.put("code", code);
                    payload.put("reason", reason);
                    notifyListeners("wsClose", payload);
                }

                @Override
                public void onFailure(WebSocket webSocket, Throwable t, Response response) {
                    if (connGen.get() != gen) return;
                    activeSocket = null;
                    StringBuilder sb = new StringBuilder();
                    if (response != null) {
                        sb.append("HTTP ").append(response.code()).append(" ");
                    }
                    if (t != null) {
                        sb.append(t.getClass().getSimpleName());
                        if (t.getMessage() != null && !t.getMessage().isEmpty()) {
                            sb.append(": ").append(t.getMessage());
                        }
                    } else if (sb.length() == 0) {
                        sb.append("Connection failed");
                    }
                    String detail = sb.toString().trim();
                    Log.e(TAG, "WebSocket failure (" + host + ", gen=" + gen + "): " + detail, t);
                    JSObject err = new JSObject();
                    err.put("gen", gen);
                    err.put("message", detail);
                    notifyListeners("wsError", err);
                    JSObject closePayload = new JSObject();
                    closePayload.put("gen", gen);
                    notifyListeners("wsClose", closePayload);
                }
            });

            JSObject res = new JSObject();
            res.put("gen", gen);
            call.resolve(res);
        } catch (Exception e) {
            String detail = e.getClass().getSimpleName() + ": " + (e.getMessage() != null ? e.getMessage() : "Failed to connect");
            Log.e(TAG, "Connect exception: " + detail, e);
            call.reject(detail);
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
            if (ws.queueSize() > 131_072) {
                call.resolve();
                return;
            }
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
