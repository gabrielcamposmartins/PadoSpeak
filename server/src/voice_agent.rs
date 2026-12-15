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
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, VecDeque};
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
        .route("/api/agent/voice/guilds/{id}/log", get(log_get).delete(log_clear))
        .route("/api/agent/voice/guilds/{id}/heard", get(heard_get))
        .route("/api/agent/voice/guilds/{id}/history", get(history_get))
        .route("/api/agent/voice/guilds/{id}/log/{entry}", axum::routing::delete(log_remove))
        .route("/api/agent/voice/channels/{id}/pause", axum::routing::put(channel_pause))
        .route("/api/agent/voice/channels/{id}/stop-speech", post(channel_stop_speech))
        .route("/api/agent/voice/health", get(health_get))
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
    /// Filtro de palavrões: com ele ligado, um pedido com uma palavra de `banned` nem chega ao modelo.
    pub filter: bool,
    /// As palavras do filtro (minúsculas, sem acento; `*` no fim vale para o começo da palavra: "fod*").
    pub banned: Vec<String>,
    /// Sons por palavra falada: quem está na chamada fala a palavra e o som toca para todos (sem precisar da palavra
    /// de ativação).
    pub triggers: Vec<Trigger>,
    /// Músicas por voz: "toque <música>" no começo da fala busca a música (sem LLM, `crate::music::search`) e põe a
    /// primeira na fila. Ligado por padrão (vale só para quem pode pôr músicas).
    pub music_voice: bool,
    /// As palavras que pedem uma música, cada uma com o idioma da busca ("toque" em português, "play" em inglês).
    pub music_words: Vec<MusicWord>,
    /// As frases que, faladas enquanto o assistente responde, fazem ele parar de falar ("para de falar", "obrigado"…).
    pub stop_words: Vec<String>,
}

/// As frases de parar a fala de sempre (sem acento: a comparação ignora acentos e pontuação).
pub const DEFAULT_STOP_WORDS: [&str; 7] = ["para de falar", "parar de falar", "cala a boca", "obrigado", "ta bom", "ok", "beleza"];

pub fn default_stop_words() -> Vec<String> {
    DEFAULT_STOP_WORDS.iter().map(|w| w.to_string()).collect()
}

/// Uma lista de frases de parar a fala, limpa: sem acento nem pontuação, sem repetidas, até 20 frases de até 5 palavras.
pub fn clean_stop_words(list: &[String]) -> Result<Vec<String>, ApiError> {
    let bad = |m: String| ApiError::new(StatusCode::BAD_REQUEST, m);
    let mut keep: Vec<String> = Vec::new();
    for w in list {
        let n = normalize(w);
        if n.is_empty() {
            continue;
        }
        if n.chars().count() > 40 || n.split(' ').count() > 5 {
            return Err(bad(format!("“{}”: use até 5 palavras", w.trim())));
        }
        if !keep.contains(&n) {
            keep.push(n);
        }
    }
    if keep.len() > 20 {
        return Err(bad("No máximo 20 frases para parar a fala".into()));
    }
    Ok(keep)
}

/// A frase de parar que a fala é: a frase inteira ou com até duas palavras a mais ("ok, obrigado"), com ou sem a
/// palavra de ativação na frente. Uma fala de mais de uma palavra que é um pedaço do que o assistente está dizendo (o
/// eco da caixa de som voltando pelo microfone) não conta.
pub fn stop_hit(text: &str, words: &[String], wake: &str, spoken: &str) -> Option<String> {
    let heard = match after_wake(text, wake) {
        Some(rest) if !rest.is_empty() => normalize(&rest),
        _ => normalize(text),
    };
    let h: Vec<&str> = heard.split(' ').filter(|w| !w.is_empty()).collect();
    if h.is_empty() {
        return None;
    }
    if h.len() > 1 && !spoken.is_empty() && format!(" {} ", normalize(spoken)).contains(&format!(" {heard} ")) {
        return None;
    }
    for w in words {
        let n = normalize(w);
        let t: Vec<&str> = n.split(' ').filter(|x| !x.is_empty()).collect();
        if t.is_empty() || h.len() > t.len() + 2 {
            continue;
        }
        if h.windows(t.len()).any(|win| win == t.as_slice()) {
            return Some(n.clone());
        }
    }
    None
}

/// Uma palavra que pede música por voz e o idioma da busca (`pt` ou `en`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MusicWord {
    pub word: String,
    pub lang: String,
}

fn default_music_words() -> Vec<MusicWord> {
    [("toque", "pt"), ("toca", "pt"), ("play", "en")].iter().map(|(w, l)| MusicWord { word: w.to_string(), lang: l.to_string() }).collect()
}

/// Um gatilho falado: a frase que, falada na chamada, dispara um evento (tocar um som, pausar a música…), com os
/// argumentos do evento (o som, a música…). Veja `EVENTS`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Trigger {
    pub word: String,
    #[serde(default = "default_event")]
    pub event: String,
    #[serde(default)]
    pub args: BTreeMap<String, String>,
    /// O formato antigo (só sons por palavra): vira `args.sound` ao ler (`Trigger::upgrade`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sound_id: Option<String>,
}

fn default_event() -> String {
    "play_sound".into()
}

impl Trigger {
    pub fn arg(&self, key: &str) -> Option<&str> {
        self.args.get(key).map(String::as_str).filter(|v| !v.is_empty())
    }

    /// Os gatilhos guardados no formato antigo (`soundId`) viram "tocar um som".
    pub fn upgrade(mut self) -> Self {
        if let Some(id) = self.sound_id.take() {
            self.args.entry("sound".into()).or_insert(id);
        }
        self
    }
}

/// Um argumento de um evento: `sound` (um dos sons rápidos de quem cadastra), `text` (texto livre) ou `choice` (uma
/// das opções).
pub struct EventArg {
    pub key: &'static str,
    pub label: &'static str,
    pub kind: &'static str,
    pub options: &'static [(&'static str, &'static str)],
}

/// Um evento que um gatilho falado pode disparar (com as permissões de quem falou).
pub struct EventDef {
    pub id: &'static str,
    pub label: &'static str,
    pub group: &'static str,
    pub args: &'static [EventArg],
}

const NO_ARGS: &[EventArg] = &[];
const ON_OFF: &[(&str, &str)] = &[("on", "Ligar"), ("off", "Desligar")];

pub const EVENTS: &[EventDef] = &[
    EventDef { id: "play_sound", label: "Tocar um som", group: "Sons", args: &[EventArg { key: "sound", label: "Som", kind: "sound", options: &[] }] },
    EventDef { id: "play_song", label: "Pôr uma música na fila", group: "Música", args: &[EventArg { key: "song", label: "Música (nome ou link)", kind: "text", options: &[] }] },
    EventDef { id: "pause_song", label: "Pausar a música", group: "Música", args: NO_ARGS },
    EventDef { id: "resume_song", label: "Continuar a música", group: "Música", args: NO_ARGS },
    EventDef { id: "skip_song", label: "Pular para a próxima música", group: "Música", args: NO_ARGS },
    EventDef { id: "previous_song", label: "Voltar para a música anterior", group: "Música", args: NO_ARGS },
    EventDef { id: "restart_song", label: "Recomeçar a música", group: "Música", args: NO_ARGS },
    EventDef { id: "shuffle_queue", label: "Embaralhar a fila", group: "Música", args: NO_ARGS },
    EventDef { id: "clear_queue", label: "Limpar a fila", group: "Música", args: NO_ARGS },
    EventDef { id: "assistant_pause", label: "Pausar o assistente para todos", group: "Assistente", args: NO_ARGS },
    EventDef { id: "assistant_resume", label: "Voltar o assistente para todos", group: "Assistente", args: NO_ARGS },
    EventDef {
        id: "assistant_auto",
        label: "Modo automático do assistente",
        group: "Assistente",
        args: &[EventArg { key: "state", label: "Modo automático", kind: "choice", options: ON_OFF }],
    },
];

pub fn event_def(id: &str) -> Option<&'static EventDef> {
    EVENTS.iter().find(|e| e.id == id)
}

/// O catálogo de eventos, para a tela de gatilhos.
fn events_view() -> Value {
    Value::Array(
        EVENTS
            .iter()
            .map(|e| {
                let args: Vec<Value> = e
                    .args
                    .iter()
                    .map(|a| json!({ "key": a.key, "label": a.label, "kind": a.kind, "options": a.options.iter().map(|(v, l)| json!({ "value": v, "label": l })).collect::<Vec<_>>() }))
                    .collect();
                json!({ "id": e.id, "label": e.label, "group": e.group, "args": args })
            })
            .collect(),
    )
}

/// O evento de um gatilho em palavras ("Pausar a música", "Pôr uma música na fila: Evidências").
pub fn event_label(t: &Trigger) -> String {
    let Some(def) = event_def(&t.event) else { return t.event.clone() };
    let args: Vec<String> = def
        .args
        .iter()
        .filter(|a| a.kind != "sound")
        .filter_map(|a| {
            let v = t.arg(a.key)?;
            Some(a.options.iter().find(|(o, _)| *o == v).map(|(_, l)| l.to_string()).unwrap_or_else(|| v.to_string()))
        })
        .collect();
    if args.is_empty() { def.label.to_string() } else { format!("{}: {}", def.label, args.join(", ")) }
}

/// A operação da música de cada evento de controle (o mesmo caminho dos botões da aba Música).
fn music_op(event: &str) -> Option<&'static str> {
    Some(match event {
        "pause_song" => "music:pause",
        "resume_song" => "music:resume",
        "skip_song" => "music:skip",
        "previous_song" => "music:previous",
        "restart_song" => "music:restart",
        "shuffle_queue" => "music:shuffle",
        "clear_queue" => "music:clear",
        _ => return None,
    })
}

/// Palavras de baixo calão de partida (o administrador muda a lista à vontade).
pub const DEFAULT_BANNED: [&str; 34] = [
    "porra", "caralho", "krl", "crl", "merda", "bosta", "puta", "puto", "putaria", "pqp", "fdp", "vsf", "tnc", "fod*",
    "buceta", "boceta", "xoxota", "piroca", "pica", "rola", "cu", "cuzao", "arrombad*", "viado", "desgracad*",
    "filho da puta", "vai se foder", "vai tomar no cu", "cacete", "otario", "babaca", "vagabund*", "vadia", "corno",
];


impl Default for GuildVoice {
    fn default() -> Self {
        Self {
            enabled: false,
            text: false,
            word: DEFAULT_WORD.into(),
            auto: false,
            blocked: Vec::new(),
            keeper: None,
            filter: true,
            banned: DEFAULT_BANNED.iter().map(|w| w.to_string()).collect(),
            triggers: Vec::new(),
            music_voice: true,
            music_words: default_music_words(),
            stop_words: default_stop_words(),
        }
    }
}

impl GuildVoice {
    pub fn blocks(&self, user_id: &str) -> bool {
        self.blocked.iter().any(|b| b == user_id)
    }

    /// As palavras que um gatilho não pode usar: a de ativação (e "assistente") e as de música.
    pub fn reserved(&self) -> Vec<String> {
        let mut out = vec![normalize(&self.word)];
        for w in std::iter::once(DEFAULT_WORD.to_string()).chain(self.music_words.iter().map(|m| normalize(&m.word))) {
            if !out.contains(&w) {
                out.push(w);
            }
        }
        out
    }

    /// A palavra do filtro que apareceu no pedido (com o filtro ligado).
    pub fn banned_in(&self, text: &str) -> Option<String> {
        if self.filter {
            banned_in(text, &self.banned)
        } else {
            None
        }
    }
}

/// A primeira palavra (ou expressão) da lista que aparece no texto, sem ligar para maiúsculas, acentos e pontuação.
/// `*` no fim de uma palavra vale para qualquer palavra que comece assim.
pub fn banned_in(text: &str, list: &[String]) -> Option<String> {
    let words: Vec<String> = normalize(text).split(' ').filter(|w| !w.is_empty()).map(str::to_string).collect();
    for entry in list {
        let parts: Vec<String> = entry.split_whitespace().map(|p| {
            let star = p.ends_with('*');
            let n = normalize(p.trim_end_matches('*'));
            if star { format!("{n}*") } else { n }
        }).filter(|p| !p.is_empty() && p != "*").collect();
        if parts.is_empty() || parts.len() > words.len() {
            continue;
        }
        let fits = |w: &str, p: &str| match p.strip_suffix('*') {
            Some(prefix) => w.starts_with(prefix),
            None => w == p,
        };
        if (0..=words.len() - parts.len()).any(|i| parts.iter().enumerate().all(|(j, p)| fits(&words[i + j], p))) {
            return Some(entry.clone());
        }
    }
    None
}

/// Os gatilhos cuja frase aparece na fala (cada um uma vez), igual ou com o mesmo som (o reconhecimento de voz escreve
/// como ouviu: veja `sounds_like`).
pub fn trigger_hits<'a>(text: &str, triggers: &'a [Trigger]) -> Vec<&'a Trigger> {
    let words: Vec<String> = normalize(text).split(' ').filter(|w| !w.is_empty()).map(str::to_string).collect();
    let like: Vec<String> = words.iter().map(|w| sounds_like(w)).collect();
    triggers
        .iter()
        .filter(|t| {
            let parts: Vec<String> = normalize(&t.word).split(' ').filter(|w| !w.is_empty()).map(str::to_string).collect();
            let parts_like: Vec<String> = parts.iter().map(|w| sounds_like(w)).collect();
            !parts.is_empty()
                && parts.len() <= words.len()
                && (0..=words.len() - parts.len()).any(|i| (0..parts.len()).all(|j| words[i + j] == parts[j] || like[i + j] == parts_like[j]))
        })
        .collect()
}

/// A frase de um gatilho: de 2 a 40 letras (pode ter espaço), sem a palavra de ativação nem as de música.
fn clean_trigger(w: &str, g: &GuildVoice) -> Result<String, ApiError> {
    let n = normalize(w);
    let len = n.chars().count();
    if !(2..=40).contains(&len) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "A frase de um gatilho precisa ter de 2 a 40 letras"));
    }
    let reserved = g.reserved();
    if reserved.contains(&n) || n.split(' ').any(|p| reserved.iter().any(|r| r == p)) {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            format!("“{n}” usa uma palavra reservada (a palavra de ativação ou uma de música, como toque/play): escolha outra frase"),
        ));
    }
    // guarda como foi escrita (com acento, em minúsculas); o reconhecimento compara sem acento
    let shown: String = w.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase();
    let shown = shown.trim_matches(|c: char| !c.is_alphanumeric()).to_string();
    Ok(if normalize(&shown) == n { shown } else { n })
}

/// Uma palavra de música por voz: de 2 a 24 letras, sem ser a de ativação, uma de controle ou a de um som.
fn clean_music_word(w: &str, g: &GuildVoice) -> Result<String, ApiError> {
    let n = normalize(w);
    if !(2..=24).contains(&n.chars().count()) || !n.chars().all(|c| c.is_alphabetic() || c == ' ') {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "A palavra de música precisa ter de 2 a 24 letras"));
    }
    if n == normalize(&g.word) || n == DEFAULT_WORD || g.triggers.iter().any(|t| normalize(&t.word) == n || normalize(&t.word).split(' ').any(|p| p == n)) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, format!("“{n}” já é usada (palavra de ativação ou de um gatilho)")));
    }
    Ok(n)
}

/// Como a palavra soa (aproximado, para o português e o inglês falados): o reconhecimento de voz escreve "toque" como
/// "toki" ou "toky", e "play" como "plei". Já vem sem acento (`normalize`).
pub fn sounds_like(word: &str) -> String {
    let mut w = word.replace("ay", "ei").replace("ey", "ei").replace("ph", "f").replace("ch", "x").replace("sh", "x");
    w = w.replace("qu", "k").replace("ck", "k").replace('y', "i").replace('w', "u");
    // c antes de a, o, u soa k; "ke" e "ki" no fim
    let chars: Vec<char> = w.chars().collect();
    let mut out = String::new();
    for (i, c) in chars.iter().enumerate() {
        let next = chars.get(i + 1).copied();
        match c {
            'c' if !matches!(next, Some('e') | Some('i')) => out.push('k'),
            'q' => out.push('k'),
            _ => out.push(*c),
        }
    }
    // o "e" (e o "o") do fim soam "i" (e "u") no português falado
    if out.len() > 2 {
        if out.ends_with('e') {
            out.pop();
            out.push('i');
        } else if out.ends_with('o') {
            out.pop();
            out.push('u');
        }
    }
    // letras dobradas soam como uma
    let mut dedup = String::new();
    for c in out.chars() {
        if !dedup.ends_with(c) {
            dedup.push(c);
        }
    }
    dedup
}

/// Um pedido de música na fala: "toque evidências" → `("evidências", "pt")`. Só vale no começo da fala (ou logo
/// depois da palavra de ativação) e com o nome da música depois da palavra. A palavra de música vale pelo som (o
/// reconhecimento de voz escreve "toki" para "toque"; veja `sounds_like`).
pub fn music_request(text: &str, words: &[MusicWord], wake: &str) -> Option<(String, String)> {
    let orig: Vec<&str> = text.split_whitespace().collect();
    let norm: Vec<String> = orig.iter().map(|w| normalize(w)).collect();
    // as palavras só de pontuação somem no normalize: anda pelos índices das que sobram
    let idx: Vec<usize> = (0..orig.len()).filter(|&i| !norm[i].is_empty()).collect();
    let starts = |at: usize, phrase: &str| -> Option<usize> {
        let p: Vec<String> = normalize(phrase).split(' ').filter(|x| !x.is_empty()).map(str::to_string).collect();
        if p.is_empty() || at + p.len() > idx.len() {
            return None;
        }
        (0..p.len()).all(|j| norm[idx[at + j]] == p[j]).then_some(at + p.len())
    };
    // a palavra de música: igual ou com o mesmo som
    let starts_like = |at: usize, phrase: &str| -> Option<usize> {
        let p: Vec<String> = normalize(phrase).split(' ').filter(|x| !x.is_empty()).map(sounds_like).collect();
        if p.is_empty() || at + p.len() > idx.len() {
            return None;
        }
        (0..p.len()).all(|j| sounds_like(&norm[idx[at + j]]) == p[j]).then_some(at + p.len())
    };
    let first = starts(0, wake).unwrap_or(0);
    for m in words {
        if let Some(next) = starts(first, &m.word).or_else(|| starts_like(first, &m.word)) {
            let Some(&from) = idx.get(next) else { return None };
            let rest = orig[from..].join(" ");
            let rest = rest.trim_matches(|c: char| !c.is_alphanumeric()).to_string();
            if normalize(&rest).is_empty() {
                return None;
            }
            return Some((rest, if m.lang == "en" { "en".into() } else { "pt".into() }));
        }
    }
    None
}

fn guild_key(id: &str) -> String {
    format!("voice_agent:{id}")
}

pub async fn guild_settings(app: &App, guild_id: &str) -> GuildVoice {
    let raw = app.db.get_setting(&guild_key(guild_id)).await.ok().flatten();
    let mut g = raw.and_then(|r| serde_json::from_str::<GuildVoice>(&r).ok()).unwrap_or_default();
    g.triggers = std::mem::take(&mut g.triggers).into_iter().map(Trigger::upgrade).collect();
    g
}

/// Guarda os ajustes do servidor e avisa os membros.
async fn store_settings(app: &App, id: &str, g: &GuildVoice) -> Result<(), ApiError> {
    app.db.set_setting(&guild_key(id), &serde_json::to_string(g).unwrap_or_default()).await?;
    app.hub.to_guild(
        id,
        "agent:voice",
        json!({ "guildId": id, "enabled": g.enabled, "text": g.text, "word": g.word, "auto": g.auto, "blocked": g.blocked, "triggers": g.triggers.len(), "musicVoice": g.music_voice }),
    );
    Ok(())
}

/// A palavra de ativação: de 2 a 24 letras (pode ter espaço, como "ei pado").
pub(crate) fn clean_word(w: &str) -> Result<String, ApiError> {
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
/// Guarda também o id da fala e o texto (para não confundir o eco com um "para de falar").
static SPEAKING: Mutex<Option<HashMap<String, (i64, String, String)>>> = Mutex::new(None);

fn set_speaking(channel: &str, until: i64, id: &str, text: &str) {
    let mut m = SPEAKING.lock().unwrap();
    let m = m.get_or_insert_with(HashMap::new);
    let now = crate::now_ms();
    m.retain(|_, t| t.0 > now);
    m.insert(channel.to_string(), (until, id.to_string(), text.to_string()));
}

/// A fala terminou de ser gerada: o tempo certo dela (se ninguém mandou parar no meio).
fn extend_speaking(channel: &str, id: &str, until: i64) {
    if let Some(e) = SPEAKING.lock().unwrap().as_mut().and_then(|m| m.get_mut(channel)).filter(|e| e.1 == id) {
        e.0 = until;
    }
}

fn is_speaking(channel: &str) -> bool {
    SPEAKING.lock().unwrap().as_ref().and_then(|m| m.get(channel).map(|e| e.0)).is_some_and(|t| t > crate::now_ms())
}

/// O que o assistente está falando agora na chamada.
fn speaking_text(channel: &str) -> String {
    SPEAKING.lock().unwrap().as_ref().and_then(|m| m.get(channel)).filter(|e| e.0 > crate::now_ms()).map(|e| e.2.clone()).unwrap_or_default()
}

/// Para a fala do assistente na chamada, para todos (o botão de parar ou um "para de falar" de quem está nela).
fn stop_call_speech(app: &App, channel: &str, by: &User, word: Option<&str>) -> bool {
    let was = SPEAKING.lock().unwrap().as_mut().and_then(|m| m.remove(channel)).is_some_and(|e| e.0 > crate::now_ms());
    if was {
        app.hub.to_users(&app.hub.voice_user_ids(channel), "agent:voice-call", json!({ "state": "stopped", "channelId": channel, "by": public(by), "word": word }));
    }
    was
}

/// `POST /api/agent/voice/channels/{id}/stop-speech`: o botão de parar a fala, para quem está na chamada.
async fn channel_stop_speech(State(app): AppState, AuthUser(me, _): AuthUser, Path(id): Path<String>) -> ApiResult<Json<Value>> {
    let Some((ch, guild)) = app.hub.voice_of_user(&me.id) else { return Err(ApiError::new(StatusCode::FORBIDDEN, "Entre na chamada para parar o assistente")) };
    if ch != id {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "Entre na chamada para parar o assistente"));
    }
    if !guild.is_empty() && guild_settings(&app, &guild).await.blocks(&me.id) {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "Você não fala com o assistente neste servidor"));
    }
    Ok(Json(json!({ "stopped": stop_call_speech(&app, &id, &me, None) })))
}

/// `GET /api/agent/voice/health`: o que está fora do ar no servidor de modelos (LLM, ASR, TTS).
async fn health_get(State(app): AppState, AuthUser(me, _): AuthUser) -> Json<Value> {
    Json(agent::models_health(&app, &me).await)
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
    let ready = agent::server_ready(app, guild_id, true).await;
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
    // os sons por palavra (com o nome e o ícone de cada som, para a lista nas configurações)
    let mut triggers = Vec::new();
    for t in &g.triggers {
        let sound = match t.arg("sound") {
            Some(id) => crate::sounds::by_id(app, id).await,
            None => None,
        };
        triggers.push(json!({ "word": t.word, "event": t.event, "args": t.args, "label": event_label(t), "sound": sound }));
    }
    json!({
        "enabled": g.enabled,
        "text": g.text,
        "word": g.word,
        "auto": g.auto,
        "admin": admin,
        "blocked": blocked,
        "filter": g.filter,
        "banned": if admin { json!(g.banned) } else { json!([]) },
        "triggers": triggers,
        "triggerCount": g.triggers.len(),
        "events": events_view(),
        "reserved": g.reserved(),
        "musicVoice": g.music_voice,
        "musicWords": g.music_words,
        "stopWords": g.stop_words,
        "stopWordsDefault": default_stop_words(),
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
#[serde(rename_all = "camelCase")]
struct GuildBody {
    enabled: Option<bool>,
    text: Option<bool>,
    word: Option<String>,
    auto: Option<bool>,
    /// A lista de bloqueio inteira (ids).
    blocked: Option<Vec<String>>,
    filter: Option<bool>,
    /// A lista de palavras do filtro inteira.
    banned: Option<Vec<String>>,
    /// A lista de sons por palavra inteira.
    triggers: Option<Vec<Trigger>>,
    music_voice: Option<bool>,
    /// A lista de palavras de música inteira.
    music_words: Option<Vec<MusicWord>>,
    /// As frases de parar a fala (a lista inteira; vazia = as de sempre).
    stop_words: Option<Vec<String>>,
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
        let w = clean_word(w)?;
        if g.triggers.iter().any(|t| normalize(&t.word).split(' ').any(|p| p == normalize(&w)) || normalize(&t.word) == normalize(&w)) {
            return Err(ApiError::new(StatusCode::BAD_REQUEST, "Já existe um som com essa palavra: tire o som ou escolha outra palavra de ativação"));
        }
        if g.music_words.iter().any(|m| normalize(&m.word) == normalize(&w)) {
            return Err(ApiError::new(StatusCode::BAD_REQUEST, "Essa palavra pede música por voz: escolha outra palavra de ativação"));
        }
        g.word = w;
    }
    if let Some(on) = body.music_voice {
        g.music_voice = on;
    }
    if let Some(list) = body.music_words {
        if list.len() > 10 {
            return Err(ApiError::new(StatusCode::BAD_REQUEST, "No máximo 10 palavras de música"));
        }
        let mut keep: Vec<MusicWord> = Vec::new();
        for m in list {
            let word = clean_music_word(&m.word, &g)?;
            if keep.iter().any(|k| k.word == word) {
                return Err(ApiError::new(StatusCode::BAD_REQUEST, format!("A palavra “{word}” está repetida")));
            }
            keep.push(MusicWord { word, lang: if m.lang == "en" { "en".into() } else { "pt".into() } });
        }
        g.music_words = keep;
    }
    if let Some(list) = &body.stop_words {
        g.stop_words = if list.is_empty() { default_stop_words() } else { clean_stop_words(list)? };
    }
    if let Some(on) = body.filter {
        g.filter = on;
    }
    if let Some(list) = body.banned {
        let mut keep: Vec<String> = Vec::new();
        for w in list.into_iter().take(500) {
            let star = w.trim().ends_with('*');
            let n = normalize(w.trim().trim_end_matches('*'));
            if n.is_empty() || n.chars().count() > 40 {
                continue;
            }
            let n = if star { format!("{n}*") } else { n };
            if !keep.contains(&n) {
                keep.push(n);
            }
        }
        g.banned = keep;
    }
    if let Some(list) = body.triggers {
        let mut keep: Vec<Trigger> = Vec::new();
        for t in list.into_iter().take(100) {
            let t = t.upgrade();
            let word = clean_trigger(&t.word, &g)?;
            if keep.iter().any(|k| normalize(&k.word) == normalize(&word)) {
                return Err(ApiError::new(StatusCode::BAD_REQUEST, format!("A frase “{word}” está em dois gatilhos")));
            }
            let def = event_def(&t.event).ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "Escolha um evento da lista"))?;
            let mut args = BTreeMap::new();
            for a in def.args {
                let v = t.arg(a.key).map(str::trim).unwrap_or_default().to_string();
                let bad = |m: String| ApiError::new(StatusCode::BAD_REQUEST, m);
                match a.kind {
                    "sound" => {
                        // um som que já estava num gatilho continua (mesmo de outro administrador); um novo, só dos
                        // sons de quem muda
                        let known = g.triggers.iter().any(|o| o.arg("sound") == Some(v.as_str()));
                        let ok = match crate::sounds::by_id(&app, &v).await {
                            Some(sound) => known || sound.owner_id == me.id,
                            None => false,
                        };
                        if !ok {
                            return Err(bad(format!("“{word}”: escolha um dos seus sons (Sons rápidos)")));
                        }
                    }
                    "choice" => {
                        if !a.options.iter().any(|(o, _)| *o == v) {
                            return Err(bad(format!("“{word}”: escolha uma opção em {}", a.label.to_lowercase())));
                        }
                    }
                    _ => {
                        if v.is_empty() || v.chars().count() > 200 {
                            return Err(bad(format!("“{word}”: preencha {} (até 200 letras)", a.label.to_lowercase())));
                        }
                    }
                }
                args.insert(a.key.to_string(), v);
            }
            keep.push(Trigger { word, event: def.id.to_string(), args, sound_id: None });
        }
        g.triggers = keep;
    }
    store_settings(&app, &id, &g).await?;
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
    set_paused(&app, &id, &me, body.paused);
    Ok(Json(json!({ "paused": body.paused })))
}

/// Pausa (ou volta) o assistente para todos da chamada e avisa quem está nela.
fn set_paused(app: &App, channel: &str, by: &User, paused: bool) {
    let by = crate::models::plain_text(&by.display_name);
    {
        let mut m = PAUSED.lock().unwrap();
        let m = m.get_or_insert_with(HashMap::new);
        if paused {
            m.insert(channel.to_string(), by.clone());
        } else {
            m.remove(channel);
        }
    }
    if paused {
        FLOOR.lock().unwrap().get_or_insert_with(HashMap::new).remove(channel);
    }
    app.hub.to_users(&app.hub.voice_user_ids(channel), "agent:voice-pause", json!({ "channelId": channel, "paused": paused, "by": by }));
}

/* ------------------------------------------------------------------ registro das conversas */

/// Quantas conversas cada servidor guarda (as mais antigas saem) e por quanto tempo.
const LOG_KEEP: i64 = 2000;
const LOG_DAYS: i64 = 90;

/// Uma conversa com o assistente do servidor, para o registro.
pub struct LogEntry<'a> {
    pub guild_id: &'a str,
    pub channel_id: &'a str,
    pub user_id: &'a str,
    /// `voice` (na chamada) ou `text` (@assistente).
    pub source: &'a str,
    pub question: &'a str,
    pub answer: &'a str,
    pub tools: &'a [Value],
    /// `ok`, `error` ou `filtered` (uma palavra do filtro: o modelo nem foi chamado).
    pub status: &'a str,
    pub detail: Option<&'a str>,
    pub ms: i64,
}

pub async fn log_interaction(app: &App, e: LogEntry<'_>) {
    let clip = |s: &str, n: usize| s.chars().take(n).collect::<String>();
    let id = uuid::Uuid::new_v4().to_string();
    let now = crate::now_ms();
    let r = app
        .db
        .execute(
            "INSERT INTO agent_server_log (id, guild_id, channel_id, user_id, source, question, answer, tools, status, detail, ms, created_at)              VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
            libsql::params![
                id,
                e.guild_id,
                e.channel_id,
                e.user_id,
                e.source,
                clip(e.question, 4000),
                clip(e.answer, 8000),
                serde_json::to_string(e.tools).unwrap_or_else(|_| "[]".into()),
                e.status,
                e.detail.map(|d| clip(d, 1000)),
                e.ms,
                now
            ],
        )
        .await;
    if let Err(err) = r {
        eprintln!("registro do assistente do servidor: {err}");
        return;
    }
    let _ = app
        .db
        .execute(
            "DELETE FROM agent_server_log WHERE guild_id = ?1 AND (created_at < ?2 OR id IN              (SELECT id FROM agent_server_log WHERE guild_id = ?1 ORDER BY created_at DESC LIMIT -1 OFFSET ?3))",
            libsql::params![e.guild_id, now - LOG_DAYS * 86_400_000, LOG_KEEP],
        )
        .await;
    // só avisa que há conversa nova (sem o conteúdo): quem está com o registro aberto recarrega
    app.hub.to_guild(e.guild_id, "agent:server-log", json!({ "guildId": e.guild_id }));
}

#[derive(Deserialize)]
struct LogQuery {
    before: Option<i64>,
    limit: Option<i64>,
    /// `ok`, `error` ou `filtered`.
    status: Option<String>,
    user: Option<String>,
}

/// `GET /api/agent/voice/guilds/{id}/log`: as conversas com o assistente do servidor (as mais novas primeiro), para
/// os administradores do servidor.
async fn log_get(State(app): AppState, AuthUser(me, _): AuthUser, Path(id): Path<String>, Query(q): Query<LogQuery>) -> ApiResult<Json<Value>> {
    require_perm(&app, &id, &me.id, perm::ADMIN, "Apenas administradores veem o registro do assistente").await?;
    let limit = q.limit.unwrap_or(50).clamp(1, 200);
    let before = q.before.unwrap_or(i64::MAX);
    let status = q.status.filter(|s| ["ok", "error", "filtered"].contains(&s.as_str())).unwrap_or_default();
    let user = q.user.filter(|u| u.len() <= 128).unwrap_or_default();
    let rows = app
        .db
        .query_all(
            "SELECT l.id, l.channel_id, l.user_id, l.source, l.question, l.answer, l.tools, l.status, l.detail, l.ms, l.created_at,                     COALESCE(c.name, ''), COALESCE(u.display_name, ''), COALESCE(u.username, '')              FROM agent_server_log l LEFT JOIN channels c ON c.id = l.channel_id LEFT JOIN users u ON u.id = l.user_id              WHERE l.guild_id = ?1 AND l.created_at < ?2 AND (?3 = '' OR l.status = ?3) AND (?4 = '' OR l.user_id = ?4)              ORDER BY l.created_at DESC LIMIT ?5",
            libsql::params![id.as_str(), before, status.as_str(), user.as_str(), limit],
            |r| {
                Ok(json!({
                    "id": r.get::<String>(0)?,
                    "channelId": r.get::<String>(1)?,
                    "userId": r.get::<String>(2)?,
                    "source": r.get::<String>(3)?,
                    "question": r.get::<String>(4)?,
                    "answer": r.get::<String>(5)?,
                    "tools": serde_json::from_str::<Value>(&r.get::<String>(6)?).unwrap_or_else(|_| json!([])),
                    "status": r.get::<String>(7)?,
                    "detail": r.get::<Option<String>>(8)?,
                    "ms": r.get::<i64>(9)?,
                    "at": r.get::<i64>(10)?,
                    "channelName": r.get::<String>(11)?,
                    "user": { "displayName": r.get::<String>(12)?, "username": r.get::<String>(13)? },
                }))
            },
        )
        .await?;
    let more = rows.len() as i64 == limit;
    Ok(Json(json!({ "entries": rows, "more": more })))
}

/// `DELETE /api/agent/voice/guilds/{id}/log`: apaga o registro inteiro do servidor.
async fn log_clear(State(app): AppState, AuthUser(me, _): AuthUser, Path(id): Path<String>) -> ApiResult<StatusCode> {
    require_perm(&app, &id, &me.id, perm::ADMIN, "Apenas administradores mexem no registro do assistente").await?;
    app.db.execute("DELETE FROM agent_server_log WHERE guild_id = ?1", [id.as_str()]).await?;
    app.audit(crate::audit::Entry::new(&id, "agent.log_clear", &me.id));
    Ok(StatusCode::NO_CONTENT)
}

/// `DELETE /api/agent/voice/guilds/{id}/log/{entry}`: apaga uma conversa do registro.
async fn log_remove(State(app): AppState, AuthUser(me, _): AuthUser, Path((id, entry)): Path<(String, String)>) -> ApiResult<StatusCode> {
    require_perm(&app, &id, &me.id, perm::ADMIN, "Apenas administradores mexem no registro do assistente").await?;
    app.db.execute("DELETE FROM agent_server_log WHERE guild_id = ?1 AND id = ?2", [id.as_str(), entry.as_str()]).await?;
    Ok(StatusCode::NO_CONTENT)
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

/// Quem o assistente do servidor acabou de perguntar algo ("Quer que eu mande?"), por canal e pessoa, e até quando a
/// resposta dela vale sem a palavra de ativação (na chamada) ou sem @assistente (no chat). Sem isso, o "sim" se
/// perdia e a ação (mandar a mensagem, por exemplo) nunca acontecia.
static ANSWERS: Mutex<Option<HashMap<(String, String), i64>>> = Mutex::new(None);
/// Na chamada: quanto tempo depois de a fala dele acabar a resposta ainda vale.
const ANSWER_VOICE_MS: i64 = 12_000;
/// No chat: quanto tempo a próxima mensagem de quem pediu ainda é a resposta.
const ANSWER_TEXT_MS: i64 = 120_000;

/// A resposta do assistente termina numa pergunta (espera o "sim" ou o "não" de quem pediu).
pub fn asks_back(answer: &str) -> bool {
    let t = answer.trim_end();
    let tail: String = t.chars().rev().take(160).collect::<Vec<_>>().into_iter().rev().collect();
    t.ends_with('?') || tail.contains("? ")
}

fn expect_answer(channel: &str, user: &str, until: i64) {
    let now = crate::now_ms();
    let mut m = ANSWERS.lock().unwrap();
    let m = m.get_or_insert_with(HashMap::new);
    m.retain(|_, t| *t > now);
    m.insert((channel.to_string(), user.to_string()), until);
}

fn answer_open(channel: &str, user: &str) -> bool {
    ANSWERS.lock().unwrap().as_ref().and_then(|m| m.get(&(channel.to_string(), user.to_string()))).is_some_and(|t| *t > crate::now_ms())
}

/// A resposta esperada chegou: vale uma vez.
fn take_answer(channel: &str, user: &str) -> bool {
    let open = answer_open(channel, user);
    if let Some(m) = ANSWERS.lock().unwrap().as_mut() {
        m.remove(&(channel.to_string(), user.to_string()));
    }
    open
}

/// Uma mensagem nova num canal de texto de servidor (veja `Hub::handle`, `message:send`): com @assistente (ou em
/// resposta a uma mensagem dele, ou logo depois de ele perguntar algo a quem escreveu) e a opção ligada no servidor,
/// vai ao assistente do servidor, e a resposta volta como mensagem do "Assistente" no canal.
pub fn on_text_message(app: &Arc<App>, guild_id: &str, channel_id: &str, author: &User, message_id: &str, content: &str, to_bot: bool) {
    if author.id == BOT_ID {
        return;
    }
    let asked = match text_mention(content) {
        Some(a) => a,
        None if to_bot || take_answer(channel_id, &author.id) => content.split_whitespace().collect::<Vec<_>>().join(" "),
        None => return,
    };
    if let Some(m) = ANSWERS.lock().unwrap().as_mut() {
        m.remove(&(channel_id.to_string(), author.id.clone()));
    }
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
                Ok(t) if !t.trim().is_empty() => {
                    if asks_back(&t) {
                        expect_answer(&channel_id, &author.id, crate::now_ms() + ANSWER_TEXT_MS);
                    }
                    t
                }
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

/// O que a escuta da chamada faz para esta pessoa agora: levar pedidos ao assistente (`ask`), os gatilhos falados do
/// servidor (`triggers()`) e as músicas por voz (`music`).
struct CallAccess {
    guild: String,
    g: GuildVoice,
    ask: bool,
    /// Pede músicas por voz ("toque …"): ligado no servidor, módulo Música ligado e a pessoa pode pôr músicas.
    music: bool,
}

impl CallAccess {
    /// Os gatilhos falados valem para todos da chamada (cada evento confere as permissões de quem falou).
    fn triggers(&self) -> Vec<Trigger> {
        self.g.triggers.clone()
    }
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

/// Pode ouvir esta pessoa nesta chamada agora? Para o assistente: o canal de voz de um servidor com o assistente
/// ligado, o assistente do dono pronto e a pessoa fora da lista de bloqueio. Para os sons por palavra: o servidor tem
/// algum, os sons rápidos estão ligados nele e ninguém silenciou os sons desta pessoa.
async fn call_access(app: &App, user: &User, channel: &str) -> Option<CallAccess> {
    let (ch, guild) = app.hub.voice_of_user(&user.id)?;
    if ch != channel || guild.is_empty() {
        return None;
    }
    let g = guild_settings(app, &guild).await;
    let ask = agent::enabled(app).await && g.enabled && !g.blocks(&user.id) && agent::server_ready(app, &guild, true).await.is_ok();
    let triggers = !g.triggers.is_empty();
    let music = g.music_voice
        && !g.music_words.is_empty()
        && app.hub.modules().has(crate::modules::Module::Music)
        && member_perms(app, &guild, &user.id).await.ok().flatten().is_some_and(|p| perm::has(p, perm::MUSIC_ADD));
    (ask || triggers || music).then_some(CallAccess { guild, g, ask, music })
}

/* ------------------------------------------------------------------ músicas por voz */

/// Um pedido de música por voz a cada tanto, por pessoa; o mesmo pedido de novo (o reconhecimento de voz repetindo
/// a fala, ou a pessoa repetindo porque ainda não ouviu o aviso) só depois de um tempo maior.
const MUSIC_EVERY_MS: i64 = 5_000;
const MUSIC_SAME_MS: i64 = 30_000;
static MUSIC_LAST: Mutex<Option<HashMap<String, (i64, String)>>> = Mutex::new(None);

/// `Err(motivo)` quando o pedido fica de fora.
fn music_allowed(user: &str, query: &str, now: i64) -> Result<(), &'static str> {
    let q = normalize(query);
    let mut m = MUSIC_LAST.lock().unwrap();
    let m = m.get_or_insert_with(HashMap::new);
    if let Some((t, last)) = m.get(user) {
        if *last == q && now - t < MUSIC_SAME_MS {
            return Err("a mesma música foi pedida há pouco");
        }
        if now - t < MUSIC_EVERY_MS {
            return Err("outro pedido de música agora mesmo");
        }
    }
    m.insert(user.to_string(), (now, q));
    Ok(())
}

/// O título para falar: sem o que vem entre parênteses ou colchetes ("(Clipe Oficial)") nem depois de " | ".
pub fn spoken_title(title: &str) -> String {
    let mut out = String::new();
    let mut depth = 0;
    for c in title.split(" | ").next().unwrap_or(title).chars() {
        match c {
            '(' | '[' => depth += 1,
            ')' | ']' => depth = (depth - 1).max(0),
            _ if depth == 0 => out.push(c),
            _ => {}
        }
    }
    let out = out.split_whitespace().collect::<Vec<_>>().join(" ");
    let out = out.trim_matches(|c: char| c == '-' || c == '–' || c.is_whitespace()).to_string();
    if out.is_empty() { title.to_string() } else { out }
}

/// A nota da busca (`music::search::rank`) a partir da qual o primeiro resultado tem quase todos os termos pedidos.
const SURE_SCORE: f64 = 0.55;

/// "toque <música>" falado na chamada: busca (sem LLM), põe o primeiro resultado na fila e avisa por voz a todos.
fn play_by_voice(app: &Arc<App>, user: &User, channel: &str, guild: &str, query: String, lang: String) {
    let (app, user, channel, guild) = (app.clone(), user.clone(), channel.to_string(), guild.to_string());
    tokio::spawn(async move {
        let started = crate::now_ms();
        let ask = format!("{} {query}", if lang == "en" { "play" } else { "toque" });
        let mut tools = vec![json!({ "name": "music_search", "input": json!({ "query": query, "lang": lang }).to_string(), "ok": true })];
        // um link (num gatilho "pôr uma música na fila") vai direto; um nome, pela busca
        let found = if crate::music::resolve::classify(&query).is_some() {
            let hit = crate::music::search::Hit {
                source: "link".into(),
                url: query.clone(),
                title: query.clone(),
                artist: None,
                album: None,
                duration_ms: None,
                thumbnail: None,
                views: None,
                popularity: None,
                position: 0,
                score: 1.0,
            };
            Ok(crate::music::search::Found { results: vec![hit], spotify: false, errors: Vec::new() })
        } else {
            crate::music::search::search(&app, &query, &lang).await
        };
        let (say, status, detail) = match found {
            Ok(found) => match found.results.first() {
                Some(top) => match app.music.add(&channel, &guild, &user, &top.url).await {
                    Ok(v) => {
                        tools.push(json!({ "name": "music_add", "input": json!({ "url": top.url }).to_string(), "ok": true }));
                        // uma das respostas prontas (a voz já está guardada): tocando ou na fila, e se a busca achou
                        // mesmo o que foi pedido
                        let now = v["now"].as_bool().unwrap_or(false);
                        let unsure = top.source != "link" && top.score < SURE_SCORE;
                        let say = match (now, unsure) {
                            (true, false) => "Música tocando.",
                            (false, false) => "Música na fila.",
                            (true, true) => "Música tocando, mas não tenho certeza se é a certa.",
                            (false, true) => "Música na fila, mas não tenho certeza se é a certa.",
                        };
                        (say.to_string(), "ok", None)
                    }
                    Err(e) => {
                        tools.push(json!({ "name": "music_add", "input": json!({ "url": top.url }).to_string(), "ok": false, "error": e }));
                        ("Não consegui pôr a música agora.".to_string(), "error", Some(e))
                    }
                },
                None => ("Não encontrei essa música.".to_string(), "ok", None),
            },
            Err(e) => {
                tools[0]["ok"] = json!(false);
                tools[0]["error"] = json!(e);
                ("Não consegui buscar a música agora.".to_string(), "error", Some(e))
            }
        };
        speak_to_call(&app, &user, &channel, &ask, &say).await;
        log_interaction(
            &app,
            LogEntry {
                guild_id: &guild,
                channel_id: &channel,
                user_id: &user.id,
                source: "music",
                question: &ask,
                answer: &say,
                tools: &tools,
                status,
                detail: detail.as_deref(),
                ms: crate::now_ms() - started,
            },
        )
        .await;
    });
}

/// Fala um aviso curto para todos da chamada, pela voz do assistente (o mesmo caminho das respostas).
async fn speak_to_call(app: &Arc<App>, user: &User, channel: &str, ask: &str, text: &str) {
    let speaker = app_settings(app).await.speaker;
    let to_call = |d: Value| {
        let mut d = d;
        d["channelId"] = json!(channel);
        d["by"] = public(user);
        app.hub.to_users(&app.hub.voice_user_ids(channel), "agent:voice-call", d);
    };
    match voice_models::speak(app, text, &speaker).await {
        Ok(rx) => {
            let started = crate::now_ms();
            let (id, mut progress, sp) = keep_speech(&user.id, Some(channel), rx);
            set_speaking(channel, started + 60_000, &id, text);
            to_call(json!({ "state": "speak", "id": id, "ask": ask, "text": text, "failed": false }));
            while !progress.borrow_and_update().1 {
                if progress.changed().await.is_err() {
                    break;
                }
            }
            let ms = (sp.bytes() as i64) * 1000 / (2 * voice_models::TTS_RATE as i64);
            extend_speaking(channel, &id, started + ms + 1500);
        }
        Err(e) => {
            eprintln!("músicas por voz: não deu para gerar a voz: {e}");
            to_call(json!({ "state": "error", "ask": ask, "text": text }));
        }
    }
}

/* ------------------------------------------------------------------ o que o assistente ouviu */

/// Quantas leituras guardar por pessoa e por quanto tempo (só na memória).
const HEARD_KEEP: usize = 5;
const HEARD_MS: i64 = 30 * 60 * 1000;

/// Uma leitura final do reconhecimento de voz e o que ela ativou.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Heard {
    pub text: String,
    pub at: i64,
    pub channel_id: String,
    /// `{kind, detail}`: `assistant`, `armed`, `sound`, `music`, `filtered`, `ignored` ou `none`.
    pub activation: Vec<Value>,
}

/// (servidor, pessoa) → (última leitura, as leituras, a mais nova no fim).
static HEARD: Mutex<Option<HashMap<(String, String), (i64, VecDeque<Heard>)>>> = Mutex::new(None);

fn record_heard(guild: &str, user: &str, h: Heard) {
    let now = h.at;
    let mut m = HEARD.lock().unwrap();
    let m = m.get_or_insert_with(HashMap::new);
    m.retain(|_, (at, _)| now - *at < HEARD_MS);
    let e = m.entry((guild.to_string(), user.to_string())).or_insert_with(|| (now, VecDeque::new()));
    e.0 = now;
    e.1.push_back(h);
    while e.1.len() > HEARD_KEEP {
        e.1.pop_front();
    }
}

/// As leituras de uma pessoa num servidor, a mais nova primeiro.
fn heard_of(guild: &str, user: &str, now: i64) -> Vec<Heard> {
    let m = HEARD.lock().unwrap();
    m.as_ref()
        .and_then(|m| m.get(&(guild.to_string(), user.to_string())))
        .filter(|(at, _)| now - at < HEARD_MS)
        .map(|(_, l)| l.iter().rev().cloned().collect())
        .unwrap_or_default()
}

/// Quem tem leituras guardadas neste servidor.
fn heard_people(guild: &str, now: i64) -> Vec<String> {
    let m = HEARD.lock().unwrap();
    m.as_ref().map(|m| m.iter().filter(|((g, _), (at, _))| g == guild && now - at < HEARD_MS).map(|((_, u), _)| u.clone()).collect()).unwrap_or_default()
}

fn act(kind: &str, detail: Option<String>) -> Value {
    json!({ "kind": kind, "detail": detail })
}

#[derive(Deserialize)]
struct HeardQuery {
    #[serde(default)]
    user: String,
}

/// `GET /api/agent/voice/guilds/{id}/heard?user=`: as últimas leituras do reconhecimento de voz de quem pede (ou, para
/// administradores do servidor, de outra pessoa) e o que cada uma ativou.
async fn heard_get(State(app): AppState, AuthUser(me, _): AuthUser, Path(id): Path<String>, Query(q): Query<HeardQuery>) -> ApiResult<Json<Value>> {
    let Some(perms) = member_perms(&app, &id, &me.id).await? else {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "Servidor não encontrado"));
    };
    let admin = perm::has(perms, perm::ADMIN);
    let who = if q.user.is_empty() { me.id.clone() } else { q.user.clone() };
    if who != me.id && !admin {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "Só administradores veem o que o assistente ouviu dos outros"));
    }
    let now = crate::now_ms();
    let sql = format!("SELECT {USER_COLS} FROM users u WHERE u.id = ?1");
    let name = |u: Option<User>, id: &str| json!({ "id": id, "displayName": u.map(|u| crate::models::plain_text(&u.display_name)).unwrap_or_else(|| "?".into()) });
    let user = name(app.db.query_one(&sql, [who.as_str()], user_from_row).await.ok().flatten(), &who);
    let mut people = Vec::new();
    if admin {
        for uid in heard_people(&id, now) {
            let u = app.db.query_one(&sql, [uid.as_str()], user_from_row).await.ok().flatten();
            people.push(name(u, &uid));
        }
    }
    Ok(Json(json!({ "user": user, "entries": heard_of(&id, &who, now), "admin": admin, "people": people })))
}

/// Quantas conversas por voz o histórico da barra do assistente mostra.
const HISTORY_KEEP: i64 = 5;

/// `GET /api/agent/voice/guilds/{id}/history?user=`: as últimas conversas por voz com o assistente do servidor (o que
/// a pessoa pediu e o que ele respondeu, os "toque …" inclusive) de quem pede. O dono do servidor também vê as dos outros
/// (`people` lista quem tem conversas).
async fn history_get(State(app): AppState, AuthUser(me, _): AuthUser, Path(id): Path<String>, Query(q): Query<HeardQuery>) -> ApiResult<Json<Value>> {
    if member_perms(&app, &id, &me.id).await?.is_none() {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "Servidor não encontrado"));
    }
    let owner_id = app.db.query_one("SELECT owner_id FROM guilds WHERE id = ?1", [id.as_str()], |r| r.get::<String>(0)).await?.unwrap_or_default();
    let owner = owner_id == me.id;
    let who = if q.user.is_empty() { me.id.clone() } else { q.user.clone() };
    if who != me.id && !owner {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "Só o dono do servidor vê as conversas dos outros com o assistente"));
    }
    let entries = app
        .db
        .query_all(
            "SELECT id, question, answer, tools, status, source, created_at FROM agent_server_log \
             WHERE guild_id = ?1 AND user_id = ?2 AND source IN ('voice', 'music') ORDER BY created_at DESC LIMIT ?3",
            libsql::params![id.as_str(), who.as_str(), HISTORY_KEEP],
            |r| {
                let tools = serde_json::from_str::<Value>(&r.get::<String>(3)?).unwrap_or_else(|_| json!([]));
                Ok(json!({
                    "id": r.get::<String>(0)?,
                    "question": r.get::<String>(1)?,
                    "answer": r.get::<String>(2)?,
                    "tools": tools.as_array().into_iter().flatten().map(|t| json!({ "name": t["name"], "ok": t["ok"] })).collect::<Vec<_>>(),
                    "status": r.get::<String>(4)?,
                    "source": r.get::<String>(5)?,
                    "at": r.get::<i64>(6)?,
                }))
            },
        )
        .await?;
    let sql = format!("SELECT {USER_COLS} FROM users u WHERE u.id = ?1");
    let name = |u: Option<User>, id: &str| json!({ "id": id, "displayName": u.map(|u| crate::models::plain_text(&u.display_name)).unwrap_or_else(|| "?".into()) });
    let user = name(app.db.query_one(&sql, [who.as_str()], user_from_row).await.ok().flatten(), &who);
    let mut people = Vec::new();
    if owner {
        let ids = app
            .db
            .query_all(
                "SELECT user_id FROM agent_server_log WHERE guild_id = ?1 AND source IN ('voice', 'music') \
                 GROUP BY user_id ORDER BY MAX(created_at) DESC LIMIT 30",
                [id.as_str()],
                |r| r.get::<String>(0),
            )
            .await?;
        for uid in ids {
            let u = app.db.query_one(&sql, [uid.as_str()], user_from_row).await.ok().flatten();
            people.push(name(u, &uid));
        }
    }
    Ok(Json(json!({ "user": user, "entries": entries, "owner": owner, "people": people })))
}

/// Cada gatilho dispara de novo só depois de um tempo (em cada canal), para uma frase repetida não virar spam.
static TRIGGER_COOLDOWN: Mutex<Option<HashMap<(String, String), i64>>> = Mutex::new(None);

/// Um gatilho falado na chamada: roda o evento com as permissões de quem falou. O que não deu certo (sem permissão,
/// nada tocando…) aparece só para quem falou.
fn fire_trigger(app: &Arc<App>, user: &User, channel: &str, guild: &str, trigger: &Trigger) {
    let (app, user, channel, guild, t) = (app.clone(), user.clone(), channel.to_string(), guild.to_string(), trigger.clone());
    tokio::spawn(async move {
        let now = crate::now_ms();
        // a mesma frase de novo só depois de um tempo (em cada canal)
        let cooldown = match t.arg("sound") {
            Some(id) => crate::sounds::by_id(&app, id).await.map(|s| crate::sounds::cooldown_ms(s.duration_ms).min(8_000)).unwrap_or(4_000),
            None => 4_000,
        };
        {
            let mut m = TRIGGER_COOLDOWN.lock().unwrap();
            let m = m.get_or_insert_with(HashMap::new);
            m.retain(|_, until| *until > now);
            let key = (channel.clone(), t.word.clone());
            if m.get(&key).is_some_and(|until| *until > now) {
                return;
            }
            m.insert(key, now + cooldown);
        }
        let admin = || async { member_perms(&app, &guild, &user.id).await.ok().flatten().is_some_and(|p| perm::has(p, perm::ADMIN)) };
        let r: Result<(), String> = match t.event.as_str() {
            "play_sound" => {
                let sound = match t.arg("sound") {
                    Some(id) => crate::sounds::by_id(&app, id).await,
                    None => None,
                };
                if !app.hub.modules().has(crate::modules::Module::Sounds) {
                    Err("Os sons rápidos estão desligados no app".into())
                } else if !crate::sounds::guild_allows(&app, &guild).await {
                    Err("Os sons rápidos estão desligados neste servidor".into())
                } else if crate::sounds::muted_in_guild(&app, &guild, &user.id).await {
                    Err("Um administrador silenciou os seus sons rápidos neste servidor".into())
                } else if let Some(sound) = sound {
                    app.hub.to_users(
                        &app.hub.voice_user_ids(&channel),
                        "sound:play",
                        json!({ "channelId": channel, "by": user, "sound": sound, "at": now, "trigger": t.word }),
                    );
                    Ok(())
                } else {
                    Err("O som deste gatilho foi apagado".into())
                }
            }
            "play_song" => {
                let can = app.hub.modules().has(crate::modules::Module::Music)
                    && member_perms(&app, &guild, &user.id).await.ok().flatten().is_some_and(|p| perm::has(p, perm::MUSIC_ADD));
                match (can, t.arg("song")) {
                    (false, _) => Err("Você não tem permissão para pôr músicas neste servidor".into()),
                    (true, None) => Err("O gatilho não diz qual música".into()),
                    (true, Some(song)) => {
                        play_by_voice(&app, &user, &channel, &guild, song.to_string(), "pt".into());
                        Ok(())
                    }
                }
            }
            "assistant_pause" | "assistant_resume" | "assistant_auto" if !admin().await => {
                Err("Só administradores do servidor mudam o assistente da chamada".into())
            }
            "assistant_pause" | "assistant_resume" => {
                set_paused(&app, &channel, &user, t.event == "assistant_pause");
                Ok(())
            }
            "assistant_auto" => {
                let mut g = guild_settings(&app, &guild).await;
                g.auto = t.arg("state") == Some("on");
                store_settings(&app, &guild, &g).await.map_err(|_| "Não deu para salvar agora".to_string())
            }
            ev => match music_op(ev) {
                Some(op) => {
                    let v = app.hub.act_as(&app, &user, op, json!({})).await;
                    match v.get("error").and_then(Value::as_str) {
                        Some(e) => Err(e.to_string()),
                        None => Ok(()),
                    }
                }
                None => Err("Evento desconhecido".into()),
            },
        };
        let label = event_label(&t);
        if let Err(e) = &r {
            app.hub.to_user(&user.id, "agent:trigger", json!({ "ok": false, "word": t.word, "event": label, "error": e }));
        }
        app.audit(
            crate::audit::Entry::new(&guild, "voice.trigger", &user.id)
                .channel(&channel)
                .detail(json!({ "word": t.word, "event": t.event, "args": t.args, "ok": r.is_ok() })),
        );
    });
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
        let Some(access) = call_access(&app, &user, &q.channel).await else {
            return (StatusCode::FORBIDDEN, "O assistente não está ligado neste canal de voz").into_response();
        };
        Mode::Call { name: channel_name(&app, &q.channel).await, channel: q.channel.clone(), guild: access.guild }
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
    // as respostas prontas na voz do assistente (só gera as que faltam)
    voice_models::warm(&app, &app_settings(&app).await.speaker);
    let mut word = DEFAULT_WORD.to_string();
    // na chamada: leva pedidos ao assistente (`can_ask`) e/ou toca os sons por palavra (`triggers`)
    let mut can_ask = true;
    let mut triggers: Vec<Trigger> = Vec::new();
    // músicas por voz ("toque …") e os ajustes do servidor (o filtro, para o registro do que foi ouvido)
    let mut music_words: Vec<MusicWord> = Vec::new();
    let mut settings = GuildVoice::default();
    if let Mode::Call { channel, .. } = &mode {
        match call_access(&app, &user, channel).await {
            Some(a) => {
                word = a.g.word.clone();
                can_ask = a.ask;
                music_words = if a.music { a.g.music_words.clone() } else { Vec::new() };
                triggers = a.triggers();
                settings = a.g;
            }
            None => {
                let _ = send_json(&mut sink, json!({ "type": "closed" })).await;
                return;
            }
        }
    }
    // na janela: só com a palavra de ativação, se a pessoa escolheu (como no canal de voz)
    let mut wake_on = false;
    if matches!(mode, Mode::Window) {
        (wake_on, word) = agent::wake_pref(&app, &user.id).await;
    }
    // os sons que já tocaram nesta fala (o parcial e o final repetem a mesma palavra)
    let mut fired: Vec<String> = Vec::new();
    let paused = call_channel.as_deref().and_then(|c| paused_by(&app, c));
    if !send_json(&mut sink, json!({ "type": "ready", "word": word, "paused": paused, "ask": can_ask, "sounds": !triggers.is_empty(), "wake": wake_on })).await {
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
    // na janela: o app avisa quando a resposta está tocando (`speaking`); aí a voz só vale para as frases de parar
    let mut stop_words = match &mode {
        Mode::Window => agent::stop_words_pref(&app, &user.id).await,
        Mode::Call { .. } => Vec::new(),
    };
    let mut win_speaking = false;
    let mut win_spoken = String::new();
    let mut spoke_until = 0i64;
    let mut check = tokio::time::interval(Duration::from_secs(5));
    check.tick().await;
    // na chamada: a voz desta pessoa não vai ao assistente enquanto ele está pausado para todos, outra pessoa tem a vez
    // ou ela não pode pedir (os sons por palavra continuam)
    let muted_here = |app: &App, can_ask: bool| match call_channel.as_deref() {
        Some(c) => !can_ask || paused_by(app, c).is_some() || floor_of(c).is_some_and(|u| u != user.id),
        None => false,
    };
    loop {
        tokio::select! {
            m = stream.next() => match m {
                Some(Ok(WsMessage::Binary(b))) => {
                    if !muted_here(&app, can_ask) || !triggers.is_empty() || !music_words.is_empty() {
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
                        Some("speaking") => {
                            let on = v["on"] == true;
                            if win_speaking && !on {
                                spoke_until = crate::now_ms() + 2500;
                            }
                            win_speaking = on;
                        }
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
                let call_guild = match &mode {
                    Mode::Call { guild, .. } => Some(guild.clone()),
                    Mode::Window => None,
                };
                // a leitura final, na chamada: entra em "o que o assistente ouviu" com o que ela ativou
                let heard_text = ev["text"].as_str().map(str::trim).filter(|t| !t.is_empty() && ev["type"] == "final" && ch.is_some()).map(str::to_string);
                let mut acts: Vec<Value> = Vec::new();
                let note = |acts: Vec<Value>| {
                    if let (Some(t), Some(g), Some(c)) = (&heard_text, &call_guild, ch) {
                        let activation = if acts.is_empty() { vec![act("none", None)] } else { acts };
                        record_heard(g, &user.id, Heard { text: t.clone(), at: crate::now_ms(), channel_id: c.to_string(), activation });
                        // "O que o assistente ouviu" aberto recarrega na hora (o aviso não leva a fala)
                        app.hub.to_guild(g, "agent:heard", json!({ "guildId": g, "userId": user.id }));
                    }
                };
                // o que está sendo ouvido agora, para o próprio app (o "ao vivo" de "O que o assistente ouviu")
                if ch.is_some() && ev["type"] == "partial" {
                    if let Some(t) = ev["text"].as_str().filter(|t| !t.trim().is_empty()) {
                        let _ = send_json(&mut sink, json!({ "type": "live", "text": t })).await;
                    }
                }
                // na janela, com a resposta tocando: só as frases de parar contam (e um "obrigado" logo depois não vira pedido)
                if ch.is_none() && (win_speaking || spoke_until > crate::now_ms()) {
                    if ev["type"] == "final" {
                        let text = ev["text"].as_str().unwrap_or_default();
                        if let Some(w) = stop_hit(text, &stop_words, &word, &win_spoken) {
                            if win_speaking {
                                win_speaking = false;
                                spoke_until = crate::now_ms() + 2500;
                                let _ = send_json(&mut sink, json!({ "type": "stop", "word": w })).await;
                            }
                            continue;
                        }
                    }
                    if win_speaking {
                        continue;
                    }
                }
                // enquanto o assistente fala na chamada, nada conta (a voz dele volta pelos microfones), menos as
                // frases de parar a fala
                if let Some(c) = ch.filter(|c| is_speaking(c)) {
                    if let (Some(t), false) = (&heard_text, settings.blocks(&user.id)) {
                        if let Some(w) = stop_hit(t, &settings.stop_words, &word, &speaking_text(c)) {
                            stop_call_speech(&app, c, &user, Some(&w));
                            note(vec![act("stop", Some(w))]);
                            continue;
                        }
                    }
                    note(vec![act("ignored", Some("o assistente estava falando".into()))]);
                    continue;
                }
                // os sons por palavra: valem para qualquer fala, sem a palavra de ativação
                if let (Some(c), Mode::Call { guild, .. }) = (ch, &mode) {
                    if !triggers.is_empty() {
                        if let Some(text) = ev["text"].as_str().filter(|_| matches!(ev["type"].as_str(), Some("partial" | "final"))) {
                            for t in trigger_hits(text, &triggers) {
                                if !fired.contains(&t.word) {
                                    fired.push(t.word.clone());
                                    fire_trigger(&app, &user, c, guild, t);
                                }
                            }
                        }
                    }
                    if ev["type"] == "final" {
                        for w in &fired {
                            if let Some(t) = triggers.iter().find(|t| &t.word == w) {
                                acts.push(act("event", Some(format!("“{}” → {}", t.word, event_label(t)))));
                            }
                        }
                    }
                    if matches!(ev["type"].as_str(), Some("final" | "speech_start")) {
                        fired.clear();
                    }
                }
                // músicas por voz: "toque <música>" no começo da fala (ou logo depois da palavra de ativação)
                if let (Some(c), Some(g), Some(text)) = (ch, &call_guild, &heard_text) {
                    if let Some((query, lang)) = music_request(text, &music_words, &word) {
                        let why = if paused_by(&app, c).is_some() {
                            Some("o assistente estava pausado para todos")
                        } else if floor_of(c).is_some_and(|u| u != user.id) {
                            Some("outra pessoa estava com a vez")
                        } else {
                            music_allowed(&user.id, &query, crate::now_ms()).err()
                        };
                        match why {
                            Some(w) => acts.push(act("ignored", Some(format!("música: {w}")))),
                            None => {
                                acts.push(act("music", Some(query.clone())));
                                armed_until = 0;
                                if release_floor(c, &user.id) {
                                    announce_floor(&app, c, None);
                                }
                                let _ = send_json(&mut sink, json!({ "type": "final", "text": text, "command": true })).await;
                                play_by_voice(&app, &user, c, g, query, lang);
                            }
                        }
                        note(acts);
                        continue;
                    }
                }
                if muted_here(&app, can_ask) {
                    // pausado ou com a vez de outra pessoa: só conta como ignorada se chamou o assistente
                    if let (Some(c), Some(text)) = (ch, &heard_text) {
                        if can_ask && after_wake(text, &word).is_some() {
                            let why = if paused_by(&app, c).is_some() { "o assistente estava pausado para todos" } else { "outra pessoa estava com a vez" };
                            acts.push(act("ignored", Some(why.into())));
                        }
                    }
                    note(acts);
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
                        if (ch.is_none() && !wake_on) || armed_until > crate::now_ms() || woke || ch.is_some_and(|c| answer_open(c, &user.id)) {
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
                            // na janela com a palavra de ativação: como na chamada (só a palavra arma o próximo pedido)
                            (None, Some(rest)) if rest.is_empty() && wake_on => {
                                armed_until = now + ARMED_MS;
                                let _ = send_json(&mut sink, json!({ "type": "armed" })).await;
                                None
                            }
                            (None, Some(rest)) if rest.is_empty() => None,
                            (None, Some(rest)) => Some(rest),
                            (None, None) if wake_on && armed_until <= now => None,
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
                            // o assistente acabou de perguntar algo a esta pessoa: a resposta vale sem a palavra
                            (Some(c), None) if take_answer(c, &user.id) => Some(text.clone()),
                            (Some(_), None) => None,
                        };
                        // na janela, com um pedido ainda em andamento: uma frase de parar não vira outro pedido
                        if ch.is_none() && command.is_some() && busy.load(Ordering::SeqCst) && stop_hit(&text, &stop_words, &word, "").is_some() {
                            continue;
                        }
                        let _ = send_json(&mut sink, json!({ "type": "final", "text": text, "command": command.is_some() })).await;
                        match &command {
                            Some(cmd) => match settings.banned_in(cmd) {
                                Some(w) => acts.push(act("filtered", Some(w))),
                                None => acts.push(act("assistant", Some(cmd.clone()))),
                            },
                            None if armed_until > now => acts.push(act("armed", None)),
                            None => {}
                        }
                        let Some(command) = command else {
                            note(acts);
                            continue;
                        };
                        armed_until = 0;
                        if let Some(c) = ch {
                            take_answer(c, &user.id);
                            // o pedido terminou de ser ditado: os outros voltam a ser ouvidos
                            if release_floor(c, &user.id) {
                                announce_floor(&app, c, None);
                            }
                        }
                        if busy.swap(true, Ordering::SeqCst) {
                            let _ = send_json(&mut sink, json!({ "type": "busy" })).await;
                            acts.retain(|a| a["kind"] != "assistant");
                            acts.push(act("ignored", Some("o assistente ainda respondia o pedido anterior".into())));
                            note(acts);
                            continue;
                        }
                        note(acts);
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
                    if v["type"] == "speak" {
                        win_spoken = v["text"].as_str().unwrap_or_default().to_string();
                    }
                    if !send_json(&mut sink, v).await { break }
                }
            }
            _ = check.tick() => {
                // a pessoa saiu da chamada, o assistente foi desligado ou o acesso acabou: fecha
                let ok = match &mode {
                    Mode::Call { channel, .. } => match call_access(&app, &user, channel).await {
                        Some(a) => {
                            word = a.g.word.clone();
                            can_ask = a.ask;
                            music_words = if a.music { a.g.music_words.clone() } else { Vec::new() };
                            triggers = a.triggers();
                            settings = a.g;
                            true
                        }
                        None => false,
                    },
                    Mode::Window => {
                        stop_words = agent::stop_words_pref(&app, &user.id).await;
                        // a palavra de ativação mudou nas configurações: vale na hora (e o app mostra)
                        let (on, w) = agent::wake_pref(&app, &user.id).await;
                        if on != wake_on || w != word {
                            (wake_on, word) = (on, w);
                            armed_until = 0;
                            let _ = send_json(&mut sink, json!({ "type": "wake", "wake": wake_on, "word": word })).await;
                        }
                        agent::has_access_for(&app, &user).await
                    }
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
                let (id, mut progress, sp) = keep_speech(&self.user.id, channel.as_deref(), rx);
                if let Some(ch) = &channel {
                    set_speaking(ch, started + 60_000, &id, &say);
                }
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
                    extend_speaking(ch, &id, started + ms + 1500);
                    // perguntou algo ("Quer que eu mande?"): quem pediu responde sem a palavra de ativação
                    if !failed && asks_back(&say) {
                        expect_answer(ch, &self.user.id, started + ms + 1500 + ANSWER_VOICE_MS);
                    }
                }
            }
            Err(e) => {
                eprintln!("assistente por voz: não deu para gerar a voz: {e}");
                let _ = self.out.send(json!({ "type": "error", "error": "Não deu para gerar a voz agora.", "text": say }));
                self.to_call(json!({ "state": "error", "ask": command, "text": say }));
                if let (Some(ch), false) = (&channel, failed) {
                    if asks_back(&say) {
                        expect_answer(ch, &self.user.id, crate::now_ms() + ANSWER_VOICE_MS);
                    }
                }
            }
        }
        self.busy.store(false, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frases_de_parar_a_fala() {
        let w = default_stop_words();
        assert_eq!(stop_hit("Para de falar!", &w, "assistente", "").as_deref(), Some("para de falar"));
        assert_eq!(stop_hit("Tá bom, valeu", &w, "assistente", "").as_deref(), Some("ta bom"));
        assert_eq!(stop_hit("Assistente, cala a boca", &w, "assistente", "").as_deref(), Some("cala a boca"));
        assert_eq!(stop_hit("ok", &w, "assistente", "Ok, coloquei a música.").as_deref(), Some("ok"), "só a frase conta mesmo se o assistente disse");
        assert!(stop_hit("ok coloquei", &w, "assistente", "Ok, coloquei a música.").is_none(), "o eco do que ele está dizendo não conta");
        assert!(stop_hit("ok então me fala que horas são", &w, "assistente", "").is_none(), "um pedido com a frase no meio não para");
        assert!(stop_hit("bom dia", &w, "assistente", "").is_none());
        assert_eq!(clean_stop_words(&["  Tá BOM! ".into(), "ta bom".into(), "".into()]).ok(), Some(vec!["ta bom".to_string()]));
        assert!(clean_stop_words(&["um dois tres quatro cinco seis".into()]).is_err());
    }

    #[test]
    fn resposta_sem_chamar_de_novo() {
        assert!(asks_back("Vou mandar \"oi\" para o João no #geral. Posso mandar?"));
        assert!(asks_back("Quer que eu mande? Responda sim ou não."));
        assert!(!asks_back("Pronto, mandei a mensagem."));
        let (ch, u) = ("canal-resposta-teste", "pessoa-teste");
        assert!(!take_answer(ch, u), "sem pergunta, nada a responder");
        expect_answer(ch, u, crate::now_ms() + 5_000);
        assert!(answer_open(ch, u));
        assert!(!take_answer(ch, "outra-pessoa"), "só quem pediu responde");
        assert!(take_answer(ch, u));
        assert!(!take_answer(ch, u), "vale uma vez");
        expect_answer(ch, u, crate::now_ms() - 1);
        assert!(!take_answer(ch, u), "passou do prazo");
    }

    #[test]
    fn filtro_de_palavroes() {
        let list: Vec<String> = DEFAULT_BANNED.iter().map(|w| w.to_string()).collect();
        assert_eq!(banned_in("Assistente, que PORRA é essa?", &list).as_deref(), Some("porra"));
        assert_eq!(banned_in("toca aquela fodástica", &list).as_deref(), Some("fod*"), "o * vale para o começo da palavra");
        assert_eq!(banned_in("vai tomar no cu", &list).as_deref(), Some("cu"));
        assert_eq!(banned_in("que horas são em Curitiba?", &list), None, "só a palavra inteira");
        assert_eq!(banned_in("computador e cúpula", &list), None);
        let phrase = vec!["filho da puta".to_string()];
        assert!(banned_in("seu filho da... puta", &phrase).is_some());
        assert!(banned_in("filho da vizinha", &phrase).is_none());
        let mut g = GuildVoice::default();
        assert!(g.banned_in("merda").is_some());
        g.filter = false;
        assert!(g.banned_in("merda").is_none(), "desligado, nada é barrado");
    }

    fn som(word: &str, id: &str) -> Trigger {
        Trigger { word: word.into(), event: "play_sound".into(), args: BTreeMap::from([("sound".to_string(), id.to_string())]), sound_id: None }
    }

    fn evento(word: &str, event: &str) -> Trigger {
        Trigger { word: word.into(), event: event.into(), args: BTreeMap::new(), sound_id: None }
    }

    #[test]
    fn gatilhos_e_eventos() {
        let t = vec![som("suspeito", "a"), evento("parar musica", "pause_song")];
        let names = |text: &str| trigger_hits(text, &t).iter().map(|x| x.event.clone()).collect::<Vec<_>>().join(",");
        assert_eq!(names("Pode parar música aí"), "pause_song", "frase no meio da fala, sem acento");
        assert_eq!(names("parar a música"), "", "a frase inteira, na ordem");
        // o formato antigo (só sons) vira "tocar um som"
        let antigo: Trigger = serde_json::from_str(r#"{"word":"opa","soundId":"x1"}"#).unwrap();
        let antigo = antigo.upgrade();
        assert_eq!((antigo.event.as_str(), antigo.arg("sound")), ("play_sound", Some("x1")));
        assert!(serde_json::to_string(&antigo).unwrap().contains(r#""args":{"sound":"x1"}"#));
        // o rótulo do evento, com os argumentos (as opções pelo nome)
        let auto = Trigger { word: "modo auto".into(), event: "assistant_auto".into(), args: BTreeMap::from([("state".to_string(), "on".to_string())]), sound_id: None };
        assert_eq!(event_label(&auto), "Modo automático do assistente: Ligar");
        assert_eq!(event_label(&evento("x", "pause_song")), "Pausar a música");
        assert!(EVENTS.iter().all(|e| e.id == "play_sound" || e.id == "play_song" || e.id.starts_with("assistant") || music_op(e.id).is_some()), "todo evento tem quem o rode");
    }

    #[test]
    fn sons_por_palavra() {
        let t = vec![som("suspeito", "a"), som("bom dia", "b")];
        let ids = |text: &str| trigger_hits(text, &t).iter().map(|x| x.arg("sound").unwrap_or_default().to_string()).collect::<Vec<_>>().join(",");
        assert_eq!(ids("Isso é muito SUSPEITO!"), "a");
        assert_eq!(ids("bom dia, pessoal, suspeito"), "a,b");
        assert_eq!(ids("suspeitos"), "", "só a palavra inteira");
        assert_eq!(ids("bom, dia"), "b", "pontuação não importa");
        let g = GuildVoice::default();
        assert!(clean_trigger("Suspeito", &g).is_ok());
        assert_eq!(clean_trigger("Suspeito!", &g).ok().as_deref(), Some("suspeito"));
        assert_eq!(clean_trigger("  Parar   Música ", &g).ok().as_deref(), Some("parar música"), "guarda com acento");
        let pado = GuildVoice { word: "ei pado".into(), ..Default::default() };
        for bad in ["play", "Toque", "assistente", "ei pado", "toque aquela", "a"] {
            assert!(clean_trigger(bad, &pado).is_err(), "{bad} é reservada ou curta demais");
        }
        assert!(clean_trigger("parar música", &pado).is_ok(), "comandos de música são gatilhos agora");
        // sem "play" nas palavras de música, um som pode se chamar "play"
        let sem_play = GuildVoice { music_words: vec![MusicWord { word: "toque".into(), lang: "pt".into() }], ..Default::default() };
        assert!(clean_trigger("play", &sem_play).is_ok());
    }

    #[test]
    fn pedido_de_musica_falado() {
        let w = default_music_words();
        assert_eq!(music_request("Toque Evidências!", &w, "assistente"), Some(("Evidências".into(), "pt".into())));
        assert_eq!(music_request("play shape of you", &w, "assistente"), Some(("shape of you".into(), "en".into())));
        assert_eq!(music_request("Assistente, toca Tempo Perdido.", &w, "assistente"), Some(("Tempo Perdido".into(), "pt".into())));
        assert_eq!(music_request("ele toca violão muito bem", &w, "assistente"), None, "só no começo da fala");
        assert_eq!(music_request("toque", &w, "assistente"), None, "sem o nome da música");
        assert_eq!(music_request("toque...", &w, "assistente"), None);
        // o reconhecimento de voz escreve como ouviu
        assert_eq!(music_request("Toki Evidências", &w, "assistente"), Some(("Evidências".into(), "pt".into())));
        assert_eq!(music_request("Toky evidências", &w, "assistente"), Some(("evidências".into(), "pt".into())));
        assert_eq!(music_request("plei shape of you", &w, "assistente"), Some(("shape of you".into(), "en".into())));
        assert_eq!(music_request("touca de lã", &w, "assistente"), None, "som parecido não é igual");
        assert_eq!(sounds_like("toque"), sounds_like("toki"));
        assert_eq!(sounds_like("play"), sounds_like("plei"));
        assert_ne!(sounds_like("toque"), sounds_like("toca"));
        let g = GuildVoice::default();
        assert!(clean_music_word("assistente", &g).is_err());
        assert!(clean_music_word("assistente", &GuildVoice { word: "ei pado".into(), ..Default::default() }).is_err());
        assert_eq!(clean_music_word("Bota", &g).ok().as_deref(), Some("bota"));
        let com_som = GuildVoice { triggers: vec![som("suspeito", "a")], ..Default::default() };
        assert!(clean_music_word("suspeito", &com_som).is_err());
    }

    #[test]
    fn pedido_de_musica_repetido() {
        let u = "u-music-repeat";
        assert!(music_allowed(u, "Evidências", 100_000).is_ok());
        assert_eq!(music_allowed(u, "Tempo perdido", 103_000), Err("outro pedido de música agora mesmo"));
        assert_eq!(music_allowed(u, "evidencias", 120_000), Err("a mesma música foi pedida há pouco"));
        assert!(music_allowed(u, "Tempo perdido", 120_000).is_ok());
        assert!(music_allowed(u, "Evidências", 160_000).is_ok());
    }

    #[test]
    fn titulo_para_falar() {
        assert_eq!(spoken_title("Chitãozinho & Xororó - Evidências (Clipe Oficial)"), "Chitãozinho & Xororó - Evidências");
        assert_eq!(spoken_title("Shape of You [Official Video] | Ed Sheeran"), "Shape of You");
        assert_eq!(spoken_title("(Ao Vivo)"), "(Ao Vivo)");
    }

    #[test]
    fn leituras_guardadas() {
        let (g, u) = ("g-heard", "u-heard");
        for i in 0..7 {
            record_heard(g, u, Heard { text: format!("fala {i}"), at: 1_000 + i, channel_id: "c".into(), activation: vec![act("none", None)] });
        }
        let h = heard_of(g, u, 2_000);
        assert_eq!(h.len(), 5, "só as últimas 5");
        assert_eq!(h[0].text, "fala 6", "a mais nova primeiro");
        assert_eq!(heard_people(g, 2_000), vec![u.to_string()]);
        assert!(heard_of(g, u, 1_006 + HEARD_MS).is_empty(), "somem depois de 30 min");
    }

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
