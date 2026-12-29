pub mod engine;
pub mod models;
pub mod tokenizer;

use crate::asr::engine::MoonshineEngine;
use crate::asr::models::{download_model, is_model_installed, list_models};
use crate::state::{AsrStatus, TranscriptSegment};
use chrono::Local;
use parking_lot::RwLock;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

const SAMPLE_RATE_16K: usize = 16_000;
const MAX_UTTERANCE_SAMPLES: usize = SAMPLE_RATE_16K * 12; // 12s max chunk
const MIN_UTTERANCE_SAMPLES: usize = SAMPLE_RATE_16K / 3; // 0.33s min speech
const SILENCE_FINALIZE_MS: u64 = 650;
const PARTIAL_INTERVAL_MS: u64 = 650;

enum AsrCmd {
    LoadModel(String),
    Unload,
}

pub struct AsrManager {
    pub status: Arc<RwLock<AsrStatus>>,
    enabled: Arc<AtomicBool>,
    cmd_tx: mpsc::Sender<AsrCmd>,
}

impl AsrManager {
    pub fn new(app: AppHandle) -> (Self, SyncSender<(Vec<f32>, f32)>) {
        let default_model = "moonshine-tiny".to_string();
        let status = Arc::new(RwLock::new(AsrStatus {
            enabled: false,
            active_model: default_model,
            ready: false,
            downloading: false,
            download_progress: 0.0,
            error: None,
            models: list_models(),
        }));
        let enabled = Arc::new(AtomicBool::new(false));
        let (audio_tx, audio_rx) = mpsc::sync_channel::<(Vec<f32>, f32)>(256);
        let (cmd_tx, cmd_rx) = mpsc::channel::<AsrCmd>();

        let status_worker = status.clone();
        let enabled_worker = enabled.clone();

        thread::Builder::new()
            .name("myke-asr".to_string())
            .spawn(move || {
                asr_worker_loop(app, audio_rx, cmd_rx, status_worker, enabled_worker);
            })
            .expect("spawn asr thread");

        (
            Self {
                status,
                enabled,
                cmd_tx,
            },
            audio_tx,
        )
    }

    pub fn get_status(&self) -> AsrStatus {
        let mut s = self.status.read().clone();
        s.models = list_models();
        s
    }

    pub fn set_enabled(&self, on: bool, app: AppHandle) {
        self.enabled.store(on, Ordering::Relaxed);
        {
            let mut s = self.status.write();
            s.enabled = on;
            s.error = None;
        }
        if !on {
            let _ = self.cmd_tx.send(AsrCmd::Unload);
            let _ = app.emit("asr:partial", "");
            let _ = app.emit("asr:status", self.get_status());
            return;
        }

        let model_id = self.status.read().active_model.clone();
        self.ensure_and_load(model_id, app);
    }

    pub fn select_model(&self, model_id: String, app: AppHandle) {
        {
            let mut s = self.status.write();
            s.active_model = model_id.clone();
            s.ready = false;
            s.error = None;
        }
        let _ = app.emit("asr:status", self.get_status());

        if self.enabled.load(Ordering::Relaxed) {
            self.ensure_and_load(model_id, app);
        }
    }

    fn ensure_and_load(&self, model_id: String, app: AppHandle) {
        if is_model_installed(&model_id) {
            let _ = self.cmd_tx.send(AsrCmd::LoadModel(model_id));
            return;
        }

        let status = self.status.clone();
        let cmd_tx = self.cmd_tx.clone();
        let enabled = self.enabled.clone();

        tauri::async_runtime::spawn(async move {
            {
                let mut s = status.write();
                s.downloading = true;
                s.download_progress = 0.0;
                s.error = None;
            }
            let _ = app.emit("asr:status", status.read().clone());

            let status_prog = status.clone();
            let app_prog = app.clone();
            let res = download_model(&model_id, move |p| {
                let mut s = status_prog.write();
                s.download_progress = p;
                let _ = app_prog.emit("asr:status", s.clone());
            })
            .await;

            match res {
                Ok(_) => {
                    {
                        let mut s = status.write();
                        s.downloading = false;
                        s.download_progress = 1.0;
                        s.models = list_models();
                    }
                    let _ = app.emit("asr:status", status.read().clone());
                    if enabled.load(Ordering::Relaxed) {
                        let _ = cmd_tx.send(AsrCmd::LoadModel(model_id));
                    }
                }
                Err(err) => {
                    let mut s = status.write();
                    s.downloading = false;
                    s.error = Some(format!("Model download failed: {}", err));
                    let _ = app.emit("asr:status", s.clone());
                }
            }
        });
    }
}

fn asr_worker_loop(
    app: AppHandle,
    audio_rx: Receiver<(Vec<f32>, f32)>,
    cmd_rx: Receiver<AsrCmd>,
    status: Arc<RwLock<AsrStatus>>,
    enabled: Arc<AtomicBool>,
) {
    let mut engine: Option<MoonshineEngine> = None;
    let mut speech_buf: Vec<f32> = Vec::with_capacity(MAX_UTTERANCE_SAMPLES);
    let mut pre_roll: Vec<f32> = Vec::with_capacity(SAMPLE_RATE_16K / 4); // 250ms pre-roll
    let mut in_speech = false;
    let mut last_voice_at = Instant::now();
    let mut last_partial_at = Instant::now();
    let mut seg_counter: u64 = 0;

    loop {
        // Process control commands first
        while let Ok(cmd) = cmd_rx.try_recv() {
            match cmd {
                AsrCmd::LoadModel(id) => {
                    match MoonshineEngine::load(&id) {
                        Ok(loaded) => {
                            engine = Some(loaded);
                            let mut s = status.write();
                            s.ready = true;
                            s.error = None;
                            s.models = list_models();
                            let _ = app.emit("asr:status", s.clone());
                        }
                        Err(err) => {
                            engine = None;
                            let mut s = status.write();
                            s.ready = false;
                            s.error = Some(format!("Failed to load model: {}", err));
                            let _ = app.emit("asr:status", s.clone());
                        }
                    }
                }
                AsrCmd::Unload => {
                    engine = None;
                    speech_buf.clear();
                    in_speech = false;
                    let mut s = status.write();
                    s.ready = false;
                    let _ = app.emit("asr:status", s.clone());
                }
            }
        }

        match audio_rx.recv_timeout(Duration::from_millis(40)) {
            Ok((chunk_16k, vad_prob)) => {
                if !enabled.load(Ordering::Relaxed) || engine.is_none() {
                    continue;
                }

                // Combine RNNoise VAD probability with simple RMS energy check
                let rms = (chunk_16k.iter().map(|s| s * s).sum::<f32>()
                    / chunk_16k.len().max(1) as f32)
                    .sqrt();
                let is_voice = vad_prob > 0.45 && rms > 0.008;

                if is_voice {
                    if !in_speech {
                        in_speech = true;
                        speech_buf.clear();
                        speech_buf.extend_from_slice(&pre_roll);
                        last_partial_at = Instant::now();
                    }
                    last_voice_at = Instant::now();
                    speech_buf.extend_from_slice(&chunk_16k);
                } else if in_speech {
                    speech_buf.extend_from_slice(&chunk_16k);
                } else {
                    // Maintain 250ms pre-roll ring so first syllable is never clipped
                    pre_roll.extend_from_slice(&chunk_16k);
                    let max_pre = SAMPLE_RATE_16K / 4;
                    if pre_roll.len() > max_pre {
                        let excess = pre_roll.len() - max_pre;
                        pre_roll.drain(0..excess);
                    }
                }

                if in_speech {
                    let silence_elapsed = last_voice_at.elapsed().as_millis() as u64;
                    let should_finalize = silence_elapsed >= SILENCE_FINALIZE_MS
                        || speech_buf.len() >= MAX_UTTERANCE_SAMPLES;

                    if should_finalize {
                        if speech_buf.len() >= MIN_UTTERANCE_SAMPLES {
                            if let Some(ref mut eng) = engine {
                                if let Ok(text) = eng.transcribe(&speech_buf) {
                                    if !text.is_empty() {
                                        seg_counter += 1;
                                        let seg = TranscriptSegment {
                                            id: format!("seg-{}", seg_counter),
                                            timestamp: Local::now().format("%H:%M:%S").to_string(),
                                            text,
                                            duration_ms: (speech_buf.len() as u64 * 1000)
                                                / SAMPLE_RATE_16K as u64,
                                        };
                                        let _ = app.emit("asr:final", seg);
                                    }
                                }
                            }
                        }
                        let _ = app.emit("asr:partial", "");
                        speech_buf.clear();
                        in_speech = false;
                    } else if last_partial_at.elapsed().as_millis() as u64 >= PARTIAL_INTERVAL_MS
                        && speech_buf.len() >= MIN_UTTERANCE_SAMPLES
                    {
                        last_partial_at = Instant::now();
                        if let Some(ref mut eng) = engine {
                            if let Ok(text) = eng.transcribe(&speech_buf) {
                                if !text.is_empty() {
                                    let _ = app.emit("asr:partial", text);
                                }
                            }
                        }
                    }
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
}
