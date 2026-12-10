//! Stickers: cada pessoa tem a sua coleção (PNG, JPEG, WebP ou GIF animado) e manda numa conversa
//! como uma mensagem `[sticker:<id>]`. A imagem é pública pelo id (o `<img>` não manda cabeçalho de
//! autenticação), como as fotos de perfil.
//!
//! Cada sticker tem um nome (2 a 10 letras ou números, sem repetir na coleção da pessoa): digitar
//! `/nome` na caixa de mensagem manda o sticker.
use crate::api::{ApiError, AuthUser};
use crate::host::App;
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get};
use std::collections::HashSet;
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

type AppState = State<Arc<App>>;
type ApiResult<T> = Result<T, ApiError>;

/// Stickers por pessoa (num servidor).
const MAX_PER_USER: i64 = 200;

pub fn router() -> Router<Arc<App>> {
    Router::new()
        .route(
            "/api/stickers",
            get(list).post(upload).layer(DefaultBodyLimit::max(crate::files::STICKER_BODY_MAX)),
        )
        .route("/api/stickers/{id}", delete(remove).patch(rename))
        .route("/api/stickers/{id}/image", get(image))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Sticker {
    id: String,
    name: String,
    mime: String,
    url: String,
    animated: bool,
}

fn sticker(id: String, name: String, mime: String) -> Sticker {
    Sticker { url: format!("/api/stickers/{id}/image"), animated: mime == "image/gif", id, name, mime }
}

fn bad(msg: &str) -> ApiError {
    ApiError::new(StatusCode::BAD_REQUEST, msg)
}

/// Nome de sticker: 2 a 10 letras ou números (acentos valem), sem espaço nem símbolo.
pub const NAME_MIN: usize = 2;
pub const NAME_MAX: usize = 10;
/// Palavras dos comandos da caixa de mensagem (`/pin 3`, `/da 3`…): um sticker não pode ter esses nomes.
const RESERVED: [&str; 4] = ["pin", "da", "nsfw", "nfsw"];

fn name_error(name: &str) -> Option<&'static str> {
    let n = name.chars().count();
    if !(NAME_MIN..=NAME_MAX).contains(&n) {
        return Some("O nome do sticker deve ter de 2 a 10 letras ou números");
    }
    if !name.chars().all(char::is_alphanumeric) {
        return Some("O nome do sticker só pode ter letras e números (sem espaços nem símbolos)");
    }
    if RESERVED.contains(&name.to_lowercase().as_str()) {
        return Some("Esse nome é de um comando da caixa de mensagem: escolha outro");
    }
    None
}

/// Um nome válido e livre a partir de qualquer texto (nome do arquivo, nome antigo): só as letras e os
/// números, até 10, e um número no fim se já existir (`gato`, `gato2`, `gato3`…).
fn free_name(raw: &str, taken: &HashSet<String>) -> String {
    let mut base: String = raw.chars().filter(|c| c.is_alphanumeric()).take(NAME_MAX).collect();
    if base.chars().count() < NAME_MIN || RESERVED.contains(&base.to_lowercase().as_str()) {
        base = "sticker".into();
    }
    if !taken.contains(&base.to_lowercase()) {
        return base;
    }
    for i in 2.. {
        let suffix = i.to_string();
        let head: String = base.chars().take(NAME_MAX - suffix.len()).collect();
        let name = format!("{head}{suffix}");
        if !taken.contains(&name.to_lowercase()) {
            return name;
        }
    }
    unreachable!()
}

/// Os stickers (na ordem da coleção) cujo nome é inválido ou repete um anterior, com o nome novo de cada um.
fn fix_names<'a>(list: impl Iterator<Item = (&'a str, &'a str)>) -> Vec<(String, String)> {
    let list: Vec<_> = list.collect();
    let mut taken = HashSet::new();
    let mut bad = Vec::new();
    for (id, name) in &list {
        if name_error(name).is_none() && taken.insert(name.to_lowercase()) {
            continue;
        }
        bad.push((*id, *name));
    }
    bad.into_iter()
        .map(|(id, name)| {
            let new = free_name(name, &taken);
            taken.insert(new.to_lowercase());
            (id.to_string(), new)
        })
        .collect()
}

async fn taken_names(app: &App, owner: &str, except: &str) -> ApiResult<HashSet<String>> {
    let names = app
        .db
        .query_all("SELECT name FROM stickers WHERE owner_id = ?1 AND id <> ?2", [owner, except], |r| r.get::<String>(0))
        .await?;
    Ok(names.into_iter().map(|n| n.to_lowercase()).collect())
}

/// FNV-1a de 64 bits: reconhece o mesmo arquivo enviado de novo (cópia entre servidores, clique duplo).
fn fingerprint(data: &[u8]) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in data {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{h:016x}-{}", data.len())
}

async fn list(State(app): AppState, AuthUser(me, _): AuthUser) -> ApiResult<Json<Vec<Sticker>>> {
    let mut rows = app
        .db
        .query_all(
            "SELECT id, name, mime FROM stickers WHERE owner_id = ?1 ORDER BY created_at",
            [me.id.as_str()],
            |r| Ok(sticker(r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .await?;
    // Stickers de antes dos nomes curtos ("Sticker salvo", o nome do arquivo): ganham um nome válido e único.
    for (id, name) in fix_names(rows.iter().map(|st| (st.id.as_str(), st.name.as_str()))) {
        app.db
            .execute("UPDATE stickers SET name = ?1 WHERE id = ?2 AND owner_id = ?3", [name.as_str(), id.as_str(), me.id.as_str()])
            .await?;
        if let Some(st) = rows.iter_mut().find(|st| st.id == id) {
            st.name = name;
        }
    }
    Ok(Json(rows))
}

#[derive(Deserialize)]
struct UploadQuery {
    #[serde(default)]
    name: String,
}

async fn upload(
    State(app): AppState,
    AuthUser(me, _): AuthUser,
    Query(q): Query<UploadQuery>,
    body: Bytes,
) -> ApiResult<(StatusCode, Json<Sticker>)> {
    // Tamanho máximo (GIF animado incluso): o escolhido no painel do administrador do app.
    let max_mb = crate::files::Policy::load(&app).await.sticker_max_mb;
    if body.is_empty() || body.len() as u64 > max_mb * 1024 * 1024 {
        return Err(bad(&format!("O sticker deve ter até {max_mb} MB")));
    }
    let mime = crate::social::sniff_image(&body).ok_or_else(|| bad("Use uma imagem PNG, JPEG, WebP ou GIF"))?;
    let hash = fingerprint(&body);
    let existing = app
        .db
        .query_one(
            "SELECT id, name, mime FROM stickers WHERE owner_id = ?1 AND hash = ?2",
            [me.id.as_str(), hash.as_str()],
            |r| Ok(sticker(r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .await?;
    if let Some(s) = existing {
        return Ok((StatusCode::OK, Json(s)));
    }
    let count = app
        .db
        .query_one("SELECT COUNT(*) FROM stickers WHERE owner_id = ?1", [me.id.as_str()], |r| r.get::<i64>(0))
        .await?
        .unwrap_or(0);
    if count >= MAX_PER_USER {
        return Err(bad("Limite de 200 stickers: apague alguns para adicionar outros"));
    }
    let id = uuid::Uuid::new_v4().simple().to_string();
    let name = free_name(q.name.trim(), &taken_names(&app, &me.id, &id).await?);
    app.db
        .execute(
            "INSERT INTO stickers (id, owner_id, name, mime, data, hash, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            libsql::params![id.as_str(), me.id.as_str(), name.as_str(), mime, body.to_vec(), hash, crate::now_ms()],
        )
        .await?;
    Ok((StatusCode::CREATED, Json(sticker(id, name, mime.to_string()))))
}

#[derive(Deserialize)]
struct RenameBody {
    name: String,
}

async fn rename(
    State(app): AppState,
    AuthUser(me, _): AuthUser,
    Path(id): Path<String>,
    Json(body): Json<RenameBody>,
) -> ApiResult<Json<Sticker>> {
    let name = body.name.trim().to_string();
    if let Some(e) = name_error(&name) {
        return Err(bad(e));
    }
    let row = app
        .db
        .query_one("SELECT mime FROM stickers WHERE id = ?1 AND owner_id = ?2", [id.as_str(), me.id.as_str()], |r| {
            r.get::<String>(0)
        })
        .await?
        .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "Sticker não encontrado"))?;
    if taken_names(&app, &me.id, &id).await?.contains(&name.to_lowercase()) {
        return Err(ApiError::new(StatusCode::CONFLICT, "Você já tem um sticker com esse nome"));
    }
    app.db
        .execute("UPDATE stickers SET name = ?1 WHERE id = ?2 AND owner_id = ?3", [name.as_str(), id.as_str(), me.id.as_str()])
        .await?;
    Ok(Json(sticker(id, name, row)))
}

async fn remove(State(app): AppState, AuthUser(me, _): AuthUser, Path(id): Path<String>) -> ApiResult<StatusCode> {
    app.db
        .execute("DELETE FROM stickers WHERE id = ?1 AND owner_id = ?2", [id.as_str(), me.id.as_str()])
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// A imagem continua acessível depois de apagada da coleção? Não: some, e a mensagem mostra
/// "sticker indisponível". Por isso a coleção só apaga o que é da pessoa.
async fn image(State(app): AppState, Path(id): Path<String>) -> Response {
    let row = app
        .db
        .query_one("SELECT mime, data FROM stickers WHERE id = ?1", [id.as_str()], |r| {
            Ok((r.get::<String>(0)?, r.get::<Vec<u8>>(1)?))
        })
        .await;
    match row {
        Ok(Some((mime, data))) => {
            ([(header::CONTENT_TYPE, mime), (header::CACHE_CONTROL, "public, max-age=31536000, immutable".into())], data)
                .into_response()
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::{fix_names, free_name, name_error};
    use std::collections::HashSet;

    #[test]
    fn nome_do_sticker() {
        assert!(name_error("gato").is_none());
        assert!(name_error("Coração2").is_none());
        assert!(name_error("ab").is_none());
        assert!(name_error("a").is_some());
        assert!(name_error("abcdefghijk").is_some());
        assert!(name_error("meu gato").is_some());
        assert!(name_error("gato!").is_some());
        assert!(name_error("PIN").is_some());
        assert!(name_error("da").is_some());
    }

    #[test]
    fn nome_livre() {
        let taken: HashSet<String> = ["gato".into(), "gato2".into(), "sticker".into()].into();
        assert_eq!(free_name("Gato", &taken), "Gato3");
        assert_eq!(free_name("Sticker salvo", &HashSet::new()), "Stickersal");
        assert_eq!(free_name("😀", &taken), "sticker2");
        assert_eq!(free_name("nsfw", &HashSet::new()), "sticker");
        let full: HashSet<String> = ["abcdefghij".into()].into();
        assert_eq!(free_name("abcdefghij", &full), "abcdefghi2");
    }

    #[test]
    fn corrige_nomes_antigos() {
        let fixed = fix_names([("1", "Sticker salvo"), ("2", "gato"), ("3", "GATO"), ("4", "Stickersal")].into_iter());
        // o válido mais antigo fica com o nome; os outros ganham um nome livre
        assert_eq!(fixed, vec![("1".to_string(), "Stickersa2".to_string()), ("3".to_string(), "GATO2".to_string())]);
    }

    #[test]
    fn mesma_imagem_mesma_impressao() {
        let a = super::fingerprint(b"GIF89a-um-gif");
        assert_eq!(a, super::fingerprint(b"GIF89a-um-gif"));
        assert_ne!(a, super::fingerprint(b"GIF89a-outro-gif"));
    }
}
