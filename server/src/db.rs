//! Banco de dados Turso / libSQL.
//!
//! Modos (variáveis de ambiente):
//! - Local (padrão):          arquivo `<data_dir>/padospeak.db`
//! - `turso dev` (sqld local): `DATABASE_URL=http://127.0.0.1:8080`
//! - Turso Cloud:             `DATABASE_URL=libsql://<db>.turso.io` + `TURSO_AUTH_TOKEN`
//! - Réplica embarcada:       `TURSO_SYNC_URL=libsql://...` + `TURSO_AUTH_TOKEN` (arquivo local sincronizado)
//!
//! O texto das mensagens é guardado cifrado (veja `crypto.rs`).
use crate::crypto::Cipher;
use libsql::params::{IntoParams, Params};
use libsql::{Builder, Connection, Database, Row, Value};
use serde::Serialize;
use std::future::Future;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

pub type DbResult<T> = Result<T, libsql::Error>;

/// Tempo máximo de uma consulta ou transação: com o banco travado, o pedido falha em vez de ficar
/// pendurado (e de prender quem o fez, como a conexão de uma pessoa).
const DB_TIMEOUT: Duration = Duration::from_secs(15);
const DB_TIMEOUT_MESSAGE: &str = "o banco de dados não respondeu a tempo";

/// Limita `work` a `DB_TIMEOUT`; `what` diz o que era no log (o SQL não traz os valores).
pub async fn limited<T>(what: &str, work: impl Future<Output = DbResult<T>>) -> DbResult<T> {
    limited_for(DB_TIMEOUT, what, work).await
}

async fn limited_for<T>(limit: Duration, what: &str, work: impl Future<Output = DbResult<T>>) -> DbResult<T> {
    tokio::time::timeout(limit, work).await.unwrap_or_else(|_| {
        let what: String = what.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(80).collect();
        eprintln!("banco: desistiu depois de {} s: {what}", limit.as_secs());
        Err(libsql::Error::ConnectionFailed(DB_TIMEOUT_MESSAGE.into()))
    })
}

/// O erro veio do tempo limite (`limited`)?
pub fn timed_out(e: &libsql::Error) -> bool {
    matches!(e, libsql::Error::ConnectionFailed(m) if m == DB_TIMEOUT_MESSAGE)
}

/// Várias gravações que valem juntas (tudo ou nada), mandadas ao banco num pedido só (`Db::write_batch`).
///
/// Por que não `conn.transaction()`: no banco remoto (o sqld da VM), a transação é uma conversa de vários
/// pedidos HTTP (BEGIN, cada instrução, COMMIT). Se o tempo limite (`limited`) corta essa conversa no meio,
/// o BEGIN fica aberto no sqld segurando a escrita até expirar, e o ROLLBACK que a biblioteca manda depois
/// chega com a "baton" errada e é recusado. Foi o que travou o banco em 28/12/2026: as outras escritas
/// ficaram esperando girando a CPU e a VM inteira parou. Aqui BEGIN, instruções e COMMIT vão juntos e o sqld
/// executa tudo de uma vez; desistir de esperar não deixa nada aberto.
///
/// O lote da libsql não aceita parâmetros, então os valores entram no SQL como literais do SQLite
/// (`literal`): texto entre aspas simples com as aspas de dentro dobradas (a única forma de escape do
/// SQLite), bytes em `X'…'`. Nas instruções, use só `?1`, `?2`… (como no resto do código).
#[derive(Default)]
pub struct WriteBatch {
    sql: String,
}

impl WriteBatch {
    pub fn new() -> Self {
        Self::default()
    }

    /// Acrescenta uma instrução com parâmetros posicionais (`?1`, `?2`…).
    pub fn add(&mut self, sql: &str, params: impl IntoParams) -> DbResult<()> {
        let values = match params.into_params()? {
            Params::None => Vec::new(),
            Params::Positional(v) => v,
            Params::Named(_) => return Err(misuse("use parâmetros posicionais (?1, ?2…)")),
        };
        self.sql.push_str(&bind(sql, &values)?);
        self.sql.push_str(";\n");
        Ok(())
    }

    pub fn is_empty(&self) -> bool {
        self.sql.is_empty()
    }
}

fn misuse(msg: &str) -> libsql::Error {
    libsql::Error::Misuse(format!("lote de gravações: {msg}"))
}

/// Troca cada `?N` pelo valor N como literal (fora de textos entre aspas simples e de nomes entre aspas
/// duplas). Todo valor tem de ser usado: sobrar um é engano de quem montou a instrução.
fn bind(sql: &str, values: &[Value]) -> DbResult<String> {
    let mut out = String::with_capacity(sql.len() + 16 * values.len());
    let mut used = vec![false; values.len()];
    let mut quote: Option<char> = None;
    let mut chars = sql.chars().peekable();
    while let Some(c) = chars.next() {
        match quote {
            Some(q) => {
                out.push(c);
                if c == q {
                    quote = None;
                }
            }
            None if c == '\'' || c == '"' => {
                out.push(c);
                quote = Some(c);
            }
            None if c == '?' => {
                let mut digits = String::new();
                while let Some(d) = chars.next_if(char::is_ascii_digit) {
                    digits.push(d);
                }
                let n: usize = digits.parse().map_err(|_| misuse("use ?1, ?2… (com o número)"))?;
                let i = n.checked_sub(1).filter(|i| *i < values.len()).ok_or_else(|| misuse("parâmetro sem valor"))?;
                used[i] = true;
                out.push_str(&literal(&values[i])?);
            }
            None => out.push(c),
        }
    }
    if quote.is_some() {
        return Err(misuse("aspas sem fechar"));
    }
    if used.contains(&false) {
        return Err(misuse("sobrou parâmetro sem uso"));
    }
    Ok(out)
}

/// Um valor como literal do SQLite. Números negativos vão entre parênteses (`x -?1` não vira `x --1`,
/// um comentário). Números com vírgula ficam de fora: o SQLite lê alguns deles com o último bit diferente
/// (1.5e-300, por exemplo), e o lote gravaria um valor que não é o que veio; grave esses com `execute`.
fn literal(v: &Value) -> DbResult<String> {
    use std::fmt::Write;
    Ok(match v {
        Value::Null => "NULL".into(),
        Value::Integer(i) if *i < 0 => format!("({i})"),
        Value::Integer(i) => i.to_string(),
        Value::Real(_) => return Err(misuse("número com vírgula não vai em lote (grave com execute)")),
        Value::Text(s) => {
            if s.contains('\0') {
                return Err(misuse("texto com caractere nulo"));
            }
            format!("'{}'", s.replace('\'', "''"))
        }
        Value::Blob(b) => {
            let mut s = String::with_capacity(b.len() * 2 + 3);
            s.push_str("X'");
            for byte in b {
                let _ = write!(s, "{byte:02X}");
            }
            s.push('\'');
            s
        }
    })
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DbInfo {
    pub mode: &'static str,
    pub location: String,
    /// Problema com a chave das mensagens (aparece no log e no painel).
    pub key_warning: Option<String>,
}

#[derive(Clone)]
pub struct Db {
    database: Arc<Database>,
    local: bool,
    pub info: DbInfo,
    /// Cifra o texto das mensagens antes de gravar e abre ao ler.
    pub cipher: Cipher,
}

const MIGRATIONS: &str = r#"
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  avatar_color TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS guilds (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  icon_color TEXT NOT NULL,
  owner_id TEXT NOT NULL REFERENCES users(id),
  invite_code TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS guild_members (
  guild_id TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (guild_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_members_user ON guild_members(user_id);
CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('text', 'voice')),
  position INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_channels_guild ON channels(guild_id);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  author_id TEXT NOT NULL REFERENCES users(id),
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  edited_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_messages_channel ON messages(channel_id, created_at);
-- Assistente (`crate::agent`): a conversa de cada pessoa com o agente, turno a turno, com os blocos da API
-- como vieram (selados), para reenviar o histórico sem mudar nada.
CREATE TABLE IF NOT EXISTS agent_turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_turns_user ON agent_turns(user_id, id);
-- Chaveiro do assistente: chaves da API (seladas) do app (`user_id` vazio) e de cada pessoa.
CREATE TABLE IF NOT EXISTS agent_keys (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  secret TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_keys_user ON agent_keys(user_id);
-- A escolha de cada pessoa: a chave dela (vazio = a do app) e o modelo (vazio = o do app).
CREATE TABLE IF NOT EXISTS agent_prefs (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  key_id TEXT,
  model TEXT
);
-- Quem pode usar o assistente, quando o dono escolhe só algumas pessoas (`agent_app_access = list`; veja
-- `crate::agent`). Sem a liberação, o assistente não aparece para a pessoa.
CREATE TABLE IF NOT EXISTS agent_app_users (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  added_at INTEGER NOT NULL
);
-- Mensagens agendadas pelo assistente (`crate::agent_jobs`): o texto selado, quando roda e se repete.
CREATE TABLE IF NOT EXISTS agent_jobs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL,
  content TEXT NOT NULL,
  run_at INTEGER NOT NULL,
  repeat_min INTEGER,
  label TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  runs INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS agent_jobs_run ON agent_jobs(run_at);
-- Votos das enquetes (`crate::polls`): uma linha por opção escolhida.
-- Tokens gastos com o assistente, por pessoa, dia (UTC) e chave (`own` = 1 é a chave da própria pessoa).
CREATE TABLE IF NOT EXISTS agent_usage (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  own INTEGER NOT NULL DEFAULT 0,
  requests INTEGER NOT NULL DEFAULT 0,
  input INTEGER NOT NULL DEFAULT 0,
  output INTEGER NOT NULL DEFAULT 0,
  cache_read INTEGER NOT NULL DEFAULT 0,
  cache_write INTEGER NOT NULL DEFAULT 0,
  web_searches INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day, own)
);
-- Registro das conversas com o assistente do servidor (na chamada e com @assistente), para os administradores do
-- servidor: o pedido, a resposta e as ferramentas usadas. Cada servidor guarda os últimos (veja `crate::voice_agent`).
CREATE TABLE IF NOT EXISTS agent_server_log (
  id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL REFERENCES guilds(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  source TEXT NOT NULL,
  question TEXT NOT NULL,
  answer TEXT NOT NULL DEFAULT '',
  tools TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'ok',
  detail TEXT,
  ms INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_server_log_guild ON agent_server_log(guild_id, created_at);
CREATE TABLE IF NOT EXISTS poll_votes (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  option INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id, option)
);
-- Nós de mídia (`crate::media`): SFU das chamadas e token da música em outra máquina. O segredo do
-- pareamento fica selado; `priority` menor recebe as salas primeiro.
CREATE TABLE IF NOT EXISTS media_nodes (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  secret TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  last_seen INTEGER
);
-- Cargos dos servidores (`crate::roles`): nome, cor, as permissões que dão e quem tem cada um.
CREATE TABLE IF NOT EXISTS roles (
  id TEXT PRIMARY KEY,
  guild_id TEXT NOT NULL,
  name TEXT NOT NULL,
  color TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  perms INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS roles_guild ON roles(guild_id);
CREATE TABLE IF NOT EXISTS role_members (
  role_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  PRIMARY KEY (role_id, user_id)
);
CREATE INDEX IF NOT EXISTS role_members_user ON role_members(user_id);
"#;

/// Cada item leva o banco para a versão indicada.
const VERSIONED: &[(i64, &str)] = &[
    (
    2,
    r#"
ALTER TABLE users ADD COLUMN bio TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN avatar_at INTEGER;
CREATE TABLE IF NOT EXISTS avatars (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  mime TEXT NOT NULL,
  data BLOB NOT NULL
);
-- Par canônico (user_a < user_b); requester_id indica quem pediu.
CREATE TABLE IF NOT EXISTS friendships (
  user_a TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_b TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('pending', 'accepted')),
  requester_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_a, user_b)
);
CREATE INDEX IF NOT EXISTS idx_friendships_b ON friendships(user_b);
CREATE TABLE IF NOT EXISTS dm_channels (
  id TEXT PRIMARY KEY,
  user_a TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_b TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  last_message_at INTEGER NOT NULL,
  UNIQUE (user_a, user_b)
);
CREATE INDEX IF NOT EXISTS idx_dm_b ON dm_channels(user_b);
CREATE TABLE IF NOT EXISTS dm_messages (
  id TEXT PRIMARY KEY,
  dm_id TEXT NOT NULL REFERENCES dm_channels(id) ON DELETE CASCADE,
  author_id TEXT NOT NULL REFERENCES users(id),
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  edited_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_dm_messages ON dm_messages(dm_id, created_at);
"#,
    ),
    (
        3,
        r#"
-- Status escolhido pelo usuário (online, away, busy, invisible) e "chamar atenção".
ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'online';
ALTER TABLE users ADD COLUMN allow_nudges INTEGER NOT NULL DEFAULT 1;
CREATE TABLE IF NOT EXISTS nudge_blocks (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, blocked_id)
);
"#,
    ),
    (
        4,
        r#"
-- Cores do nome e da mensagem pessoal; origem do perfil ('local' = conta deste servidor,
-- 'lan' = perfil de outro PC da rede, autenticado pela chave do PC dele na primeira conexão).
ALTER TABLE users ADD COLUMN name_color TEXT;
ALTER TABLE users ADD COLUMN bio_color TEXT;
ALTER TABLE users ADD COLUMN origin TEXT NOT NULL DEFAULT 'local';
ALTER TABLE users ADD COLUMN lan_key_hash TEXT;
"#,
    ),
    (
        5,
        r#"
-- Coleção de stickers de cada pessoa (PNG, JPEG, WebP ou GIF animado).
CREATE TABLE IF NOT EXISTS stickers (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  data BLOB NOT NULL,
  hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stickers_owner ON stickers(owner_id, hash);
"#,
    ),
    (
        6,
        r#"
-- Cor do banner do perfil (acima da foto).
ALTER TABLE users ADD COLUMN banner_color TEXT;
"#,
    ),
    (
        7,
        r#"
-- Aparelhos inscritos nas notificações push (navegador ou app instalado no celular).
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id);
"#,
    ),
    (
        8,
        r#"
-- Responder: a mensagem guarda a que ela responde.
ALTER TABLE messages ADD COLUMN reply_to TEXT;
ALTER TABLE dm_messages ADD COLUMN reply_to TEXT;
-- Arquivos enviados nas conversas (o conteúdo fica no disco, cifrado).
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  guild_id TEXT,
  channel_id TEXT NOT NULL,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_files_guild ON files(guild_id, created_at);
CREATE INDEX IF NOT EXISTS idx_files_channel ON files(channel_id);
-- Ícone do servidor (imagem escolhida pelo dono).
ALTER TABLE guilds ADD COLUMN icon_at INTEGER;
CREATE TABLE IF NOT EXISTS guild_icons (
  guild_id TEXT PRIMARY KEY,
  mime TEXT NOT NULL,
  data BLOB NOT NULL
);
"#,
    ),
    (
        9,
        r#"
-- Reações nas mensagens (canais e conversas diretas): um emoticon por pessoa, cada um conta uma vez.
CREATE TABLE IF NOT EXISTS message_reactions (
  message_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  emoji TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id, emoji)
);
CREATE INDEX IF NOT EXISTS idx_reactions_message ON message_reactions(message_id, created_at);
"#,
    ),
    (
        10,
        r#"
-- Permissões por membro (bits: 1 admin, 2 convidar, 4 criar/editar canais). O dono tem todas.
ALTER TABLE guild_members ADD COLUMN perms INTEGER NOT NULL DEFAULT 0;
-- Músicas favoritas de cada pessoa.
CREATE TABLE IF NOT EXISTS music_favorites (
  user_id TEXT NOT NULL,
  track_key TEXT NOT NULL,
  title TEXT NOT NULL,
  artist TEXT,
  page_url TEXT NOT NULL,
  thumbnail TEXT,
  duration_ms INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, track_key)
);
-- Músicas tocadas em cada servidor (para "Mais tocadas"; guarda só as últimas 2 semanas).
CREATE TABLE IF NOT EXISTS music_plays (
  guild_id TEXT NOT NULL,
  track_key TEXT NOT NULL,
  title TEXT NOT NULL,
  artist TEXT,
  page_url TEXT NOT NULL,
  thumbnail TEXT,
  duration_ms INTEGER,
  played_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_music_plays ON music_plays(guild_id, played_at);
-- Canais privados: só quem está em channel_access (além do dono e dos admins) vê.
ALTER TABLE channels ADD COLUMN private INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS channel_access (
  channel_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  PRIMARY KEY (channel_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_channel_access_user ON channel_access(user_id);
-- Arquivos comprimidos (gzip) no disco: `encoding` e o tamanho ocupado.
ALTER TABLE files ADD COLUMN encoding TEXT;
ALTER TABLE files ADD COLUMN stored INTEGER;
"#,
    ),
    (
        11,
        r#"
-- Permissões: quem não está na lista personalizada (custom = 0) tem as do padrão do servidor
-- (bits como em `perms`; 2 = convidar). Quem já tinha alguma permissão entra na lista.
ALTER TABLE guilds ADD COLUMN default_perms INTEGER NOT NULL DEFAULT 2;
ALTER TABLE guild_members ADD COLUMN custom INTEGER NOT NULL DEFAULT 0;
UPDATE guild_members SET custom = 1 WHERE perms != 0;
-- Validade (ms) dos arquivos e das mensagens de voz novas de cada servidor (NULL = não expiram).
ALTER TABLE guilds ADD COLUMN file_ttl_ms INTEGER;
ALTER TABLE guilds ADD COLUMN voice_ttl_ms INTEGER;
-- Arquivos: quando expiram, se passaram do tamanho normal (big), se são mensagem de voz e a
-- mensagem que os mostra (some junto quando o arquivo expira).
ALTER TABLE files ADD COLUMN expires_at INTEGER;
ALTER TABLE files ADD COLUMN big INTEGER NOT NULL DEFAULT 0;
ALTER TABLE files ADD COLUMN kind TEXT;
ALTER TABLE files ADD COLUMN message_id TEXT;
CREATE INDEX IF NOT EXISTS idx_files_expires ON files(expires_at);
CREATE INDEX IF NOT EXISTS idx_files_message ON files(message_id);
-- Notificações de cada pessoa em cada servidor (JSON).
CREATE TABLE IF NOT EXISTS guild_notify (
  user_id TEXT NOT NULL,
  guild_id TEXT NOT NULL,
  settings TEXT NOT NULL,
  PRIMARY KEY (user_id, guild_id)
);
"#,
    ),
    (
        12,
        r#"
-- Cor padrão das mensagens de cada pessoa e, no servidor, a cor do servidor e como ela se combina
-- com a das pessoas (server = a do servidor vale; user = a de cada um; user_first = a de cada um,
-- ou a do servidor para quem não escolheu).
ALTER TABLE users ADD COLUMN message_color TEXT;
ALTER TABLE guilds ADD COLUMN msg_color TEXT;
ALTER TABLE guilds ADD COLUMN msg_color_mode TEXT NOT NULL DEFAULT 'user';
-- Som para todos quando alguém é movido de canal de voz.
ALTER TABLE guilds ADD COLUMN move_sound INTEGER NOT NULL DEFAULT 1;
-- Imagens de fundo (da tela de início de cada pessoa e de cada servidor).
ALTER TABLE users ADD COLUMN background_at INTEGER;
ALTER TABLE guilds ADD COLUMN background_at INTEGER;
CREATE TABLE IF NOT EXISTS backgrounds (
  owner_id TEXT PRIMARY KEY,
  mime TEXT NOT NULL,
  data BLOB NOT NULL
);
-- Até onde cada pessoa recebeu e leu cada conversa/canal (os "vistos").
CREATE TABLE IF NOT EXISTS read_marks (
  channel_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  delivered_at INTEGER NOT NULL DEFAULT 0,
  read_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (channel_id, user_id)
);
-- Registro do servidor: entradas e saídas, voz (com o tempo), mensagens e mudanças (detalhe cifrado).
CREATE TABLE IF NOT EXISTS guild_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  actor_id TEXT,
  target_id TEXT,
  channel_id TEXT,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_guild_log ON guild_log(guild_id, at);
"#,
    ),
    (
        13,
        r#"
-- Painel do administrador: cada vez que o app fica aberto (plataforma, aparelho, de quando a quando).
CREATE TABLE IF NOT EXISTS app_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  device TEXT,
  os TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_app_sessions_user ON app_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_app_sessions_end ON app_sessions(ended_at);
-- Quem o dono do app liberou para ver o painel.
CREATE TABLE IF NOT EXISTS app_admins (
  user_id TEXT PRIMARY KEY,
  granted_at INTEGER NOT NULL
);
"#,
    ),
    (
        14,
        r#"
-- Senha redefinida pelo administrador: a senha guardada é um código temporário, e no próximo login a
-- pessoa cria uma senha nova.
ALTER TABLE users ADD COLUMN must_reset INTEGER NOT NULL DEFAULT 0;
"#,
    ),
    (
        15,
        r#"
-- Arquivo marcado como NSFW por quem enviou: aparece borrado até a pessoa clicar.
ALTER TABLE files ADD COLUMN nsfw INTEGER NOT NULL DEFAULT 0;
"#,
    ),
    (
        16,
        r#"
-- Marcas que valem só para quem marcou: mensagem excluída para mim (`hidden`) e foto/vídeo que eu
-- marquei como NSFW (`nsfw`).
CREATE TABLE IF NOT EXISTS message_marks (
  user_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, message_id, kind)
);
"#,
    ),
    (
        17,
        r#"
-- Canal de voz que avisa os membros quando alguém entra (escolhido nas configurações do servidor).
ALTER TABLE channels ADD COLUMN announce_join INTEGER NOT NULL DEFAULT 1;
"#,
    ),
    (
        18,
        r#"
-- Sons rápidos: a biblioteca de cada pessoa (até 10) e os botões do atalho; o servidor pode desligar.
CREATE TABLE IF NOT EXISTS sounds (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  icon TEXT NOT NULL,
  tone TEXT NOT NULL,
  mime TEXT NOT NULL,
  data BLOB NOT NULL,
  duration_ms INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sounds_owner ON sounds(owner_id, created_at);
CREATE TABLE IF NOT EXISTS sound_boards (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  slots TEXT NOT NULL,
  rows INTEGER NOT NULL DEFAULT 2
);
ALTER TABLE guilds ADD COLUMN sounds INTEGER NOT NULL DEFAULT 1;
"#,
    ),
    (
        19,
        r#"
-- Conta: e-mail confirmado (para entrar e recuperar a senha) e o Google vinculado.
ALTER TABLE users ADD COLUMN email TEXT;
ALTER TABLE users ADD COLUMN google_sub TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google ON users(google_sub);
-- Código mandado para confirmar o e-mail (um por pessoa).
CREATE TABLE IF NOT EXISTS email_codes (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  sent_at INTEGER NOT NULL
);
-- "Esqueci a senha": código que vale no lugar da senha por um tempo (não troca a senha).
CREATE TABLE IF NOT EXISTS password_resets (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);
"#,
    ),
    (
        20,
        r#"
-- Sons rápidos silenciados para todos no servidor (JSON com os ids das pessoas).
ALTER TABLE guilds ADD COLUMN sound_mutes TEXT NOT NULL DEFAULT '[]';
-- Avisar os amigos quando fico online: bit 1 pelo computador, bit 2 pelo celular (padrão: só computador).
ALTER TABLE users ADD COLUMN online_notify INTEGER NOT NULL DEFAULT 1;
-- Pessoas bloqueadas: a amizade acaba e nenhum dos dois manda pedido de amizade ao outro.
CREATE TABLE IF NOT EXISTS user_blocks (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, blocked_id)
);
CREATE INDEX IF NOT EXISTS idx_user_blocks_blocked ON user_blocks(blocked_id);
-- Conversa privada tirada da lista (o X): volta ao abrir de novo ou quando chega mensagem nova.
CREATE TABLE IF NOT EXISTS dm_hidden (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dm_id TEXT NOT NULL REFERENCES dm_channels(id) ON DELETE CASCADE,
  hidden_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, dm_id)
);
"#,
    ),
    (
        21,
        r#"
-- "Esconder meu perfil de": essas pessoas não veem a foto, a mensagem pessoal nem o banner do dono.
CREATE TABLE IF NOT EXISTS profile_hidden (
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  viewer_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (owner_id, viewer_id)
);
"#,
    ),
    (
        22,
        r#"
-- Permissões de música (64 a 4096: pôr, pausar, pular, tirar da fila, voltar, recomeçar e limpar a fila).
-- Até aqui todos podiam tudo na música: continua assim.
UPDATE guilds SET default_perms = default_perms | 8128;
UPDATE guild_members SET perms = perms | 8128 WHERE custom = 1;
"#,
    ),
    (
        23,
        r#"
-- Permissão de tocar efeitos sonoros nos canais de voz (8192). Até aqui todos podiam: continua assim.
UPDATE guilds SET default_perms = default_perms | 8192;
UPDATE guild_members SET perms = perms | 8192 WHERE custom = 1;
"#,
    ),
    (
        24,
        r#"
-- Mensagens fixadas numa conversa privada ou num canal de texto (`channel_id` = o canal ou a conversa).
CREATE TABLE IF NOT EXISTS pins (
  message_id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL,
  pinned_by TEXT NOT NULL,
  pinned_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pins_channel ON pins(channel_id, pinned_at);
-- Permissão de fixar mensagens (16384), liberada para todos como as outras do dia a dia.
UPDATE guilds SET default_perms = default_perms | 16384;
UPDATE guild_members SET perms = perms | 16384 WHERE custom = 1;
-- Favoritas: marca só de quem favoritou (`message_marks.kind = 'star'`), listada pela data.
CREATE INDEX IF NOT EXISTS idx_marks_kind ON message_marks(user_id, kind, created_at);
"#,
    ),
    (
        25,
        r#"
-- Tarefas agendadas do assistente de qualquer tipo: `kind` = message (o texto em `content`), action (uma
-- ferramenta exata: JSON {tool, input}) ou task (uma instrução que o assistente faz sozinho na hora). `tz` é o
-- fuso da pessoa (minutos) quando agendou, para a tarefa saber a hora local.
ALTER TABLE agent_jobs ADD COLUMN kind TEXT NOT NULL DEFAULT 'message';
ALTER TABLE agent_jobs ADD COLUMN tz INTEGER NOT NULL DEFAULT 0;
"#,
    ),
    (
        26,
        r#"
-- Modo automático do assistente: as ações que pediriam confirmação rodam direto (escolha de cada pessoa).
ALTER TABLE agent_prefs ADD COLUMN auto INTEGER NOT NULL DEFAULT 0;
"#,
    ),
    (
        27,
        r#"
-- Como cada nó de mídia recebe as chamadas (Painel → Mídia): `all` (voz, câmera e tela pelo SFU), `voice` (só a
-- voz pelo SFU; câmera e tela direto entre as pessoas) ou `off` (nenhuma chamada; o nó fica só com o resto).
ALTER TABLE media_nodes ADD COLUMN sfu_mode TEXT NOT NULL DEFAULT 'all';
"#,
    ),
    (
        28,
        r#"
-- Chaves do assistente de outros provedores além da Anthropic (veja `crate::agent_llm`): o provedor, o endereço
-- (só no `custom`, digitado pelo dono) e o modelo escolhido para a chave (vazio nas de antes: vale o do painel).
ALTER TABLE agent_keys ADD COLUMN provider TEXT NOT NULL DEFAULT 'anthropic';
ALTER TABLE agent_keys ADD COLUMN base_url TEXT;
ALTER TABLE agent_keys ADD COLUMN model TEXT;
"#,
    ),
    (
        29,
        r#"
-- O assistente usado por outros programas com IA do computador, pelo MCP do app do Windows (veja
-- `crate::agent_mcp`): cada pessoa liga em Configurações → Assistente; começa desligado.
ALTER TABLE agent_prefs ADD COLUMN mcp INTEGER NOT NULL DEFAULT 0;
"#,
    ),
    (
        30,
        r#"
-- Canal privado por cargo: quem tem um destes cargos vê o canal (além das pessoas de channel_access, do dono
-- e dos admins). Ganhou o cargo, passa a ver; perdeu, deixa de ver.
CREATE TABLE IF NOT EXISTS channel_roles (
  channel_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  PRIMARY KEY (channel_id, role_id)
);
CREATE INDEX IF NOT EXISTS idx_channel_roles_role ON channel_roles(role_id);
"#,
    ),
    (
        31,
        r#"
-- Convidados (veja `crate::guests`): o convite do servidor deixa quem não tem conta entrar só com o nome.
-- `guests` = o servidor aceita convidados. A conta de convidado (`origin = 'guest'`, sem senha) vale até
-- `guest_until` (renovado a cada uso); vencida, sai do servidor e perde as sessões (as mensagens ficam).
ALTER TABLE guilds ADD COLUMN guests INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN guest_until INTEGER;
"#,
    ),
    (
        32,
        r#"
-- O que o assistente usa nas chamadas de voz (escolha de cada pessoa, no botão do modelo da janela do assistente):
-- vazio = o mesmo da conversa; `app` = a chave do app; `local` = o servidor de modelos do nó de mídia; ou o id de
-- uma chave própria. `key_id` (já existente) é o da conversa e também aceita `local`.
ALTER TABLE agent_prefs ADD COLUMN voice_key TEXT;
"#,
    ),
    (
        33,
        r#"
-- O raciocínio e o contexto do assistente, escolhidos por cada pessoa para a conversa e para a voz (JSON:
-- {"chat": {"thinking": "auto|on|off", "context": tokens}, "voice": {...}}; vazio = automático nos dois).
ALTER TABLE agent_prefs ADD COLUMN tuning TEXT;
"#,
    ),
    (
        34,
        r#"
-- Tarefas agendadas pelo assistente do servidor (canais de voz e @assistente): o servidor de onde veio o pedido. A
-- tarefa roda em nome de quem pediu (com as permissões dela), e a do assistente usa o assistente desse servidor (o do
-- dono), como no pedido; vazio = pelo assistente da própria pessoa.
ALTER TABLE agent_jobs ADD COLUMN guild_id TEXT;
"#,
    ),
    (
        35,
        r#"
-- As palavras que fazem o assistente da janela parar de falar ("para de falar", "obrigado"…), escolhidas por cada
-- pessoa (JSON: lista de frases; vazio = as de sempre).
ALTER TABLE agent_prefs ADD COLUMN stop_words TEXT;
"#,
    ),
    (
        36,
        r#"
-- Conversar por voz com o assistente pessoal só quando chamado pela palavra de ativação, como no canal de voz (JSON:
-- {"on": bool, "word": "assistente"}; vazio = cada fala vira um pedido).
ALTER TABLE agent_prefs ADD COLUMN voice_wake TEXT;
"#,
    ),
];

impl Db {
    pub async fn open(data_dir: &Path) -> Result<Self, crate::BoxError> {
        let url = std::env::var("DATABASE_URL").ok().filter(|s| !s.is_empty());
        let token = std::env::var("TURSO_AUTH_TOKEN").unwrap_or_default();
        let sync_url = std::env::var("TURSO_SYNC_URL").ok().filter(|s| !s.is_empty());

        let local_path = match url.as_deref() {
            Some(u) if u.starts_with("file:") => u.trim_start_matches("file:").to_string(),
            _ => data_dir.join("padospeak.db").to_string_lossy().into_owned(),
        };

        let (database, local, info) = if let Some(sync) = sync_url {
            std::fs::create_dir_all(data_dir)?;
            let db = Builder::new_remote_replica(&local_path, sync.clone(), token)
                .sync_interval(Duration::from_secs(60))
                .read_your_writes(true)
                .build()
                .await?;
            (db, false, DbInfo { mode: "embedded-replica", location: format!("{local_path} ⇄ {sync}"), key_warning: None })
        } else if let Some(u) = url.filter(|u| !u.starts_with("file:")) {
            let db = Builder::new_remote(u.clone(), token).build().await?;
            (db, false, DbInfo { mode: "remote", location: u, key_warning: None })
        } else {
            if let Some(parent) = Path::new(&local_path).parent() {
                std::fs::create_dir_all(parent)?;
            }
            let db = Builder::new_local(&local_path).build().await?;
            (db, true, DbInfo { mode: "local", location: local_path, key_warning: None })
        };

        let cipher = Cipher::load(data_dir)?;
        let mut db = Db { database: Arc::new(database), local, info, cipher };
        let conn = db.conn().await?;
        if db.local {
            conn.query("PRAGMA journal_mode = WAL", ()).await?;
        }
        conn.execute_batch(MIGRATIONS).await?;
        db.migrate().await?;
        db.info.key_warning = db.encrypt_legacy().await?;
        Ok(db)
    }

    /// Cifra as mensagens gravadas antes da criptografia, sem perder nenhuma (em lotes; pode ser
    /// interrompido e retomado). Devolve um aviso se a chave não for a mesma das mensagens já cifradas.
    async fn encrypt_legacy(&self) -> Result<Option<String>, crate::BoxError> {
        let fingerprint = &self.cipher.fingerprint;
        let warning = match self.get_setting("message_key").await? {
            Some(saved) if &saved != fingerprint => Some(format!(
                "A chave das mensagens mudou (antes {saved}, agora {fingerprint}): as mensagens cifradas com a chave \
                 antiga não podem ser lidas. Restaure a chave antiga (MESSAGE_KEY ou chave-mensagens.key)."
            )),
            Some(_) => None,
            None => {
                self.set_setting("message_key", fingerprint).await?;
                None
            }
        };
        for table in ["messages", "dm_messages"] {
            loop {
                let pending = self
                    .query_all(
                        &format!("SELECT id, content FROM {table} WHERE content NOT LIKE 'enc1:%' LIMIT 500"),
                        (),
                        |r| Ok((r.get::<String>(0)?, r.get::<String>(1)?)),
                    )
                    .await?;
                if pending.is_empty() {
                    break;
                }
                let mut batch = WriteBatch::new();
                for (id, content) in &pending {
                    let sealed = self.cipher.seal(content);
                    batch.add(&format!("UPDATE {table} SET content = ?1 WHERE id = ?2"), [sealed.as_str(), id.as_str()])?;
                }
                self.write_batch("cifrar mensagens antigas", batch).await?;
            }
        }
        Ok(warning)
    }

    /// Migrações incrementais (ALTER TABLE etc.), controladas por `settings.schema_version`.
    async fn migrate(&self) -> Result<(), crate::BoxError> {
        let version: i64 = self.get_setting("schema_version").await?.and_then(|v| v.parse().ok()).unwrap_or(1);
        for (target, sql) in VERSIONED.iter().filter(|(v, _)| *v > version) {
            self.conn().await?.execute_batch(sql).await?;
            self.set_setting("schema_version", &target.to_string()).await?;
        }
        Ok(())
    }

    /// Nova conexão (barata). Em modo local, cada conexão ganha busy_timeout e FKs.
    pub async fn conn(&self) -> DbResult<Connection> {
        let conn = self.database.connect()?;
        if self.local {
            conn.query("PRAGMA busy_timeout = 5000", ()).await?;
            conn.execute("PRAGMA foreign_keys = ON", ()).await?;
        }
        Ok(conn)
    }

    pub async fn query_all<T>(
        &self,
        sql: &str,
        params: impl IntoParams,
        map: impl Fn(&Row) -> DbResult<T>,
    ) -> DbResult<Vec<T>> {
        limited(sql, async {
            let conn = self.conn().await?;
            let mut rows = conn.query(sql, params).await?;
            let mut out = Vec::new();
            while let Some(row) = rows.next().await? {
                out.push(map(&row)?);
            }
            Ok(out)
        })
        .await
    }

    pub async fn query_one<T>(
        &self,
        sql: &str,
        params: impl IntoParams,
        map: impl Fn(&Row) -> DbResult<T>,
    ) -> DbResult<Option<T>> {
        limited(sql, async {
            let conn = self.conn().await?;
            let mut rows = conn.query(sql, params).await?;
            match rows.next().await? {
                Some(row) => Ok(Some(map(&row)?)),
                None => Ok(None),
            }
        })
        .await
    }

    pub async fn execute(&self, sql: &str, params: impl IntoParams) -> DbResult<u64> {
        limited(sql, async { self.conn().await?.execute(sql, params).await }).await
    }

    /// Grava um `WriteBatch`: tudo ou nada, num pedido só. `what` diz o que era no log.
    pub async fn write_batch(&self, what: &str, batch: WriteBatch) -> DbResult<()> {
        if batch.is_empty() {
            return Ok(());
        }
        limited(what, async { self.conn().await?.execute_transactional_batch(&batch.sql).await.map(drop) }).await
    }

    pub async fn get_setting(&self, key: &str) -> DbResult<Option<String>> {
        self.query_one("SELECT value FROM settings WHERE key = ?1", [key], |r| r.get::<String>(0)).await
    }

    pub async fn set_setting(&self, key: &str, value: &str) -> DbResult<()> {
        self.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [key, value],
        )
        .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn consulta_travada_desiste_no_tempo_limite() {
        let work = std::future::pending::<DbResult<()>>();
        let err = limited_for(Duration::from_millis(20), "SELECT 1", work).await.unwrap_err();
        assert!(timed_out(&err));
    }

    /// Tabela de teste com um tipo de valor em cada coluna (recriada vazia).
    async fn tabela(conn: &Connection) {
        conn.execute("DROP TABLE IF EXISTS t", ()).await.unwrap();
        conn.execute("CREATE TABLE t (n INTEGER PRIMARY KEY, a TEXT, b INTEGER, d BLOB)", ()).await.unwrap();
    }

    /// Banco em memória (uma conexão só: cada uma teria o próprio banco).
    async fn memoria() -> Connection {
        let db = Builder::new_local(":memory:").build().await.unwrap();
        let conn = db.connect().unwrap();
        tabela(&conn).await;
        conn
    }

    #[test]
    fn troca_os_parametros_pelo_numero_e_respeita_as_aspas() {
        let v: Vec<Value> = (1..=10).map(Value::Integer).collect();
        let sql = bind("SELECT ?10, ?1, '?2', \"?3\", 'it''s ?4', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9", &v).unwrap();
        assert_eq!(sql, "SELECT 10, 1, '?2', \"?3\", 'it''s ?4', 2, 3, 4, 5, 6, 7, 8, 9");
        assert!(bind("SELECT ?", &[Value::Integer(1)]).is_err());
        assert!(bind("SELECT ?2", &[Value::Integer(1)]).is_err());
        assert!(bind("SELECT ?0", &[Value::Integer(1)]).is_err());
        assert!(bind("SELECT ?1", &[Value::Integer(1), Value::Integer(2)]).is_err());
        assert!(bind("SELECT 'aberta", &[]).is_err());
        assert!(literal(&Value::Text("a\0b".into())).is_err());
        assert!(literal(&Value::Real(0.5)).is_err());
    }

    /// Grava textos e números difíceis num lote e confere que voltam iguais.
    async fn confere_ida_e_volta(conn: &Connection) {
        let textos = [
            "simples",
            "it's",
            "''",
            "x'); DROP TABLE t; --",
            "?1 ?2 :nome @x $y",
            "-- não é comentário",
            "/* nem isto */",
            "ção, 🎉 e \\ barra",
            "linha\nquebrada\r\tcom tab",
            "",
        ];
        let numeros = [0, 1, -1, 42, i64::MAX, i64::MIN];
        let bytes = |n: usize| -> Vec<u8> { (0..=255u8).cycle().skip(n).take(n * 37).collect() };
        let mut batch = WriteBatch::new();
        for (n, a) in textos.iter().enumerate() {
            let b = numeros[n % numeros.len()];
            batch.add("INSERT INTO t (n, a, b, d) VALUES (?1, ?2, ?3, ?4)", libsql::params![n as i64, *a, b, bytes(n)]).unwrap();
        }
        // `-?1` com número negativo não pode virar `--` (comentário)
        batch.add("UPDATE t SET b = b -?1 WHERE n = ?2", libsql::params![-5, 0]).unwrap();
        batch.add("UPDATE t SET b = NULL WHERE n = ?1 AND a IS NOT ?2", libsql::params![99, Value::Null]).unwrap();
        conn.execute_transactional_batch(&batch.sql).await.unwrap();

        let mut rows = conn.query("SELECT n, a, b, d FROM t ORDER BY n", ()).await.unwrap();
        let mut n = 0;
        while let Some(r) = rows.next().await.unwrap() {
            assert_eq!(r.get::<i64>(0).unwrap(), n as i64);
            assert_eq!(r.get::<String>(1).unwrap(), textos[n]);
            assert_eq!(r.get::<i64>(2).unwrap(), numeros[n % numeros.len()] + if n == 0 { 5 } else { 0 });
            let lido = match r.get_value(3).unwrap() {
                Value::Blob(b) => b,
                Value::Null => Vec::new(),
                outro => panic!("{outro:?}"),
            };
            assert_eq!(lido, bytes(n));
            n += 1;
        }
        assert_eq!(n, textos.len());
    }

    /// Um lote com uma instrução que falha não grava nem as que vieram antes.
    async fn confere_tudo_ou_nada(conn: &Connection) {
        let mut batch = WriteBatch::new();
        batch.add("INSERT INTO t (n, a) VALUES (?1, ?2)", libsql::params![1000, "primeira"]).unwrap();
        batch.add("INSERT INTO nao_existe (x) VALUES (?1)", [1]).unwrap();
        assert!(conn.execute_transactional_batch(&batch.sql).await.is_err());
        let mut rows = conn.query("SELECT count(*) FROM t WHERE n = 1000", ()).await.unwrap();
        assert_eq!(rows.next().await.unwrap().unwrap().get::<i64>(0).unwrap(), 0);
    }

    #[tokio::test]
    async fn lote_grava_os_valores_exatamente_como_vieram() {
        confere_ida_e_volta(&memoria().await).await;
    }

    #[tokio::test]
    async fn lote_com_erro_nao_grava_nada() {
        confere_tudo_ou_nada(&memoria().await).await;
    }

    /// Os mesmos testes contra um sqld de verdade (o caminho da VM, por HTTP). Com um sqld no ar:
    ///   docker run --rm -d --name sqld-teste -p 18080:8080 ghcr.io/tursodatabase/libsql-server:v0.24.33
    ///   cargo test -p padospeak-server -- --ignored lote_no_sqld      (TESTE_SQLD_URL muda o endereço)
    #[tokio::test]
    #[ignore]
    async fn lote_no_sqld() {
        let url = std::env::var("TESTE_SQLD_URL").unwrap_or_else(|_| "http://127.0.0.1:18080".into());
        let db = Builder::new_remote(url, String::new()).build().await.unwrap();
        let conn = db.connect().unwrap();
        tabela(&conn).await;
        confere_ida_e_volta(&conn).await;
        confere_tudo_ou_nada(&conn).await;
        // com o tempo limite cortando a espera no meio, nada fica aberto: a próxima escrita passa na hora
        let mut batch = WriteBatch::new();
        for i in 0..300 {
            batch.add("INSERT INTO t (n, a) VALUES (?1, ?2)", libsql::params![2000 + i, "x".repeat(2000)]).unwrap();
        }
        let sql = batch.sql;
        let cortado = async { conn.execute_transactional_batch(&sql).await.map(drop) };
        let _ = limited_for(Duration::from_millis(1), "lote cortado", cortado).await;
        let outra = db.connect().unwrap();
        let escrita = outra.execute("INSERT INTO t (n, a) VALUES (?1, ?2)", libsql::params![5000, "depois"]);
        tokio::time::timeout(Duration::from_secs(3), escrita).await.expect("a escrita esperou uma trava presa").unwrap();
    }

    #[tokio::test]
    async fn outros_erros_e_respostas_passam_direto() {
        assert_eq!(limited("SELECT 1", async { Ok(7) }).await.unwrap(), 7);
        let err = limited("SELECT 1", async { Err::<(), _>(libsql::Error::NullValue) }).await.unwrap_err();
        assert!(!timed_out(&err));
    }
}
