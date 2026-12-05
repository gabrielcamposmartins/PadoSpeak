//! Busca de músicas pelo nome, sem LLM: YouTube (pelo yt-dlp, sem chave; pelo nó de mídia se o YouTube bloquear o
//! servidor) e Spotify (API oficial, se o dono do app pôs as credenciais), juntos numa lista ranqueada por relevância.
//! Usam: o campo da aba Música (`GET /api/music/search`), o "toque …"/"play …" falado na chamada
//! (`crate::voice_agent`) e a ferramenta `music_search` do assistente.
use crate::api::{ApiError, AuthUser};
use crate::host::App;
use crate::voice_agent::normalize;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::routing::get;
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Quantos resultados a busca devolve.
pub const LIMIT: usize = 10;
/// Quantos vídeos pedir ao YouTube (o ranqueamento escolhe entre eles).
const YT_N: usize = 12;
const CACHE_MS: i64 = 10 * 60 * 1000;
/// Buscas por minuto de cada pessoa pela rota.
const PER_MINUTE: usize = 20;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hit {
    /// `youtube` ou `spotify`.
    pub source: String,
    pub url: String,
    pub title: String,
    pub artist: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub album: Option<String>,
    pub duration_ms: Option<u64>,
    pub thumbnail: Option<String>,
    #[serde(skip)]
    pub views: Option<u64>,
    #[serde(skip)]
    pub popularity: Option<u64>,
    /// A posição no resultado da própria fonte.
    #[serde(skip)]
    pub position: usize,
    pub score: f64,
}

/// O resultado de uma busca: os itens ranqueados, se o Spotify entrou e o que falhou (sem derrubar a outra fonte).
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Found {
    pub results: Vec<Hit>,
    pub spotify: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub errors: Vec<String>,
}

static CACHE: Mutex<Option<HashMap<(String, String), (i64, Found)>>> = Mutex::new(None);

/// O mercado do Spotify pelo idioma do pedido ("toque" em português, "play" em inglês).
fn market(lang: &str) -> &'static str {
    if lang == "en" { "US" } else { "BR" }
}

/// Busca pelo termo nas duas fontes ao mesmo tempo e ranqueia.
pub async fn search(app: &App, q: &str, lang: &str) -> Result<Found, String> {
    let q: String = q.chars().filter(|c| !c.is_control()).take(200).collect();
    let q = q.trim().to_string();
    if normalize(&q).is_empty() {
        return Err("Digite o nome da música".into());
    }
    let key = (normalize(&q), lang.to_string());
    let now = crate::now_ms();
    if let Some((at, found)) = CACHE.lock().unwrap().get_or_insert_with(HashMap::new).get(&key) {
        if now - at < CACHE_MS {
            return Ok(found.clone());
        }
    }
    let yt = async {
        match tokio::time::timeout(Duration::from_secs(45), app.music.search_youtube(&q, YT_N)).await {
            Ok(Ok(v)) => Ok(parse_youtube(&v)),
            Ok(Err(e)) => Err(e),
            Err(_) => Err("o YouTube demorou demais".to_string()),
        }
    };
    let sp = async {
        match tokio::time::timeout(Duration::from_secs(12), super::spotify::search(app, &q, market(lang))).await {
            Ok(r) => r,
            Err(_) => Err("o Spotify demorou demais".to_string()),
        }
    };
    let (yt, sp) = tokio::join!(yt, sp);
    let mut errors = Vec::new();
    let mut hits = Vec::new();
    match yt {
        Ok(h) => hits.extend(h),
        Err(e) => errors.push(format!("YouTube: {e}")),
    }
    let spotify = match sp {
        Ok(Some(h)) => {
            hits.extend(h);
            true
        }
        Ok(None) => false,
        Err(e) => {
            errors.push(format!("Spotify: {e}"));
            true
        }
    };
    if hits.is_empty() && !errors.is_empty() {
        return Err(errors.join("; "));
    }
    let mut results = rank(&q, hits);
    results.truncate(LIMIT);
    let found = Found { results, spotify, errors };
    if found.errors.is_empty() {
        let mut c = CACHE.lock().unwrap();
        let c = c.get_or_insert_with(HashMap::new);
        if c.len() > 300 {
            c.retain(|_, (at, _)| now - *at < CACHE_MS);
        }
        c.insert(key, (now, found.clone()));
    }
    Ok(found)
}

/// Os vídeos da busca do yt-dlp (`ytsearchN:`, JSON "flat").
pub fn parse_youtube(v: &Value) -> Vec<Hit> {
    v["entries"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|e| {
            let id = e["id"].as_str().filter(|id| id.len() == 11)?;
            let title = e["title"].as_str()?;
            if title.starts_with("[Private") || title.starts_with("[Deleted") {
                return None;
            }
            Some((id, title, e))
        })
        .enumerate()
        .map(|(i, (id, title, e))| Hit {
            source: "youtube".into(),
            url: format!("https://www.youtube.com/watch?v={id}"),
            title: title.to_string(),
            artist: e["channel"].as_str().or(e["uploader"].as_str()).map(str::to_string),
            album: None,
            duration_ms: e["duration"].as_f64().filter(|s| *s > 0.0).map(|s| (s * 1000.0) as u64),
            thumbnail: Some(format!("https://i.ytimg.com/vi/{id}/mqdefault.jpg")),
            views: e["view_count"].as_u64(),
            popularity: None,
            position: i,
            score: 0.0,
        })
        .collect()
}

/// Palavras que não contam como "sobrando" no título (o que todo vídeo de música tem).
const NOISE: [&str; 22] = [
    "official", "oficial", "video", "videoclipe", "clipe", "clip", "audio", "lyric", "lyrics", "letra", "hd", "4k", "ft",
    "feat", "music", "musica", "visualizer", "topic", "vevo", "the", "de", "e",
];
/// Versões que quase ninguém quer quando não pede (cover, ao vivo…).
const VARIANTS: [&str; 18] = [
    "cover", "karaoke", "remix", "live", "ao vivo", "slowed", "sped up", "8d", "nightcore", "reacao", "reaction", "react",
    "tutorial", "como tocar", "instrumental", "1 hora", "1 hour", "acustico",
];

fn has_phrase(words: &[&str], phrase: &str) -> bool {
    let p: Vec<&str> = phrase.split(' ').collect();
    p.len() <= words.len() && (0..=words.len() - p.len()).any(|i| words[i..i + p.len()] == p[..])
}

/// A nota de cada resultado (de ~0 a ~1) e a lista em ordem, a melhor primeiro (veja o plano: texto, versão,
/// duração, popularidade e a posição na fonte).
pub fn rank(query: &str, mut hits: Vec<Hit>) -> Vec<Hit> {
    let nq = normalize(query);
    let mut qt: Vec<&str> = nq.split(' ').filter(|w| !w.is_empty()).collect();
    qt.dedup();
    let wants = |w: &str| has_phrase(&qt, w);
    let n_by_source = |src: &str, hits: &[Hit]| hits.iter().filter(|h| h.source == src).count().max(1);
    let (n_yt, n_sp) = (n_by_source("youtube", &hits), n_by_source("spotify", &hits));
    for h in &mut hits {
        let title = normalize(&h.title);
        let artist = normalize(h.artist.as_deref().unwrap_or_default());
        let text = format!("{title} {artist}");
        let words: Vec<&str> = text.split(' ').filter(|w| !w.is_empty()).collect();
        let title_words: Vec<&str> = title.split(' ').filter(|w| !w.is_empty()).collect();
        let mut s = 0.0;
        // os termos da busca que aparecem no título ou no artista (as palavras de 4+ letras também valem como começo)
        if !qt.is_empty() {
            let hit = qt.iter().filter(|q| words.iter().any(|w| w == *q || (q.len() >= 4 && w.starts_with(*q)))).count();
            s += 0.55 * hit as f64 / qt.len() as f64;
        }
        if !nq.is_empty() && (title.contains(&nq) || text.contains(&nq)) {
            s += 0.15;
        }
        // o artista (ou o canal, que costuma ser o nome junto: "ChitaozinhoXororoVEVO") citado na busca
        let artist_flat = artist.replace(' ', "");
        if !artist.is_empty() && qt.iter().any(|q| q.len() >= 4 && (artist.split(' ').any(|a| a == *q) || artist_flat.contains(*q))) {
            s += 0.1;
        }
        // palavras sobrando no título (fora da busca e do "oficial", "clipe"…)
        let extra = title_words.iter().filter(|w| !qt.contains(w) && !NOISE.contains(w) && !artist.split(' ').any(|a| a == **w)).count();
        s += (0.1 - extra as f64 * 0.015).max(0.0);
        // versão oficial; versões que não foram pedidas
        if title.contains("official") || title.contains("oficial") || h.artist.as_deref().is_some_and(|a| a.ends_with(" - Topic") || a.to_lowercase().contains("vevo")) {
            s += 0.08;
        }
        if VARIANTS.iter().any(|v| has_phrase(&title_words, v) && !wants(v)) {
            s -= 0.25;
        }
        // duração: compilação de horas ou um trecho curto
        if let Some(ms) = h.duration_ms {
            let long_ok = wants("album") || wants("full album") || wants("mix") || wants("playlist");
            if ms > 12 * 60_000 && !long_ok {
                s -= 0.3;
            } else if ms < 50_000 {
                s -= 0.2;
            }
        }
        // popularidade
        if let Some(p) = h.popularity {
            s += p.min(100) as f64 / 100.0 * 0.1;
        }
        if let Some(v) = h.views {
            s += ((v as f64 + 1.0).log10() / 9.0).min(1.0) * 0.1;
        }
        // a ordem da própria fonte
        let n = if h.source == "spotify" { n_sp } else { n_yt };
        s += 0.05 * (1.0 - h.position as f64 / n as f64);
        h.score = (s * 1000.0).round() / 1000.0;
    }
    hits.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
    hits
}

/* ------------------------------------------------------------------ rotas */

type AppState = State<Arc<App>>;

pub fn router() -> Router<Arc<App>> {
    Router::new()
        .route("/api/music/search", get(search_route))
        .route("/api/admin/music/spotify", get(spotify_get).put(spotify_put))
}

#[derive(Deserialize)]
struct SearchQuery {
    q: String,
    #[serde(default)]
    lang: String,
}

static PER_USER: Mutex<Option<HashMap<String, VecDeque<i64>>>> = Mutex::new(None);

/// `GET /api/music/search?q=…&lang=pt|en`: a busca do campo da aba Música.
async fn search_route(State(app): AppState, AuthUser(me, _): AuthUser, Query(q): Query<SearchQuery>) -> Result<Json<Found>, ApiError> {
    let now = crate::now_ms();
    {
        let mut m = PER_USER.lock().unwrap();
        let m = m.get_or_insert_with(HashMap::new);
        let list = m.entry(me.id.clone()).or_default();
        while list.front().is_some_and(|t| now - t >= 60_000) {
            list.pop_front();
        }
        if list.len() >= PER_MINUTE {
            return Err(ApiError::new(StatusCode::TOO_MANY_REQUESTS, "Muitas buscas seguidas: espere um pouco"));
        }
        list.push_back(now);
        if m.len() > 5000 {
            m.retain(|_, l| l.back().is_some_and(|t| now - t < 60_000));
        }
    }
    let lang = if q.lang == "en" { "en" } else { "pt" };
    search(&app, &q.q, lang).await.map(Json).map_err(|e| ApiError::new(StatusCode::BAD_GATEWAY, e))
}

/// `GET /api/admin/music/spotify`: se a busca no Spotify está configurada (só o fim do Client ID).
async fn spotify_get(State(app): AppState, AuthUser(me, _): AuthUser) -> Result<Json<Value>, ApiError> {
    if !crate::admin::can_view(&app, &me).await {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "Não encontrado"));
    }
    let creds = super::spotify::creds(&app).await;
    let hint = creds.as_ref().map(|(id, _)| format!("…{}", id.chars().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect::<String>()));
    Ok(Json(json!({ "configured": creds.is_some(), "idHint": hint, "owner": is_owner(&me) })))
}

fn is_owner(me: &crate::models::User) -> bool {
    me.username.to_lowercase() == crate::admin::owner_username()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SpotifyBody {
    #[serde(default)]
    client_id: String,
    #[serde(default)]
    client_secret: String,
}

/// `PUT /api/admin/music/spotify`: guarda (testando antes) ou apaga (os dois vazios) as credenciais do Spotify.
async fn spotify_put(State(app): AppState, AuthUser(me, _): AuthUser, Json(b): Json<SpotifyBody>) -> Result<Json<Value>, ApiError> {
    if !is_owner(&me) {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "Só o dono do app muda a busca no Spotify"));
    }
    let (id, secret) = (b.client_id.trim().to_string(), b.client_secret.trim().to_string());
    super::spotify::forget();
    CACHE.lock().unwrap().take();
    if id.is_empty() && secret.is_empty() {
        app.db.set_setting(super::spotify::ID_KEY, "").await?;
        app.db.set_setting(super::spotify::SECRET_KEY, "").await?;
        return Ok(Json(json!({ "configured": false })));
    }
    let ok = |s: &str| !s.is_empty() && s.len() <= 100 && s.chars().all(|c| c.is_ascii_alphanumeric());
    if !ok(&id) || !ok(&secret) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "Cole o Client ID e o Client Secret do app do Spotify"));
    }
    super::spotify::token(&app.music.http, &id, &secret).await.map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;
    app.db.set_setting(super::spotify::ID_KEY, &app.db.cipher.seal(&id)).await?;
    app.db.set_setting(super::spotify::SECRET_KEY, &app.db.cipher.seal(&secret)).await?;
    app.logs.info("Música: busca no Spotify configurada");
    Ok(Json(json!({ "configured": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn yt(title: &str, channel: &str, secs: u64, views: u64, pos: usize) -> Hit {
        Hit {
            source: "youtube".into(),
            url: format!("https://www.youtube.com/watch?v={pos:011}"),
            title: title.into(),
            artist: Some(channel.into()),
            album: None,
            duration_ms: Some(secs * 1000),
            thumbnail: None,
            views: Some(views),
            popularity: None,
            position: pos,
            score: 0.0,
        }
    }

    #[test]
    fn a_oficial_ganha_do_cover_e_do_ao_vivo() {
        let hits = vec![
            yt("Evidências (cover) - violão", "Fulano Covers", 230, 50_000, 0),
            yt("Chitãozinho & Xororó - Evidências (Ao Vivo)", "Chitãozinho & Xororó", 280, 20_000_000, 1),
            yt("Chitãozinho & Xororó - Evidências (Clipe Oficial)", "ChitaozinhoXororoVEVO", 270, 90_000_000, 2),
            yt("Evidências - Karaokê", "Karaoke BR", 270, 1_000_000, 3),
        ];
        let r = rank("evidencias chitaozinho", hits);
        assert!(r[0].title.contains("Clipe Oficial"), "{:?}", r.iter().map(|h| (&h.title, h.score)).collect::<Vec<_>>());
        assert!(r.last().unwrap().title.contains("cover") || r.last().unwrap().title.contains("Karaokê"));
    }

    #[test]
    fn ao_vivo_pedido_nao_e_penalizado() {
        let hits = vec![yt("Evidências (Clipe Oficial)", "X", 270, 1_000_000, 0), yt("Evidências (Ao Vivo)", "X", 280, 1_000_000, 1)];
        let r = rank("evidencias ao vivo", hits);
        assert!(r[0].title.contains("Ao Vivo"));
    }

    #[test]
    fn compilacao_longa_e_trecho_curto_perdem() {
        let hits = vec![
            yt("Shape of You - 1 hour loop", "Loops", 3600, 5_000_000, 0),
            yt("Shape of You #shorts", "Clips", 30, 5_000_000, 1),
            yt("Ed Sheeran - Shape of You (Official Music Video)", "Ed Sheeran", 263, 6_000_000_000, 2),
        ];
        let r = rank("shape of you", hits);
        assert!(r[0].title.contains("Official"));
    }

    #[test]
    fn junta_as_fontes_e_le_o_spotify() {
        let v: Value = serde_json::from_str(
            r#"{"tracks":{"items":[{"id":"abc","name":"Evidências","popularity":78,"duration_ms":271000,
              "artists":[{"name":"Chitãozinho & Xororó"}],"album":{"name":"Cowboy do Asfalto","images":[{"url":"https://i/640","width":640},{"url":"https://i/300","width":300},{"url":"https://i/64","width":64}]},
              "external_urls":{"spotify":"https://open.spotify.com/track/abc"}}]}}"#,
        )
        .unwrap();
        let sp = super::super::spotify::parse(&v);
        assert_eq!(sp.len(), 1);
        assert_eq!(sp[0].thumbnail.as_deref(), Some("https://i/300"));
        assert_eq!(sp[0].artist.as_deref(), Some("Chitãozinho & Xororó"));
        let mut all = sp;
        all.push(yt("Música qualquer", "Outro", 200, 1000, 0));
        let r = rank("evidências chitãozinho e xororó", all);
        assert_eq!(r[0].source, "spotify");
        assert!(r[0].score > r[1].score);
    }

    #[test]
    fn le_a_busca_do_youtube() {
        let v: Value = serde_json::from_str(
            r#"{"_type":"playlist","entries":[{"id":"dQw4w9WgXcQ","title":"Never Gonna Give You Up","channel":"Rick Astley","duration":213.0,"view_count":1500000000},
              {"id":"curto","title":"id errado"},{"id":"aaaaaaaaaaa","title":"[Private video]"}]}"#,
        )
        .unwrap();
        let h = parse_youtube(&v);
        assert_eq!(h.len(), 1);
        assert_eq!(h[0].url, "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
        assert_eq!(h[0].duration_ms, Some(213_000));
        assert_eq!(h[0].views, Some(1_500_000_000));
    }
}
