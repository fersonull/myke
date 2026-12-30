use crate::state::DspSettings;
use nnnoiseless::DenoiseState;
use std::f32::consts::PI;

pub const SAMPLE_RATE: f32 = 48_000.0;
pub const FRAME_SIZE: usize = 480; // 10 ms at 48 kHz (required by RNNoise)
const LIMITER_CEILING: f32 = 0.94406; // -0.5 dBFS
const GATE_HOLD_FRAMES: u32 = 14; // 140 ms hold before gate begins closing

/// 1st-order ~5 Hz DC blocker (`y[n] = x[n] - x[n-1] + 0.9993 * y[n-1]`).
#[derive(Debug, Clone, Default)]
struct DcBlocker {
    prev_x: f32,
    prev_y: f32,
}

impl DcBlocker {
    #[inline]
    fn process(&mut self, x: f32) -> f32 {
        let y = x - self.prev_x + 0.9993 * self.prev_y;
        self.prev_x = x;
        self.prev_y = y;
        y
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct FrameMetrics {
    pub input_rms_db: f32,
    pub output_rms_db: f32,
    pub output_peak_db: f32,
    pub clipping: bool,
    pub gate_open: bool,
    pub vad_prob: f32,
}

/// 2nd-order Butterworth high-pass biquad filter.
#[derive(Debug, Clone)]
struct BiquadHpf {
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
    z1: f32,
    z2: f32,
    cutoff_hz: u32,
}

impl BiquadHpf {
    fn new(cutoff_hz: u32) -> Self {
        let mut f = Self {
            b0: 1.0,
            b1: 0.0,
            b2: 0.0,
            a1: 0.0,
            a2: 0.0,
            z1: 0.0,
            z2: 0.0,
            cutoff_hz: 0,
        };
        f.set_cutoff(cutoff_hz);
        f
    }

    fn set_cutoff(&mut self, cutoff_hz: u32) {
        if self.cutoff_hz == cutoff_hz {
            return;
        }
        self.cutoff_hz = cutoff_hz;
        if cutoff_hz == 0 {
            self.b0 = 1.0;
            self.b1 = 0.0;
            self.b2 = 0.0;
            self.a1 = 0.0;
            self.a2 = 0.0;
            self.z1 = 0.0;
            self.z2 = 0.0;
            return;
        }
        let fc = (cutoff_hz as f32).clamp(20.0, 20_000.0);
        let w0 = 2.0 * PI * fc / SAMPLE_RATE;
        let cos_w0 = w0.cos();
        let sin_w0 = w0.sin();
        let q = std::f32::consts::FRAC_1_SQRT_2; // Butterworth Q = 0.7071
        let alpha = sin_w0 / (2.0 * q);
        let a0 = 1.0 + alpha;

        self.b0 = ((1.0 + cos_w0) * 0.5) / a0;
        self.b1 = -(1.0 + cos_w0) / a0;
        self.b2 = ((1.0 + cos_w0) * 0.5) / a0;
        self.a1 = (-2.0 * cos_w0) / a0;
        self.a2 = (1.0 - alpha) / a0;
    }

    #[inline]
    fn process(&mut self, x: f32) -> f32 {
        if self.cutoff_hz == 0 {
            return x;
        }
        let y = self.b0 * x + self.z1;
        self.z1 = self.b1 * x - self.a1 * y + self.z2;
        self.z2 = self.b2 * x - self.a2 * y;
        y
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EqBandKind {
    LowShelf,
    Peaking,
    HighShelf,
}

/// Zero-allocation Audio EQ Cookbook 2nd-order biquad filter (Transposed Direct Form II).
#[derive(Debug, Clone)]
struct BiquadEq {
    kind: EqBandKind,
    freq_hz: f32,
    q_or_slope: f32,
    gain_db: f32,
    bypass: bool,
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
    z1: f32,
    z2: f32,
}

impl BiquadEq {
    fn new(kind: EqBandKind, freq_hz: f32, q_or_slope: f32) -> Self {
        Self {
            kind,
            freq_hz,
            q_or_slope,
            gain_db: 0.0,
            bypass: true,
            b0: 1.0,
            b1: 0.0,
            b2: 0.0,
            a1: 0.0,
            a2: 0.0,
            z1: 0.0,
            z2: 0.0,
        }
    }

    fn set_gain_db(&mut self, raw_gain_db: f32) {
        let clamped = raw_gain_db.clamp(-6.0, 6.0);
        if (clamped - self.gain_db).abs() < 1e-4 {
            return;
        }
        self.gain_db = clamped;
        if clamped.abs() < 0.05 {
            self.bypass = true;
            self.b0 = 1.0;
            self.b1 = 0.0;
            self.b2 = 0.0;
            self.a1 = 0.0;
            self.a2 = 0.0;
            self.z1 = 0.0;
            self.z2 = 0.0;
            return;
        }
        self.bypass = false;

        let a = 10.0_f32.powf(clamped / 40.0);
        let w0 = 2.0 * PI * self.freq_hz / SAMPLE_RATE;
        let cos_w0 = w0.cos();
        let sin_w0 = w0.sin();

        let (b0, b1, b2, a0, a1, a2) = match self.kind {
            EqBandKind::LowShelf => {
                let s = self.q_or_slope;
                let alpha = (sin_w0 * 0.5) * ((a + 1.0 / a) * (1.0 / s - 1.0) + 2.0).max(0.0).sqrt();
                let two_sqrt_a_alpha = 2.0 * a.sqrt() * alpha;
                (
                    a * ((a + 1.0) - (a - 1.0) * cos_w0 + two_sqrt_a_alpha),
                    2.0 * a * ((a - 1.0) - (a + 1.0) * cos_w0),
                    a * ((a + 1.0) - (a - 1.0) * cos_w0 - two_sqrt_a_alpha),
                    (a + 1.0) + (a - 1.0) * cos_w0 + two_sqrt_a_alpha,
                    -2.0 * ((a - 1.0) + (a + 1.0) * cos_w0),
                    (a + 1.0) + (a - 1.0) * cos_w0 - two_sqrt_a_alpha,
                )
            }
            EqBandKind::Peaking => {
                let q = self.q_or_slope;
                let alpha = sin_w0 / (2.0 * q);
                (
                    1.0 + alpha * a,
                    -2.0 * cos_w0,
                    1.0 - alpha * a,
                    1.0 + alpha / a,
                    -2.0 * cos_w0,
                    1.0 - alpha / a,
                )
            }
            EqBandKind::HighShelf => {
                let s = self.q_or_slope;
                let alpha = (sin_w0 * 0.5) * ((a + 1.0 / a) * (1.0 / s - 1.0) + 2.0).max(0.0).sqrt();
                let two_sqrt_a_alpha = 2.0 * a.sqrt() * alpha;
                (
                    a * ((a + 1.0) + (a - 1.0) * cos_w0 + two_sqrt_a_alpha),
                    -2.0 * a * ((a - 1.0) + (a + 1.0) * cos_w0),
                    a * ((a + 1.0) + (a - 1.0) * cos_w0 - two_sqrt_a_alpha),
                    (a + 1.0) - (a - 1.0) * cos_w0 + two_sqrt_a_alpha,
                    2.0 * ((a - 1.0) - (a + 1.0) * cos_w0),
                    (a + 1.0) - (a - 1.0) * cos_w0 - two_sqrt_a_alpha,
                )
            }
        };

        self.b0 = b0 / a0;
        self.b1 = b1 / a0;
        self.b2 = b2 / a0;
        self.a1 = a1 / a0;
        self.a2 = a2 / a0;
    }

    #[inline]
    fn process(&mut self, x: f32) -> f32 {
        if self.bypass {
            return x;
        }
        let y = self.b0 * x + self.z1;
        self.z1 = self.b1 * x - self.a1 * y + self.z2;
        self.z2 = self.b2 * x - self.a2 * y;
        y
    }
}

pub struct DspChain {
    dc_blocker: DcBlocker,
    hpf: BiquadHpf,
    deess_hpf: BiquadHpf,
    deess_env: f32,
    denoiser: Box<DenoiseState<'static>>,
    rnnoise_in: [f32; FRAME_SIZE],
    rnnoise_out: [f32; FRAME_SIZE],
    dry_delay: [f32; FRAME_SIZE],
    eq_warmth: BiquadEq,
    eq_clarity: BiquadEq,
    eq_air: BiquadEq,
    current_gain: f32,
    gate_gain: f32,
    gate_open: bool,
    gate_hold_frames: u32,
    mute_gain: f32,
    comp_env: f32,
}

impl DspChain {
    pub fn new() -> Self {
        Self {
            dc_blocker: DcBlocker::default(),
            hpf: BiquadHpf::new(80),
            deess_hpf: BiquadHpf::new(6_500),
            deess_env: 0.0,
            denoiser: DenoiseState::new(),
            rnnoise_in: [0.0; FRAME_SIZE],
            rnnoise_out: [0.0; FRAME_SIZE],
            dry_delay: [0.0; FRAME_SIZE],
            eq_warmth: BiquadEq::new(EqBandKind::LowShelf, 120.0, 0.707),
            eq_clarity: BiquadEq::new(EqBandKind::Peaking, 3_000.0, 1.0),
            eq_air: BiquadEq::new(EqBandKind::HighShelf, 10_000.0, 0.707),
            current_gain: 1.0,
            gate_gain: 1.0,
            gate_open: false,
            gate_hold_frames: 0,
            mute_gain: 1.0,
            comp_env: 0.0,
        }
    }

    /// Processes exactly FRAME_SIZE (480) samples in-place.
    pub fn process_frame(
        &mut self,
        frame: &mut [f32; FRAME_SIZE],
        settings: &DspSettings,
        phone_muted: bool,
    ) -> FrameMetrics {
        // 0. DC Blocker (1st-order ~5 Hz HPF removing raw UNPROCESSED capsule DC offset)
        for s in frame.iter_mut() {
            *s = self.dc_blocker.process(*s);
        }

        let input_rms_db = rms_db(frame);

        // 1. Input Gain (smooth ramp to prevent zipper artifacts)
        let target_gain = db_to_linear(settings.gain_db.clamp(-24.0, 24.0));
        let gain_step = (target_gain - self.current_gain) / FRAME_SIZE as f32;
        for s in frame.iter_mut() {
            self.current_gain += gain_step;
            *s *= self.current_gain;
        }
        self.current_gain = target_gain;

        // 2. High-Pass Filter
        self.hpf.set_cutoff(settings.hpf_hz);
        if settings.hpf_hz > 0 {
            for s in frame.iter_mut() {
                *s = self.hpf.process(*s);
            }
        }

        // 3. RNNoise neural denoiser (runs in i16 amplitude scale, 480-sample STFT latency)
        let curr_dry = *frame;
        for i in 0..FRAME_SIZE {
            self.rnnoise_in[i] = curr_dry[i] * 32768.0;
        }
        let vad_prob = self
            .denoiser
            .process_frame(&mut self.rnnoise_out, &self.rnnoise_in);

        if settings.denoise_enabled {
            let wet = settings.denoise_mix.clamp(0.0, 1.0);
            if wet >= 0.99 {
                for i in 0..FRAME_SIZE {
                    frame[i] = self.rnnoise_out[i] / 32768.0;
                }
            } else {
                // Phase-align dry signal by 1 frame (480 samples / 10 ms) to match RNNoise's
                // STFT overlap-add delay and eliminate the 100 Hz metallic comb filter.
                let dry = 1.0 - wet;
                for i in 0..FRAME_SIZE {
                    let clean = self.rnnoise_out[i] / 32768.0;
                    frame[i] = self.dry_delay[i] * dry + clean * wet;
                }
            }
        }
        self.dry_delay = curr_dry;

        // 3.5. 3-Band Studio Voice EQ (Warmth 120Hz LowShelf, Clarity 3kHz Peaking, Air 10kHz HighShelf)
        self.eq_warmth.set_gain_db(settings.eq_warmth_db);
        self.eq_clarity.set_gain_db(settings.eq_clarity_db);
        self.eq_air.set_gain_db(settings.eq_air_db);
        if !self.eq_warmth.bypass || !self.eq_clarity.bypass || !self.eq_air.bypass {
            for s in frame.iter_mut() {
                let mut x = *s;
                x = self.eq_warmth.process(x);
                x = self.eq_clarity.process(x);
                x = self.eq_air.process(x);
                *s = x;
            }
        }

        // 4. Noise Gate with 4 dB hysteresis + 140 ms smooth hold timer
        let post_denoise_db = rms_db(frame);
        if settings.gate_enabled {
            let open_thresh = settings.gate_threshold_db.clamp(-60.0, -10.0);
            let close_thresh = open_thresh - 4.0;
            if post_denoise_db >= open_thresh {
                self.gate_open = true;
                self.gate_hold_frames = GATE_HOLD_FRAMES;
            } else if self.gate_open {
                if post_denoise_db >= close_thresh {
                    self.gate_hold_frames = GATE_HOLD_FRAMES;
                } else if self.gate_hold_frames > 0 {
                    self.gate_hold_frames -= 1;
                } else {
                    self.gate_open = false;
                }
            }
            let target = if self.gate_open { 1.0 } else { 0.0 };
            let coeff = if target > self.gate_gain { 0.015 } else { 0.0018 }; // ~5ms attack, ~80ms release
            for s in frame.iter_mut() {
                self.gate_gain += (target - self.gate_gain) * coeff;
                *s *= self.gate_gain;
            }
        } else {
            self.gate_open = true;
            self.gate_gain = 1.0;
            self.gate_hold_frames = 0;
        }

        // 5. Gentle 6.5 kHz Vocal De-Esser + Soft-knee compressor (~115 ms release) + tanh soft-limiter
        let mut clipping = false;
        if settings.limiter_enabled {
            const DEESS_THRESH: f32 = 0.06;
            const DEESS_MIN_GAIN: f32 = 0.63096; // -4.0 dB max sibilance attenuation
            let thresh = 0.20; // ~ -14 dBFS
            let ratio = 3.0;
            const SOFT_KNEE_START: f32 = 0.85;
            const SOFT_KNEE_HEADROOM: f32 = LIMITER_CEILING - SOFT_KNEE_START;
            for s in frame.iter_mut() {
                // Sidechain 6.5 kHz high-pass sibilance detector
                let sib = self.deess_hpf.process(*s).abs();
                let deess_coeff = if sib > self.deess_env { 0.02 } else { 0.00083 };
                self.deess_env += (sib - self.deess_env) * deess_coeff;
                if self.deess_env > DEESS_THRESH {
                    let over = self.deess_env / DEESS_THRESH;
                    let atten = over.powf(-0.45).max(DEESS_MIN_GAIN);
                    *s *= atten;
                }

                let abs_x = s.abs();
                let env_coeff = if abs_x > self.comp_env { 0.01 } else { 0.00018 };
                self.comp_env += (abs_x - self.comp_env) * env_coeff;

                let comp_gain = if self.comp_env > thresh {
                    let over = self.comp_env / thresh;
                    over.powf(1.0 / ratio - 1.0)
                } else {
                    1.0
                };
                *s *= comp_gain;

                let mag = s.abs();
                if mag > SOFT_KNEE_START {
                    if mag > LIMITER_CEILING {
                        clipping = true;
                    }
                    let excess = (mag - SOFT_KNEE_START) / SOFT_KNEE_HEADROOM;
                    *s = s.signum() * (SOFT_KNEE_START + SOFT_KNEE_HEADROOM * excess.tanh());
                }
            }
        } else {
            for s in frame.iter_mut() {
                if s.abs() >= 0.999 {
                    clipping = true;
                    *s = s.clamp(-1.0, 1.0);
                }
            }
        }

        // 6. Master Mute (smooth 5ms fade)
        let mute_target = if settings.muted || phone_muted {
            0.0
        } else {
            1.0
        };
        if (self.mute_gain - mute_target).abs() > 1e-5 || mute_target == 0.0 {
            let step = (mute_target - self.mute_gain) / 240.0;
            for s in frame.iter_mut() {
                if (mute_target - self.mute_gain).abs() <= step.abs() {
                    self.mute_gain = mute_target;
                } else {
                    self.mute_gain += step;
                }
                *s *= self.mute_gain;
            }
        }

        let output_rms_db = rms_db(frame);
        let peak = frame.iter().fold(0.0_f32, |acc, &x| acc.max(x.abs()));
        let output_peak_db = linear_to_db(peak);

        FrameMetrics {
            input_rms_db,
            output_rms_db,
            output_peak_db,
            clipping,
            gate_open: self.gate_open,
            vad_prob,
        }
    }
}

#[inline]
pub fn db_to_linear(db: f32) -> f32 {
    10.0_f32.powf(db / 20.0)
}

#[inline]
pub fn linear_to_db(lin: f32) -> f32 {
    if lin <= 1e-6 {
        -96.0
    } else {
        (20.0 * lin.log10()).max(-96.0)
    }
}

pub fn rms_db(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return -96.0;
    }
    let sum_sq: f32 = samples.iter().map(|&s| s * s).sum();
    let rms = (sum_sq / samples.len() as f32).sqrt();
    linear_to_db(rms)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine_frame(freq_hz: f32, amp: f32, frame_idx: usize) -> [f32; FRAME_SIZE] {
        let mut f = [0.0_f32; FRAME_SIZE];
        let base = frame_idx * FRAME_SIZE;
        for (i, slot) in f.iter_mut().enumerate() {
            let t = (base + i) as f32 / SAMPLE_RATE;
            *slot = (2.0 * PI * freq_hz * t).sin() * amp;
        }
        f
    }

    #[test]
    fn gain_scales_signal() {
        let mut dsp = DspChain::new();
        let settings = DspSettings {
            gain_db: 6.0,
            hpf_hz: 0,
            denoise_enabled: false,
            gate_enabled: false,
            limiter_enabled: false,
            ..Default::default()
        };
        // Process 2 frames of 1 kHz sine so gain ramp settles completely
        let mut f0 = sine_frame(1_000.0, 0.1, 0);
        dsp.process_frame(&mut f0, &settings, false);
        let mut f1 = sine_frame(1_000.0, 0.1, 1);
        let in_rms = rms_db(&f1);
        dsp.process_frame(&mut f1, &settings, false);
        let out_rms = rms_db(&f1);
        assert!(
            ((out_rms - in_rms) - 6.0).abs() < 0.2,
            "expected +6 dB gain, got {:.2} dB",
            out_rms - in_rms
        );
    }

    #[test]
    fn dc_blocker_removes_constant_offset() {
        let mut dc = DcBlocker::default();
        let mut last = 0.0;
        for _ in 0..9_600 {
            // 200 ms of constant +0.5 DC offset
            last = dc.process(0.5);
        }
        assert!(
            last.abs() < 0.01,
            "DC blocker should attenuate constant offset near 0, got {}",
            last
        );
    }

    #[test]
    fn gate_hold_keeps_gate_open_for_140ms_after_speech_stops() {
        let mut dsp = DspChain::new();
        let settings = DspSettings {
            gain_db: 0.0,
            hpf_hz: 0,
            denoise_enabled: false,
            gate_enabled: true,
            gate_threshold_db: -30.0,
            limiter_enabled: false,
            ..Default::default()
        };

        // Speech opens the gate and loads the 14-frame (140 ms) hold timer
        let mut speech = sine_frame(440.0, 0.2, 0);
        let m_open = dsp.process_frame(&mut speech, &settings, false);
        assert!(m_open.gate_open);

        // Next 14 silent frames (140 ms) must stay open so word endings aren't clipped
        for i in 0..GATE_HOLD_FRAMES {
            let mut silent = [0.0_f32; FRAME_SIZE];
            let m = dsp.process_frame(&mut silent, &settings, false);
            assert!(
                m.gate_open,
                "gate should remain open during hold frame {} of {}",
                i + 1,
                GATE_HOLD_FRAMES
            );
        }

        // 15th silent frame closes the gate
        let mut silent = [0.0_f32; FRAME_SIZE];
        let m_closed = dsp.process_frame(&mut silent, &settings, false);
        assert!(!m_closed.gate_open, "gate should close after 140 ms hold expires");
    }

    #[test]
    fn deesser_attenuates_sibilance_without_dulling_fundamental() {
        let settings = DspSettings {
            gain_db: 0.0,
            hpf_hz: 0,
            denoise_enabled: false,
            gate_enabled: false,
            limiter_enabled: true,
            ..Default::default()
        };

        // 8 kHz harsh sibilance at 0.15 amp (below compressor threshold 0.20, above de-esser 0.06)
        let mut dsp_sib = DspChain::new();
        let mut sib_in_rms = -96.0;
        let mut sib_out_rms = -96.0;
        for idx in 0..6 {
            let mut f = sine_frame(8_000.0, 0.15, idx);
            sib_in_rms = rms_db(&f);
            dsp_sib.process_frame(&mut f, &settings, false);
            sib_out_rms = rms_db(&f);
        }
        let sib_reduction = sib_in_rms - sib_out_rms;
        assert!(
            sib_reduction > 1.0 && sib_reduction <= 4.5,
            "expected gentle 1..4.5 dB sibilance attenuation at 8 kHz, got {:.2} dB",
            sib_reduction
        );

        // 300 Hz vocal fundamental at 0.15 amp should pass with negligible attenuation
        let mut dsp_vox = DspChain::new();
        let mut vox_in_rms = -96.0;
        let mut vox_out_rms = -96.0;
        for idx in 0..6 {
            let mut f = sine_frame(300.0, 0.15, idx);
            vox_in_rms = rms_db(&f);
            dsp_vox.process_frame(&mut f, &settings, false);
            vox_out_rms = rms_db(&f);
        }
        let vox_diff = (vox_in_rms - vox_out_rms).abs();
        assert!(
            vox_diff < 0.3,
            "expected 300 Hz fundamental untouched by de-esser, got {:.2} dB diff",
            vox_diff
        );
    }

    #[test]
    fn hpf_attenuates_dc_offset() {
        let mut hpf = BiquadHpf::new(120);
        let mut last = 0.0;
        for _ in 0..4800 {
            last = hpf.process(0.5);
        }
        assert!(last.abs() < 0.01, "DC should decay near 0, got {}", last);
    }

    #[test]
    fn limiter_clamps_ceiling() {
        let mut dsp = DspChain::new();
        let settings = DspSettings {
            gain_db: 24.0,
            hpf_hz: 0,
            denoise_enabled: false,
            gate_enabled: false,
            limiter_enabled: true,
            ..Default::default()
        };
        let mut frame = [0.9_f32; FRAME_SIZE];
        let metrics = dsp.process_frame(&mut frame, &settings, false);
        assert!(metrics.clipping);
        for &s in &frame {
            assert!(s.abs() <= LIMITER_CEILING + 1e-4);
        }
    }

    #[test]
    fn gate_closes_on_silence_and_opens_on_signal() {
        let mut dsp = DspChain::new();
        let settings = DspSettings {
            gain_db: 0.0,
            hpf_hz: 0,
            denoise_enabled: false,
            gate_enabled: true,
            gate_threshold_db: -30.0,
            limiter_enabled: false,
            ..Default::default()
        };
        let mut quiet = [0.0001_f32; FRAME_SIZE];
        let m1 = dsp.process_frame(&mut quiet, &settings, false);
        assert!(!m1.gate_open);

        let mut loud = [0.2_f32; FRAME_SIZE];
        let m2 = dsp.process_frame(&mut loud, &settings, false);
        assert!(m2.gate_open);
    }

    fn measure_sine_gain_db(eq: &mut BiquadEq, freq_hz: f32) -> f32 {
        let mut in_sq = 0.0_f32;
        let mut out_sq = 0.0_f32;
        let total = 4800; // 100 ms
        let settle = 2400; // discard first 50 ms transient
        for i in 0..total {
            let x = (2.0 * PI * freq_hz * i as f32 / SAMPLE_RATE).sin() * 0.25;
            let y = eq.process(x);
            if i >= settle {
                in_sq += x * x;
                out_sq += y * y;
            }
        }
        10.0 * (out_sq / in_sq).log10()
    }

    #[test]
    fn eq_low_shelf_boosts_100hz() {
        let mut eq = BiquadEq::new(EqBandKind::LowShelf, 120.0, 0.707);
        eq.set_gain_db(6.0);
        let gain_100 = measure_sine_gain_db(&mut eq, 100.0);
        assert!(
            gain_100 > 3.5 && gain_100 < 6.5,
            "expected LowShelf @ 120Hz (+6dB) to boost 100Hz, got {:.2} dB",
            gain_100
        );
    }

    #[test]
    fn eq_peaking_boosts_3khz() {
        let mut eq = BiquadEq::new(EqBandKind::Peaking, 3_000.0, 1.0);
        eq.set_gain_db(6.0);
        let gain_3k = measure_sine_gain_db(&mut eq, 3_000.0);
        assert!(
            (gain_3k - 6.0).abs() < 0.35,
            "expected Peaking @ 3kHz (+6dB) to boost 3kHz by ~6 dB, got {:.2} dB",
            gain_3k
        );
    }

    #[test]
    fn eq_high_shelf_boosts_10khz() {
        let mut eq = BiquadEq::new(EqBandKind::HighShelf, 10_000.0, 0.707);
        eq.set_gain_db(6.0);
        let gain_10k = measure_sine_gain_db(&mut eq, 10_000.0);
        assert!(
            gain_10k > 2.5 && gain_10k < 6.5,
            "expected HighShelf @ 10kHz (+6dB) to boost 10kHz, got {:.2} dB",
            gain_10k
        );
    }

    #[test]
    fn eq_zero_db_is_unity_passthrough() {
        let mut eq = BiquadEq::new(EqBandKind::Peaking, 3_000.0, 1.0);
        eq.set_gain_db(0.0);
        assert!(eq.bypass);
        for i in 0..64 {
            let x = (i as f32 * 0.13).sin();
            assert_eq!(eq.process(x), x);
        }
    }

    #[test]
    fn rnnoise_dry_delay_aligns_dry_and_wet_by_one_frame() {
        let mut dsp = DspChain::new();
        let settings = DspSettings {
            gain_db: 0.0,
            hpf_hz: 0,
            denoise_enabled: true,
            denoise_mix: 0.0, // 100% dry through the phase-aligned path
            gate_enabled: false,
            limiter_enabled: false,
            ..Default::default()
        };

        // Frame 0: dry_delay starts at 0.0, so output must have zero undelayed bleed
        let mut f0 = sine_frame(1_000.0, 0.25, 0);
        dsp.process_frame(&mut f0, &settings, false);
        for &s in &f0 {
            assert_eq!(s, 0.0, "frame 0 should output initial 1-frame delay buffer (0.0)");
        }

        // Frame 1: dry_delay now holds frame 0's DC-blocked 1 kHz sine (1-frame aligned)
        let mut f1 = [0.0_f32; FRAME_SIZE];
        dsp.process_frame(&mut f1, &settings, false);
        let f1_rms = rms_db(&f1);
        let expected_rms = rms_db(&sine_frame(1_000.0, 0.25, 0));
        assert!(
            (f1_rms - expected_rms).abs() < 0.2,
            "frame 1 should output delayed frame 0 (~{:.2} dB), got {:.2} dB",
            expected_rms,
            f1_rms
        );
    }
}
