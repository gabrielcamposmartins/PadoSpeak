//! Convidados: o convite de um servidor que aceita convidados (`guilds.guests`, ligado por um administrador)
//! deixa quem não tem conta entrar **só com o nome**. A pessoa ganha uma conta temporária (`origin = 'guest'`,
//! sem senha) que:
//! - é membro só daquele servidor: vê os canais dele e conversa no privado com quem está nele;
//! - não tem amigos, não cria nem entra em outros servidores, não convida ninguém e não usa o assistente
//!   (veja `guest_blocked`, aplicado em `crate::api::AuthUser`);
//! - aparece na lista de membros só enquanto está online (o app esconde o convidado desconectado);
//! - fica guardada no aparelho para voltar depois; sem uso por `GUEST_TTL_MS`, vence: sai do servidor e perde
//!   as sessões (as mensagens continuam, com o nome);
//! - vira uma conta de verdade quando a pessoa quiser (`POST /api/me/upgrade`), com as conversas e o servidor.
use crate::api::{perm, require_perm, ApiError, AuthUser};
use crate::host::App;
use crate::models::{user_from_row, User, USER_COLS};
use axum::extract::{ConnectInfo, Path, State};
use axum::http::{HeaderMap, Method, StatusCode};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use std::net::SocketAddr;
use std::sync::Arc;

type AppState = State<Arc<App>>;
type ApiResult<T> = Result<T, ApiError>;

/// Sem abrir o app por este tempo, a conta de convidado vence.
pub const GUEST_TTL_MS: i64 = 30 * 24 * 3600 * 1000;
/// Renova a validade no máximo uma vez a cada tanto (cada abertura do app passa por aqui).
const TOUCH_EVERY_MS: i64 = 6 * 3600 * 1000;
const NAME_MAX: usize = 32;

/// Resposta às rotas que a conta de convidado não usa.
pub const GUEST_REFUSAL: &str = "Convidados não usam isso. Crie uma conta para ter acesso a tudo.";

pub fn router() -> Router<Arc<App>> {
    Router::new()
        .route("/api/invites/{code}", get(info))
        .route("/api/invites/{code}/guest", post(enter))
        .route("/api/me/upgrade", post(upgrade))
        .route("/api/guilds/{id}/guests/{user_id}", delete(remove))
}

/// O que a conta de convidado não pode chamar na API (o resto passa pelas permissões de sempre, como membro
/// do servidor do convite).
pub fn guest_blocked(method: &Method, path: &str) -> bool {
    let is = |p: &str| path == p;
    let under = |p: &str| path.starts_with(p);
    let seg: Vec<&str> = path.trim_start_matches('/').split('/').collect();
    (under("/api/admin/") && !is("/api/admin/access"))
        || (under("/api/agent")
            && !is("/api/agent/access")
            // o assistente do servidor na chamada: as opções dele e a fala das respostas
            && !(method == Method::GET && (under("/api/agent/voice/guilds/") || under("/api/agent/voice/speech/") || is("/api/agent/voice/health")))
            // parar a fala do assistente na chamada
            && !(method == Method::POST && under("/api/agent/voice/channels/") && path.ends_with("/stop-speech")))
        // a lista de amigos (sempre vazia) a abertura do app busca; pedir e aceitar amizade, não
        || (under("/api/friends") && method != Method::GET)
        || under("/api/lan/")
        || (is("/api/guilds") && method == Method::POST)
        || is("/api/guilds/join")
        // convite, sair do servidor (o convidado sai pela conta) e o registro do servidor
        || (seg.len() == 4 && seg[1] == "guilds" && matches!(seg[3], "invite" | "leave" | "log" | "guests"))
        || is("/api/me/password")
        || under("/api/me/email")
        || is("/api/me/google")
        || is("/api/me/username")
        || is("/api/me/account")
        // sons próprios (enviar e copiar) ocupam espaço no servidor
        || (is("/api/sounds") && method == Method::POST)
        || (under("/api/sounds/") && path.ends_with("/copy"))
}

/// Operações do WebSocket que o convidado não usa: aparecer na rede local e as pesquisas do assistente.
pub fn guest_op_blocked(op: &str) -> bool {
    op.starts_with("lan:") || op == "app:search"
}

fn invite_code(raw: &str) -> String {
    raw.trim().rsplit('/').next().unwrap_or_default().to_string()
}

/// Servidor do convite: `(id, aceita convidados)`.
async fn guild_of_invite(app: &App, code: &str) -> ApiResult<(String, bool)> {
    if app.lan.is_some() || code.is_empty() {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "Convite inválido"));
    }
    app.db
        .query_one("SELECT id, guests FROM guilds WHERE invite_code = ?1", [code], |r| Ok((r.get::<String>(0)?, r.get::<i64>(1)? != 0)))
        .await?
        .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "Convite inválido ou trocado. Peça um link novo."))
}

/// O convite aberto sem conta: o nome e o ícone do servidor, quantos membros e se aceita convidados.
async fn info(State(app): AppState, Path(code): Path<String>) -> ApiResult<Json<Value>> {
    let code = invite_code(&code);
    let (id, guests) = guild_of_invite(&app, &code).await?;
    let (name, color, icon_at) = app
        .db
        .query_one("SELECT name, icon_color, icon_at FROM guilds WHERE id = ?1", [id.as_str()], |r| {
            Ok((r.get::<String>(0)?, r.get::<String>(1)?, r.get::<Option<i64>>(2)?))
        })
        .await?
        .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "Convite inválido"))?;
    let members = app
        .db
        .query_one(
            "SELECT COUNT(*) FROM guild_members m JOIN users u ON u.id = m.user_id WHERE m.guild_id = ?1 AND u.origin <> 'guest'",
            [id.as_str()],
            |r| r.get::<i64>(0),
        )
        .await?
        .unwrap_or(0);
    Ok(Json(json!({
        "guild": { "id": id, "name": name, "iconColor": color, "iconUrl": icon_at.map(|v| format!("/api/guilds/{id}/icon?v={v}")) },
        "members": members,
        "guests": guests,
    })))
}

#[derive(Deserialize)]
struct EnterBody {
    name: String,
}

/// Entrar sem conta: cria a conta de convidado (só o nome), põe no servidor do convite e abre a sessão.
async fn enter(
    State(app): AppState,
    Path(code): Path<String>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(b): Json<EnterBody>,
) -> ApiResult<Json<Value>> {
    let code = invite_code(&code);
    let (guild_id, guests) = guild_of_invite(&app, &code).await?;
    if !guests {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "Este servidor não aceita convidados. Entre com uma conta."));
    }
    // No máximo 5 convidados seguidos do mesmo endereço por convite a cada 15 minutos.
    let ip = crate::hub::client_ip(addr, &headers).to_string();
    let key = format!("convidado:{code}");
    let limiter = &crate::ratelimit::LOGIN;
    let now = crate::now_ms();
    limiter
        .check(&ip, &key, now)
        .map_err(|ms| ApiError::new(StatusCode::TOO_MANY_REQUESTS, format!("Muitas entradas seguidas. Tente de novo em {}.", crate::ratelimit::wait_text(ms))))?;
    limiter.fail(&ip, &key, now);
    let name: String = crate::models::plain_text(&b.name).chars().filter(|c| !c.is_control()).collect::<String>().trim().chars().take(NAME_MAX).collect();
    if name.is_empty() {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "Diga o seu nome"));
    }
    let id = uuid::Uuid::new_v4().to_string();
    // nome de usuário interno e único (o convidado não entra com ele; vira o @ escolhido se criar a conta)
    let username = format!("convidado-{}", &id.replace('-', "")[..10]);
    app.db
        .execute(
            "INSERT INTO users (id, username, display_name, password_hash, avatar_color, created_at, origin, online_notify, guest_until) \
             VALUES (?1, ?2, ?3, '!guest', ?4, ?5, 'guest', 0, ?6)",
            libsql::params![id.as_str(), username.as_str(), name.as_str(), crate::api::random_color(), now, now + GUEST_TTL_MS],
        )
        .await?;
    let user = load(&app, &id).await?;
    crate::api::add_member(&app, &guild_id, &user).await?;
    let token = crate::auth::create_session(&app.db, &user.id).await?;
    Ok(Json(json!({ "token": token, "user": user, "guildId": guild_id })))
}

async fn load(app: &App, id: &str) -> ApiResult<User> {
    let sql = format!("SELECT {USER_COLS} FROM users u WHERE u.id = ?1");
    app.db
        .query_one(&sql, [id], user_from_row)
        .await?
        .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "Conta não encontrada"))
}

/// O convidado abriu o app: a conta vale mais `GUEST_TTL_MS` a partir de agora.
pub async fn touch(app: &App, user: &User) {
    if !user.guest {
        return;
    }
    let now = crate::now_ms();
    let _ = app
        .db
        .execute(
            "UPDATE users SET guest_until = ?1 WHERE id = ?2 AND origin = 'guest' AND guest_until IS NOT NULL AND guest_until < ?3",
            libsql::params![now + GUEST_TTL_MS, user.id.as_str(), now + GUEST_TTL_MS - TOUCH_EVERY_MS],
        )
        .await;
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpgradeBody {
    username: String,
    password: String,
    #[serde(default)]
    display_name: Option<String>,
}

/// O convidado cria a conta: escolhe o @ e a senha. Continua no servidor, com as conversas e as mensagens.
async fn upgrade(State(app): AppState, AuthUser(me, _): AuthUser, Json(b): Json<UpgradeBody>) -> ApiResult<Json<User>> {
    if !me.guest {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "Esta conta já é uma conta de verdade"));
    }
    if !app.config.allow_registration {
        return Err(ApiError::new(StatusCode::FORBIDDEN, "Cadastro desativado neste servidor"));
    }
    let username = b.username.trim().trim_start_matches('@').to_string();
    crate::api::check_username(&username)?;
    if b.password.chars().count() < 6 {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "A senha deve ter pelo menos 6 caracteres"));
    }
    let taken = app
        .db
        .query_one("SELECT 1 FROM users WHERE username = ?1 AND id <> ?2", [username.as_str(), me.id.as_str()], |_| Ok(()))
        .await?;
    if taken.is_some() {
        return Err(ApiError::new(StatusCode::CONFLICT, "Nome de usuário já em uso"));
    }
    let display_name = b
        .display_name
        .and_then(|d| crate::models::fit_formatted(&d, crate::models::NAME_MAX, crate::models::NAME_RAW_MAX))
        .filter(|d| crate::models::visible_len(d) > 0)
        .unwrap_or_else(|| me.display_name.clone());
    let hash = crate::auth::hash_password(b.password).await;
    app.db
        .execute(
            "UPDATE users SET username = ?1, display_name = ?2, password_hash = ?3, origin = 'local', guest_until = NULL, online_notify = 1 \
             WHERE id = ?4 AND origin = 'guest'",
            libsql::params![username.as_str(), display_name.as_str(), hash, me.id.as_str()],
        )
        .await?;
    // todos que veem a pessoa recebem o perfil novo (sem a marca de convidado)
    Ok(Json(crate::social::broadcast_user(&app, &me.id).await?))
}

/// Um administrador tira um convidado do servidor (a conta dele deixa de valer).
async fn remove(State(app): AppState, AuthUser(me, _): AuthUser, Path((guild_id, user_id)): Path<(String, String)>) -> ApiResult<Json<Value>> {
    require_perm(&app, &guild_id, &me.id, perm::ADMIN, "Apenas administradores podem tirar convidados").await?;
    let guest = app
        .db
        .query_one(
            "SELECT 1 FROM users u JOIN guild_members m ON m.user_id = u.id WHERE u.id = ?1 AND m.guild_id = ?2 AND u.origin = 'guest'",
            [user_id.as_str(), guild_id.as_str()],
            |_| Ok(()),
        )
        .await?;
    if guest.is_none() {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "Convidado não encontrado"));
    }
    expire(&app, &user_id, "removed").await;
    app.audit(crate::audit::Entry::new(&guild_id, "guest.remove", &me.id).target(&user_id));
    Ok(Json(json!({ "ok": true })))
}

/// O servidor deixou de aceitar convidados: todos os que estavam nele saem.
pub async fn remove_all(app: &App, guild_id: &str) {
    let ids = app
        .db
        .query_all(
            "SELECT u.id FROM users u JOIN guild_members m ON m.user_id = u.id WHERE m.guild_id = ?1 AND u.origin = 'guest'",
            [guild_id],
            |r| r.get::<String>(0),
        )
        .await
        .unwrap_or_default();
    for id in ids {
        expire(app, &id, "closed").await;
    }
}

/// A conta de convidado deixa de valer: sai dos servidores, perde as sessões e as notificações. A linha da
/// conta fica (sem servidor e sem sessão), para as mensagens dela continuarem com o nome.
async fn expire(app: &App, user_id: &str, reason: &str) {
    app.hub.to_user(user_id, "guest:ended", json!({ "reason": reason }));
    let guilds = app
        .db
        .query_all("SELECT guild_id FROM guild_members WHERE user_id = ?1", [user_id], |r| r.get::<String>(0))
        .await
        .unwrap_or_default();
    for g in &guilds {
        let _ = app.db.execute("DELETE FROM guild_members WHERE guild_id = ?1 AND user_id = ?2", [g.as_str(), user_id]).await;
        let _ = app
            .db
            .execute("DELETE FROM channel_access WHERE user_id = ?1 AND channel_id IN (SELECT id FROM channels WHERE guild_id = ?2)", [user_id, g.as_str()])
            .await;
        let _ = crate::roles::forget_member(app, g, user_id).await;
        app.hub.leave_guild(user_id, g);
        app.hub.to_guild(g, "member:left", json!({ "guildId": g, "userId": user_id }));
        let _ = crate::api::refresh_audiences(app, Some(g)).await;
    }
    for sql in [
        "DELETE FROM sessions WHERE user_id = ?1",
        "DELETE FROM push_subscriptions WHERE user_id = ?1",
        "UPDATE users SET guest_until = NULL WHERE id = ?1 AND origin = 'guest'",
    ] {
        let _ = app.db.execute(sql, [user_id]).await;
    }
}

/// De tempos em tempos: as contas de convidado sem uso há `GUEST_TTL_MS` vencem.
pub fn spawn_sweeper(app: Arc<App>) {
    tokio::spawn(async move {
        let shutdown = app.hub.shutdown.clone();
        loop {
            tokio::select! {
                _ = tokio::time::sleep(std::time::Duration::from_secs(600)) => {}
                _ = shutdown.cancelled() => break,
            }
            let due = app
                .db
                .query_all(
                    "SELECT id FROM users WHERE origin = 'guest' AND guest_until IS NOT NULL AND guest_until < ?1 LIMIT 200",
                    [crate::now_ms()],
                    |r| r.get::<String>(0),
                )
                .await
                .unwrap_or_default();
            for id in due {
                if !app.hub.is_connected(&id) {
                    expire(&app, &id, "expired").await;
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn convidado_nao_usa_amigos_assistente_nem_convite() {
        // o assistente do servidor na chamada: ver as opções e ouvir as respostas, sim; mudar as opções, não
        assert!(!guest_blocked(&Method::GET, "/api/agent/voice/guilds/g1"));
        assert!(!guest_blocked(&Method::GET, "/api/agent/voice/speech/abc"));
        assert!(!guest_blocked(&Method::GET, "/api/agent/voice/health"));
        assert!(!guest_blocked(&Method::POST, "/api/agent/voice/channels/c1/stop-speech"));
        assert!(guest_blocked(&Method::PUT, "/api/agent/voice/channels/c1/pause"));
        assert!(guest_blocked(&Method::PUT, "/api/agent/voice/guilds/g1"));
        assert!(guest_blocked(&Method::GET, "/api/agent"));
        let get = Method::GET;
        let post = Method::POST;
        assert!(!guest_blocked(&get, "/api/friends") && guest_blocked(&post, "/api/friends"));
        for p in ["/api/friends/x/accept", "/api/agent", "/api/agent/messages", "/api/admin/overview", "/api/guilds/join", "/api/guilds/g1/invite", "/api/guilds/g1/leave", "/api/me/password", "/api/me/email/verify", "/api/lan/peers"] {
            assert!(guest_blocked(&get, p) || guest_blocked(&post, p), "{p}");
        }
        assert!(guest_blocked(&post, "/api/guilds"));
        assert!(!guest_blocked(&get, "/api/guilds"));
        for p in ["/api/me", "/api/friends", "/api/admin/access", "/api/agent/access", "/api/guilds/g1", "/api/channels/c1/messages", "/api/dms", "/api/files", "/api/me/upgrade", "/api/users/u1"] {
            assert!(!guest_blocked(&get, p), "{p}");
        }
        for p in ["/api/me/upgrade", "/api/files", "/api/dms"] {
            assert!(!guest_blocked(&post, p), "{p}");
        }
        assert!(guest_op_blocked("lan:hello") && !guest_op_blocked("message:send"));
    }
}
