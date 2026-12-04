//! O servidor de modelos de voz (o ServidorModelos do laptop com a GPU) que o assistente por voz usa (veja
//! `crate::voice_agent`): o ASR em tempo real (`ws://…:8770/asr/stream`, áudio PCM 16 bits a 16 kHz entra,
//! eventos JSON saem) e o TTS (`POST …:8775/tts`, texto entra, PCM 16 bits a 24 kHz sai aos poucos).
//!
//! Dois caminhos até ele:
//! - **direto**: `VOICE_ASR_URL` e `VOICE_TTS_URL` neste servidor (a mesma máquina ou a mesma rede);
//! - **pelo nó de mídia** que anuncia `voice` (o laptop atrás do roteador, já ligado ao principal pelo canal de
//!   controle): o principal manda `voice.asr` / `voice.tts` com um bilhete e o nó abre daqui
//!   `/api/media/stream/{bilhete}`, como na música (`crate::media::relay`). O nó fala com o servidor de modelos
//!   pela própria rede (`127.0.0.1` por padrão).
use crate::host::App;
use axum::body::Bytes;
use axum::extract::ws::Message as WsMessage;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::time::Duration;
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message as TMsg;

pub const ASR_DEFAULT: &str = "http://127.0.0.1:8770";
pub const TTS_DEFAULT: &str = "http://127.0.0.1:8775";
/// O PCM que o TTS devolve: 16 bits, mono, 24 kHz.
pub const TTS_RATE: u32 = 24_000;
/// Idioma das respostas faladas e a voz padrão (veja `GET /tts/vozes`).
pub const TTS_LANGUAGE: &str = "Portuguese";
pub const DEFAULT_SPEAKER: &str = "vivian";
/// Parâmetros do ASR: o idioma automático é o que pontua e põe maiúsculas (com `pt-BR` fixo o texto sai corrido).
pub const ASR_QUERY: &str = "language=auto&sample_rate=16000&format=pcm16&end_ms=700&punct_ms=300";
/// O nó tem este tempo para abrir a conexão do bilhete.
const OPEN_TIMEOUT: Duration = Duration::from_secs(12);
/// Maior texto mandado ao TTS de uma vez.
pub const MAX_SPEECH_CHARS: usize = 1200;

/// O que entra numa sessão do ASR.
pub enum AsrIn {
    Audio(Bytes),
    /// Um comando JSON do protocolo (`flush`, `config`…).
    Text(String),
}

/// Uma sessão do ASR aberta: manda o áudio por `tx`, recebe os eventos em `rx` (fecha quando a sessão acaba).
pub struct Asr {
    pub tx: mpsc::Sender<AsrIn>,
    pub rx: mpsc::Receiver<Value>,
}

/// Por onde chegar ao servidor de modelos agora.
#[derive(Clone, Debug, PartialEq)]
pub enum Route {
    Direct { asr: String, tts: String },
    Node(String),
}

fn env_url(key: &str) -> Option<String> {
    std::env::var(key).ok().map(|v| v.trim().trim_end_matches('/').to_string()).filter(|v| v.starts_with("http://") || v.starts_with("https://"))
}

/// `VOICE_ASR_URL` + `VOICE_TTS_URL` neste servidor.
pub fn direct() -> Option<(String, String)> {
    Some((env_url("VOICE_ASR_URL")?, env_url("VOICE_TTS_URL")?))
}

pub fn route(app: &App) -> Option<Route> {
    if let Some((asr, tts)) = direct() {
        return Some(Route::Direct { asr, tts });
    }
    app.media.voice_node().map(Route::Node)
}

/// `http://x:8770` → `ws://x:8770`.
fn ws_of(base: &str) -> String {
    match base.strip_prefix("https://") {
        Some(rest) => format!("wss://{rest}"),
        None => format!("ws://{}", base.strip_prefix("http://").unwrap_or(base)),
    }
}

fn http() -> reqwest::Client {
    reqwest::Client::builder().connect_timeout(Duration::from_secs(5)).build().unwrap_or_default()
}

/* ------------------------------------------------------------------ dos dois lados */

/// `/health` do ASR e do TTS (o nó roda isto para o principal).
pub async fn probe(asr: &str, tts: &str) -> Value {
    let client = http();
    let get = |url: String| {
        let client = client.clone();
        async move {
            match tokio::time::timeout(Duration::from_secs(4), client.get(url).send()).await {
                Ok(Ok(r)) if r.status().is_success() => r.json::<Value>().await.ok(),
                _ => None,
            }
        }
    };
    let (a, t) = tokio::join!(get(format!("{asr}/health")), get(format!("{tts}/health")));
    let ok = |v: &Option<Value>| v.as_ref().is_some_and(|v| v["ok"].as_bool() != Some(false) && v["loaded"].as_bool() != Some(false));
    json!({
        "asr": { "ok": ok(&a), "model": a.as_ref().and_then(|v| v["model"].as_str()).unwrap_or_default() },
        "tts": {
            "ok": ok(&t),
            "model": t.as_ref().and_then(|v| v["modelo"].as_str()).unwrap_or_default(),
            "speakers": t.as_ref().map(|v| v["speakers"].clone()).filter(Value::is_array).unwrap_or_else(|| json!([])),
        },
    })
}

/// Abre o ASR daqui (direto ou no nó).
async fn connect_asr(
    asr: &str,
) -> Result<tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>, String> {
    let url = format!("{}/asr/stream?{ASR_QUERY}", ws_of(asr));
    match tokio::time::timeout(Duration::from_secs(8), tokio_tungstenite::connect_async(url.as_str())).await {
        Ok(Ok((ws, _))) => Ok(ws),
        Ok(Err(e)) => Err(format!("o reconhecimento de voz não respondeu ({e})")),
        Err(_) => Err("o reconhecimento de voz não respondeu".into()),
    }
}

/// Pede a fala ao TTS daqui (direto ou no nó). Devolve a resposta já conferida (o corpo vem aos poucos).
async fn post_tts(tts: &str, text: &str, speaker: &str) -> Result<reqwest::Response, String> {
    let text: String = text.chars().take(MAX_SPEECH_CHARS).collect();
    let speaker = if speaker.is_empty() { DEFAULT_SPEAKER } else { speaker };
    let res = http()
        .post(format!("{tts}/tts"))
        .json(&json!({ "text": text, "speaker": speaker, "language": TTS_LANGUAGE, "format": "pcm16" }))
        .send()
        .await
        .map_err(|e| format!("a voz não respondeu ({e})"))?;
    if !res.status().is_success() {
        let status = res.status();
        let body = res.text().await.unwrap_or_default();
        return Err(format!("a voz recusou o pedido ({status}: {})", body.chars().take(200).collect::<String>()));
    }
    Ok(res)
}

/* ------------------------------------------------------------------ o principal */

/// Abre uma sessão do ASR pelo caminho que houver.
pub async fn open_asr(app: &App) -> Result<Asr, String> {
    let route = route(app).ok_or("o servidor de modelos de voz não está ligado")?;
    let (tx, mut in_rx) = mpsc::channel::<AsrIn>(256);
    let (ev_tx, rx) = mpsc::channel::<Value>(256);
    match route {
        Route::Direct { asr, .. } => {
            let ws = connect_asr(&asr).await?;
            let (mut sink, mut stream) = ws.split();
            tokio::spawn(async move {
                loop {
                    tokio::select! {
                        m = in_rx.recv() => match m {
                            Some(AsrIn::Audio(b)) => if sink.send(TMsg::Binary(b)).await.is_err() { break },
                            Some(AsrIn::Text(t)) => if sink.send(TMsg::Text(t.into())).await.is_err() { break },
                            None => { let _ = sink.send(TMsg::Text(r#"{"type":"close"}"#.into())).await; let _ = sink.close().await; break }
                        },
                        m = stream.next() => match m {
                            Some(Ok(TMsg::Text(t))) => if let Ok(v) = serde_json::from_str::<Value>(t.as_str()) { if ev_tx.send(v).await.is_err() { break } },
                            Some(Ok(TMsg::Close(_))) | None | Some(Err(_)) => break,
                            _ => {}
                        },
                    }
                }
            });
        }
        Route::Node(node) => {
            let ticket = uuid::Uuid::new_v4().simple().to_string();
            let wait = app.media.expect_stream(&ticket);
            app.media.cmd(&node, "voice.asr", json!({ "ticket": ticket }));
            let ws = match tokio::time::timeout(OPEN_TIMEOUT, wait).await {
                Ok(Ok(ws)) => ws,
                _ => {
                    app.media.forget_stream(&ticket);
                    return Err("o nó de mídia não abriu o reconhecimento de voz".into());
                }
            };
            let (mut sink, mut stream) = ws.split();
            tokio::spawn(async move {
                loop {
                    tokio::select! {
                        m = in_rx.recv() => match m {
                            Some(AsrIn::Audio(b)) => if sink.send(WsMessage::Binary(b)).await.is_err() { break },
                            Some(AsrIn::Text(t)) => if sink.send(WsMessage::Text(t.into())).await.is_err() { break },
                            None => { let _ = sink.close().await; break }
                        },
                        m = stream.next() => match m {
                            Some(Ok(WsMessage::Text(t))) => if let Ok(v) = serde_json::from_str::<Value>(t.as_str()) { if ev_tx.send(v).await.is_err() { break } },
                            Some(Ok(WsMessage::Close(_))) | None | Some(Err(_)) => break,
                            _ => {}
                        },
                    }
                }
            });
        }
    }
    Ok(Asr { tx, rx })
}

/// Gera a fala de um texto pelo caminho que houver: os pedaços de PCM (24 kHz) chegam em `rx` conforme saem.
pub async fn speak(app: &App, text: &str, speaker: &str) -> Result<mpsc::Receiver<Bytes>, String> {
    let route = route(app).ok_or("o servidor de modelos de voz não está ligado")?;
    let (tx, rx) = mpsc::channel::<Bytes>(64);
    match route {
        Route::Direct { tts, .. } => {
            let res = post_tts(&tts, text, speaker).await?;
            tokio::spawn(async move {
                let mut body = res.bytes_stream();
                while let Some(Ok(chunk)) = body.next().await {
                    if tx.send(chunk).await.is_err() {
                        break;
                    }
                }
            });
        }
        Route::Node(node) => {
            let ticket = uuid::Uuid::new_v4().simple().to_string();
            let wait = app.media.expect_stream(&ticket);
            let text: String = text.chars().take(MAX_SPEECH_CHARS).collect();
            app.media.cmd(&node, "voice.tts", json!({ "ticket": ticket, "text": text, "speaker": speaker }));
            let ws = match tokio::time::timeout(OPEN_TIMEOUT, wait).await {
                Ok(Ok(ws)) => ws,
                _ => {
                    app.media.forget_stream(&ticket);
                    return Err("o nó de mídia não gerou a voz".into());
                }
            };
            let (sink, mut stream) = ws.split();
            // Primeiro a situação do pedido, depois os bytes.
            let head = match tokio::time::timeout(Duration::from_secs(20), stream.next()).await {
                Ok(Some(Ok(WsMessage::Text(t)))) => serde_json::from_str::<Value>(t.as_str()).unwrap_or(Value::Null),
                _ => return Err("o nó de mídia não gerou a voz".into()),
            };
            if let Some(e) = head["error"].as_str() {
                return Err(e.to_string());
            }
            tokio::spawn(async move {
                let _sink = sink; // sem a metade de envio a conexão fecharia antes do fim
                while let Some(Ok(m)) = stream.next().await {
                    match m {
                        WsMessage::Binary(b) => {
                            if tx.send(b).await.is_err() {
                                break;
                            }
                        }
                        WsMessage::Close(_) => break,
                        _ => {}
                    }
                }
            });
        }
    }
    Ok(rx)
}

/// O estado do servidor de modelos para o painel: por onde, e se o ASR e o TTS respondem.
pub async fn status(app: &App) -> Value {
    match route(app) {
        None => json!({ "route": null, "asr": { "ok": false }, "tts": { "ok": false, "speakers": [] } }),
        Some(Route::Direct { asr, tts }) => {
            let mut v = probe(&asr, &tts).await;
            v["route"] = json!("direct");
            v
        }
        Some(Route::Node(node)) => {
            let mut v = app.media.request(&node, "voice.status", json!({})).await.unwrap_or_else(|e| json!({ "error": e }));
            v["route"] = json!("node");
            v["node"] = json!(app.media.node_name(&node).unwrap_or(node));
            v
        }
    }
}

/* ------------------------------------------------------------------ o nó */

/// No nó: liga o ASR desta máquina à conexão do bilhete no principal, nos dois sentidos, até um lado fechar.
pub async fn node_asr(main_ws: &str, ticket: &str, asr: &str) {
    let url = format!("{main_ws}/api/media/stream/{ticket}");
    let Ok(Ok((mut up, _))) = tokio::time::timeout(Duration::from_secs(15), crate::media::control::ws_connect(url.as_str())).await else { return };
    let local = match connect_asr(asr).await {
        Ok(ws) => ws,
        Err(e) => {
            let _ = up.send(TMsg::Text(json!({ "type": "error", "error": e }).to_string().into())).await;
            let _ = up.close(None).await;
            return;
        }
    };
    let (mut up_sink, mut up_stream) = up.split();
    let (mut asr_sink, mut asr_stream) = local.split();
    loop {
        tokio::select! {
            m = up_stream.next() => match m {
                Some(Ok(TMsg::Binary(b))) => if asr_sink.send(TMsg::Binary(b)).await.is_err() { break },
                Some(Ok(TMsg::Text(t))) => if asr_sink.send(TMsg::Text(t)).await.is_err() { break },
                Some(Ok(TMsg::Close(_))) | None | Some(Err(_)) => break,
                _ => {}
            },
            m = asr_stream.next() => match m {
                Some(Ok(TMsg::Text(t))) => if up_sink.send(TMsg::Text(t)).await.is_err() { break },
                Some(Ok(TMsg::Close(_))) | None | Some(Err(_)) => break,
                _ => {}
            },
        }
    }
    let _ = asr_sink.send(TMsg::Text(r#"{"type":"close"}"#.into())).await;
    let _ = asr_sink.close().await;
    let _ = up_sink.close().await;
}

/// No nó: gera a fala no TTS desta máquina e manda à conexão do bilhete (a situação primeiro, depois o PCM).
pub async fn node_tts(main_ws: &str, d: &Value, tts: &str) {
    let ticket = d["ticket"].as_str().unwrap_or_default();
    if ticket.is_empty() || ticket.len() > 64 {
        return;
    }
    let text = d["text"].as_str().unwrap_or_default();
    let speaker = d["speaker"].as_str().unwrap_or_default();
    let res = post_tts(tts, text, speaker).await;
    let url = format!("{main_ws}/api/media/stream/{ticket}");
    let Ok(Ok((mut up, _))) = tokio::time::timeout(Duration::from_secs(15), crate::media::control::ws_connect(url.as_str())).await else { return };
    let res = match res {
        Ok(r) => r,
        Err(e) => {
            let _ = up.send(TMsg::Text(json!({ "error": e }).to_string().into())).await;
            let _ = up.close(None).await;
            return;
        }
    };
    if up.send(TMsg::Text(json!({ "status": 200, "rate": TTS_RATE }).to_string().into())).await.is_err() {
        return;
    }
    let mut body = res.bytes_stream();
    while let Some(Ok(chunk)) = body.next().await {
        if up.send(TMsg::Binary(chunk)).await.is_err() {
            return;
        }
    }
    let _ = up.close(None).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enderecos_do_websocket() {
        assert_eq!(ws_of("http://127.0.0.1:8770"), "ws://127.0.0.1:8770");
        assert_eq!(ws_of("https://modelos.exemplo"), "wss://modelos.exemplo");
    }
}
