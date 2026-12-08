//! Transcrição de áudio pelo ASR do servidor de modelos (`POST …:8770/asr/transcrever`, o arquivo inteiro de uma vez;
//! veja `crate::voice_models`): o ditado nas caixas de texto e o "Transcrever" das mensagens de voz.
//!
//! O app manda o áudio já em WAV mono de 16 kHz (ele decodifica a mensagem de voz, que é WebM/Opus ou MP4, e o
//! microfone do ditado no próprio navegador): o ASR só lê WAV, FLAC e OGG, e assim o servidor não precisa de um
//! decodificador. Dois caminhos até o ASR, como no assistente por voz:
//! - **direto**: `VOICE_ASR_URL` neste servidor;
//! - **pelo nó de mídia** que anuncia `voice`: o principal manda `voice.transcribe` com um bilhete, o nó abre daqui
//!   `/api/media/stream/{bilhete}`, recebe o WAV em pedaços (binário) até `{"type":"end"}`, transcreve na máquina
//!   dele e devolve o resultado (texto JSON) pela mesma conexão.
//!
//! Nada é guardado: o áudio só passa.
use crate::api::{ApiError, AuthUser};
use crate::host::App;
use crate::voice_models::Route;
use axum::body::Bytes;
use axum::extract::ws::Message as WsMessage;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::StatusCode;
use axum::routing::get;
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio_tungstenite::tungstenite::Message as TMsg;

type AppState = State<Arc<App>>;

/// Maior áudio aceito: 10 min (o limite da mensagem de voz) em WAV de 16 kHz, mono, 16 bits, e uma folga.
pub const MAX_WAV: usize = 10 * 60 * 16_000 * 2 + 64 * 1024;
/// Transcrições por pessoa por minuto (a GPU do servidor de modelos é uma só).
const PER_MINUTE: usize = 12;
/// Transcrições ao mesmo tempo, no app todo.
const AT_ONCE: usize = 2;
/// Tamanho de cada pedaço do WAV no caminho pelo nó.
const CHUNK: usize = 256 * 1024;
/// O ASR leva perto de 0,6 s por segundo de áudio (4 min ≈ 2,5 min): um áudio de 10 min, com a fila, até 10 min.
const TIMEOUT: Duration = Duration::from_secs(600);

static PER_USER: Mutex<Option<HashMap<String, VecDeque<i64>>>> = Mutex::new(None);
static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(AT_ONCE);

pub fn router() -> Router<Arc<App>> {
    Router::new().route("/api/transcribe", get(status).post(transcribe_route).layer(DefaultBodyLimit::max(MAX_WAV)))
}

/// `GET /api/transcribe`: o app mostra os botões de transcrever só quando o ASR está ao alcance.
async fn status(State(app): AppState, AuthUser(me, _): AuthUser) -> Json<Value> {
    Json(json!({ "available": !me.guest && crate::voice_models::route(&app).is_some(), "maxSeconds": 600 }))
}

/// Um WAV de verdade: `RIFF….WAVE`.
pub fn is_wav(b: &[u8]) -> bool {
    b.len() > 44 && &b[0..4] == b"RIFF" && &b[8..12] == b"WAVE"
}

/// `POST /api/transcribe` (corpo: WAV): `{ text }`.
async fn transcribe_route(State(app): AppState, AuthUser(me, _): AuthUser, body: Bytes) -> Result<Json<Value>, ApiError> {
    if me.guest {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "Crie uma conta para transcrever áudios"));
    }
    if !is_wav(&body) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "Mande o áudio em WAV"));
    }
    let now = crate::now_ms();
    {
        let mut m = PER_USER.lock().unwrap();
        let m = m.get_or_insert_with(HashMap::new);
        let list = m.entry(me.id.clone()).or_default();
        while list.front().is_some_and(|t| now - t >= 60_000) {
            list.pop_front();
        }
        if list.len() >= PER_MINUTE {
            return Err(ApiError::new(StatusCode::TOO_MANY_REQUESTS, "Muitas transcrições seguidas: espere um pouco"));
        }
        list.push_back(now);
        if m.len() > 5000 {
            m.retain(|_, l| l.back().is_some_and(|t| now - t < 60_000));
        }
    }
    let route = crate::voice_models::route(&app).ok_or_else(|| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "O reconhecimento de voz não está ligado agora"))?;
    let _slot = tokio::time::timeout(Duration::from_secs(60), SLOTS.acquire())
        .await
        .map_err(|_| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "O reconhecimento de voz está ocupado: tente de novo em instantes"))?
        .map_err(|_| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "O reconhecimento de voz não está disponível"))?;
    let v = tokio::time::timeout(TIMEOUT, transcribe(&app, route, body))
        .await
        .map_err(|_| "o reconhecimento de voz demorou demais".to_string())
        .and_then(|r| r)
        .map_err(|e| {
            app.logs.warn(format!("Transcrição: {e}"));
            ApiError::new(StatusCode::BAD_GATEWAY, format!("Não deu para transcrever: {e}"))
        })?;
    Ok(Json(json!({ "text": text_of(&v) })))
}

/// O texto da resposta do ASR: `text`, senão as falas juntas.
pub fn text_of(v: &Value) -> String {
    if let Some(t) = v["text"].as_str().filter(|t| !t.trim().is_empty()) {
        return t.trim().to_string();
    }
    let parts: Vec<&str> = v["utterances"].as_array().into_iter().flatten().filter_map(|u| u["text"].as_str()).map(str::trim).filter(|t| !t.is_empty()).collect();
    parts.join(" ")
}

async fn transcribe(app: &App, route: Route, wav: Bytes) -> Result<Value, String> {
    match route {
        Route::Direct { asr, .. } => post_transcribe(&asr, wav).await,
        Route::Node(node) => {
            let ticket = uuid::Uuid::new_v4().simple().to_string();
            let wait = app.media.expect_stream(&ticket);
            app.media.cmd(&node, "voice.transcribe", json!({ "ticket": ticket }));
            let ws = match tokio::time::timeout(Duration::from_secs(12), wait).await {
                Ok(Ok(ws)) => ws,
                _ => {
                    app.media.forget_stream(&ticket);
                    return Err("o nó de mídia não abriu a transcrição (ele pode estar numa versão antiga)".into());
                }
            };
            let (mut sink, mut stream) = ws.split();
            for part in wav.chunks(CHUNK) {
                sink.send(WsMessage::Binary(Bytes::copy_from_slice(part))).await.map_err(|_| "o nó de mídia caiu no meio da transcrição")?;
            }
            sink.send(WsMessage::Text(r#"{"type":"end"}"#.into())).await.map_err(|_| "o nó de mídia caiu no meio da transcrição")?;
            while let Some(m) = stream.next().await {
                match m {
                    Ok(WsMessage::Text(t)) => {
                        let v: Value = serde_json::from_str(t.as_str()).unwrap_or(Value::Null);
                        if let Some(e) = v["error"].as_str() {
                            return Err(e.to_string());
                        }
                        return Ok(v);
                    }
                    Ok(WsMessage::Close(_)) | Err(_) => break,
                    _ => {}
                }
            }
            Err("o nó de mídia fechou sem devolver a transcrição".into())
        }
    }
}

/// `POST {asr}/asr/transcrever` com o WAV (aqui ou no nó).
pub async fn post_transcribe(asr: &str, wav: Bytes) -> Result<Value, String> {
    let client = reqwest::Client::builder().connect_timeout(Duration::from_secs(5)).timeout(TIMEOUT).build().map_err(|e| e.to_string())?;
    let res = client
        .post(format!("{asr}/asr/transcrever?language=auto"))
        .header("content-type", "audio/wav")
        .body(wav)
        .send()
        .await
        .map_err(|e| format!("o reconhecimento de voz não respondeu ({e})"))?;
    let status = res.status();
    let v: Value = res.json().await.unwrap_or(Value::Null);
    if !status.is_success() {
        let why = v["detail"].as_str().or_else(|| v["error"].as_str()).unwrap_or_default();
        return Err(format!("o reconhecimento de voz recusou o áudio ({status}{}{why})", if why.is_empty() { "" } else { ": " }));
    }
    Ok(v)
}

/// No nó: recebe o WAV pela conexão do bilhete, transcreve no ASR desta máquina e devolve o resultado.
pub async fn node_transcribe(main_ws: &str, ticket: &str, asr: &str) {
    let url = format!("{main_ws}/api/media/stream/{ticket}");
    let Ok(Ok((up, _))) = tokio::time::timeout(Duration::from_secs(15), crate::media::control::ws_connect(url.as_str())).await else { return };
    let (mut sink, mut stream) = up.split();
    let mut wav = Vec::new();
    let mut ended = false;
    while let Ok(Some(m)) = tokio::time::timeout(Duration::from_secs(60), stream.next()).await {
        match m {
            Ok(TMsg::Binary(b)) => {
                if wav.len() + b.len() > MAX_WAV {
                    break;
                }
                wav.extend_from_slice(&b);
            }
            Ok(TMsg::Text(t)) if t.as_str().contains("\"end\"") => {
                ended = true;
                break;
            }
            Ok(TMsg::Close(_)) | Err(_) => break,
            _ => {}
        }
    }
    let reply = if !ended {
        json!({ "error": "o áudio não chegou inteiro ao nó de mídia" })
    } else {
        match post_transcribe(asr, Bytes::from(wav)).await {
            Ok(v) => json!({ "text": text_of(&v) }),
            Err(e) => json!({ "error": e }),
        }
    };
    let _ = sink.send(TMsg::Text(reply.to_string().into())).await;
    let _ = sink.close().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wav_e_texto() {
        let mut wav = b"RIFF\0\0\0\0WAVEfmt ".to_vec();
        wav.resize(60, 0);
        assert!(is_wav(&wav));
        assert!(!is_wav(b"OggS\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0"));
        assert_eq!(text_of(&json!({ "text": " Olá, tudo bem? " })), "Olá, tudo bem?");
        assert_eq!(text_of(&json!({ "text": "", "utterances": [{ "text": "Bom dia." }, { "text": " Tchau. " }] })), "Bom dia. Tchau.");
        assert_eq!(text_of(&json!({})), "");
    }
}
