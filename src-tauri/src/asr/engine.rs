use crate::asr::models::{find_spec, model_paths, ModelSpec};
use crate::asr::tokenizer::SimpleTokenizer;
use anyhow::{anyhow, Result};
use ort::environment::Environment;
use ort::session::Session;
use ort::value::{DynValue, Tensor};
use parking_lot::Mutex;
use std::sync::OnceLock;

const BOS_TOKEN_ID: i64 = 1;
const EOS_TOKEN_ID: i64 = 2;

static ORT_ENV: OnceLock<Environment> = OnceLock::new();
static ORT_ENV_INIT_LOCK: Mutex<()> = Mutex::new(());

/// Returns the process-global ONNX Runtime [`Environment`], initializing it on first use.
///
/// `ort` enforces a single live `Environment` per process (`ort::init().build()` returns an
/// error on subsequent calls), so all sessions share this process-global handle across
/// ASR off/on toggles and model switches.
pub fn get_ort_env() -> Result<&'static Environment> {
    if let Some(env) = ORT_ENV.get() {
        return Ok(env);
    }
    let _guard = ORT_ENV_INIT_LOCK.lock();
    if let Some(env) = ORT_ENV.get() {
        return Ok(env);
    }
    let env = ort::init()
        .with_name("myke")
        .build()
        .map_err(|e| anyhow!("ort init failed: {e}"))?;
    let _ = ORT_ENV.set(env);
    Ok(ORT_ENV.get().expect("ORT_ENV initialized"))
}

type TensorBuf = ([usize; 4], Vec<f32>);

pub struct MoonshineEngine {
    spec: &'static ModelSpec,
    encoder: Session,
    decoder: Session,
    tokenizer: SimpleTokenizer,
}

impl MoonshineEngine {
    pub fn load(model_id: &str) -> Result<Self> {
        let spec = find_spec(model_id).ok_or_else(|| anyhow!("Unknown model: {}", model_id))?;
        let paths = model_paths(model_id);

        let env = get_ort_env()?;

        let encoder = Session::builder(env)
            .map_err(|e| anyhow!("encoder builder: {e}"))?
            .with_intra_threads(2)
            .map_err(|e| anyhow!("encoder threads: {e}"))?
            .commit_from_file(&paths.encoder)
            .map_err(|e| anyhow!("load moonshine encoder: {e}"))?;

        let decoder = Session::builder(env)
            .map_err(|e| anyhow!("decoder builder: {e}"))?
            .with_intra_threads(2)
            .map_err(|e| anyhow!("decoder threads: {e}"))?
            .commit_from_file(&paths.decoder)
            .map_err(|e| anyhow!("load moonshine decoder: {e}"))?;

        let tokenizer = SimpleTokenizer::from_file(&paths.tokenizer)?;

        Ok(Self {
            spec,
            encoder,
            decoder,
            tokenizer,
        })
    }

    /// Runs greedy autoregressive decoding on a 16 kHz mono f32 audio slice.
    pub fn transcribe(&mut self, audio_16k: &[f32]) -> Result<String> {
        if audio_16k.len() < 1600 {
            return Ok(String::new());
        }

        // Max output tokens proportional to audio duration (~6.5 tokens/sec, capped at 192)
        let seconds = audio_16k.len() as f32 / 16_000.0;
        let max_tokens = ((seconds * 6.5).ceil() as usize).clamp(12, 192);

        // 1. Run Encoder
        let input_tensor = Tensor::from_array(([1usize, audio_16k.len()], audio_16k.to_vec()))
            .map_err(|e| anyhow!("input tensor: {e}"))?;
        let enc_outputs = self
            .encoder
            .run(ort::inputs!["input_values" => input_tensor])
            .map_err(|e| anyhow!("encoder run: {e}"))?;

        let (enc_shape, enc_data) = enc_outputs[0]
            .try_extract_tensor::<f32>()
            .map_err(|e| anyhow!("extract encoder hidden: {e}"))?;
        if enc_shape.len() != 3 {
            return Err(anyhow!("Unexpected encoder output shape: {:?}", enc_shape));
        }
        let enc_dims = [
            enc_shape[0] as usize,
            enc_shape[1] as usize,
            enc_shape[2] as usize,
        ];
        let enc_vec = enc_data.to_vec();

        // 2. Autoregressive Decoder Loop with Merged KV Cache
        let n_layers = self.spec.num_layers;
        let n_heads = self.spec.num_heads;
        let head_dim = self.spec.head_dim;

        let empty_kv = || ([1usize, n_heads, 0usize, head_dim], Vec::<f32>::new());
        let mut dec_keys: Vec<TensorBuf> = (0..n_layers).map(|_| empty_kv()).collect();
        let mut dec_vals: Vec<TensorBuf> = (0..n_layers).map(|_| empty_kv()).collect();
        let mut enc_keys: Vec<TensorBuf> = (0..n_layers).map(|_| empty_kv()).collect();
        let mut enc_vals: Vec<TensorBuf> = (0..n_layers).map(|_| empty_kv()).collect();

        let mut tokens: Vec<i64> = vec![BOS_TOKEN_ID];

        for step in 0..max_tokens {
            let use_cache = step > 0;
            let last_tok = *tokens.last().unwrap_or(&BOS_TOKEN_ID);

            let mut inputs: Vec<(String, DynValue)> = Vec::with_capacity(3 + n_layers * 4);
            inputs.push((
                "input_ids".to_string(),
                Tensor::from_array(([1usize, 1usize], vec![last_tok]))
                    .map_err(|e| anyhow!("input_ids: {e}"))?
                    .into_dyn(),
            ));
            inputs.push((
                "encoder_hidden_states".to_string(),
                Tensor::from_array((enc_dims, enc_vec.clone()))
                    .map_err(|e| anyhow!("encoder_hidden_states: {e}"))?
                    .into_dyn(),
            ));
            inputs.push((
                "use_cache_branch".to_string(),
                Tensor::from_array(([1usize], vec![use_cache]))
                    .map_err(|e| anyhow!("use_cache_branch: {e}"))?
                    .into_dyn(),
            ));

            for i in 0..n_layers {
                inputs.push((
                    format!("past_key_values.{}.decoder.key", i),
                    Tensor::from_array((dec_keys[i].0, dec_keys[i].1.clone()))
                        .map_err(|e| anyhow!("dec_key: {e}"))?
                        .into_dyn(),
                ));
                inputs.push((
                    format!("past_key_values.{}.decoder.value", i),
                    Tensor::from_array((dec_vals[i].0, dec_vals[i].1.clone()))
                        .map_err(|e| anyhow!("dec_val: {e}"))?
                        .into_dyn(),
                ));
                inputs.push((
                    format!("past_key_values.{}.encoder.key", i),
                    Tensor::from_array((enc_keys[i].0, enc_keys[i].1.clone()))
                        .map_err(|e| anyhow!("enc_key: {e}"))?
                        .into_dyn(),
                ));
                inputs.push((
                    format!("past_key_values.{}.encoder.value", i),
                    Tensor::from_array((enc_vals[i].0, enc_vals[i].1.clone()))
                        .map_err(|e| anyhow!("enc_val: {e}"))?
                        .into_dyn(),
                ));
            }

            let outputs = self
                .decoder
                .run(inputs)
                .map_err(|e| anyhow!("decoder run: {e}"))?;

            // Output 0 is logits [1, 1, vocab_size]
            let (_logits_shape, logits) = outputs[0]
                .try_extract_tensor::<f32>()
                .map_err(|e| anyhow!("extract logits: {e}"))?;
            let mut best_id: i64 = EOS_TOKEN_ID;
            let mut best_val = f32::NEG_INFINITY;
            for (idx, &v) in logits.iter().enumerate() {
                if v > best_val {
                    best_val = v;
                    best_id = idx as i64;
                }
            }

            if best_id == EOS_TOKEN_ID {
                break;
            }
            tokens.push(best_id);

            // Update KV caches from present.{i}.{decoder|encoder}.{key|value}
            for i in 0..n_layers {
                let base = 1 + i * 4;
                dec_keys[i] = extract_4d(&outputs[base])?;
                dec_vals[i] = extract_4d(&outputs[base + 1])?;
                if !use_cache {
                    enc_keys[i] = extract_4d(&outputs[base + 2])?;
                    enc_vals[i] = extract_4d(&outputs[base + 3])?;
                }
            }
        }

        Ok(self.tokenizer.decode(&tokens))
    }
}

fn extract_4d(val: &DynValue) -> Result<TensorBuf> {
    let (s, data) = val
        .try_extract_tensor::<f32>()
        .map_err(|e| anyhow!("extract kv: {e}"))?;
    if s.len() != 4 {
        return Err(anyhow!("Expected 4D KV tensor, got {:?}", s));
    }
    Ok((
        [s[0] as usize, s[1] as usize, s[2] as usize, s[3] as usize],
        data.to_vec(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ort::AsPointer;

    #[test]
    fn repeated_ort_env_init_succeeds_and_returns_same_env() {
        let env1 = get_ort_env().expect("first ort env init should succeed");
        let env2 = get_ort_env().expect("second ort env init should succeed");
        let env3 = get_ort_env().expect("third ort env init should succeed");
        assert_eq!(env1.ptr(), env2.ptr());
        assert_eq!(env2.ptr(), env3.ptr());
    }
}
