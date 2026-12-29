pub mod cues;
pub mod dsp;
pub mod jitter;
pub mod output;

use crate::audio::cues::CuePlayer;
use crate::audio::dsp::{DspChain, FRAME_SIZE};
use crate::audio::jitter::{create_jitter_buffer, JitterConsumer};
use crate::audio::output::TestToneTrigger;
use crate::state::{AudioDeviceInfo, DspSettings, TelemetrySnapshot};
use parking_lot::{Mutex, RwLock};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::{self, Sender, SyncSender};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

enum OutputCmd {
    SelectDevice(Option<String>, SyncSender<String>),
    SetMonitor(bool),
}

#[derive(Clone)]
pub struct AudioIngress {
    pcm_tx: mpsc::SyncSender<Vec<f32>>,
    connected: Arc<AtomicBool>,
    rtt_ms: Arc<AtomicU32>,
}

impl AudioIngress {
    pub fn push_pcm_frame(&self, _seq: u32, samples: &[f32]) {
        let _ = self.pcm_tx.try_send(samples.to_vec());
    }

    pub fn set_connected(&self, connected: bool) {
        self.connected.store(connected, Ordering::Relaxed);
    }

    pub fn set_rtt_ms(&self, ms: u32) {
        self.rtt_ms.store(ms, Ordering::Relaxed);
    }

    #[cfg(test)]
    pub fn for_test(pcm_tx: mpsc::SyncSender<Vec<f32>>, connected: Arc<AtomicBool>) -> Self {
        Self {
            pcm_tx,
            connected,
            rtt_ms: Arc::new(AtomicU32::new(0)),
        }
    }
}

pub struct AudioEngine {
    pub settings: Arc<RwLock<DspSettings>>,
    pub telemetry: Arc<RwLock<TelemetrySnapshot>>,
    pub active_device: Arc<RwLock<String>>,
    pub ingress: AudioIngress,
    target_buffer_ms: Arc<AtomicU32>,
    mon_target_buffer_ms: Arc<AtomicU32>,
    output_cmd_tx: Sender<OutputCmd>,
    test_tone: Arc<TestToneTrigger>,
    cue_player: CuePlayer,
}

impl AudioEngine {
    pub fn new(
        phone_muted: Arc<AtomicBool>,
        asr_audio_tx: Option<mpsc::SyncSender<(Vec<f32>, f32)>>,
        mut initial_settings: DspSettings,
        initial_device: Option<String>,
    ) -> Self {
        initial_settings.muted = false;
        initial_settings.monitor_enabled = false;
        let initial_buf_ms = initial_settings.buffer_ms.clamp(20, 120);
        let settings = Arc::new(RwLock::new(initial_settings));
        let connected = Arc::new(AtomicBool::new(false));
        let rtt_ms = Arc::new(AtomicU32::new(0));
        let active_device = Arc::new(RwLock::new(String::new()));

        let telemetry = Arc::new(RwLock::new(TelemetrySnapshot {
            input_rms_db: -96.0,
            output_rms_db: -96.0,
            output_peak_db: -96.0,
            clipping: false,
            gate_open: false,
            vad_prob: 0.0,
            buffer_ms: 0.0,
            rtt_ms: 0,
            dropped_frames: 0,
            waveform: vec![0.0; 48],
            connected: false,
        }));

        let (mut jitter_prod, jitter_cons, target_buffer_ms, dropped_frames) =
            create_jitter_buffer(initial_buf_ms);
        let shared_cons = Arc::new(Mutex::new(jitter_cons));

        let (mut mon_prod, mon_cons, mon_target_buffer_ms, _) =
            create_jitter_buffer(initial_buf_ms.max(40));
        let shared_mon_cons = Arc::new(Mutex::new(mon_cons));

        let (pcm_tx, pcm_rx) = mpsc::sync_channel::<Vec<f32>>(128);
        let (output_cmd_tx, output_cmd_rx) = mpsc::channel::<OutputCmd>();
        let test_tone = Arc::new(TestToneTrigger::new());
        let (init_tx, init_rx) = mpsc::sync_channel::<()>(1);

        // 1. Dedicated thread holding the !Send cpal::Stream(s) on Windows WASAPI
        let active_dev_clone = active_device.clone();
        let cons_for_out = shared_cons.clone();
        let mon_cons_for_out = shared_mon_cons.clone();
        let tone_for_out = test_tone.clone();
        thread::Builder::new()
            .name("myke-wasapi".to_string())
            .spawn(move || {
                let mut _current_stream: Option<cpal::Stream> = None;
                let mut _monitor_stream: Option<cpal::Stream> = None;
                let init_stream = |target: Option<String>,
                                   cons: &Arc<Mutex<JitterConsumer>>,
                                   tone: &Arc<TestToneTrigger>,
                                   active: &Arc<RwLock<String>>|
                 -> (Option<cpal::Stream>, String) {
                    match output::build_output_stream(
                        target.as_deref(),
                        cons.clone(),
                        tone.clone(),
                    ) {
                        Ok((stream, name)) => {
                            *active.write() = name.clone();
                            (Some(stream), name)
                        }
                        Err(e) => {
                            eprintln!("Failed to open audio output: {}", e);
                            let fallback = "Unavailable".to_string();
                            *active.write() = fallback.clone();
                            (None, fallback)
                        }
                    }
                };

                let (stream, _) = init_stream(
                    initial_device,
                    &cons_for_out,
                    &tone_for_out,
                    &active_dev_clone,
                );
                _current_stream = stream;
                let _ = init_tx.send(());

                while let Ok(cmd) = output_cmd_rx.recv() {
                    match cmd {
                        OutputCmd::SelectDevice(name, reply) => {
                            // Drop old stream before opening new one
                            _current_stream = None;
                            let (stream, resolved) =
                                init_stream(name, &cons_for_out, &tone_for_out, &active_dev_clone);
                            _current_stream = stream;
                            let _ = reply.send(resolved);
                        }
                        OutputCmd::SetMonitor(enabled) => {
                            if enabled {
                                if _monitor_stream.is_none() {
                                    match output::build_monitor_output_stream(
                                        mon_cons_for_out.clone(),
                                    ) {
                                        Ok((stream, _name)) => {
                                            _monitor_stream = Some(stream);
                                        }
                                        Err(e) => {
                                            eprintln!("Failed to open monitor output: {}", e);
                                        }
                                    }
                                }
                            } else {
                                // Drop secondary stream immediately so no idle handle remains open
                                _monitor_stream = None;
                            }
                        }
                    }
                }
            })
            .expect("spawn wasapi thread");

        // Wait for initial WASAPI stream setup so get_active_device() is never empty at startup
        let _ = init_rx.recv_timeout(Duration::from_secs(3));

        // 2. Dedicated DSP + Downsampler thread
        let settings_dsp = settings.clone();
        let telemetry_dsp = telemetry.clone();
        let connected_dsp = connected.clone();
        let rtt_dsp = rtt_ms.clone();
        let dropped_dsp = dropped_frames.clone();

        thread::Builder::new()
            .name("myke-dsp".to_string())
            .spawn(move || {
                let mut dsp = DspChain::new();
                let mut pending = VecDeque::<f32>::with_capacity(FRAME_SIZE * 4);
                let mut waveform = VecDeque::<f32>::from(vec![0.0_f32; 48]);
                let mut frame = [0.0_f32; FRAME_SIZE];

                loop {
                    match pcm_rx.recv_timeout(Duration::from_millis(50)) {
                        Ok(chunk) => {
                            pending.extend(chunk);
                            while pending.len() >= FRAME_SIZE {
                                for i in 0..FRAME_SIZE {
                                    frame[i] = pending.pop_front().unwrap_or(0.0);
                                }
                                let cfg = settings_dsp.read().clone();
                                let p_muted = phone_muted.load(Ordering::Relaxed);
                                let metrics = dsp.process_frame(&mut frame, &cfg, p_muted);

                                // Push to WASAPI jitter buffer
                                jitter_prod.push_samples(&frame);

                                // Feed optional headphone sidetone monitor mix only when enabled
                                if cfg.monitor_enabled {
                                    mon_prod.push_samples(&frame);
                                }

                                // 3:1 anti-aliased downsample (48kHz -> 16kHz = 160 samples) for ASR
                                if let Some(ref tx) = asr_audio_tx {
                                    let mut ds16 = Vec::with_capacity(FRAME_SIZE / 3);
                                    for i in (0..FRAME_SIZE).step_by(3) {
                                        let a = frame[i];
                                        let b = frame[(i + 1).min(FRAME_SIZE - 1)];
                                        let c = frame[(i + 2).min(FRAME_SIZE - 1)];
                                        ds16.push(0.25 * a + 0.5 * b + 0.25 * c);
                                    }
                                    let _ = tx.try_send((ds16, metrics.vad_prob));
                                }

                                // Update rolling peak waveform
                                let peak = frame.iter().fold(0.0_f32, |a, &x| a.max(x.abs()));
                                waveform.pop_front();
                                waveform.push_back(peak);

                                let mut t = telemetry_dsp.write();
                                t.input_rms_db = metrics.input_rms_db;
                                t.output_rms_db = metrics.output_rms_db;
                                t.output_peak_db = metrics.output_peak_db;
                                t.clipping = metrics.clipping;
                                t.gate_open = metrics.gate_open;
                                t.vad_prob = metrics.vad_prob;
                                t.buffer_ms = jitter_prod.buffered_ms();
                                t.rtt_ms = rtt_dsp.load(Ordering::Relaxed);
                                t.dropped_frames = dropped_dsp.load(Ordering::Relaxed);
                                t.waveform.clear();
                                t.waveform.extend(waveform.iter().copied());
                                t.connected = connected_dsp.load(Ordering::Relaxed);
                            }
                        }
                        Err(mpsc::RecvTimeoutError::Timeout) => {
                            // Decay meter smoothly when no frames are arriving
                            waveform.pop_front();
                            waveform.push_back(0.0);
                            let mut t = telemetry_dsp.write();
                            t.input_rms_db = -96.0;
                            t.output_rms_db = -96.0;
                            t.output_peak_db = -96.0;
                            t.clipping = false;
                            t.gate_open = false;
                            t.vad_prob = 0.0;
                            t.buffer_ms = jitter_prod.buffered_ms();
                            t.rtt_ms = rtt_dsp.load(Ordering::Relaxed);
                            t.connected = connected_dsp.load(Ordering::Relaxed);
                            t.waveform.clear();
                            t.waveform.extend(waveform.iter().copied());
                        }
                        Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    }
                }
            })
            .expect("spawn dsp thread");

        Self {
            settings,
            telemetry,
            active_device,
            ingress: AudioIngress {
                pcm_tx,
                connected,
                rtt_ms,
            },
            target_buffer_ms,
            mon_target_buffer_ms,
            output_cmd_tx,
            test_tone,
            cue_player: CuePlayer::new(),
        }
    }

    pub fn update_settings(&self, next: DspSettings) {
        self.target_buffer_ms
            .store(next.buffer_ms.clamp(20, 120), Ordering::Relaxed);
        self.mon_target_buffer_ms
            .store(next.buffer_ms.clamp(40, 120), Ordering::Relaxed);
        let monitor_changed = {
            let mut guard = self.settings.write();
            let prev_mon = guard.monitor_enabled;
            let next_mon = next.monitor_enabled;
            *guard = next;
            if prev_mon != next_mon {
                Some(next_mon)
            } else {
                None
            }
        };
        if let Some(enabled) = monitor_changed {
            let _ = self.output_cmd_tx.send(OutputCmd::SetMonitor(enabled));
        }
    }

    pub fn list_devices(&self) -> Vec<AudioDeviceInfo> {
        let devices = output::list_output_devices();
        // If startup happened before VB-Cable was installed (or stream was unavailable) and a
        // VB-Cable output is now present while the current output is not VB-Cable, auto-bind
        // only when currently Unavailable so we never override a user's explicit speaker choice.
        let current = self.active_device.read().clone();
        if current.is_empty() || current == "Unavailable" {
            let _ = self.select_device(None);
        }
        devices
    }

    pub fn select_device(&self, name: Option<String>) -> String {
        let (reply_tx, reply_rx) = mpsc::sync_channel::<String>(1);
        if self
            .output_cmd_tx
            .send(OutputCmd::SelectDevice(name, reply_tx))
            .is_ok()
        {
            if let Ok(resolved) = reply_rx.recv_timeout(Duration::from_secs(3)) {
                return resolved;
            }
        }
        self.active_device.read().clone()
    }

    /// Injects a 500 ms gentle 440 Hz sine chime directly into the active WASAPI output stream.
    /// Returns the active device name on success, or an error if no output stream is open.
    pub fn play_test_tone(&self) -> Result<String, String> {
        let active = self.active_device.read().clone();
        if active.is_empty() || active == "Unavailable" {
            return Err("No active audio output device available".to_string());
        }
        self.test_tone.trigger();
        Ok(active)
    }

    /// Plays a short native WASAPI UI studio cue on the user's real physical output device
    /// (never leaking into VB-Cable).
    pub fn play_ui_cue(&self, kind: &str) {
        self.cue_player.play(kind);
    }
}
