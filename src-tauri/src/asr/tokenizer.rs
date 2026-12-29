use anyhow::{Context, Result};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::Path;

/// Lightweight pure-Rust decoder for HuggingFace `tokenizer.json` (SentencePiece / BPE).
pub struct SimpleTokenizer {
    id_to_piece: HashMap<i64, String>,
}

impl SimpleTokenizer {
    pub fn from_file(path: &Path) -> Result<Self> {
        let raw = fs::read_to_string(path).context("read tokenizer.json")?;
        Self::from_json_str(&raw)
    }

    pub fn from_json_str(raw: &str) -> Result<Self> {
        let root: Value = serde_json::from_str(raw).context("parse tokenizer.json")?;
        let mut id_to_piece = HashMap::new();

        if let Some(vocab) = root
            .get("model")
            .and_then(|m| m.get("vocab"))
            .and_then(|v| v.as_object())
        {
            for (piece, id_val) in vocab {
                if let Some(id) = id_val.as_i64() {
                    id_to_piece.insert(id, piece.clone());
                }
            }
        }

        // Also index added_tokens so special tokens can be skipped cleanly
        if let Some(added) = root.get("added_tokens").and_then(|v| v.as_array()) {
            for item in added {
                if let (Some(id), Some(content)) = (
                    item.get("id").and_then(|v| v.as_i64()),
                    item.get("content").and_then(|v| v.as_str()),
                ) {
                    id_to_piece.insert(id, content.to_string());
                }
            }
        }

        Ok(Self { id_to_piece })
    }

    pub fn decode(&self, ids: &[i64]) -> String {
        let mut bytes = Vec::new();
        for &id in ids {
            if let Some(piece) = self.id_to_piece.get(&id) {
                // Skip special tokens like <s>, </s>, <unk>, <|...|>
                if (piece.starts_with('<') && piece.ends_with('>')) && piece.len() > 2 {
                    // Handle byte fallback tokens like <0x0A>
                    if let Some(hex) = piece.strip_prefix("<0x").and_then(|s| s.strip_suffix('>')) {
                        if let Ok(b) = u8::from_str_radix(hex, 16) {
                            bytes.push(b);
                        }
                    }
                    continue;
                }
                let replaced = piece.replace('\u{2581}', " ");
                bytes.extend_from_slice(replaced.as_bytes());
            }
        }
        String::from_utf8_lossy(&bytes).trim().to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_sentencepiece_tokens_and_skips_specials() {
        let json = r#"{
            "model": {
                "vocab": {
                    "<s>": 1,
                    "</s>": 2,
                    "▁hello": 10,
                    "▁world": 11,
                    "!": 12
                }
            }
        }"#;
        let tok = SimpleTokenizer::from_json_str(json).expect("parse failed");
        assert_eq!(tok.decode(&[1, 10, 11, 12, 2]), "hello world!");
    }
}
