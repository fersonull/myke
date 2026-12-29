use ringbuf::traits::{Consumer, Observer, Producer, Split};
use ringbuf::HeapRb;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;

const MAX_BUFFER_SAMPLES: usize = 48_000; // 1 second safety cap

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
}

pub fn create_jitter_buffer(initial_ms: u32) -> (JitterProducer, JitterConsumer, Arc<AtomicU32>, Arc<AtomicU64>) {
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
        },
        target_ms,
        dropped_frames,
    )
}

impl JitterProducer {
    pub fn push_samples(&mut self, samples: &[f32]) {
        let target_samples = (self.target_ms.load(Ordering::Relaxed) as usize) * 48;
        let max_allowed = (target_samples * 3).max(480 * 4);

        // Prevent runaway latency buildup on Wi-Fi bursts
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
            } else {
                // Smooth decay to silence while waiting to prime
                self.last_sample *= 0.96;
                return self.last_sample;
            }
        }

        // Gentle drift trim if buffer grows too far above target
        let trim_limit = (target_samples * 2).max(480 * 3);
        if self.cons.occupied_len() > trim_limit {
            let _ = self.cons.try_pop();
        }

        match self.cons.try_pop() {
            Some(s) => {
                self.last_sample = s;
                s
            }
            None => {
                // Underrun: unprime and conceal click by decaying smoothly to zero
                self.primed = false;
                self.last_sample *= 0.92;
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

        // Push enough to cross 960 -> primes and returns 0.5
        prod.push_samples(&vec![0.5; 480]);
        assert!((cons.pop_sample() - 0.5).abs() < 1e-5);

        // Drain everything and verify underrun decays smoothly without panic
        for _ in 0..1200 {
            let s = cons.pop_sample();
            assert!(s.abs() <= 0.51);
        }
        assert!(cons.pop_sample().abs() < 0.01);
    }
}
