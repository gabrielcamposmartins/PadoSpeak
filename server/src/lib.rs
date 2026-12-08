//! PadoSpeak — servidor de chat, voz e vídeo (biblioteca).
//!
//! Usado pelo binário `padospeak-server` (VM/headless/Docker) e embutido no app desktop
//! (Tauri), onde o botão "Hostear" chama [`HostManager::start`].
pub mod account;
pub mod admin;
pub mod agent;
pub mod agent_llm;
pub mod agent_mcp;
pub mod agent_web;
pub mod agent_jobs;
pub mod api;
pub mod audit;
pub mod backgrounds;
pub mod assets;
pub mod auth;
pub mod config;
pub mod crypto;
pub mod db;
pub mod files;
pub mod guests;
pub mod host;
pub mod hub;
pub mod lan;
pub mod local_llm;
pub mod logs;
pub mod media;
pub mod model_files;
pub mod models;
pub mod modules;
pub mod social;
pub mod stickers;
pub mod search;
pub mod sounds;
pub mod music;
pub mod panel;
pub mod pins;
pub mod polls;
pub mod privacy;
pub mod push;
pub mod ratelimit;
pub mod roles;
pub mod tls;
pub mod transcribe;
pub mod turn;
pub mod voice_agent;
pub mod voice_models;

pub use config::HostConfig;
pub use host::{HostManager, HostStatus};

pub type BoxError = Box<dyn std::error::Error + Send + Sync>;

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
