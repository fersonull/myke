use crate::state::ModelInfo;
use anyhow::{anyhow, Context, Result};
use futures_util::StreamExt;
use std::fs;
use std::io::Write;
use std::path::PathBuf;

#[derive(Debug, Clone)]
pub struct ModelSpec {
    pub id: &'static str,
    pub name: &'static str,
    pub size_label: &'static str,
    pub hf_repo: &'static str,
    pub num_layers: usize,
    pub num_heads: usize,
    pub head_dim: usize,
}

pub const MODELS: &[ModelSpec] = &[
    ModelSpec {
        id: "moonshine-tiny",
        name: "Moonshine Tiny (English)",
        size_label: "~31 MB",
        hf_repo: "onnx-community/moonshine-tiny-ONNX",
        num_layers: 6,
        num_heads: 8,
        head_dim: 36,
    },
    ModelSpec {
        id: "moonshine-base",
        name: "Moonshine Base (English)",
        size_label: "~68 MB",
        hf_repo: "onnx-community/moonshine-base-ONNX",
        num_layers: 8,
        num_heads: 8,
        head_dim: 52,
    },
];

pub fn find_spec(id: &str) -> Option<&'static ModelSpec> {
    MODELS.iter().find(|m| m.id == id)
}

pub fn models_root() -> PathBuf {
    dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("myke")
        .join("models")
}

pub fn model_dir(id: &str) -> PathBuf {
    models_root().join(id)
}

pub struct ModelPaths {
    pub encoder: PathBuf,
    pub decoder: PathBuf,
    pub tokenizer: PathBuf,
}

pub fn model_paths(id: &str) -> ModelPaths {
    let dir = model_dir(id);
    ModelPaths {
        encoder: dir.join("encoder_model_quantized.onnx"),
        decoder: dir.join("decoder_model_merged_quantized.onnx"),
        tokenizer: dir.join("tokenizer.json"),
    }
}

pub fn is_model_installed(id: &str) -> bool {
    let p = model_paths(id);
    p.encoder.exists() && p.decoder.exists() && p.tokenizer.exists()
}

pub fn list_models() -> Vec<ModelInfo> {
    MODELS
        .iter()
        .map(|m| ModelInfo {
            id: m.id.to_string(),
            name: m.name.to_string(),
            size_label: m.size_label.to_string(),
            installed: is_model_installed(m.id),
        })
        .collect()
}

pub async fn download_model<F>(id: &str, mut on_progress: F) -> Result<ModelPaths>
where
    F: FnMut(f32) + Send,
{
    let spec = find_spec(id).ok_or_else(|| anyhow!("Unknown model id: {}", id))?;
    let dir = model_dir(id);
    fs::create_dir_all(&dir).context("create model directory")?;
    let paths = model_paths(id);

    let files = [
        (
            format!(
                "https://huggingface.co/{}/resolve/main/onnx/encoder_model_quantized.onnx",
                spec.hf_repo
            ),
            paths.encoder.clone(),
            0.35_f32,
        ),
        (
            format!(
                "https://huggingface.co/{}/resolve/main/onnx/decoder_model_merged_quantized.onnx",
                spec.hf_repo
            ),
            paths.decoder.clone(),
            0.60_f32,
        ),
        (
            format!(
                "https://huggingface.co/{}/resolve/main/tokenizer.json",
                spec.hf_repo
            ),
            paths.tokenizer.clone(),
            0.05_f32,
        ),
    ];

    let client = reqwest::Client::builder()
        .user_agent("myke/0.1.0")
        .build()?;

    let mut base_progress = 0.0_f32;
    for (url, dest, weight) in files {
        if dest.exists() {
            base_progress += weight;
            on_progress(base_progress.min(1.0));
            continue;
        }
        let resp = client
            .get(&url)
            .send()
            .await
            .with_context(|| format!("request failed: {}", url))?;
        if !resp.status().is_success() {
            return Err(anyhow!("HTTP {} downloading {}", resp.status(), url));
        }

        let total = resp.content_length().unwrap_or(0) as f32;
        let tmp = dest.with_extension("part");
        let mut file = fs::File::create(&tmp)?;
        let mut stream = resp.bytes_stream();
        let mut received: f32 = 0.0;

        while let Some(chunk) = stream.next().await {
            let bytes = chunk?;
            file.write_all(&bytes)?;
            received += bytes.len() as f32;
            if total > 0.0 {
                let frac = (received / total).min(1.0);
                on_progress((base_progress + frac * weight).min(0.99));
            }
        }
        file.flush()?;
        drop(file);
        fs::rename(&tmp, &dest)?;
        base_progress += weight;
        on_progress(base_progress.min(1.0));
    }

    on_progress(1.0);
    Ok(paths)
}
