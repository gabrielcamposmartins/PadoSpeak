//! Fila por canal de voz e o relógio de cada faixa.
use super::stream::{is_block_error, Audio, Clients, AUDIO_TTL};
use super::tools::{self, Tools};
use super::{Source, Track};
use crate::hub::Hub;
use crate::logs::Logs;
use crate::media::registry::Registry;
use crate::models::User;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::mpsc::UnboundedReceiver;

/// Depois de o YouTube bloquear este servidor (mesmo com token novo), as músicas vêm pelo nó de mídia
/// por este tempo (no modo automático).
const RELAY_AFTER_BLOCK: Duration = Duration::from_secs(6 * 3600);
/// O nó resolve com o yt-dlp dele, que pode levar o mesmo que aqui (várias tentativas).
const NODE_RESOLVE_TIMEOUT: Duration = Duration::from_secs(150);
/// Quanto esperar pelo nó de música que ainda não voltou (veja `music_relay`).
const NODE_WAIT: Duration = Duration::from_secs(20);

/// Tamanho máximo da fila de um canal.
pub const MAX_QUEUE: usize = 500;
/// Quantas músicas já tocadas o canal lembra (para "voltar" e para a lista de tocadas).
pub const MAX_HISTORY: usize = 30;
/// Folga entre resolver o áudio e começar a tocar, para os clientes carregarem o stream.
const START_LEAD_MS: i64 = 1200;

// ---------- Estado puro (testável sem rede) ----------

#[derive(Clone, Debug)]
pub struct Playing {
    pub track: Track,
    /// `None` enquanto o áudio está sendo resolvido.
    pub started_at: Option<i64>,
    pub paused_at: Option<i64>,
}

#[derive(Debug, Default)]
pub struct ChannelMusic {
    pub guild_id: String,
    pub queue: VecDeque<Track>,
    pub current: Option<Playing>,
    /// Últimas músicas que tocaram (a mais recente no fim).
    pub history: VecDeque<Track>,
    /// Muda a cada troca de faixa/pausa; invalida temporizadores e carregamentos antigos.
    pub generation: u64,
}

#[derive(Debug, PartialEq)]
pub enum Removed {
    FromQueue,
    Current,
    NotFound,
}

impl ChannelMusic {
    /// Passa para a próxima faixa (ou para nada); a atual vai para o histórico.
    /// Devolve a faixa que precisa ser carregada.
    pub fn advance(&mut self) -> Option<Track> {
        if let Some(p) = self.current.take() {
            self.remember(p.track);
        }
        self.advance_dropping()
    }

    /// Como `advance`, mas descarta a atual (removida da fila ou que não deu para tocar).
    pub fn advance_dropping(&mut self) -> Option<Track> {
        self.generation += 1;
        self.current = self.queue.pop_front().map(Self::fresh);
        self.current.as_ref().map(|p| p.track.clone())
    }

    /// Volta para a última música do histórico; a atual volta para o começo da fila.
    pub fn previous(&mut self) -> Option<Track> {
        let prev = self.history.pop_back()?;
        if let Some(p) = self.current.take() {
            self.queue.push_front(p.track);
        }
        self.generation += 1;
        self.current = Some(Self::fresh(prev));
        self.current.as_ref().map(|p| p.track.clone())
    }

    /// Recomeça a música atual do início (pausada continua pausada, já no começo).
    pub fn restart(&mut self, now: i64) -> bool {
        let Some(p) = &mut self.current else { return false };
        if p.started_at.is_none() {
            return false; // ainda carregando: já vai começar do início
        }
        p.started_at = Some(p.paused_at.unwrap_or(now));
        self.generation += 1;
        true
    }

    fn fresh(track: Track) -> Playing {
        Playing { track, started_at: None, paused_at: None }
    }

    fn remember(&mut self, track: Track) {
        self.history.push_back(track);
        while self.history.len() > MAX_HISTORY {
            self.history.pop_front();
        }
    }

    /// Canal de voz esvaziou: para tudo, mas lembra o que tocou.
    pub fn stop(&mut self) {
        self.queue.clear();
        if let Some(p) = self.current.take() {
            self.remember(p.track);
        }
        self.generation += 1;
    }

    /// Áudio pronto: começa a tocar daqui a `START_LEAD_MS`.
    pub fn start(&mut self, now: i64, duration_ms: Option<u64>) {
        self.generation += 1;
        if let Some(p) = &mut self.current {
            p.started_at = Some(now + START_LEAD_MS);
            p.paused_at = None;
            if p.track.duration_ms.is_none() {
                p.track.duration_ms = duration_ms;
            }
        }
    }

    pub fn pause(&mut self, now: i64) -> bool {
        match &mut self.current {
            Some(p) if p.started_at.is_some() && p.paused_at.is_none() => {
                p.paused_at = Some(now);
                self.generation += 1;
                true
            }
            _ => false,
        }
    }

    pub fn resume(&mut self, now: i64) -> bool {
        let Some(p) = &mut self.current else { return false };
        let (Some(start), Some(paused)) = (p.started_at, p.paused_at) else { return false };
        // Empurra o início para frente pelo tempo pausado: a posição continua de onde parou.
        p.started_at = Some(start + now - paused);
        p.paused_at = None;
        self.generation += 1;
        true
    }

    pub fn remove(&mut self, track_id: &str) -> Removed {
        if self.current.as_ref().is_some_and(|p| p.track.id == track_id) {
            return Removed::Current;
        }
        let before = self.queue.len();
        self.queue.retain(|t| t.id != track_id);
        if self.queue.len() < before {
            Removed::FromQueue
        } else {
            Removed::NotFound
        }
    }

    /// Leva uma faixa da fila para a posição `pos` (0 = a próxima a tocar; além do fim, vai para o fim).
    pub fn move_to(&mut self, track_id: &str, pos: usize) -> bool {
        let Some(i) = self.queue.iter().position(|t| t.id == track_id) else { return false };
        let Some(t) = self.queue.remove(i) else { return false };
        let pos = pos.min(self.queue.len());
        self.queue.insert(pos, t);
        true
    }

    /// Embaralha a fila (a que está tocando continua). `seed`: qualquer número que mude a cada vez.
    pub fn shuffle(&mut self, mut seed: u64) {
        let n = self.queue.len();
        for i in (1..n).rev() {
            // xorshift: basta para misturar uma fila de músicas
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            let j = (seed % (i as u64 + 1)) as usize;
            self.queue.swap(i, j);
        }
    }

    /// Uma faixa pelo id: a que toca, da fila ou das que já tocaram.
    pub fn find(&self, track_id: &str) -> Option<&Track> {
        self.current
            .as_ref()
            .map(|p| &p.track)
            .filter(|t| t.id == track_id)
            .or_else(|| self.queue.iter().find(|t| t.id == track_id))
            .or_else(|| self.history.iter().find(|t| t.id == track_id))
    }

    /// Quem pôs a faixa `track_id` (ou a que está tocando, sem `track_id`).
    pub fn added_by(&self, track_id: Option<&str>) -> Option<&str> {
        let current = self.current.as_ref().map(|p| &p.track);
        let track = match track_id {
            None => current,
            Some(id) => current.filter(|t| t.id == id).or_else(|| self.queue.iter().find(|t| t.id == id)),
        }?;
        track.added_by.as_ref().map(|u| u.id.as_str())
    }

    /// Quando a faixa atual termina (se estiver tocando e com duração conhecida).
    pub fn end_at(&self) -> Option<i64> {
        let p = self.current.as_ref()?;
        if p.paused_at.is_some() {
            return None;
        }
        Some(p.started_at? + p.track.duration_ms? as i64)
    }

    pub fn is_idle(&self) -> bool {
        self.current.is_none() && self.queue.is_empty()
    }

    pub fn payload(&self, channel_id: &str, now: i64) -> Value {
        json!({
            "channelId": channel_id,
            "guildId": self.guild_id,
            "serverTime": now,
            "current": self.current.as_ref().map(|p| json!({
                "track": p.track,
                "startedAt": p.started_at,
                "pausedAt": p.paused_at,
            })),
            "queue": self.queue,
            // A mais recente primeiro.
            "history": self.history.iter().rev().collect::<Vec<_>>(),
        })
    }
}

// ---------- Orquestração ----------

pub struct MusicManager {
    hub: Arc<Hub>,
    db: crate::db::Db,
    logs: Logs,
    data_dir: PathBuf,
    /// Cliente HTTP geral (Spotify, downloads de ferramentas).
    pub http: reqwest::Client,
    /// Clientes do áudio (o geral e os presos a IPv4/IPv6, para o proxy sair pela família da URL).
    clients: Clients,
    /// Nós de mídia: token do YouTube e busca da música pelo nó (veja `crate::media`).
    media: OnceLock<Arc<Registry>>,
    /// Quando o YouTube bloqueou este servidor pela última vez.
    blocked_at: Mutex<Option<Instant>>,
    cookies: (String, String),
    tools: tokio::sync::Mutex<Option<Tools>>,
    channels: Mutex<HashMap<String, ChannelMusic>>,
    audio: Mutex<HashMap<String, Audio>>,
    /// Uma resolução por faixa de cada vez (o carregamento e o proxy podem pedir ao mesmo tempo).
    resolving: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

impl MusicManager {
    /// `cookies`: (arquivo cookies.txt, navegador) configurados pelo host para o YouTube.
    pub fn new(
        hub: Arc<Hub>,
        db: crate::db::Db,
        logs: Logs,
        data_dir: PathBuf,
        cookies: (String, String),
        voice_empty: UnboundedReceiver<String>,
    ) -> Arc<Self> {
        let clients = Clients::default();
        let me = Arc::new(Self {
            hub,
            db,
            logs,
            data_dir,
            http: clients.any.clone(),
            clients,
            media: OnceLock::new(),
            blocked_at: Mutex::new(None),
            cookies,
            tools: tokio::sync::Mutex::new(None),
            channels: Mutex::new(HashMap::new()),
            audio: Mutex::new(HashMap::new()),
            resolving: Mutex::new(HashMap::new()),
        });
        me.clone().listen_voice_empty(voice_empty);
        me
    }

    /// Prepara yt-dlp/runtime JS em segundo plano assim que o servidor sobe.
    pub fn warm_up(self: &Arc<Self>) {
        let me = self.clone();
        tokio::spawn(async move {
            let _ = me.tools().await;
        });
    }

    /// Cliente HTTP adequado à URL do áudio (mesma família de IP com que ela foi gerada).
    pub fn http_for(&self, url: &str) -> &reqwest::Client {
        self.clients.for_url(url)
    }

    /// Liga os nós de mídia (token e busca pelo nó).
    pub fn set_media(&self, media: Arc<Registry>) {
        let _ = self.media.set(media);
    }

    /// De onde vem o áudio de uma faixa que está em alguma fila.
    pub fn source_of(&self, track_id: &str) -> Option<Source> {
        let channels = self.channels.lock().unwrap();
        channels.values().find_map(|c| {
            c.current.iter().map(|p| &p.track).chain(c.queue.iter()).chain(c.history.iter()).find(|t| t.id == track_id).map(|t| t.source.clone())
        })
    }

    async fn tools(&self) -> Result<Tools, String> {
        let mut guard = self.tools.lock().await;
        if let Some(t) = guard.as_ref() {
            return Ok(t.clone());
        }
        match tools::provision(&self.http, &self.data_dir, &self.logs).await {
            Ok(mut t) => {
                t.set_cookies(&self.cookies.0, &self.cookies.1);
                *guard = Some(t.clone());
                Ok(t)
            }
            Err(e) => {
                self.logs.error(format!("Música indisponível: {e}"));
                Err(e)
            }
        }
    }

    /// Canal de voz esvaziou: a música para e a fila é descartada.
    fn listen_voice_empty(self: Arc<Self>, mut rx: UnboundedReceiver<String>) {
        let shutdown = self.hub.shutdown.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    msg = rx.recv() => match msg {
                        Some(channel_id) => self.clear(&channel_id),
                        None => break,
                    },
                    _ = shutdown.cancelled() => break,
                }
            }
        });
    }

    fn broadcast(&self, channel_id: &str) {
        let payload = {
            let channels = self.channels.lock().unwrap();
            match channels.get(channel_id) {
                Some(c) => Some((c.guild_id.clone(), c.payload(channel_id, crate::now_ms()))),
                None => None,
            }
        };
        if let Some((guild_id, p)) = payload {
            self.hub.to_channel(&guild_id, channel_id, "music:state", p);
        }
    }

    fn notice(&self, guild_id: &str, channel_id: &str, text: String) {
        self.hub.to_channel(guild_id, channel_id, "music:notice", json!({ "channelId": channel_id, "text": text }));
    }

    /// Estados das filas ativas nas guilds informadas (para o `ready` do WebSocket).
    pub fn states_for(&self, guilds: &std::collections::HashSet<String>) -> Vec<Value> {
        let now = crate::now_ms();
        let channels = self.channels.lock().unwrap();
        channels.iter().filter(|(_, c)| guilds.contains(&c.guild_id)).map(|(id, c)| c.payload(id, now)).collect()
    }

    /// Adiciona as músicas de um link à fila do canal de voz de quem enviou.
    pub async fn add(self: &Arc<Self>, channel_id: &str, guild_id: &str, user: &User, url: &str) -> Result<Value, String> {
        let tools = self.tools().await?;
        let mut tracks = self.resolve_link(&tools, url).await?;
        for t in &mut tracks {
            t.added_by = Some(user.clone());
        }
        // Resolver o link leva alguns segundos: o canal pode ter esvaziado nesse meio-tempo.
        if !self.hub.voice_has_people(channel_id) {
            return Err("O canal de voz ficou vazio antes de a música carregar".into());
        }
        let (count, first_title, to_load) = {
            let mut channels = self.channels.lock().unwrap();
            let chan = channels.entry(channel_id.to_string()).or_default();
            chan.guild_id = guild_id.to_string();
            let room = MAX_QUEUE.saturating_sub(chan.queue.len());
            if room == 0 {
                return Err(format!("A fila está cheia ({MAX_QUEUE} músicas)"));
            }
            tracks.truncate(room);
            let count = tracks.len();
            let first = tracks[0].title.clone();
            chan.queue.extend(tracks);
            let to_load = if chan.current.is_none() { chan.advance().map(|t| (t, chan.generation)) } else { None };
            (count, first, to_load)
        };
        // a fila estava parada: a primeira já começa a tocar (senão, ficou na fila)
        let now = to_load.is_some();
        if let Some((track, generation)) = to_load {
            self.spawn_load(channel_id.to_string(), track, generation);
        }
        self.broadcast(channel_id);
        Ok(json!({ "added": count, "title": first_title, "now": now }))
    }

    /// Resolve o áudio da faixa atual e começa a tocar; se falhar, pula para a próxima.
    fn spawn_load(self: &Arc<Self>, channel_id: String, track: Track, generation: u64) {
        let me = self.clone();
        tokio::spawn(async move {
            let result = match me.tools().await {
                Ok(tools) => me.cached_or_resolve(&tools, &track.id, &track.source, false).await,
                Err(e) => Err(e),
            };
            let mut next_to_load = None;
            let mut failure = None;
            let mut played = None;
            {
                let mut channels = me.channels.lock().unwrap();
                let Some(chan) = channels.get_mut(&channel_id) else { return };
                if chan.generation != generation || chan.current.as_ref().map(|p| &p.track.id) != Some(&track.id) {
                    return; // fila mudou enquanto carregava
                }
                match result {
                    Ok(audio) => {
                        chan.start(crate::now_ms(), audio.duration_ms);
                        played = Some(chan.guild_id.clone());
                    }
                    Err(e) => {
                        failure = Some((chan.guild_id.clone(), format!("Não foi possível tocar \"{}\": {e}", track.title)));
                        next_to_load = chan.advance_dropping().map(|t| (t, chan.generation));
                    }
                }
            }
            if let Some(guild_id) = played {
                if let Err(e) = super::library::record_play(&me.db, &guild_id, &track).await {
                    me.logs.warn(format!("Não foi possível registrar a música tocada: {e}"));
                }
            }
            if let Some((guild_id, text)) = failure {
                me.logs.warn(&text);
                me.notice(&guild_id, &channel_id, text);
            }
            if let Some((t, g)) = next_to_load {
                me.spawn_load(channel_id.clone(), t, g);
            }
            me.schedule_end(&channel_id);
            me.prefetch_next(&channel_id);
            me.broadcast(&channel_id);
        });
    }

    /// Agenda a troca para a próxima faixa quando a atual terminar.
    fn schedule_end(self: &Arc<Self>, channel_id: &str) {
        let (end_at, generation) = {
            let channels = self.channels.lock().unwrap();
            match channels.get(channel_id) {
                Some(c) => (c.end_at(), c.generation),
                None => return,
            }
        };
        let Some(end_at) = end_at else { return };
        let me = self.clone();
        let channel_id = channel_id.to_string();
        tokio::spawn(async move {
            let wait = (end_at - crate::now_ms()).max(0) as u64;
            tokio::time::sleep(Duration::from_millis(wait)).await;
            let to_load = {
                let mut channels = me.channels.lock().unwrap();
                let Some(chan) = channels.get_mut(&channel_id) else { return };
                if chan.generation != generation {
                    return;
                }
                chan.advance().map(|t| (t, chan.generation))
            };
            if let Some((t, g)) = to_load {
                me.spawn_load(channel_id.clone(), t, g);
            }
            me.broadcast(&channel_id);
        });
    }

    /// Resolve antes o áudio da próxima faixa, para a troca ser imediata.
    fn prefetch_next(self: &Arc<Self>, channel_id: &str) {
        let next = self.channels.lock().unwrap().get(channel_id).and_then(|c| c.queue.front().cloned());
        let Some(next) = next else { return };
        let me = self.clone();
        tokio::spawn(async move {
            if let Ok(tools) = me.tools().await {
                let _ = me.cached_or_resolve(&tools, &next.id, &next.source, false).await;
            }
        });
    }

    async fn cached_or_resolve(&self, tools: &Tools, track_id: &str, source: &Source, force: bool) -> Result<Audio, String> {
        let cached = || self.audio.lock().unwrap().get(track_id).filter(|a| a.fetched.elapsed() < AUDIO_TTL).cloned();
        if !force {
            if let Some(a) = cached() {
                return Ok(a);
            }
        }
        let lock = self.resolving.lock().unwrap().entry(track_id.to_string()).or_default().clone();
        let _guard = lock.lock().await;
        // Outra chamada pode ter resolvido enquanto esperávamos.
        if let Some(a) = cached().filter(|a| !force || a.fetched.elapsed() < Duration::from_secs(30)) {
            return Ok(a);
        }
        let result = self.resolve_playable(tools, track_id, source).await;
        self.resolving.lock().unwrap().retain(|_, l| Arc::strong_count(l) > 1);
        let audio = result?;
        let mut cache = self.audio.lock().unwrap();
        cache.retain(|_, a| a.fetched.elapsed() < AUDIO_TTL);
        cache.insert(track_id.to_string(), audio.clone());
        Ok(audio)
    }

    /// Resolve o áudio aqui (`stream::resolve_playable`) ou pelo nó de mídia, que busca do IP dele:
    /// - painel em "sempre": pelo nó;
    /// - em "automático": pelo nó se o YouTube bloqueou este servidor há pouco (mesmo com token novo),
    ///   se ele está sobrecarregado ou se não tem memória para um yt-dlp; senão aqui, e pelo nó se aqui bloquear.
    async fn resolve_playable(&self, tools: &Tools, track_id: &str, source: &Source) -> Result<Audio, String> {
        let relay = self.music_relay().await;
        if let Some((media, node)) = &relay {
            let mode = media.settings().music_relay;
            let blocked = self.blocked_at.lock().unwrap().is_some_and(|t| t.elapsed() < RELAY_AFTER_BLOCK);
            if mode == "always" || (mode == "auto" && (blocked || media.overloaded() || crate::media::load::no_room_for_ytdlp())) {
                return self.resolve_on_node(media, node, track_id, source).await;
            }
        }
        // Com o nó à mão, o primeiro bloqueio já basta para mandar a música para ele (o bloqueio é do IP daqui).
        let has_route = relay.as_ref().is_some_and(|(media, _)| media.settings().music_relay != "off");
        match super::stream::resolve_playable(tools, &self.clients, &self.logs, source, has_route).await {
            Err(e) if is_block_error(&e) => {
                *self.blocked_at.lock().unwrap() = Some(Instant::now());
                match &relay {
                    Some((media, node)) if media.settings().music_relay != "off" => {
                        self.logs.warn("Música: o YouTube bloqueou este servidor; buscando pelo nó de mídia");
                        self.resolve_on_node(media, node, track_id, source).await
                    }
                    _ => Err(e),
                }
            }
            other => other,
        }
    }

    /// As faixas de um link. Os dados de um link do YouTube vêm do yt-dlp; com este servidor bloqueado pelo
    /// YouTube (há pouco, ou agora) e um nó de mídia à mão, quem lê é o nó, do IP dele (como o áudio).
    async fn resolve_link(&self, tools: &Tools, url: &str) -> Result<Vec<Track>, String> {
        use super::resolve::Link;
        let (yt, playlist) = match super::resolve::classify(url) {
            Some(Link::YoutubeVideo(u)) => (u, false),
            Some(Link::YoutubePlaylist(u)) => (u, true),
            _ => return super::resolve::resolve(tools, &self.http, url).await,
        };
        let relay = self.music_relay().await.filter(|(m, _)| m.settings().music_relay != "off");
        let blocked = self.blocked_at.lock().unwrap().is_some_and(|t| t.elapsed() < RELAY_AFTER_BLOCK);
        if let Some((media, node)) = &relay {
            if blocked || media.settings().music_relay == "always" || crate::media::load::no_room_for_ytdlp() {
                return self.info_on_node(media, node, &yt, playlist).await;
            }
        }
        match super::resolve::youtube(tools, &yt, playlist).await {
            Err(e) if is_block_error(&e) => {
                *self.blocked_at.lock().unwrap() = Some(Instant::now());
                match &relay {
                    Some((media, node)) => {
                        self.logs.warn("Música: o YouTube bloqueou este servidor; lendo o link pelo nó de mídia");
                        self.info_on_node(media, node, &yt, playlist).await
                    }
                    None => Err(e),
                }
            }
            Ok(t) if t.is_empty() => Err("Nenhuma música disponível nesse link".into()),
            other => other,
        }
    }

    /// A busca no YouTube (`ytsearchN:`) pelo yt-dlp, em JSON: daqui ou, se o YouTube bloqueou este servidor (ou o
    /// nó está no modo "sempre", ou falta memória para o yt-dlp), pelo nó de mídia (`music.search`).
    pub async fn search_youtube(&self, q: &str, n: usize) -> Result<Value, String> {
        let relay = self.music_relay().await.filter(|(m, _)| m.settings().music_relay != "off");
        let blocked = self.blocked_at.lock().unwrap().is_some_and(|t| t.elapsed() < RELAY_AFTER_BLOCK);
        let on_node = |media: Arc<Registry>, node: String| async move {
            let res = media.request_for(&node, "music.search", json!({ "q": q, "n": n }), Duration::from_secs(40)).await?;
            match res.get("error").and_then(Value::as_str) {
                Some(e) => Err(e.to_string()),
                None => Ok(res["json"].clone()),
            }
        };
        if let Some((media, node)) = relay.clone() {
            if blocked || media.settings().music_relay == "always" || crate::media::load::no_room_for_ytdlp() {
                return on_node(media, node).await;
            }
        }
        let tools = self.tools().await?;
        match super::resolve::youtube_search_json(&tools, q, n).await {
            Err(e) if is_block_error(&e) => {
                *self.blocked_at.lock().unwrap() = Some(Instant::now());
                match relay {
                    Some((media, node)) => on_node(media, node).await,
                    None => Err(e),
                }
            }
            other => other,
        }
    }

    async fn info_on_node(&self, media: &Arc<Registry>, node: &str, url: &str, playlist: bool) -> Result<Vec<Track>, String> {
        let res = media.request_for(node, "music.info", json!({ "url": url, "playlist": playlist }), NODE_RESOLVE_TIMEOUT).await?;
        if let Some(e) = res.get("error").and_then(Value::as_str) {
            return Err(e.to_string());
        }
        let tracks = super::resolve::parse_youtube_json(&res["json"]);
        if tracks.is_empty() {
            return Err("Nenhuma música disponível nesse link".into());
        }
        Ok(tracks)
    }

    /// O nó de música. Sem memória aqui para um yt-dlp e com nós cadastrados, mas nenhum ligado ainda (logo
    /// depois de reiniciar, o nó leva alguns segundos para voltar), espera um pouco por ele antes de buscar aqui:
    /// começar aqui enchia a memória do servidor, e as tentativas com os outros clientes não paravam mais.
    async fn music_relay(&self) -> Option<(Arc<Registry>, String)> {
        let media = self.media.get()?.clone();
        let deadline = Instant::now() + NODE_WAIT;
        loop {
            if let Some(node) = media.music_node() {
                return Some((media, node));
            }
            let wait = media.settings().music_relay != "off" && media.has_known_nodes() && crate::media::load::no_room_for_ytdlp();
            if !wait || Instant::now() >= deadline {
                return None;
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }

    /// O nó resolve com o yt-dlp dele e guarda a URL; aqui fica só `node:<nó>:<faixa>` (o proxy pede o
    /// áudio ao nó, veja `crate::media::relay`).
    async fn resolve_on_node(&self, media: &Arc<Registry>, node: &str, track_id: &str, source: &Source) -> Result<Audio, String> {
        let d = json!({ "key": track_id, "source": source });
        let res = media.request_for(node, "music.resolve", d, NODE_RESOLVE_TIMEOUT).await?;
        if let Some(e) = res.get("error").and_then(Value::as_str) {
            return Err(e.to_string());
        }
        Ok(Audio {
            url: crate::media::relay::make_node_url(node, track_id),
            duration_ms: res.get("durationMs").and_then(Value::as_u64),
            fetched: Instant::now(),
        })
    }

    /// URL direta do áudio de uma faixa que está na fila (usada pelo proxy).
    pub async fn audio_url(&self, track_id: &str, force: bool) -> Result<String, String> {
        let source = self.source_of(track_id).ok_or("faixa não está em nenhuma fila")?;
        let tools = self.tools().await?;
        Ok(self.cached_or_resolve(&tools, track_id, &source, force).await?.url)
    }

    /// Quem pôs a faixa (ou a atual) no canal: sem a permissão de controlar, a pessoa só mexe nas dela.
    pub fn added_by(&self, channel_id: &str, track_id: Option<&str>) -> Option<String> {
        let channels = self.channels.lock().unwrap();
        channels.get(channel_id)?.added_by(track_id).map(str::to_string)
    }

    /// A fila do canal agora (o mesmo que vai no `music:state`), ou `None` se nada toca nem espera.
    pub fn snapshot(&self, channel_id: &str) -> Option<Value> {
        let channels = self.channels.lock().unwrap();
        channels.get(channel_id).filter(|c| !c.is_idle() || !c.history.is_empty()).map(|c| c.payload(channel_id, crate::now_ms()))
    }

    /// Uma faixa do canal (a que toca sem `track_id`), para favoritar.
    pub fn track(&self, channel_id: &str, track_id: Option<&str>) -> Option<Track> {
        let channels = self.channels.lock().unwrap();
        let c = channels.get(channel_id)?;
        match track_id {
            Some(id) => c.find(id).cloned(),
            None => c.current.as_ref().map(|p| p.track.clone()),
        }
    }

    /// Muda a posição de uma música na fila (0 = a próxima).
    pub fn move_track(&self, channel_id: &str, track_id: &str, pos: usize) -> Result<(), String> {
        {
            let mut channels = self.channels.lock().unwrap();
            let chan = channels.get_mut(channel_id).ok_or("Nada tocando neste canal")?;
            if !chan.move_to(track_id, pos) {
                return Err(if chan.current.as_ref().is_some_and(|p| p.track.id == track_id) {
                    "Essa música já está tocando".into()
                } else {
                    "Essa música não está na fila".into()
                });
            }
        }
        self.broadcast(channel_id);
        Ok(())
    }

    /// Embaralha a fila do canal.
    pub fn shuffle(&self, channel_id: &str) -> Result<(), String> {
        {
            let mut channels = self.channels.lock().unwrap();
            let chan = channels.get_mut(channel_id).ok_or("Nada tocando neste canal")?;
            if chan.queue.len() < 2 {
                return Err("A fila tem menos de duas músicas".into());
            }
            let seed = (crate::now_ms() as u64) ^ 0x9E37_79B9_7F4A_7C15 | 1;
            chan.shuffle(seed);
        }
        self.broadcast(channel_id);
        Ok(())
    }

    /// Pausar, retomar, pular, voltar, recomeçar, remover ou limpar — sempre no canal de quem pediu.
    pub fn control(self: &Arc<Self>, channel_id: &str, op: &str, track_id: Option<&str>) -> Result<(), String> {
        let now = crate::now_ms();
        let mut to_load = None;
        {
            let mut channels = self.channels.lock().unwrap();
            let chan = channels.get_mut(channel_id).ok_or("Nada tocando neste canal")?;
            match op {
                "music:pause" => {
                    chan.pause(now);
                }
                "music:resume" => {
                    chan.resume(now);
                }
                "music:skip" => to_load = chan.advance().map(|t| (t, chan.generation)),
                "music:previous" => match chan.previous() {
                    Some(t) => to_load = Some((t, chan.generation)),
                    None => return Err("Nenhuma música tocou antes desta".into()),
                },
                "music:restart" => {
                    if !chan.restart(now) {
                        return Err("A música ainda está carregando".into());
                    }
                }
                "music:remove" => {
                    let id = track_id.ok_or("Faixa não informada")?;
                    match chan.remove(id) {
                        Removed::Current => to_load = chan.advance_dropping().map(|t| (t, chan.generation)),
                        Removed::FromQueue => {}
                        Removed::NotFound => return Err("Essa música não está mais na fila".into()),
                    }
                }
                "music:clear" => {
                    chan.queue.clear();
                    chan.advance();
                }
                _ => return Err("Operação desconhecida".into()),
            }
        }
        if let Some((t, g)) = to_load {
            self.spawn_load(channel_id.to_string(), t, g);
        }
        self.schedule_end(channel_id);
        self.broadcast(channel_id);
        Ok(())
    }

    /// Música desligada no app (módulo): para em todos os canais.
    pub fn clear_all(&self) {
        let ids: Vec<String> = self.channels.lock().unwrap().keys().cloned().collect();
        for id in ids {
            self.clear(&id);
        }
    }

    /// Canal de voz vazio: a música para e a fila é descartada (o histórico continua).
    pub fn clear(&self, channel_id: &str) {
        let was_playing = {
            let mut channels = self.channels.lock().unwrap();
            let Some(chan) = channels.get_mut(channel_id) else { return };
            let was_playing = !chan.is_idle();
            chan.stop();
            if chan.history.is_empty() {
                channels.remove(channel_id);
            }
            was_playing
        };
        if was_playing {
            self.broadcast(channel_id);
        }
    }
}

// ---------- Reinício do servidor (atualização) ----------
// Ao desligar para reiniciar, a fila de cada canal vai para um arquivo na pasta de dados; o servidor
// novo a retoma no mesmo ponto (o relógio da faixa é a hora de verdade, então a música "continuou"
// tocando enquanto ele subia). Canal que ninguém retomar volta a ficar vazio depois de `RESUME_WAIT`.

const RESUME_FILE: &str = "music-resume.json";
/// Fila guardada há mais tempo que isso (servidor ficou desligado) não volta.
const RESUME_MAX_AGE_MS: i64 = 10 * 60 * 1000;
/// Tempo para as pessoas voltarem para a chamada depois de o servidor subir.
const RESUME_WAIT: Duration = Duration::from_secs(90);

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedTrack {
    id: String,
    title: String,
    artist: Option<String>,
    duration_ms: Option<u64>,
    thumbnail: Option<String>,
    page_url: String,
    added_by: Option<User>,
    youtube: Option<String>,
    search: Option<String>,
}

impl SavedTrack {
    fn of(t: &Track) -> Self {
        let (youtube, search) = match &t.source {
            Source::Youtube(u) => (Some(u.clone()), None),
            Source::Search(q) => (None, Some(q.clone())),
        };
        Self {
            id: t.id.clone(),
            title: t.title.clone(),
            artist: t.artist.clone(),
            duration_ms: t.duration_ms,
            thumbnail: t.thumbnail.clone(),
            page_url: t.page_url.clone(),
            added_by: t.added_by.clone(),
            youtube,
            search,
        }
    }

    fn track(self) -> Option<Track> {
        let source = match (self.youtube, self.search) {
            (Some(u), _) => Source::Youtube(u),
            (None, Some(q)) => Source::Search(q),
            (None, None) => return None,
        };
        Some(Track {
            id: self.id,
            title: self.title,
            artist: self.artist,
            duration_ms: self.duration_ms,
            thumbnail: self.thumbnail,
            page_url: self.page_url,
            added_by: self.added_by,
            source,
        })
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedChannel {
    channel_id: String,
    guild_id: String,
    current: Option<SavedTrack>,
    started_at: Option<i64>,
    paused_at: Option<i64>,
    queue: Vec<SavedTrack>,
    history: Vec<SavedTrack>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedMusic {
    saved_at: i64,
    channels: Vec<SavedChannel>,
}

/// As filas que estão tocando (ou com músicas esperando), para guardar.
fn snapshot(channels: &HashMap<String, ChannelMusic>, now: i64) -> SavedMusic {
    let list = channels
        .iter()
        .filter(|(_, c)| !c.is_idle())
        .map(|(id, c)| SavedChannel {
            channel_id: id.clone(),
            guild_id: c.guild_id.clone(),
            current: c.current.as_ref().map(|p| SavedTrack::of(&p.track)),
            started_at: c.current.as_ref().and_then(|p| p.started_at),
            paused_at: c.current.as_ref().and_then(|p| p.paused_at),
            queue: c.queue.iter().map(SavedTrack::of).collect(),
            history: c.history.iter().map(SavedTrack::of).collect(),
        })
        .collect();
    SavedMusic { saved_at: now, channels: list }
}

/// Filas guardadas de volta ao estado (nada, se forem antigas demais).
fn restore(saved: SavedMusic, now: i64) -> Vec<(String, ChannelMusic)> {
    if now - saved.saved_at > RESUME_MAX_AGE_MS {
        return Vec::new();
    }
    saved
        .channels
        .into_iter()
        .map(|c| {
            let current = c.current.and_then(SavedTrack::track).map(|track| Playing {
                track,
                started_at: c.started_at,
                paused_at: c.paused_at,
            });
            let chan = ChannelMusic {
                guild_id: c.guild_id,
                queue: c.queue.into_iter().filter_map(SavedTrack::track).collect(),
                current,
                history: c.history.into_iter().filter_map(SavedTrack::track).collect(),
                generation: 0,
            };
            (c.channel_id, chan)
        })
        .filter(|(_, c)| !c.is_idle())
        .collect()
}

impl MusicManager {
    fn resume_path(&self) -> PathBuf {
        self.data_dir.join(RESUME_FILE)
    }

    /// Desligando para reiniciar: guarda as filas para o servidor novo continuar.
    pub fn save_for_restart(&self) {
        let saved = snapshot(&self.channels.lock().unwrap(), crate::now_ms());
        let path = self.resume_path();
        if saved.channels.is_empty() {
            let _ = std::fs::remove_file(&path);
            return;
        }
        let count = saved.channels.len();
        match serde_json::to_vec(&saved).map_err(|e| e.to_string()).and_then(|b| std::fs::write(&path, b).map_err(|e| e.to_string())) {
            Ok(()) => self.logs.info(format!("Música de {count} canal(is) guardada para depois de reiniciar")),
            Err(e) => self.logs.warn(format!("Não foi possível guardar a música para depois de reiniciar: {e}")),
        }
    }

    /// Servidor subiu: retoma as filas guardadas no reinício (o arquivo é apagado ao ler).
    pub fn restore_after_restart(self: &Arc<Self>) {
        let path = self.resume_path();
        let Ok(bytes) = std::fs::read(&path) else { return };
        let _ = std::fs::remove_file(&path);
        let Ok(saved) = serde_json::from_slice::<SavedMusic>(&bytes) else { return };
        let restored = restore(saved, crate::now_ms());
        if restored.is_empty() {
            return;
        }
        let ids: Vec<String> = restored.iter().map(|(id, _)| id.clone()).collect();
        self.logs.info(format!("Música de {} canal(is) retomada depois de reiniciar", ids.len()));
        let mut loads = Vec::new();
        {
            let mut channels = self.channels.lock().unwrap();
            for (id, chan) in restored {
                if let Some(p) = chan.current.as_ref().filter(|p| p.started_at.is_none()) {
                    loads.push((id.clone(), p.track.clone(), chan.generation));
                }
                channels.insert(id, chan);
            }
        }
        for (id, track, generation) in loads {
            self.spawn_load(id, track, generation);
        }
        for id in &ids {
            self.schedule_end(id);
            self.prefetch_next(id);
            // O áudio da faixa atual já fica pronto para quem voltar (o link do YouTube expira).
            let current = self.channels.lock().unwrap().get(id).and_then(|c| c.current.as_ref().map(|p| p.track.clone()));
            if let Some(t) = current {
                let me = self.clone();
                tokio::spawn(async move {
                    if let Ok(tools) = me.tools().await {
                        let _ = me.cached_or_resolve(&tools, &t.id, &t.source, false).await;
                    }
                });
            }
        }
        // Ninguém voltou para a chamada: a fila acaba, como quando o canal esvazia.
        let me = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(RESUME_WAIT).await;
            for id in ids {
                if !me.hub.voice_has_people(&id) {
                    me.clear(&id);
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn track(id: &str, dur: Option<u64>) -> Track {
        Track {
            id: id.into(),
            title: format!("Música {id}"),
            artist: None,
            duration_ms: dur,
            thumbnail: None,
            page_url: String::new(),
            added_by: None,
            source: Source::Search(id.into()),
        }
    }

    fn chan(ids: &[&str]) -> ChannelMusic {
        let mut c = ChannelMusic::default();
        c.queue.extend(ids.iter().map(|id| track(id, Some(10_000))));
        c
    }

    #[test]
    fn muda_a_posicao_e_embaralha() {
        let mut c = chan(&["a", "b", "c", "d"]);
        c.advance();
        let ids = |c: &ChannelMusic| c.queue.iter().map(|t| t.id.clone()).collect::<Vec<_>>().join("");
        assert_eq!(ids(&c), "bcd");
        assert!(c.move_to("d", 0));
        assert_eq!(ids(&c), "dbc");
        assert!(c.move_to("d", 99), "além do fim vai para o fim");
        assert_eq!(ids(&c), "bcd");
        assert!(!c.move_to("a", 0), "a que toca não está na fila");
        assert_eq!(c.find("a").unwrap().id, "a");
        c.shuffle(12345);
        let mut sorted: Vec<char> = ids(&c).chars().collect();
        sorted.sort();
        assert_eq!(sorted.into_iter().collect::<String>(), "bcd", "embaralhar não perde nem repete");
        assert_eq!(c.current.as_ref().unwrap().track.id, "a");
    }

    #[test]
    fn avanca_e_comeca_com_folga() {
        let mut c = chan(&["a", "b"]);
        assert_eq!(c.advance().unwrap().id, "a");
        assert_eq!(c.current.as_ref().unwrap().started_at, None, "carregando até o áudio ser resolvido");
        assert_eq!(c.end_at(), None);
        c.start(1_000, None);
        assert_eq!(c.current.as_ref().unwrap().started_at, Some(1_000 + START_LEAD_MS));
        assert_eq!(c.end_at(), Some(1_000 + START_LEAD_MS + 10_000));
        assert_eq!(c.queue.len(), 1);
    }

    #[test]
    fn pausa_preserva_a_posicao() {
        let mut c = chan(&["a"]);
        c.advance();
        c.start(0, None);
        let start = START_LEAD_MS;
        assert!(c.pause(start + 3_000));
        assert_eq!(c.end_at(), None, "pausada não termina sozinha");
        assert!(!c.pause(start + 4_000), "pausar duas vezes não muda nada");
        assert!(c.resume(start + 8_000));
        // Ficou 5 s pausada: termina 5 s depois do previsto.
        assert_eq!(c.end_at(), Some(start + 10_000 + 5_000));
    }

    #[test]
    fn duracao_vem_do_audio_quando_desconhecida() {
        let mut c = ChannelMusic::default();
        c.queue.push_back(track("x", None));
        c.advance();
        c.start(0, Some(42_000));
        assert_eq!(c.current.as_ref().unwrap().track.duration_ms, Some(42_000));
    }

    #[test]
    fn remover_da_fila_ou_atual() {
        let mut c = chan(&["a", "b", "c"]);
        c.advance();
        assert_eq!(c.remove("b"), Removed::FromQueue);
        assert_eq!(c.queue.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(), ["c"]);
        assert_eq!(c.remove("a"), Removed::Current);
        assert_eq!(c.remove("zzz"), Removed::NotFound);
    }

    #[test]
    fn historico_voltar_e_recomecar() {
        let mut c = chan(&["a", "b", "c"]);
        c.advance();
        c.start(0, None);
        assert!(c.previous().is_none(), "nada tocou antes");
        c.advance(); // a → histórico, toca b
        c.start(20_000, None);
        assert_eq!(c.history.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(), ["a"]);
        // Voltar: a toca de novo e b volta para o começo da fila.
        assert_eq!(c.previous().unwrap().id, "a");
        assert_eq!(c.current.as_ref().unwrap().started_at, None, "precisa carregar de novo");
        assert_eq!(c.queue.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(), ["b", "c"]);
        assert!(c.history.is_empty());

        // Recomeçar tocando e pausada.
        c.start(50_000, None);
        let g = c.generation;
        assert!(c.restart(60_000));
        assert_eq!(c.current.as_ref().unwrap().started_at, Some(60_000));
        assert_ne!(c.generation, g, "invalida o fim agendado");
        c.pause(65_000);
        assert!(c.restart(70_000));
        let p = c.current.as_ref().unwrap();
        assert_eq!(p.started_at, p.paused_at, "pausada no começo");

        // Removida ou com erro não entra no histórico.
        assert_eq!(c.remove("a"), Removed::Current);
        c.advance_dropping();
        assert!(c.history.is_empty());
    }

    #[test]
    fn historico_guarda_so_as_ultimas() {
        let ids: Vec<String> = (0..40).map(|i| i.to_string()).collect();
        let mut c = chan(&ids.iter().map(String::as_str).collect::<Vec<_>>());
        for _ in 0..40 {
            c.advance();
        }
        c.advance();
        assert_eq!(c.history.len(), MAX_HISTORY);
        assert_eq!(c.history.back().unwrap().id, "39");
        assert_eq!(c.history.front().unwrap().id, "10");
        c.stop();
        assert_eq!(c.history.len(), MAX_HISTORY);
        assert!(c.is_idle());
    }

    #[test]
    fn geracao_invalida_temporizadores_antigos() {
        let mut c = chan(&["a", "b"]);
        c.advance();
        c.start(0, None);
        let g = c.generation;
        c.advance(); // pulou
        assert_ne!(c.generation, g);
        assert_eq!(c.current.as_ref().unwrap().track.id, "b");
        c.advance();
        assert!(c.is_idle());
    }

    #[test]
    fn music_survives_restart() {
        let mut c = ChannelMusic { guild_id: "g".into(), ..Default::default() };
        c.queue.push_back(track("a", Some(200_000)));
        c.queue.push_back(Track { source: Source::Search("artista - musica".into()), ..track("b", None) });
        c.advance();
        c.start(1_000, Some(200_000));
        c.pause(5_000);
        let mut map = HashMap::new();
        map.insert("ch".to_string(), c);
        map.insert("vazio".to_string(), ChannelMusic::default());
        let saved: SavedMusic = serde_json::from_slice(&serde_json::to_vec(&snapshot(&map, 10_000)).unwrap()).unwrap();
        let back = restore(saved, 20_000);
        assert_eq!(back.len(), 1);
        let (id, c) = &back[0];
        assert_eq!(id, "ch");
        let p = c.current.as_ref().unwrap();
        assert_eq!(p.track.id, "a");
        assert_eq!(p.started_at, Some(1_000 + START_LEAD_MS));
        assert_eq!(p.paused_at, Some(5_000));
        assert_eq!(c.queue.front().unwrap().source, Source::Search("artista - musica".into()));
        // Guardada há muito tempo: não volta.
        let saved: SavedMusic = serde_json::from_slice(&serde_json::to_vec(&snapshot(&map, 10_000)).unwrap()).unwrap();
        assert!(restore(saved, 10_000 + RESUME_MAX_AGE_MS + 1).is_empty());
    }
}
