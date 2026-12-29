use crate::audio::output::find_physical_output_device;
use cpal::traits::{DeviceTrait, StreamTrait};
use cpal::{SampleFormat, StreamConfig};
use std::f32::consts::TAU;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, SyncSender};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CueKind {
    Unmute,
    Mute,
    Connected,
    Disconnected,
    Tweak,
}

impl CueKind {
    pub fn parse(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "unmute" => Some(Self::Unmute),
            "mute" => Some(Self::Mute),
            "connected" => Some(Self::Connected),
            "disconnected" => Some(Self::Disconnected),
            "tweak" => Some(Self::Tweak),
            _ => None,
        }
    }
}

struct ToneNote {
    start_ms: f32,
    duration_ms: f32,
    freq_hz: f32,
    amp: f32,
    shimmer_ratio: f32, // subtle 2nd harmonic blend (0.0 = pure sine)
}

/// Synthesizes a crisp, zero-click mono studio chime at `sample_rate` Hz.
pub fn synthesize_cue(kind: CueKind, sample_rate: u32) -> Vec<f32> {
    let sr = sample_rate.max(8_000) as f32;

    if kind == CueKind::Tweak {
        // Crisp, ultra-short tactile hardware detent/tick (~48 ms):
        // single clean resonant tone sweeping gently 740 Hz -> 880 Hz at peak amp 0.20,
        // 3 ms attack + fast exponential decay + 5 ms zero-taper.
        let dur_s = 0.048_f32;
        let total_samples = (dur_s * sr).ceil() as usize;
        let mut buf = vec![0.0_f32; total_samples];
        let attack_samples = (0.003 * sr).max(1.0);
        let release_tail = (0.005 * sr).max(1.0);
        let mut phase = 0.0_f32;

        for (idx, slot) in buf.iter_mut().enumerate() {
            let local = idx as f32;
            let remaining = (total_samples - idx) as f32;
            let frac = (local / (total_samples.max(1) as f32)).clamp(0.0, 1.0);
            let freq = 740.0 + (880.0 - 740.0) * frac;

            let attack = (local / attack_samples).min(1.0);
            let decay = (-4.8 * frac).exp();
            let end_fade = (remaining / release_tail).min(1.0);
            let env = attack * decay * end_fade;

            *slot = (phase.sin() * 0.20 * env).clamp(-0.42, 0.42);
            phase += TAU * freq / sr;
        }
        if let Some(last) = buf.last_mut() {
            *last = 0.0;
        }
        return buf;
    }

    let notes: &[ToneNote] = match kind {
        CueKind::Unmute => &[
            ToneNote {
                start_ms: 0.0,
                duration_ms: 48.0,
                freq_hz: 523.25, // C5
                amp: 0.24,
                shimmer_ratio: 0.12,
            },
            ToneNote {
                start_ms: 45.0,
                duration_ms: 95.0,
                freq_hz: 783.99, // G5
                amp: 0.30,
                shimmer_ratio: 0.14,
            },
        ],
        CueKind::Mute => &[
            ToneNote {
                start_ms: 0.0,
                duration_ms: 48.0,
                freq_hz: 587.33, // D5
                amp: 0.22,
                shimmer_ratio: 0.0,
            },
            ToneNote {
                start_ms: 45.0,
                duration_ms: 105.0,
                freq_hz: 392.00, // G4
                amp: 0.26,
                shimmer_ratio: 0.0,
            },
        ],
        CueKind::Connected => &[
            ToneNote {
                start_ms: 0.0,
                duration_ms: 80.0,
                freq_hz: 440.0, // A4
                amp: 0.20,
                shimmer_ratio: 0.10,
            },
            ToneNote {
                start_ms: 55.0,
                duration_ms: 90.0,
                freq_hz: 554.37, // C#5
                amp: 0.22,
                shimmer_ratio: 0.10,
            },
            ToneNote {
                start_ms: 110.0,
                duration_ms: 100.0,
                freq_hz: 659.25, // E5
                amp: 0.26,
                shimmer_ratio: 0.12,
            },
        ],
        CueKind::Disconnected => &[
            ToneNote {
                start_ms: 0.0,
                duration_ms: 75.0,
                freq_hz: 440.0, // A4
                amp: 0.22,
                shimmer_ratio: 0.0,
            },
            ToneNote {
                start_ms: 65.0,
                duration_ms: 95.0,
                freq_hz: 329.63, // E4
                amp: 0.24,
                shimmer_ratio: 0.0,
            },
        ],
        CueKind::Tweak => unreachable!("handled above"),
    };

    let total_ms = notes
        .iter()
        .map(|n| n.start_ms + n.duration_ms)
        .fold(0.0_f32, f32::max);
    let total_samples = ((total_ms / 1000.0) * sr).ceil() as usize;
    let mut buf = vec![0.0_f32; total_samples];

    let attack_samples = (0.005 * sr).max(1.0); // 5 ms smooth attack
    let release_tail = (0.008 * sr).max(1.0); // 8 ms end zero-taper

    for note in notes {
        let start_idx = ((note.start_ms / 1000.0) * sr).round() as usize;
        let len = ((note.duration_ms / 1000.0) * sr).round() as usize;
        let end_idx = (start_idx + len).min(total_samples);

        for idx in start_idx..end_idx {
            let local = (idx - start_idx) as f32;
            let remaining = (end_idx - idx) as f32;
            let t = local / sr;
            let dur_s = (note.duration_ms / 1000.0).max(0.01);

            let attack = (local / attack_samples).min(1.0);
            let decay = (-3.6 * (t / dur_s)).exp();
            let end_fade = (remaining / release_tail).min(1.0);
            let env = attack * decay * end_fade;

            let fundamental = (TAU * note.freq_hz * t).sin();
            let sample = if note.shimmer_ratio > 0.0 {
                let harmonic = (TAU * (note.freq_hz * 2.0) * t).sin();
                (fundamental + harmonic * note.shimmer_ratio) / (1.0 + note.shimmer_ratio)
            } else {
                fundamental
            };

            buf[idx] = (buf[idx] + sample * note.amp * env).clamp(-0.42, 0.42);
        }
    }

    // Ensure exact zero boundary at final sample
    if let Some(last) = buf.last_mut() {
        *last = 0.0;
    }
    buf
}

fn play_cue_blocking(kind: CueKind) {
    let Some(device) = find_physical_output_device() else {
        return;
    };
    let Ok(supported) = device.default_output_config() else {
        return;
    };
    let sample_format = supported.sample_format();
    let config: StreamConfig = supported.into();
    let channels = config.channels as usize;
    let sample_rate = config.sample_rate.0;

    let samples = Arc::new(synthesize_cue(kind, sample_rate));
    if samples.is_empty() {
        return;
    }
    let duration_ms = ((samples.len() as f64 / sample_rate as f64) * 1000.0).ceil() as u64;
    let cursor = Arc::new(AtomicUsize::new(0));
    let err_fn = |e| eprintln!("UI cue WASAPI stream error: {}", e);

    let stream = match sample_format {
        SampleFormat::F32 => {
            let buf = samples.clone();
            let pos = cursor.clone();
            device.build_output_stream(
                &config,
                move |data: &mut [f32], _| {
                    let mut idx = pos.load(Ordering::Relaxed);
                    for frame in data.chunks_mut(channels) {
                        let s = if idx < buf.len() {
                            let v = buf[idx];
                            idx += 1;
                            v
                        } else {
                            0.0
                        };
                        for ch in frame.iter_mut() {
                            *ch = s;
                        }
                    }
                    pos.store(idx, Ordering::Relaxed);
                },
                err_fn,
                None,
            )
        }
        SampleFormat::I16 => {
            let buf = samples.clone();
            let pos = cursor.clone();
            device.build_output_stream(
                &config,
                move |data: &mut [i16], _| {
                    let mut idx = pos.load(Ordering::Relaxed);
                    for frame in data.chunks_mut(channels) {
                        let s = if idx < buf.len() {
                            let v = (buf[idx].clamp(-1.0, 1.0) * 32767.0) as i16;
                            idx += 1;
                            v
                        } else {
                            0
                        };
                        for ch in frame.iter_mut() {
                            *ch = s;
                        }
                    }
                    pos.store(idx, Ordering::Relaxed);
                },
                err_fn,
                None,
            )
        }
        SampleFormat::I32 => {
            let buf = samples.clone();
            let pos = cursor.clone();
            device.build_output_stream(
                &config,
                move |data: &mut [i32], _| {
                    let mut idx = pos.load(Ordering::Relaxed);
                    for frame in data.chunks_mut(channels) {
                        let s = if idx < buf.len() {
                            let v = (buf[idx].clamp(-1.0, 1.0) as f64 * i32::MAX as f64) as i32;
                            idx += 1;
                            v
                        } else {
                            0
                        };
                        for ch in frame.iter_mut() {
                            *ch = s;
                        }
                    }
                    pos.store(idx, Ordering::Relaxed);
                },
                err_fn,
                None,
            )
        }
        SampleFormat::U16 => {
            let buf = samples.clone();
            let pos = cursor.clone();
            device.build_output_stream(
                &config,
                move |data: &mut [u16], _| {
                    let mut idx = pos.load(Ordering::Relaxed);
                    for frame in data.chunks_mut(channels) {
                        let s = if idx < buf.len() {
                            let v = ((buf[idx].clamp(-1.0, 1.0) * 0.5 + 0.5) * 65535.0) as u16;
                            idx += 1;
                            v
                        } else {
                            32768
                        };
                        for ch in frame.iter_mut() {
                            *ch = s;
                        }
                    }
                    pos.store(idx, Ordering::Relaxed);
                },
                err_fn,
                None,
            )
        }
        _ => return,
    };

    if let Ok(stream) = stream {
        if stream.play().is_ok() {
            // Wait for playback + 25 ms tail, then drop stream so no idle handle remains open
            thread::sleep(Duration::from_millis(duration_ms + 25));
        }
    }
}

pub struct CuePlayer {
    tx: SyncSender<CueKind>,
}

impl CuePlayer {
    pub fn new() -> Self {
        let (tx, rx) = mpsc::sync_channel::<CueKind>(8);
        thread::Builder::new()
            .name("myke-cues".to_string())
            .spawn(move || {
                while let Ok(mut kind) = rx.recv() {
                    // Drain any queued burst to the most recent cue
                    while let Ok(newer) = rx.try_recv() {
                        kind = newer;
                    }
                    play_cue_blocking(kind);
                }
            })
            .expect("spawn cue player thread");
        Self { tx }
    }

    pub fn play(&self, kind_str: &str) {
        if let Some(kind) = CueKind::parse(kind_str) {
            let _ = self.tx.try_send(kind);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cue_kind_parses_all_five_variants() {
        assert_eq!(CueKind::parse("unmute"), Some(CueKind::Unmute));
        assert_eq!(CueKind::parse("MUTE"), Some(CueKind::Mute));
        assert_eq!(CueKind::parse("connected"), Some(CueKind::Connected));
        assert_eq!(CueKind::parse("disconnected"), Some(CueKind::Disconnected));
        assert_eq!(CueKind::parse("tweak"), Some(CueKind::Tweak));
        assert_eq!(CueKind::parse("TWEAK"), Some(CueKind::Tweak));
        assert_eq!(CueKind::parse("unknown"), None);
    }

    #[test]
    fn synthesize_cue_produces_clean_bounded_audio_for_all_kinds() {
        for kind in [
            CueKind::Unmute,
            CueKind::Mute,
            CueKind::Connected,
            CueKind::Disconnected,
            CueKind::Tweak,
        ] {
            let samples = synthesize_cue(kind, 48_000);
            assert!(!samples.is_empty(), "{:?} must not be empty", kind);

            if kind == CueKind::Tweak {
                // ~48 ms at 48 kHz = 2304 samples
                assert!(
                    (2200..=2400).contains(&samples.len()),
                    "Tweak cue should be ~48 ms (got {} samples)",
                    samples.len()
                );
            }

            let peak = samples
                .iter()
                .fold(0.0_f32, |acc, &x| acc.max(x.abs()));
            assert!(
                peak > 0.10,
                "{:?} should be clearly audible (peak={})",
                kind,
                peak
            );
            assert!(
                peak <= 0.45,
                "{:?} peak must be bounded <= 0.45 (peak={})",
                kind,
                peak
            );
            assert!(
                samples[0].abs() < 1e-4,
                "{:?} must start near zero (got {})",
                kind,
                samples[0]
            );
            assert!(
                samples[samples.len() - 1].abs() < 1e-4,
                "{:?} must end near zero (got {})",
                kind,
                samples[samples.len() - 1]
            );
        }
    }
}
