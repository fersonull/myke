package com.myke.mobile;

import android.Manifest;
import android.content.pm.PackageManager;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.Build;
import android.os.Process;
import android.util.Log;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.InetAddress;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.concurrent.atomic.AtomicBoolean;

@CapacitorPlugin(name = "MykeAudio")
public class MykeAudioPlugin extends Plugin {
    private static final String TAG = "MykeAudio";
    private static final int SAMPLE_RATE = 48000;
    private static final int FRAME_SAMPLES = 480; // 10 ms @ 48 kHz mono
    private static final int HEADER_BYTES = 12;
    private static final int PACKET_BYTES = HEADER_BYTES + FRAME_SAMPLES * 2; // 972 bytes
    private static final int MAGIC = 0x4D594B45; // "MYKE" LE u32

    private final AtomicBoolean running = new AtomicBoolean(false);
    private final AtomicBoolean muted = new AtomicBoolean(false);

    private Thread captureThread = null;
    private volatile AudioRecord activeRecorder = null;
    private volatile DatagramSocket activeSocket = null;

    @PluginMethod
    public void start(PluginCall call) {
        String host = call.getString("host");
        Integer udpPortObj = call.getInt("udpPort");
        Double sessionIdObj = call.getDouble("sessionId");
        boolean initialMuted = Boolean.TRUE.equals(call.getBoolean("muted", false));

        if (host == null || host.isEmpty() || udpPortObj == null || udpPortObj <= 0) {
            call.reject("Missing host or udpPort");
            return;
        }
        if (sessionIdObj == null || sessionIdObj.longValue() == 0L) {
            call.reject("Missing sessionId");
            return;
        }
        if (ContextCompat.checkSelfPermission(getContext(), Manifest.permission.RECORD_AUDIO)
                != PackageManager.PERMISSION_GRANTED) {
            call.reject("Microphone permission not granted");
            return;
        }

        final int udpPort = udpPortObj;
        final int sessionId = (int) (sessionIdObj.longValue() & 0xFFFFFFFFL);

        stopCaptureInternal();
        muted.set(initialMuted);

        try {
            final InetAddress targetAddress = InetAddress.getByName(host);
            final DatagramSocket socket = new DatagramSocket();

            RecorderChoice choice = createAudioRecord();
            if (choice == null || choice.recorder == null) {
                socket.close();
                call.reject("Failed to initialize AudioRecord");
                return;
            }

            final AudioRecord recorder = choice.recorder;
            activeRecorder = recorder;
            activeSocket = socket;
            running.set(true);

            try {
                MykeMicService.start(getContext());
            } catch (Exception svcErr) {
                Log.w(TAG, "Foreground service start failed: " + svcErr.getMessage());
            }

            recorder.startRecording();
            if (recorder.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) {
                stopCaptureInternal();
                call.reject("AudioRecord failed to enter recording state");
                return;
            }

            captureThread = new Thread(() -> runCaptureLoop(recorder, socket, targetAddress, udpPort, sessionId), "myke-udp-audio");
            captureThread.start();

            Log.i(TAG, "Started native studio UDP mic (" + choice.sourceName + ") -> " + host + ":" + udpPort);
            JSObject result = new JSObject();
            result.put("source", choice.sourceName);
            result.put("sampleRate", SAMPLE_RATE);
            call.resolve(result);
        } catch (Exception e) {
            stopCaptureInternal();
            String msg = e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName();
            Log.e(TAG, "Start failed: " + msg, e);
            call.reject(msg);
        }
    }

    @PluginMethod
    public void setMuted(PluginCall call) {
        boolean nextMuted = Boolean.TRUE.equals(call.getBoolean("muted", false));
        muted.set(nextMuted);
        call.resolve();
    }

    @PluginMethod
    public void stop(PluginCall call) {
        stopCaptureInternal();
        call.resolve();
    }

    private void runCaptureLoop(
        AudioRecord recorder,
        DatagramSocket socket,
        InetAddress targetAddress,
        int udpPort,
        int sessionId
    ) {
        Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO);

        short[] pcm = new short[FRAME_SAMPLES];
        byte[] packetBuf = new byte[PACKET_BYTES];
        ByteBuffer bb = ByteBuffer.wrap(packetBuf).order(ByteOrder.LITTLE_ENDIAN);
        DatagramPacket packet = new DatagramPacket(packetBuf, PACKET_BYTES, targetAddress, udpPort);

        int seq = 0;
        long lastLevelEmitMs = 0L;

        try {
            while (running.get()) {
                int filled = 0;
                while (filled < FRAME_SAMPLES && running.get()) {
                    int n = recorder.read(pcm, filled, FRAME_SAMPLES - filled);
                    if (n < 0) {
                        Log.w(TAG, "AudioRecord.read returned " + n);
                        return;
                    }
                    if (n == 0) {
                        continue;
                    }
                    filled += n;
                }
                if (!running.get() || filled < FRAME_SAMPLES) {
                    break;
                }

                boolean isMuted = muted.get();
                double rms = 0.0;
                if (!isMuted) {
                    double sumSq = 0.0;
                    for (int i = 0; i < FRAME_SAMPLES; i++) {
                        double s = pcm[i] / 32768.0;
                        sumSq += s * s;
                    }
                    rms = Math.min(1.0, Math.sqrt(sumSq / FRAME_SAMPLES));

                    bb.clear();
                    bb.putInt(MAGIC);
                    bb.putInt(sessionId);
                    bb.putInt(seq++);
                    for (int i = 0; i < FRAME_SAMPLES; i++) {
                        bb.putShort(pcm[i]);
                    }
                    packet.setLength(PACKET_BYTES);
                    socket.send(packet);
                }

                long now = System.currentTimeMillis();
                if (now - lastLevelEmitMs >= 33L) {
                    lastLevelEmitMs = now;
                    JSObject level = new JSObject();
                    level.put("rms", isMuted ? 0.0 : rms);
                    notifyListeners("audioLevel", level);
                }
            }
        } catch (Exception e) {
            if (running.get()) {
                Log.e(TAG, "Capture loop error: " + e.getMessage(), e);
            }
        } finally {
            JSObject zero = new JSObject();
            zero.put("rms", 0.0);
            notifyListeners("audioLevel", zero);
        }
    }

    private static final class RecorderChoice {
        final AudioRecord recorder;
        final String sourceName;

        RecorderChoice(AudioRecord recorder, String sourceName) {
            this.recorder = recorder;
            this.sourceName = sourceName;
        }
    }

    private RecorderChoice createAudioRecord() {
        int minBuf = AudioRecord.getMinBufferSize(
            SAMPLE_RATE,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT
        );
        if (minBuf <= 0) {
            minBuf = FRAME_SAMPLES * 2 * 4;
        }
        int bufSize = Math.max(minBuf * 2, FRAME_SAMPLES * 2 * 4);

        int[] sources;
        String[] names;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
            sources = new int[] {
                MediaRecorder.AudioSource.VOICE_RECOGNITION,
                MediaRecorder.AudioSource.MIC,
                MediaRecorder.AudioSource.UNPROCESSED
            };
            names = new String[] { "VOICE_RECOGNITION", "MIC", "UNPROCESSED" };
        } else {
            sources = new int[] {
                MediaRecorder.AudioSource.VOICE_RECOGNITION,
                MediaRecorder.AudioSource.MIC
            };
            names = new String[] { "VOICE_RECOGNITION", "MIC" };
        }

        for (int i = 0; i < sources.length; i++) {
            AudioRecord candidate = null;
            try {
                candidate = new AudioRecord(
                    sources[i],
                    SAMPLE_RATE,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    bufSize
                );
                if (candidate.getState() == AudioRecord.STATE_INITIALIZED) {
                    return new RecorderChoice(candidate, names[i]);
                }
                candidate.release();
            } catch (Exception e) {
                Log.w(TAG, "AudioSource " + names[i] + " unavailable: " + e.getMessage());
                if (candidate != null) {
                    try {
                        candidate.release();
                    } catch (Exception ignored) {}
                }
            }
        }
        return null;
    }

    private synchronized void stopCaptureInternal() {
        running.set(false);

        AudioRecord rec = activeRecorder;
        activeRecorder = null;
        if (rec != null) {
            try {
                if (rec.getRecordingState() == AudioRecord.RECORDSTATE_RECORDING) {
                    rec.stop();
                }
            } catch (Exception ignored) {}
            try {
                rec.release();
            } catch (Exception ignored) {}
        }

        DatagramSocket sock = activeSocket;
        activeSocket = null;
        if (sock != null) {
            try {
                sock.close();
            } catch (Exception ignored) {}
        }

        Thread t = captureThread;
        captureThread = null;
        if (t != null && t != Thread.currentThread()) {
            try {
                t.join(250);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }

        try {
            if (getContext() != null) {
                MykeMicService.stop(getContext());
            }
        } catch (Exception ignored) {}
    }

    @Override
    protected void handleOnDestroy() {
        stopCaptureInternal();
        super.handleOnDestroy();
    }
}
