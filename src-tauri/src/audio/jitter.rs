use ringbuf::traits::{Consumer, Observer, Producer, Split};
use ringbuf::HeapRb;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;

const MAX_BUFFER_SAMPLES: usize = 48_000; // 1 second safety cap at 48 kHz
const RECOVERY_FADE_SAMPLES: u32 = 192; // 4 ms click-free fade-in after brief underrun
const SUSTAINED_SILENCE_SAMPLES: u32 = 7_200; // 150 ms before cold re-priming

pub struct JitterProducer {
    prod: ringbuf::HeapProd<f32>,
    target_ms: Arc<AtomicU32>,
    dropped_frames: Arc<AtomicU64>,
}

pub struct JitterConsumer {
    cons: ringbuf::HeapCons<f32>,
    target_ms: Arc<AtomicU32>,
    primed: bool,
    last_sample: f32,
    trim_counter: u32,
    underrun_samples: u32,
    recovery_fade_step: u32,
}

pub fn create_jitter_buffer(
    initial_ms: u32,
) -> (
    JitterProducer,
    JitterConsumer,
    Arc<AtomicU32>,
    Arc<AtomicU64>,
) {
    let rb = HeapRb::<f32>::new(MAX_BUFFER_SAMPLES);
    let (prod, cons) = rb.split();
    let target_ms = Arc::new(AtomicU32::new(initial_ms.clamp(20, 120)));
    let dropped_frames = Arc::new(AtomicU64::new(0));

    (
        JitterProducer {
            prod,
            target_ms: target_ms.clone(),
            dropped_frames: dropped_frames.clone(),
        },
        JitterConsumer {
            cons,
            target_ms: target_ms.clone(),
            primed: false,
            last_sample: 0.0,
            trim_counter: 0,
            underrun_samples: 0,
            recovery_fade_step: RECOVERY_FADE_SAMPLES,
        },
        target_ms,
        dropped_frames,
    )
}

impl JitterProducer {
    pub fn push_samples(&mut self, samples: &[f32]) {
        let target_samples = (self.target_ms.load(Ordering::Relaxed) as usize) * 48;
        // ~250 ms safety cap so normal Wi-Fi jitter bursts are never dropped mid-sentence
        let max_allowed = (target_samples * 6).max(12_000);

        if self.prod.occupied_len() + samples.len() > max_allowed {
            self.dropped_frames.fetch_add(1, Ordering::Relaxed);
            return;
        }
        let pushed = self.prod.push_slice(samples);
        if pushed < samples.len() {
            self.dropped_frames.fetch_add(1, Ordering::Relaxed);
        }
    }

    pub fn buffered_ms(&self) -> f32 {
        self.prod.occupied_len() as f32 / 48.0
    }
}

impl JitterConsumer {
    pub fn pop_sample(&mut self) -> f32 {
        let target_samples = (self.target_ms.load(Ordering::Relaxed) as usize) * 48;
        if !self.primed {
            if self.cons.occupied_len() >= target_samples {
                self.primed = true;
                self.underrun_samples = 0;
                self.recovery_fade_step = 0;
            } else {
                // Smooth decay to silence while waiting to cold-prime
                self.last_sample *= 0.96;
                return self.last_sample;
            }
        }

        // Gentle 1-in-64 (~1.5%) clock-drift trim when buffer grows >100ms above target.
        // Never skips every other sample so speech stays natural with zero robotic pitch warp.
        let trim_limit = (target_samples * 3).max(4_800);
        if self.cons.occupied_len() > trim_limit {
            self.trim_counter = self.trim_counter.wrapping_add(1);
            if self.trim_counter % 64 == 0 {
                let _ = self.cons.try_pop();
            }
        } else {
            self.trim_counter = 0;
        }

        match self.cons.try_pop() {
            Some(s) => {
                self.underrun_samples = 0;
                if self.recovery_fade_step < RECOVERY_FADE_SAMPLES {
                    self.recovery_fade_step += 1;
                    let gain = self.recovery_fade_step as f32 / RECOVERY_FADE_SAMPLES as f32;
                    let out = self.last_sample * (1.0 - gain) + s * gain;
                    self.last_sample = out;
                    out
                } else {
                    self.last_sample = s;
                    s
                }
            }
            None => {
                // Brief underrun: decay smoothly (~4 ms) and arm a 4 ms fade-in ramp
                // without re-priming to target_samples (avoids 40 ms mute holes).
                self.underrun_samples = self.underrun_samples.saturating_add(1);
                self.recovery_fade_step = 0;
                if self.underrun_samples > SUSTAINED_SILENCE_SAMPLES {
                    self.primed = false;
                }
                self.last_sample *= 0.985;
                self.last_sample
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn primes_at_target_and_conceals_underrun() {
        let (mut prod, mut cons, _, _) = create_jitter_buffer(20); // 960 samples
        // Push less than target -> stays unprimed (silence)
        prod.push_samples(&vec![0.5; 480]);
        assert_eq!(cons.pop_sample(), 0.0);

        // Push enough to cross 960 -> primes and ramps smoothly up to 0.5
        prod.push_samples(&vec![0.5; 480]);
        for _ in 0..RECOVERY_FADE_SAMPLES {
            let s = cons.pop_sample();
            assert!((0.0..=0.51).contains(&s));
        }
        assert!((cons.pop_sample() - 0.5).abs() < 1e-5);

        // Drain everything and verify underrun decays smoothly without panic
        for _ in 0..1200 {
            let s = cons.pop_sample();
            assert!(s.abs() <= 0.51);
        }
        assert!(cons.pop_sample().abs() < 0.01);
    }

    #[test]
    fn gentle_drift_trim_drops_about_1_in_64_not_half() {
        let (mut prod, mut cons, _, _) = create_jitter_buffer(40); // target = 1920, trim_limit = 5760
        // Push a 160ms burst (7680 samples, well above trim_limit)
        for _ in 0..8 {
            prod.push_samples(&vec![0.25; 960]);
        }
        let before = cons.cons.occupied_len();
        assert_eq!(before, 7680);

        // Pop 640 output samples: should consume ~650 from ringbuf (10 extra), NOT 1280!
        for _ in 0..640 {
            let _ = cons.pop_sample();
        }
        let consumed = before - cons.cons.occupied_len();
        assert!(
            consumed >= 648 && consumed <= 652,
            "expected gentle ~1-in-64 trim (~650 consumed), got {}",
            consumed
        );
    }

    #[test]
    fn brief_underrun_recovers_immediately_without_40ms_mute_hole() {
        let (mut prod, mut cons, _, _) = create_jitter_buffer(40); // target = 1920 (40 ms)
        prod.push_samples(&vec![0.5; 1920]);

        // Drain all 1920 samples to reach exact underrun
        for _ in 0..1920 {
            let _ = cons.pop_sample();
        }

        // Simulate a brief 2 ms underrun (96 samples)
        for _ in 0..96 {
            let _ = cons.pop_sample();
        }
        assert!(cons.primed, "brief 2 ms underrun must NOT unprime the buffer");

        // Push just 480 samples (10 ms — far less than 40 ms target)
        prod.push_samples(&vec![0.5; 480]);

        // Must immediately begin recovering and reach full 0.5 within 4 ms (192 samples)
        let mut max_after_fade = 0.0_f32;
        for i in 0..220 {
            let s = cons.pop_sample();
            if i >= RECOVERY_FADE_SAMPLES as usize {
                max_after_fade = max_after_fade.max(s);
            }
        }
        assert!(
            (max_after_fade - 0.5).abs() < 1e-4,
            "expected immediate smooth recovery to 0.5 without 40ms mute hole, got {}",
            max_after_fade
        );
    }
}
