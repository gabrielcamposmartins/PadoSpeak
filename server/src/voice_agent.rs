//! Assistente por voz: falar com o assistente (o mesmo da janela, `crate::agent`) na janela dele ou num canal de voz.
//!
//! - **Na janela do assistente**: a pessoa liga o microfone no balão; cada fala vira um pedido e a resposta é
//!   falada ali mesmo.
//! - **No canal de voz**: um administrador do servidor liga "Assistente nos canais de voz" e escolhe a palavra de
//!   ativação. O app de quem tem acesso ao assistente manda a própria voz (só quando há fala; nunca no mudo) e,
//!   quando a pessoa diz a palavra, o resto da frase (ou a frase seguinte) vai ao assistente dela. A resposta é
//!   falada para todos da chamada. Todos veem na chamada que o assistente está ouvindo.
//!
//! As chamadas são cifradas de ponta a ponta (o servidor nunca ouve a mídia): por isso o app manda à parte só a voz
//! de quem fala com o assistente, por `/api/agent/voice/listen`. O áudio vai para o reconhecimento de voz (ASR) do
//! servidor de modelos e a resposta volta pela voz (TTS) dele (veja `crate::voice_models`); nada é gravado. A fala
//! gerada fica na memória por alguns minutos (`/api/agent/voice/speech/{id}`), só para quem pediu ou está na chamada.
use crate::agent::{self, VoiceAsk};
use crate::api::{member_perms, perm, require_perm, ApiError, AuthUser};
use crate::host::App;
use crate::models::{user_from_row, User, USER_COLS};
use crate::voice_models::{self, AsrIn};
use axum::body::{Body, Bytes};
use axum::extract::ws::{Message as WsMessage, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, watch};

type AppState = State<Arc<App>>;
type ApiResult<T> = Result<T, ApiError>;

/// Ajustes do dono (Painel → Assistente → Voz).
const SETTINGS_KEY: &str = "voice_agent";
pub const DEFAULT_WORD: &str = "assistente";
/// Depois de só a palavra de ativação, a próxima fala neste tempo vira o pedido.
const ARMED_MS: i64 = 8_000;
/// A fala gerada fica disponível por este tempo depois de pronta.
const SPEECH_TTL: Duration = Duration::from_secs(180);
/// Pedaço de áudio maior que isto é recusado (o app manda ~100 ms = 3,2 KB).
const MAX_FRAME: usize = 64 * 1024;
/// Sessões de escuta abertas ao mesmo tempo por pessoa (janela + chamada, e uma reconectando).
const MAX_SESSIONS: usize = 3;

pub fn router() -> Router<Arc<App>> {
    Router::new()
        .route("/api/agent/voice/listen", get(listen))
        .route("/api/agent/voice/speech/{id}", get(speech))
        .route("/api/agent/voice/guilds/{id}", get(guild_get).put(guild_put))
        .route("/api/agent/voice/channels/{id}/pause", axum::routing::put(channel_pause))
        .route("/api/admin/agent/voice", get(admin_get).put(admin_put))
}

/* ------------------------------------------------------------------ ajustes */

/// O que cada servidor escolhe (administradores): o assistente do servidor nos canais de voz (`enabled`) e no chat
/// com @assistente (`text`), a palavra de ativação da voz e o modo automático dele (`auto`: faz as ações sem perguntar).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GuildVoice {
    pub enabled: bool,
    pub text: bool,
    pub word: String,
    pub auto: bool,
    /// Quem não fala com o assistente neste servidor (ainda ouve as respostas na chamada).
    pub blocked: Vec<String>,
    /// O administrador que ligou o assistente do servidor: o assistente (a chave) dele vale quando o dono não tem.
    pub keeper: Option<String>,
}

impl Default for GuildVoice {
    fn default() -> Self {
        Self { enabled: false, text: false, word: DEFAULT_WORD.into(), auto: false, blocked: Vec::new(), keeper: None }
    }
}

impl GuildVoice {
    pub fn blocks(&self, user_id: &str) -> bool {
        self.blocked.iter().any(|b| b == user_id)
    }
}

fn guild_key(id: &str) -> String {
    format!("voice_agent:{id}")
}

pub async fn guild_settings(app: &App, guild_id: &str) -> GuildVoice {
    let raw = app.db.get_setting(&guild_key(guild_id)).await.ok().flatten();
    raw.and_then(|r| serde_json::from_str::<GuildVoice>(&r).ok()).unwrap_or_default()
}

/// A palavra de ativação: de 2 a 24 letras (pode ter espaço, como "ei pado").
fn clean_word(w: &str) -> Result<String, ApiError> {
    let w = w.split_whitespace().collect::<Vec<_>>().join(" ");
    let n = w.chars().count();
    if !(2..=24).contains(&n) || !w.chars().all(|c| c.is_alphabetic() || c == ' ') {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "A palavra de ativação precisa ter de 2 a 24 letras"));
    }
    Ok(w.to_lowercase())
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct AppVoice {
    /// A voz das respostas (veja `GET /tts/vozes` do servidor de modelos).
    speaker: String,
}

async fn app_settings(app: &App) -> AppVoice {
    let raw = app.db.get_setting(SETTINGS_KEY).await.ok().flatten();
    raw.and_then(|r| serde_json::from_str::<AppVoice>(&r).ok()).unwrap_or_default()
}

/* ------------------------------------------------------------------ texto */

/// Minúsculo, sem acento e sem pontuação (para achar a palavra de ativação no que o ASR escreveu).
pub fn normalize(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars().flat_map(char::to_lowercase) {
        let c = match c {
            'á' | 'à' | 'â' | 'ã' | 'ä' => 'a',
            'é' | 'è' | 'ê' | 'ë' => 'e',
            'í' | 'ì' | 'î' | 'ï' => 'i',
            'ó' | 'ò' | 'ô' | 'õ' | 'ö' => 'o',
            'ú' | 'ù' | 'û' | 'ü' => 'u',
            'ç' => 'c',
            'ñ' => 'n',
            c if c.is_alphanumeric() => c,
            _ => ' ',
        };
        out.push(c);
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Acha a palavra de ativação na fala: `Some(o resto da frase depois dela)` (vazio se ela veio sozinha) ou `None`.
pub fn after_wake(text: &str, word: &str) -> Option<String> {
    let wake: Vec<String> = normalize(word).split(' ').filter(|w| !w.is_empty()).map(str::to_string).collect();
    if wake.is_empty() {
        return None;
    }
    let words: Vec<&str> = text.split_whitespace().collect();
    let norm: Vec<String> = words.iter().map(|w| normalize(w)).collect();
    let k = wake.len();
    let at = (0..norm.len().saturating_sub(k - 1)).find(|&i| (0..k).all(|j| norm[i + j] == wake[j]))?;
    let rest = words[at + k..].join(" ");
    Some(rest.trim_start_matches(|c: char| !c.is_alphanumeric()).trim().to_string())
}

/// A resposta do assistente pronta para ser falada: sem código, links, marcação nem listas, e curta.
pub fn for_speech(text: &str) -> String {
    let mut s = String::new();
    let mut in_code = false;
    for line in text.lines() {
        let t = line.trim();
        if t.starts_with("```") {
            in_code = !in_code;
            continue;
        }
        if in_code || t.is_empty() {
            continue;
        }
        let t = t.trim_start_matches(['#', '>', '-', '*', '•']).trim();
        // "1. item" → "item"
        let t = match t.split_once(". ") {
            Some((n, rest)) if !n.is_empty() && n.len() <= 3 && n.chars().all(|c| c.is_ascii_digit()) => rest,
            _ => t,
        };
        if !s.is_empty() {
            s.push(if s.ends_with(['.', '!', '?', ':', ';']) { ' ' } else { '.' });
            if !s.ends_with(' ') {
                s.push(' ');
            }
        }
        s.push_str(t);
    }
    // [texto](link) → texto; links soltos saem
    let mut out = String::with_capacity(s.len());
    let mut rest = s.as_str();
    while let Some(i) = rest.find('[') {
        out.push_str(&rest[..i]);
        let after = &rest[i + 1..];
        match after.find("](").and_then(|j| after[j + 2..].find(')').map(|k| (j, j + 2 + k))) {
            Some((j, end)) => {
                out.push_str(&after[..j]);
                rest = &after[end + 1..];
            }
            None => {
                out.push('[');
                rest = after;
            }
        }
    }
    out.push_str(rest);
    let out: Vec<&str> = out.split_whitespace().filter(|w| !(w.starts_with("http://") || w.starts_with("https://") || w.starts_with("www."))).collect();
    let out = out.join(" ").replace(['*', '_', '`', '|'], "");
    // até ~600 letras, cortando no fim de uma frase
    const LIMIT: usize = 600;
    if out.chars().count() <= LIMIT {
        return out.trim().to_string();
    }
    let cut: String = out.chars().take(LIMIT).collect();
    match cut.rfind(['.', '!', '?']) {
        Some(i) if i > LIMIT / 3 => cut[..=i].to_string(),
        _ => format!("{}…", cut.trim_end()),
    }
}

/* ------------------------------------------------------------------ a fala gerada */

struct Speech {
    owner: String,
    /// A chamada que ouve (quem estiver nela pode buscar), ou `None` (só quem pediu).
    channel: Option<String>,
    chunks: Mutex<Vec<Bytes>>,
    /// (pedaços, terminou)
    progress: watch::Sender<(usize, bool)>,
    done_at: Mutex<Option<Instant>>,
}

static SPEECH: Mutex<Option<HashMap<String, Arc<Speech>>>> = Mutex::new(None);

/// Guarda a fala que vem do TTS e devolve o id dela (e um aviso de quando terminou, com os bytes).
fn keep_speech(owner: &str, channel: Option<&str>, mut rx: mpsc::Receiver<Bytes>) -> (String, watch::Receiver<(usize, bool)>, Arc<Speech>) {
    let id = uuid::Uuid::new_v4().simple().to_string();
    let (progress, watch_rx) = watch::channel((0usize, false));
    let sp = Arc::new(Speech { owner: owner.to_string(), channel: channel.map(str::to_string), chunks: Mutex::new(Vec::new()), progress, done_at: Mutex::new(None) });
    {
        let mut map = SPEECH.lock().unwrap();
        let map = map.get_or_insert_with(HashMap::new);
        map.retain(|_, s| s.done_at.lock().unwrap().is_none_or(|t| t.elapsed() < SPEECH_TTL));
        map.insert(id.clone(), sp.clone());
    }
    let sp2 = sp.clone();
    tokio::spawn(async move {
        while let Some(chunk) = rx.recv().await {
            let n = {
                let mut c = sp2.chunks.lock().unwrap();
                c.push(chunk);
                c.len()
            };
            sp2.progress.send_replace((n, false));
        }
        *sp2.done_at.lock().unwrap() = Some(Instant::now());
        let n = sp2.chunks.lock().unwrap().len();
        sp2.progress.send_replace((n, true));
    });
    (id, watch_rx, sp)
}

impl Speech {
    fn bytes(&self) -> usize {
        self.chunks.lock().unwrap().iter().map(Bytes::len).sum()
    }
}

/// `GET /api/agent/voice/speech/{id}`: a fala em PCM 16 bits, mono, 24 kHz, conforme é gerada.
async fn speech(State(app): AppState, AuthUser(me, _): AuthUser, Path(id): Path<String>) -> Response {
    let sp = SPEECH.lock().unwrap().as_ref().and_then(|m| m.get(&id).cloned());
    let Some(sp) = sp else { return StatusCode::NOT_FOUND.into_response() };
    let allowed = sp.owner == me.id || sp.channel.as_ref().is_some_and(|ch| app.hub.voice_of_user(&me.id).is_some_and(|(c, _)| &c == ch));
    if !allowed {
        return StatusCode::NOT_FOUND.into_response();
    }
    let rx = sp.progress.subscribe();
    let body = futures_util::stream::unfold((sp, rx, 0usize), |(sp, mut rx, i)| async move {
        loop {
            let next = sp.chunks.lock().unwrap().get(i).cloned();
            if let Some(b) = next {
                return Some((Ok::<Bytes, std::io::Error>(b), (sp, rx, i + 1)));
            }
            if rx.borrow_and_update().1 && sp.chunks.lock().unwrap().len() <= i {
                return None;
            }
            if rx.changed().await.is_err() {
                return None;
            }
        }
    });
    Response::builder()
        .header(header::CONTENT_TYPE, format!("audio/L16;rate={};channels=1", voice_models::TTS_RATE))
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::from_stream(body))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/* ------------------------------------------------------------------ eco */

/// Até quando o assistente está falando em cada chamada: o que o ASR ouvir nesse tempo pode ser a própria voz dele
/// saindo da caixa de som de alguém, então não ativa nada.
static SPEAKING: Mutex<Option<HashMap<String, i64>>> = Mutex::new(None);

fn set_speaking(channel: &str, until: i64) {
    let mut m = SPEAKING.lock().unwrap();
    let m = m.get_or_insert_with(HashMap::new);
    let now = crate::now_ms();
    m.retain(|_, t| *t > now);
    m.insert(channel.to_string(), until);
}

fn is_speaking(channel: &str) -> bool {
    SPEAKING.lock().unwrap().as_ref().and_then(|m| m.get(channel).copied()).is_some_and(|t| t > crate::now_ms())
}

/* ------------------------------------------------------------------ rotas de ajuste */

fn public(user: &User) -> Value {
    json!({ "id": user.id, "username": user.username, "displayName": user.display_name, "avatarColor": user.avatar_color, "avatarUrl": user.avatar_url })
}

/* ------------------------------------------------------------------ pausa para todos e a vez de quem chamou */

/// Chamadas em que o dono do servidor pausou o assistente para todos: canal → quem pausou (o nome).
static PAUSED: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

/// Quem pausou o assistente nesta chamada (a pausa acaba sozinha quando a chamada esvazia).
fn paused_by(app: &App, channel: &str) -> Option<String> {
    let mut m = PAUSED.lock().unwrap();
    let m = m.get_or_insert_with(HashMap::new);
    if m.contains_key(channel) && app.hub.voice_user_ids(channel).is_empty() {
        m.remove(channel);
    }
    m.get(channel).cloned()
}

/// A vez de falar com o assistente numa chamada: quem disse a palavra de ativação e até quando. Enquanto isso, o
/// assistente não ouve os outros (a voz deles nem vai para o reconhecimento).
static FLOOR: Mutex<Option<HashMap<String, (String, i64)>>> = Mutex::new(None);

/// Quem está com a vez agora (`None`: ninguém).
fn floor_of(channel: &str) -> Option<String> {
    let now = crate::now_ms();
    let mut m = FLOOR.lock().unwrap();
    let m = m.get_or_insert_with(HashMap::new);
    m.retain(|_, (_, until)| *until > now);
    m.get(channel).map(|(u, _)| u.clone())
}

/// Pega (ou estende) a vez. `false`: outra pessoa está com ela.
fn take_floor(channel: &str, user: &str, ms: i64) -> bool {
    let now = crate::now_ms();
    let mut m = FLOOR.lock().unwrap();
    let m = m.get_or_insert_with(HashMap::new);
    match m.get(channel) {
        Some((u, until)) if u != user && *until > now => false,
        _ => {
            m.insert(channel.to_string(), (user.to_string(), now + ms));
            true
        }
    }
}

fn release_floor(channel: &str, user: &str) -> bool {
    let mut m = FLOOR.lock().unwrap();
    let m = m.get_or_insert_with(HashMap::new);
    if m.get(channel).is_some_and(|(u, _)| u == user) {
        m.remove(channel);
        return true;
    }
    false
}

/* ------------------------------------------------------------------ rotas de ajuste */

async fn guild_view(app: &App, guild_id: &str, me: &User) -> Value {
    let g = guild_settings(app, guild_id).await;
    let ready = agent::server_ready(app, guild_id).await;
    let owner = agent::server_owner(app, guild_id).await.is_some_and(|o| o.id == me.id);
    let admin = member_perms(app, guild_id, &me.id).await.ok().flatten().is_some_and(|p| perm::has(p, perm::ADMIN));
    // a lista de bloqueio com os nomes, só para quem administra
    let mut blocked = Vec::new();
    if admin {
        let sql = format!("SELECT {USER_COLS} FROM users u WHERE u.id = ?1");
        for id in &g.blocked {
            if let Some(u) = app.db.query_one(&sql, [id.as_str()], user_from_row).await.ok().flatten() {
                blocked.push(public(&u));
            }
        }
    }
    json!({
        "enabled": g.enabled,
        "text": g.text,
        "word": g.word,
        "auto": g.auto,
        "admin": admin,
        "blocked": blocked,
        "blockedMe": g.blocks(&me.id),
        "keeper": ready.as_ref().ok().map(|(k, _)| crate::models::plain_text(&k.display_name)),
        "available": voice_models::route(app).is_some(),
        "ownerReady": ready.is_ok(),
        "owner": owner,
    })
}

/// `GET /api/agent/voice/guilds/{id}`: o assistente do servidor (nos canais de voz e no @assistente), para os membros.
async fn guild_get(State(app): AppState, AuthUser(me, _): AuthUser, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    if member_perms(&app, &id, &me.id).await?.is_none() {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "Servidor não encontrado"));
    }
    Ok(Json(guild_view(&app, &id, &me).await))
}

#[derive(Deserialize)]
struct GuildBody {
    enabled: Option<bool>,
    text: Option<bool>,
    word: Option<String>,
    auto: Option<bool>,
    /// A lista de bloqueio inteira (ids).
    blocked: Option<Vec<String>>,
}

/// `PUT /api/agent/voice/guilds/{id}`: só administradores do servidor.
async fn guild_put(State(app): AppState, AuthUser(me, _): AuthUser, Path(id): Path<String>, Json(body): Json<GuildBody>) -> ApiResult<Json<Value>> {
    require_perm(&app, &id, &me.id, perm::ADMIN, "Apenas administradores podem mudar o assistente do servidor").await?;
    let mut g = guild_settings(&app, &id).await;
    if let Some(on) = body.enabled {
        g.enabled = on;
    }
    if let Some(on) = body.text {
        g.text = on;
    }
    if let Some(on) = body.auto {
        g.auto = on;
    }
    // quem liga empresta o próprio assistente quando o dono não tem (e o dono continua valendo primeiro)
    if body.enabled == Some(true) || body.text == Some(true) {
        g.keeper = Some(me.id.clone());
    }
    if let Some(list) = body.blocked {
        let owner = agent::server_owner(&app, &id).await.map(|o| o.id).unwrap_or_default();
        let mut keep = Vec::new();
        for uid in list.into_iter().take(500) {
            // só membros, e nunca o dono
            if uid != owner && !keep.contains(&uid) && member_perms(&app, &id, &uid).await?.is_some() {
                keep.push(uid);
            }
        }
        g.blocked = keep;
    }
    if let Some(w) = body.word.as_deref() {
        g.word = clean_word(w)?;
    }
    app.db.set_setting(&guild_key(&id), &serde_json::to_string(&g).unwrap_or_default()).await?;
    app.hub.to_guild(&id, "agent:voice", json!({ "guildId": id, "enabled": g.enabled, "text": g.text, "word": g.word, "auto": g.auto, "blocked": g.blocked }));
    Ok(Json(guild_view(&app, &id, &me).await))
}

#[derive(Deserialize)]
struct PauseBody {
    paused: bool,
}

/// `PUT /api/agent/voice/channels/{id}/pause`: o dono do servidor pausa (ou volta) o assistente para todos da chamada.
async fn channel_pause(State(app): AppState, AuthUser(me, _): AuthUser, Path(id): Path<String>, Json(body): Json<PauseBody>) -> ApiResult<Json<Value>> {
    let guild: Option<String> = app
        .db
        .query_one("SELECT guild_id FROM channels WHERE id = ?1 AND type = 'voice'", [id.as_str()], |r| r.get::<String>(0))
        .await?;
    let Some(guild) = guild else { return Err(ApiError::new(StatusCode::NOT_FOUND, "Canal não encontrado")) };
    if !agent::server_owner(&app, &guild).await.is_some_and(|o| o.id == me.id) {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "Só o dono do servidor pausa o assistente para todos"));
    }
    let by = crate::models::plain_text(&me.display_name);
    {
        let mut m = PAUSED.lock().unwrap();
        let m = m.get_or_insert_with(HashMap::new);
        if body.paused {
            m.insert(id.clone(), by.clone());
        } else {
            m.remove(&id);
        }
    }
    if body.paused {
        FLOOR.lock().unwrap().get_or_insert_with(HashMap::new).remove(&id);
    }
    app.hub.to_users(&app.hub.voice_user_ids(&id), "agent:voice-pause", json!({ "channelId": id, "paused": body.paused, "by": by }));
    Ok(Json(json!({ "paused": body.paused })))
}

fn is_owner(me: &User) -> bool {
    me.username.to_lowercase() == crate::admin::owner_username()
}

/// `GET /api/admin/agent/voice`: o servidor de modelos (por onde, se responde, as vozes) e a voz escolhida.
async fn admin_get(State(app): AppState, AuthUser(me, _): AuthUser) -> ApiResult<Json<Value>> {
    if !crate::admin::can_view(&app, &me).await {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "Não encontrado"));
    }
    let s = app_settings(&app).await;
    let speaker = if s.speaker.is_empty() { voice_models::DEFAULT_SPEAKER.to_string() } else { s.speaker };
    Ok(Json(json!({ "status": voice_models::status(&app).await, "speaker": speaker, "owner": is_owner(&me) })))
}

#[derive(Deserialize)]
struct AdminBody {
    speaker: String,
}

async fn admin_put(State(app): AppState, AuthUser(me, _): AuthUser, Json(body): Json<AdminBody>) -> ApiResult<Json<Value>> {
    if !is_owner(&me) {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "Só o dono do app muda a voz do assistente"));
    }
    let speaker = body.speaker.trim().to_lowercase();
    if speaker.is_empty() || speaker.len() > 40 || !speaker.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "Voz inválida"));
    }
    app.db.set_setting(SETTINGS_KEY, &serde_json::to_string(&AppVoice { speaker: speaker.clone() }).unwrap_or_default()).await?;
    Ok(Json(json!({ "speaker": speaker })))
}

/* ------------------------------------------------------------------ @assistente no chat */

/// O usuário "Assistente", autor das respostas do @assistente nos canais de texto (não entra: sem senha).
pub const BOT_ID: &str = "padospeak-assistente";

async fn bot_user(app: &App) -> Option<User> {
    let sql = format!("SELECT {USER_COLS} FROM users u WHERE u.id = ?1");
    if let Some(u) = app.db.query_one(&sql, [BOT_ID], user_from_row).await.ok().flatten() {
        return Some(u);
    }
    // o @assistente, se ninguém tiver pegado antes; senão, um que ninguém consegue criar (com ponto no começo)
    for name in [DEFAULT_WORD, ".assistente"] {
        let _ = app
            .db
            .execute(
                "INSERT OR IGNORE INTO users (id, username, display_name, password_hash, avatar_color, created_at, origin) VALUES (?1, ?2, 'Assistente', '!bot', '#7b5cf0', ?3, 'bot')",
                libsql::params![BOT_ID, name, crate::now_ms()],
            )
            .await;
        if let Some(u) = app.db.query_one(&sql, [BOT_ID], user_from_row).await.ok().flatten() {
            return Some(u);
        }
    }
    None
}

/// O pedido de uma mensagem com @assistente (sem ele), ou `None` se ela não chama o assistente.
pub fn text_mention(content: &str) -> Option<String> {
    const TAG: &str = "@assistente";
    let lower = content.to_lowercase();
    // `to_lowercase` pode mudar o tamanho de letras fora do ASCII: só segue quando as posições batem
    if lower.len() != content.len() {
        return None;
    }
    let mut found = false;
    let mut out = String::with_capacity(content.len());
    let mut i = 0;
    while let Some(at) = lower[i..].find(TAG) {
        let start = i + at;
        let end = start + TAG.len();
        let next_ok = lower[end..].chars().next().is_none_or(|c| !(c.is_alphanumeric() || c == '_' || c == '.'));
        let prev_ok = lower[..start].chars().last().is_none_or(|c| !(c.is_alphanumeric() || c == '_'));
        out.push_str(&content[i..start]);
        if next_ok && prev_ok {
            found = true;
        } else {
            out.push_str(&content[start..end]);
        }
        i = end;
    }
    out.push_str(&content[i..]);
    let out = out.split_whitespace().collect::<Vec<_>>().join(" ");
    found.then(|| out.trim_matches(|c: char| c == ',' || c == ':' || c.is_whitespace()).replace(" ,", "").to_string())
}

/// Uma mensagem nova num canal de texto de servidor (veja `Hub::handle`, `message:send`): com @assistente e a opção
/// ligada no servidor, vai ao assistente do servidor, e a resposta volta como mensagem do "Assistente" no canal.
pub fn on_text_message(app: &Arc<App>, guild_id: &str, channel_id: &str, author: &User, message_id: &str, content: &str) {
    if author.id == BOT_ID {
        return;
    }
    let Some(asked) = text_mention(content) else { return };
    let (app, guild_id, channel_id, author, message_id) = (app.clone(), guild_id.to_string(), channel_id.to_string(), author.clone(), message_id.to_string());
    tokio::spawn(async move {
        let settings = guild_settings(&app, &guild_id).await;
        if !agent::enabled(&app).await || !settings.text {
            return;
        }
        let Some(bot) = bot_user(&app).await else { return };
        let reply = if settings.blocks(&author.id) {
            "Você não está liberado para usar o assistente neste servidor.".to_string()
        } else if asked.is_empty() {
            "Oi! Escreva o pedido junto com @assistente.".to_string()
        } else {
            // "digitando…" enquanto ele trabalha
            let typing = {
                let (app, g, ch, bot) = (app.clone(), guild_id.clone(), channel_id.clone(), bot.clone());
                tokio::spawn(async move {
                    loop {
                        app.hub.to_channel(&g, &ch, "typing", json!({ "channelId": ch, "user": bot }));
                        tokio::time::sleep(Duration::from_secs(4)).await;
                    }
                })
            };
            let ask = agent::ServerAsk {
                guild_id: guild_id.clone(),
                channel_id: channel_id.clone(),
                channel_name: channel_name(&app, &channel_id).await,
                voice: false,
                at: VoiceAsk::default(),
                text: asked,
            };
            let r = agent::ask_as_server(&app, &author, &ask).await;
            typing.abort();
            match r {
                Ok(t) if !t.trim().is_empty() => t,
                Ok(_) => "Pronto.".to_string(),
                Err(e) => {
                    eprintln!("assistente do servidor (@assistente): {e}");
                    COULD_NOT.to_string()
                }
            }
        };
        if let Err(e) = app.hub.post_as(&app, &guild_id, &channel_id, &bot, &reply, Some(&message_id)).await {
            eprintln!("assistente do servidor: a resposta não foi para o canal: {e}");
        }
    });
}

/* ------------------------------------------------------------------ escuta */

#[derive(Deserialize)]
struct ListenQuery {
    token: String,
    /// `window` (o balão do assistente) ou `call` (o canal de voz em que a pessoa está).
    #[serde(default)]
    mode: String,
    #[serde(default)]
    channel: String,
}

#[derive(Clone)]
enum Mode {
    Window,
    Call { channel: String, guild: String, name: String },
}

static SESSIONS: Mutex<Option<HashMap<String, usize>>> = Mutex::new(None);

struct SessionSlot(String);
impl SessionSlot {
    fn take(user_id: &str) -> Option<Self> {
        let mut m = SESSIONS.lock().unwrap();
        let n = m.get_or_insert_with(HashMap::new).entry(user_id.to_string()).or_default();
        if *n >= MAX_SESSIONS {
            return None;
        }
        *n += 1;
        Some(SessionSlot(user_id.to_string()))
    }
}
impl Drop for SessionSlot {
    fn drop(&mut self) {
        if let Some(n) = SESSIONS.lock().unwrap().as_mut().and_then(|m| m.get_mut(&self.0)) {
            *n = n.saturating_sub(1);
        }
    }
}

/// Pode ouvir esta pessoa nesta chamada agora? (o canal de voz de um servidor com o assistente ligado e o assistente
/// do dono pronto)
async fn call_ok(app: &App, user: &User, channel: &str) -> Option<(String, GuildVoice)> {
    let (ch, guild) = app.hub.voice_of_user(&user.id)?;
    if ch != channel || guild.is_empty() {
        return None;
    }
    let g = guild_settings(app, &guild).await;
    if !g.enabled || g.blocks(&user.id) || agent::server_ready(app, &guild).await.is_err() {
        return None;
    }
    Some((guild, g))
}

async fn channel_name(app: &App, channel_id: &str) -> String {
    app.db.query_one("SELECT name FROM channels WHERE id = ?1", [channel_id], |r| r.get::<String>(0)).await.ok().flatten().unwrap_or_default()
}

/// `GET /api/agent/voice/listen?token=…&mode=window|call&channel=…` (WebSocket): o app manda a voz (PCM 16 bits,
/// mono, 16 kHz, só enquanto há fala) e recebe o que foi entendido e quando o assistente responde. Na janela, só quem
/// tem o assistente; na chamada, qualquer pessoa dela (o assistente é o do dono do servidor).
async fn listen(ws: WebSocketUpgrade, Query(q): Query<ListenQuery>, State(app): AppState) -> Response {
    let user = match crate::auth::session_user(&app.db, &q.token).await {
        Ok(Some(u)) => u,
        Ok(None) => return (StatusCode::UNAUTHORIZED, "unauthorized").into_response(),
        Err(_) => return StatusCode::SERVICE_UNAVAILABLE.into_response(),
    };
    if voice_models::route(&app).is_none() {
        return (StatusCode::SERVICE_UNAVAILABLE, "O servidor de modelos de voz não está ligado").into_response();
    }
    let mode = if q.mode == "call" {
        if !agent::enabled(&app).await {
            return (StatusCode::NOT_FOUND, "O assistente não está disponível").into_response();
        }
        let Some((guild, _)) = call_ok(&app, &user, &q.channel).await else {
            return (StatusCode::FORBIDDEN, "O assistente não está ligado neste canal de voz").into_response();
        };
        Mode::Call { name: channel_name(&app, &q.channel).await, channel: q.channel.clone(), guild }
    } else {
        if user.guest || !agent::has_access_for(&app, &user).await {
            return (StatusCode::NOT_FOUND, "O assistente não está disponível").into_response();
        }
        Mode::Window
    };
    let Some(slot) = SessionSlot::take(&user.id) else {
        return (StatusCode::TOO_MANY_REQUESTS, "Escuta já aberta em outros aparelhos").into_response();
    };
    let token = q.token;
    ws.max_message_size(MAX_FRAME).on_upgrade(move |socket| async move {
        let _slot = slot;
        session(app, socket, user, token, mode).await;
    })
}

async fn send_json(sink: &mut futures_util::stream::SplitSink<WebSocket, WsMessage>, v: Value) -> bool {
    sink.send(WsMessage::Text(v.to_string().into())).await.is_ok()
}

/// Avisa a chamada de quem está com a vez (ou que ela ficou livre).
fn announce_floor(app: &App, channel: &str, holder: Option<&User>) {
    let d = match holder {
        Some(u) => json!({ "channelId": channel, "state": "floor", "by": public(u) }),
        None => json!({ "channelId": channel, "state": "free" }),
    };
    app.hub.to_users(&app.hub.voice_user_ids(channel), "agent:voice-call", d);
}

/// Avisa que a vez ficou livre depois do tempo, se ninguém a pegou nesse meio-tempo.
fn expire_floor_later(app: &Arc<App>, channel: &str) {
    let (app, channel) = (app.clone(), channel.to_string());
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(ARMED_MS as u64 + 200)).await;
        if floor_of(&channel).is_none() {
            announce_floor(&app, &channel, None);
        }
    });
}

async fn session(app: Arc<App>, socket: WebSocket, user: User, token: String, mode: Mode) {
    let (mut sink, mut stream) = socket.split();
    let mut asr = match voice_models::open_asr(&app).await {
        Ok(a) => a,
        Err(e) => {
            eprintln!("assistente por voz: não deu para abrir o reconhecimento de voz: {e}");
            let _ = send_json(&mut sink, json!({ "type": "error", "error": "Não deu para ouvir agora." })).await;
            let _ = sink.close().await;
            return;
        }
    };
    let call_channel = match &mode {
        Mode::Call { channel, .. } => Some(channel.clone()),
        Mode::Window => None,
    };
    let mut word = match &mode {
        Mode::Call { guild, .. } => guild_settings(&app, guild).await.word,
        Mode::Window => DEFAULT_WORD.to_string(),
    };
    let paused = call_channel.as_deref().and_then(|c| paused_by(&app, c));
    if !send_json(&mut sink, json!({ "type": "ready", "word": word, "paused": paused })).await {
        return;
    }
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();
    let busy = Arc::new(AtomicBool::new(false));
    let mut ctx = VoiceAsk::default();
    if let Mode::Call { channel, guild, .. } = &mode {
        ctx.guild_id = Some(guild.clone());
        ctx.channel_id = Some(channel.clone());
        ctx.page = "voice".into();
    }
    let mut armed_until = 0i64;
    let mut check = tokio::time::interval(Duration::from_secs(5));
    check.tick().await;
    // na chamada: a voz desta pessoa não conta enquanto o assistente está pausado para todos ou outra pessoa tem a vez
    let muted_here = |app: &App| match call_channel.as_deref() {
        Some(c) => paused_by(app, c).is_some() || floor_of(c).is_some_and(|u| u != user.id),
        None => false,
    };
    loop {
        tokio::select! {
            m = stream.next() => match m {
                Some(Ok(WsMessage::Binary(b))) => {
                    if !muted_here(&app) {
                        // fila cheia (o ASR atrasou): descarta, para não acumular atraso
                        let _ = asr.tx.try_send(AsrIn::Audio(b));
                    }
                }
                Some(Ok(WsMessage::Text(t))) => {
                    let v: Value = serde_json::from_str(t.as_str()).unwrap_or(Value::Null);
                    match v["type"].as_str() {
                        Some("context") => {
                            if let Ok(c) = serde_json::from_value::<VoiceAsk>(v["context"].clone()) {
                                let keep = matches!(mode, Mode::Call { .. }).then(|| (ctx.guild_id.clone(), ctx.channel_id.clone()));
                                ctx = c;
                                if let Some((g, ch)) = keep {
                                    ctx.guild_id = g;
                                    ctx.channel_id = ch;
                                    ctx.page = "voice".into();
                                }
                            }
                        }
                        Some("flush") => { let _ = asr.tx.try_send(AsrIn::Text(r#"{"type":"flush"}"#.into())); }
                        _ => {}
                    }
                }
                Some(Ok(WsMessage::Close(_))) | None | Some(Err(_)) => break,
                _ => {}
            },
            ev = asr.rx.recv() => {
                let Some(ev) = ev else {
                    let _ = send_json(&mut sink, json!({ "type": "error", "error": "O reconhecimento de voz parou." })).await;
                    break;
                };
                let ch = call_channel.as_deref();
                if muted_here(&app) || ch.is_some_and(is_speaking) {
                    continue;
                }
                match ev["type"].as_str() {
                    Some("partial") => {
                        let text = ev["text"].as_str().unwrap_or_default();
                        let woke = after_wake(text, &word).is_some();
                        if let Some(c) = ch {
                            // disse a palavra: a vez é desta pessoa até terminar o pedido
                            if woke && floor_of(c).is_none() && take_floor(c, &user.id, ARMED_MS) {
                                announce_floor(&app, c, Some(&user));
                                expire_floor_later(&app, c);
                            }
                        }
                        if ch.is_none() || armed_until > crate::now_ms() || woke {
                            let _ = send_json(&mut sink, json!({ "type": "partial", "text": text })).await;
                        }
                    }
                    Some("speech_start") => { let _ = send_json(&mut sink, json!({ "type": "speech" })).await; }
                    Some("final") => {
                        let text = ev["text"].as_str().unwrap_or_default().trim().to_string();
                        if text.is_empty() {
                            continue;
                        }
                        let now = crate::now_ms();
                        let command = match (ch, after_wake(&text, &word)) {
                            (None, Some(rest)) if rest.is_empty() => None,
                            (None, Some(rest)) => Some(rest),
                            (None, None) => Some(text.clone()),
                            (Some(c), Some(rest)) if rest.is_empty() => {
                                armed_until = now + ARMED_MS;
                                if take_floor(c, &user.id, ARMED_MS) {
                                    announce_floor(&app, c, Some(&user));
                                    expire_floor_later(&app, c);
                                }
                                let _ = send_json(&mut sink, json!({ "type": "armed" })).await;
                                None
                            }
                            (Some(_), Some(rest)) => Some(rest),
                            (Some(_), None) if armed_until > now => Some(text.clone()),
                            (Some(_), None) => None,
                        };
                        let _ = send_json(&mut sink, json!({ "type": "final", "text": text, "command": command.is_some() })).await;
                        let Some(command) = command else { continue };
                        armed_until = 0;
                        if let Some(c) = ch {
                            // o pedido terminou de ser ditado: os outros voltam a ser ouvidos
                            if release_floor(c, &user.id) {
                                announce_floor(&app, c, None);
                            }
                        }
                        if busy.swap(true, Ordering::SeqCst) {
                            let _ = send_json(&mut sink, json!({ "type": "busy" })).await;
                            continue;
                        }
                        let job = Job { app: app.clone(), user: user.clone(), token: token.clone(), mode: mode.clone(), ctx: ctx.clone(), out: out_tx.clone(), busy: busy.clone() };
                        tokio::spawn(job.run(command));
                    }
                    Some("error") => {
                        eprintln!("assistente por voz: o ASR avisou: {}", ev["error"]);
                    }
                    _ => {}
                }
            }
            out = out_rx.recv() => {
                if let Some(v) = out {
                    if !send_json(&mut sink, v).await { break }
                }
            }
            _ = check.tick() => {
                // a pessoa saiu da chamada, o assistente foi desligado ou o acesso acabou: fecha
                let ok = match &mode {
                    Mode::Call { channel, .. } => match call_ok(&app, &user, channel).await {
                        Some((_, g)) => { word = g.word; true }
                        None => false,
                    },
                    Mode::Window => agent::has_access_for(&app, &user).await,
                };
                if !ok {
                    let _ = send_json(&mut sink, json!({ "type": "closed" })).await;
                    break;
                }
            }
        }
    }
    if let Some(c) = call_channel.as_deref() {
        if release_floor(c, &user.id) {
            announce_floor(&app, c, None);
        }
    }
    let _ = sink.close().await;
}

/// Um pedido falado: o assistente responde e a resposta vira voz.
struct Job {
    app: Arc<App>,
    user: User,
    token: String,
    mode: Mode,
    ctx: VoiceAsk,
    out: mpsc::UnboundedSender<Value>,
    busy: Arc<AtomicBool>,
}

/// O que o assistente diz quando algo dá errado (a mensagem de erro não é lida).
pub const COULD_NOT: &str = "Não consegui fazer isso agora.";

impl Job {
    fn to_call(&self, d: Value) {
        if let Mode::Call { channel, .. } = &self.mode {
            let mut d = d;
            d["channelId"] = json!(channel);
            d["by"] = public(&self.user);
            self.app.hub.to_users(&self.app.hub.voice_user_ids(channel), "agent:voice-call", d);
        }
    }

    async fn run(self, command: String) {
        let _ = self.out.send(json!({ "type": "thinking", "text": command }));
        self.to_call(json!({ "state": "thinking", "ask": command }));
        let answer = match &self.mode {
            // na chamada: o assistente do dono do servidor, com o acesso de quem falou
            Mode::Call { channel, guild, name } => {
                let ask = agent::ServerAsk { guild_id: guild.clone(), channel_id: channel.clone(), channel_name: name.clone(), voice: true, at: self.ctx.clone(), text: command.clone() };
                agent::ask_as_server(&self.app, &self.user, &ask).await
            }
            Mode::Window => agent::ask_by_voice(&self.app, &self.user, &self.token, &command, &self.ctx, None).await.map(|r| {
                let t = for_speech(&r.text);
                if !r.needs_confirm {
                    t
                } else if t.is_empty() {
                    "Preciso que você confirme na janela do assistente.".to_string()
                } else {
                    format!("{t} Confirme na janela do assistente.")
                }
            }),
        };
        let (say, failed) = match answer {
            Ok(t) => (for_speech(&t), false),
            Err(e) => {
                // o erro fica no registro e, para quem pediu, na tela; a voz só diz que não conseguiu
                eprintln!("assistente por voz: {e}");
                let _ = self.out.send(json!({ "type": "failed", "detail": e }));
                (COULD_NOT.to_string(), true)
            }
        };
        let say = if say.trim().is_empty() { "Pronto.".to_string() } else { say };
        let speaker = app_settings(&self.app).await.speaker;
        let channel = match &self.mode {
            Mode::Call { channel, .. } => Some(channel.clone()),
            Mode::Window => None,
        };
        match voice_models::speak(&self.app, &say, &speaker).await {
            Ok(rx) => {
                let started = crate::now_ms();
                if let Some(ch) = &channel {
                    set_speaking(ch, started + 60_000);
                }
                let (id, mut progress, sp) = keep_speech(&self.user.id, channel.as_deref(), rx);
                let _ = self.out.send(json!({ "type": "speak", "id": id, "text": say, "call": channel.is_some(), "failed": failed }));
                self.to_call(json!({ "state": "speak", "id": id, "ask": command, "text": say, "failed": failed }));
                // terminou de gerar: a duração dá até quando a voz está tocando (o eco da caixa de som não ativa nada)
                while !progress.borrow_and_update().1 {
                    if progress.changed().await.is_err() {
                        break;
                    }
                }
                if let Some(ch) = &channel {
                    let ms = (sp.bytes() as i64) * 1000 / (2 * voice_models::TTS_RATE as i64);
                    set_speaking(ch, started + ms + 1500);
                }
            }
            Err(e) => {
                eprintln!("assistente por voz: não deu para gerar a voz: {e}");
                let _ = self.out.send(json!({ "type": "error", "error": "Não deu para gerar a voz agora.", "text": say }));
                self.to_call(json!({ "state": "error", "ask": command, "text": say }));
            }
        }
        self.busy.store(false, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normaliza_sem_acento_nem_pontuacao() {
        assert_eq!(normalize("Assistente, VOCÊ está aí?"), "assistente voce esta ai");
        assert_eq!(normalize("  Ei,   Pado! "), "ei pado");
    }

    #[test]
    fn acha_a_palavra_de_ativacao() {
        assert_eq!(after_wake("Assistente, que horas são?", "assistente").as_deref(), Some("que horas são?"));
        assert_eq!(after_wake("então, assistente toca uma música", "assistente").as_deref(), Some("toca uma música"));
        assert_eq!(after_wake("Assistente.", "assistente").as_deref(), Some(""));
        assert_eq!(after_wake("Ei, Pado, abre o canal geral", "ei pado").as_deref(), Some("abre o canal geral"));
        assert_eq!(after_wake("vamos jogar hoje?", "assistente"), None);
        assert_eq!(after_wake("assistentes sociais", "assistente"), None);
        assert_eq!(after_wake("Assistênte, oi", "assistente").as_deref(), Some("oi"));
    }

    #[test]
    fn resposta_pronta_para_falar() {
        assert_eq!(for_speech("**Pronto!** Mandei no [#geral](https://x.org/c/1)."), "Pronto! Mandei no #geral.");
        assert_eq!(for_speech("Achei:\n- um\n- dois\n\n```rust\nfn x(){}\n```\nVeja https://exemplo.com"), "Achei: um. dois. Veja");
        assert_eq!(for_speech("1. Primeiro\n2. Segundo"), "Primeiro. Segundo");
        let long = "Frase curta. ".repeat(80);
        let s = for_speech(&long);
        assert!(s.chars().count() <= 600 && s.ends_with('.'));
    }

    #[test]
    fn mencao_ao_assistente_no_chat() {
        assert_eq!(text_mention("@assistente que horas são?").as_deref(), Some("que horas são?"));
        assert_eq!(text_mention("@Assistente, resume o canal").as_deref(), Some("resume o canal"));
        assert_eq!(text_mention("resume o canal @assistente").as_deref(), Some("resume o canal"));
        assert_eq!(text_mention("@assistente").as_deref(), Some(""));
        assert_eq!(text_mention("falei com o @assistente2 ontem"), None);
        assert_eq!(text_mention("email@assistente.com"), None);
        assert_eq!(text_mention("sem menção"), None);
    }

    #[test]
    fn a_vez_de_quem_disse_a_palavra() {
        let ch = "canal-teste-vez";
        assert!(take_floor(ch, "ana", 5_000));
        assert_eq!(floor_of(ch).as_deref(), Some("ana"));
        assert!(!take_floor(ch, "bia", 5_000), "a Bia espera a Ana terminar");
        assert!(take_floor(ch, "ana", 5_000), "a Ana estende");
        assert!(!release_floor(ch, "bia"));
        assert!(release_floor(ch, "ana"));
        assert_eq!(floor_of(ch), None);
        assert!(take_floor(ch, "bia", -1));
        assert_eq!(floor_of(ch), None, "a vez vencida some");
    }

    #[test]
    fn palavra_de_ativacao_valida() {
        assert_eq!(clean_word("  Ei   Pado ").ok().as_deref(), Some("ei pado"));
        assert!(clean_word("a").is_err());
        assert!(clean_word("pado123").is_err());
        assert_eq!(clean_word("Assistente").ok().as_deref(), Some("assistente"));
    }
}
