use crate::audio::jitter::JitterConsumer;
use crate::state::AudioDeviceInfo;
use anyhow::{anyhow, Result};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{SampleFormat, Stream, StreamConfig};
use parking_lot::Mutex;
use std::f32::consts::TAU;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;

const TEST_TONE_FREQ_HZ: f32 = 440.0;
const TEST_TONE_DURATION_SECS: f32 = 0.5;
const TEST_TONE_AMPLITUDE: f32 = 0.25; // ~ -12 dBFS, clearly audible & visible in meters without clipping

/// Lock-free trigger for injecting a 500 ms 440 Hz test chime directly into the active
/// WASAPI output callback (bypassing DSP/mute/jitter buffer so routing can be verified
/// independently of a connected phone).
#[derive(Default)]
pub struct TestToneTrigger {
    generation: AtomicU32,
}

impl TestToneTrigger {
    pub fn new() -> Self {
        Self {
            generation: AtomicU32::new(0),
        }
    }

    pub fn trigger(&self) {
        self.generation.fetch_add(1, Ordering::Release);
    }

    fn current(&self) -> u32 {
        self.generation.load(Ordering::Acquire)
    }
}

struct TestToneOsc {
    trigger: Arc<TestToneTrigger>,
    seen_gen: u32,
    sample_idx: usize,
    total_samples: usize,
    sample_rate: f32,
}

impl TestToneOsc {
    fn new(trigger: Arc<TestToneTrigger>, sample_rate: f32) -> Self {
        let seen_gen = trigger.current();
        Self {
            trigger,
            seen_gen,
            sample_idx: 0,
            total_samples: 0,
            sample_rate: sample_rate.max(8_000.0),
        }
    }

    #[inline]
    fn poll_trigger(&mut self) {
        let gen = self.trigger.current();
        if gen != self.seen_gen {
            self.seen_gen = gen;
            self.sample_idx = 0;
            self.total_samples = (self.sample_rate * TEST_TONE_DURATION_SECS) as usize;
        }
    }

    #[inline]
    fn next_sample(&mut self) -> f32 {
        if self.sample_idx >= self.total_samples {
            return 0.0;
        }
        let s = eval_test_tone_sample(self.sample_idx, self.total_samples, self.sample_rate);
        self.sample_idx += 1;
        s
    }
}

#[inline]
fn eval_test_tone_sample(idx: usize, total: usize, sample_rate: f32) -> f32 {
    if total == 0 || idx >= total {
        return 0.0;
    }
    let fade_in = ((sample_rate * 0.015) as usize).max(1);
    let fade_out = ((sample_rate * 0.080) as usize).max(1);
    let env = if idx < fade_in {
        idx as f32 / fade_in as f32
    } else if idx + fade_out > total {
        (total - idx) as f32 / fade_out as f32
    } else {
        1.0
    };
    let phase = TAU * TEST_TONE_FREQ_HZ * (idx as f32 / sample_rate);
    phase.sin() * TEST_TONE_AMPLITUDE * env
}

/// Priority score for virtual-mic output devices.
/// Windows VB-Cable installs both `CABLE Input (VB-Audio Virtual Cable)` and
/// `CABLE In 16ch (VB-Audio Virtual Cable)`. Prefer the standard 2-channel `CABLE Input`
/// over `CABLE In 16ch` so auto-selection and UI ordering always pick the primary virtual mic sink.
pub fn vb_cable_priority(name: &str) -> u8 {
    let lower = name.to_lowercase();
    if lower.contains("cable input") {
        3
    } else if lower.contains("vb-audio") && !lower.contains("16ch") {
        2
    } else if lower.contains("voicemeeter") || lower.contains("vb-audio") {
        1
    } else {
        0
    }
}

pub fn is_vb_cable_name(name: &str) -> bool {
    vb_cable_priority(name) > 0
}

/// Picks the user's real physical output device (speakers/headphones) so headphone
/// sidetone monitoring and UI cues never route into VB-Cable.
pub fn find_physical_output_device() -> Option<cpal::Device> {
    let host = cpal::default_host();
    if let Some(default_dev) = host.default_output_device() {
        if let Ok(name) = default_dev.name() {
            if !is_vb_cable_name(&name) {
                return Some(default_dev);
            }
        }
    }
    if let Ok(iter) = host.output_devices() {
        for dev in iter {
            if let Ok(name) = dev.name() {
                if !is_vb_cable_name(&name) {
                    return Some(dev);
                }
            }
        }
    }
    host.default_output_device()
}

pub fn list_output_devices() -> Vec<AudioDeviceInfo> {
    let host = cpal::default_host();
    let default_name = host
        .default_output_device()
        .and_then(|d| d.name().ok())
        .unwrap_or_default();

    let mut devices = Vec::new();
    if let Ok(iter) = host.output_devices() {
        for dev in iter {
            if let Ok(name) = dev.name() {
                devices.push(AudioDeviceInfo {
                    is_default: name == default_name,
                    is_vb_cable: is_vb_cable_name(&name),
                    name,
                });
            }
        }
    }
    // Put primary CABLE Input first, then other VB-Audio/Voicemeeter, then default device, then alphabetical
    devices.sort_by(|a, b| {
        vb_cable_priority(&b.name)
            .cmp(&vb_cable_priority(&a.name))
            .then_with(|| b.is_default.cmp(&a.is_default))
            .then_with(|| a.name.cmp(&b.name))
    });
    devices
}

pub fn build_output_stream(
    device_name: Option<&str>,
    consumer: Arc<Mutex<JitterConsumer>>,
    test_tone: Arc<TestToneTrigger>,
) -> Result<(Stream, String)> {
    let host = cpal::default_host();

    let device = if let Some(target) = device_name {
        host.output_devices()?
            .find(|d| d.name().map(|n| n == target).unwrap_or(false))
            .or_else(|| host.default_output_device())
            .ok_or_else(|| anyhow!("No audio output device available"))?
    } else {
        // Auto-prefer highest-priority VB-Cable device (`CABLE Input` over `CABLE In 16ch`),
        // otherwise fall back to Windows default output.
        let mut best_vb: Option<(u8, cpal::Device)> = None;
        if let Ok(iter) = host.output_devices() {
            for dev in iter {
                if let Ok(name) = dev.name() {
                    let prio = vb_cable_priority(&name);
                    if prio > 0 && best_vb.as_ref().map(|(p, _)| prio > *p).unwrap_or(true) {
                        best_vb = Some((prio, dev));
                    }
                }
            }
        }
        best_vb
            .map(|(_, dev)| dev)
            .or_else(|| host.default_output_device())
            .ok_or_else(|| anyhow!("No audio output device available"))?
    };

    build_stream_for_device(device, consumer, test_tone)
}

pub fn build_monitor_output_stream(
    consumer: Arc<Mutex<JitterConsumer>>,
) -> Result<(Stream, String)> {
    let device = find_physical_output_device()
        .ok_or_else(|| anyhow!("No physical audio output device available for monitor"))?;
    let silent_trigger = Arc::new(TestToneTrigger::new());
    build_stream_for_device(device, consumer, silent_trigger)
}

fn build_stream_for_device(
    device: cpal::Device,
    consumer: Arc<Mutex<JitterConsumer>>,
    test_tone: Arc<TestToneTrigger>,
) -> Result<(Stream, String)> {
    let resolved_name = device.name().unwrap_or_else(|_| "Unknown Output".to_string());
    let supported = device.default_output_config()?;
    let sample_format = supported.sample_format();
    let config: StreamConfig = supported.into();
    let channels = config.channels as usize;
    let out_rate = config.sample_rate.0 as f64;
    let rate_ratio = 48_000.0 / out_rate;

    let mut phase: f64 = 0.0;
    let mut prev_sample: f32 = 0.0;
    let mut next_sample: f32 = 0.0;

    let mut pull_resampled = move |cons: &mut JitterConsumer| -> f32 {
        if (out_rate - 48_000.0).abs() < 1.0 {
            return cons.pop_sample();
        }
        while phase >= 1.0 {
            prev_sample = next_sample;
            next_sample = cons.pop_sample();
            phase -= 1.0;
        }
        let frac = phase as f32;
        let out = prev_sample + (next_sample - prev_sample) * frac;
        phase += rate_ratio;
        out
    };

    let mut tone_osc = TestToneOsc::new(test_tone, out_rate as f32);
    let err_fn = |err| eprintln!("WASAPI output stream error: {}", err);

    let stream = match sample_format {
        SampleFormat::F32 => {
            let cons = consumer.clone();
            device.build_output_stream(
                &config,
                move |data: &mut [f32], _| {
                    tone_osc.poll_trigger();
                    let mut guard = cons.lock();
                    for frame in data.chunks_mut(channels) {
                        let s = (pull_resampled(&mut guard) + tone_osc.next_sample()).clamp(-1.0, 1.0);
                        for ch in frame.iter_mut() {
                            *ch = s;
                        }
                    }
                },
                err_fn,
                None,
            )?
        }
        SampleFormat::I16 => {
            let cons = consumer.clone();
            device.build_output_stream(
                &config,
                move |data: &mut [i16], _| {
                    tone_osc.poll_trigger();
                    let mut guard = cons.lock();
                    for frame in data.chunks_mut(channels) {
                        let mixed = (pull_resampled(&mut guard) + tone_osc.next_sample()).clamp(-1.0, 1.0);
                        let s = (mixed * 32767.0) as i16;
                        for ch in frame.iter_mut() {
                            *ch = s;
                        }
                    }
                },
                err_fn,
                None,
            )?
        }
        SampleFormat::I32 => {
            let cons = consumer.clone();
            device.build_output_stream(
                &config,
                move |data: &mut [i32], _| {
                    tone_osc.poll_trigger();
                    let mut guard = cons.lock();
                    for frame in data.chunks_mut(channels) {
                        let mixed = (pull_resampled(&mut guard) + tone_osc.next_sample()).clamp(-1.0, 1.0);
                        let s = (mixed as f64 * i32::MAX as f64) as i32;
                        for ch in frame.iter_mut() {
                            *ch = s;
                        }
                    }
                },
                err_fn,
                None,
            )?
        }
        SampleFormat::U16 => {
            let cons = consumer.clone();
            device.build_output_stream(
                &config,
                move |data: &mut [u16], _| {
                    tone_osc.poll_trigger();
                    let mut guard = cons.lock();
                    for frame in data.chunks_mut(channels) {
                        let mixed = (pull_resampled(&mut guard) + tone_osc.next_sample()).clamp(-1.0, 1.0);
                        let s = ((mixed * 0.5 + 0.5) * 65535.0) as u16;
                        for ch in frame.iter_mut() {
                            *ch = s;
                        }
                    }
                },
                err_fn,
                None,
            )?
        }
        other => return Err(anyhow!("Unsupported sample format: {:?}", other)),
    };

    stream.play()?;
    Ok((stream, resolved_name))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vb_cable_priority_prefers_cable_input_over_16ch_and_speakers() {
        let input = "CABLE Input (VB-Audio Virtual Cable)";
        let ch16 = "CABLE In 16ch (VB-Audio Virtual Cable)";
        let speakers = "Speakers (Realtek(R) Audio)";

        assert!(is_vb_cable_name(input));
        assert!(is_vb_cable_name(ch16));
        assert!(!is_vb_cable_name(speakers));
        assert!(vb_cable_priority(input) > vb_cable_priority(ch16));
        assert!(vb_cable_priority(ch16) > vb_cable_priority(speakers));
    }

    #[test]
    fn test_tone_osc_plays_500ms_chime_and_returns_to_silence() {
        let trigger = Arc::new(TestToneTrigger::new());
        let mut osc = TestToneOsc::new(trigger.clone(), 48_000.0);

        // Idle before trigger
        osc.poll_trigger();
        assert_eq!(osc.next_sample(), 0.0);

        // Trigger 500ms chime (24,000 samples at 48 kHz)
        trigger.trigger();
        osc.poll_trigger();
        let mut peak = 0.0_f32;
        for _ in 0..24_000 {
            peak = peak.max(osc.next_sample().abs());
        }
        assert!(
            (peak - TEST_TONE_AMPLITUDE).abs() < 0.02,
            "expected chime peak near {}, got {}",
            TEST_TONE_AMPLITUDE,
            peak
        );
        // Back to silence after 500ms
        assert_eq!(osc.next_sample(), 0.0);
    }
}
