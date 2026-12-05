//! Busca de faixas na API oficial do Spotify (credenciais de um app do Spotify, guardadas seladas pelo dono do app no
//! painel → Mídia). Sem credenciais, a busca de músicas mostra só o YouTube (veja `super::search`).
use super::search::Hit;
use crate::host::App;
use serde_json::Value;
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub const ID_KEY: &str = "music_spotify_id";
pub const SECRET_KEY: &str = "music_spotify_secret";

/// O token da API (vale ~1 h): o Client ID de quem pediu, o token e até quando vale.
static TOKEN: Mutex<Option<(String, String, Instant)>> = Mutex::new(None);

/// As credenciais guardadas (Client ID e Secret), se houver.
pub async fn creds(app: &App) -> Option<(String, String)> {
    let read = |k: &'static str| async move {
        let raw = app.db.get_setting(k).await.ok().flatten()?;
        let v = app.db.cipher.reveal(&raw);
        (!v.is_empty() && v != crate::crypto::UNREADABLE).then_some(v)
    };
    Some((read(ID_KEY).await?, read(SECRET_KEY).await?))
}

/// Um token da API pelo fluxo "client credentials" (reaproveita o anterior enquanto vale).
pub async fn token(http: &reqwest::Client, id: &str, secret: &str) -> Result<String, String> {
    if let Some((who, t, until)) = TOKEN.lock().unwrap().as_ref() {
        if who == id && Instant::now() < *until {
            return Ok(t.clone());
        }
    }
    let r = http
        .post("https://accounts.spotify.com/api/token")
        .basic_auth(id, Some(secret))
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body("grant_type=client_credentials")
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| format!("Não deu para falar com o Spotify: {e}"))?;
    if r.status().as_u16() == 400 || r.status().as_u16() == 401 {
        return Err("O Spotify recusou o Client ID ou o Secret".into());
    }
    if !r.status().is_success() {
        return Err(format!("O Spotify respondeu com erro {}", r.status().as_u16()));
    }
    let v: Value = r.json().await.map_err(|_| "O Spotify mandou uma resposta que não deu para ler".to_string())?;
    let t = v["access_token"].as_str().ok_or("O Spotify não mandou o token")?.to_string();
    // um minuto de folga antes de vencer
    let secs = v["expires_in"].as_u64().unwrap_or(3600).saturating_sub(60).max(60);
    *TOKEN.lock().unwrap() = Some((id.to_string(), t.clone(), Instant::now() + Duration::from_secs(secs)));
    Ok(t)
}

/// Esquece o token (credenciais trocadas).
pub fn forget() {
    *TOKEN.lock().unwrap() = None;
}

/// Faixas do Spotify para a busca (`market`: BR, US…). `Ok(None)`: sem credenciais.
pub async fn search(app: &App, q: &str, market: &str) -> Result<Option<Vec<Hit>>, String> {
    let Some((id, secret)) = creds(app).await else { return Ok(None) };
    let http = &app.music.http;
    let t = token(http, &id, &secret).await?;
    let url = reqwest::Url::parse_with_params(
        "https://api.spotify.com/v1/search",
        &[("q", q), ("type", "track"), ("limit", "10"), ("market", market)],
    )
    .map_err(|e| e.to_string())?;
    let r = http.get(url).bearer_auth(&t).timeout(Duration::from_secs(10)).send().await.map_err(|e| format!("Spotify: {e}"))?;
    if r.status().as_u16() == 401 {
        forget();
        return Err("O token do Spotify venceu; tente de novo".into());
    }
    if r.status().as_u16() == 429 {
        return Err("O Spotify limitou as buscas agora".into());
    }
    if !r.status().is_success() {
        return Err(format!("O Spotify respondeu com erro {}", r.status().as_u16()));
    }
    let v: Value = r.json().await.map_err(|_| "O Spotify mandou uma resposta que não deu para ler".to_string())?;
    Ok(Some(parse(&v)))
}

/// As faixas da resposta de `/v1/search?type=track`.
pub fn parse(v: &Value) -> Vec<Hit> {
    v["tracks"]["items"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
        .filter_map(|(i, t)| {
            let id = t["id"].as_str()?;
            let title = t["name"].as_str()?.to_string();
            let artists: Vec<&str> = t["artists"].as_array().into_iter().flatten().filter_map(|a| a["name"].as_str()).collect();
            // a capa mais perto de 300 px
            let images = t["album"]["images"].as_array().cloned().unwrap_or_default();
            let thumb = images.iter().min_by_key(|im| (im["width"].as_i64().unwrap_or(300) - 300).abs()).and_then(|im| im["url"].as_str()).map(str::to_string);
            Some(Hit {
                source: "spotify".into(),
                url: t["external_urls"]["spotify"].as_str().map(str::to_string).unwrap_or_else(|| format!("https://open.spotify.com/track/{id}")),
                title,
                artist: (!artists.is_empty()).then(|| artists.join(", ")),
                album: t["album"]["name"].as_str().map(str::to_string),
                duration_ms: t["duration_ms"].as_u64(),
                thumbnail: thumb,
                views: None,
                popularity: t["popularity"].as_u64(),
                position: i,
                score: 0.0,
            })
        })
        .collect()
}
