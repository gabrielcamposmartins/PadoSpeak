//! O LLM do servidor de modelos (o `llama-server` do ServidorModelos, porta 8780; o ASR e o TTS estão em
//! `crate::voice_models`). Ele fala o formato da OpenAI (`/v1/chat/completions`), sem chave.
//!
//! O servidor principal chega a ele direto (`LLM_URL` neste servidor) ou pelo nó de mídia da máquina dele: o nó
//! anuncia `llm`, confere de tempos em tempos se o LLM responde (e qual modelo ele serve) e conta no batimento;
//! os pedidos vão como `llm.chat` pela ligação do nó. Para o assistente, é mais um provedor
//! (`crate::agent_llm::LOCAL`), sem chave, que o dono do app pode deixar como padrão e cada pessoa pode escolher.
use crate::host::App;
use serde_json::{json, Value};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Onde o nó procura o LLM nesta máquina, se `LLM_URL` não disser outro.
pub const LLM_DEFAULT: &str = "http://127.0.0.1:8780";
/// Uma resposta longa (com ferramentas) num modelo pequeno na GPU de casa: até 3 min.
pub const CHAT_TIMEOUT: Duration = Duration::from_secs(180);
/// Campos a mais em todo pedido: o Qwen3.5 pensa antes de responder por padrão, o que atrasa a primeira palavra
/// (e conta no limite de tokens); para o assistente e para a voz, sem raciocínio, com a amostragem que a Qwen
/// recomenda para esse modo.
pub const EXTRA: &str = r#"{"chat_template_kwargs":{"enable_thinking":false},"temperature":0.7,"top_p":0.8}"#;

fn env_url(key: &str) -> Option<String> {
    std::env::var(key).ok().map(|v| v.trim().trim_end_matches('/').to_string()).filter(|v| v.starts_with("http://") || v.starts_with("https://"))
}

/// `LLM_URL` neste servidor (o principal alcança o LLM sem passar por um nó).
pub fn direct() -> Option<String> {
    env_url("LLM_URL")
}

/// Por onde chegar ao LLM agora.
#[derive(Clone, Debug, PartialEq)]
pub enum Route {
    Direct(String),
    Node(String),
}

/// O LLM ao alcance: o caminho, o modelo, onde ele está (o nome do nó, para mostrar) e o contexto de cada pedido
/// (tokens; 0 = não informado).
#[derive(Clone, Debug)]
pub struct Local {
    pub route: Route,
    pub model: String,
    pub place: String,
    pub ctx: u32,
}

/// O modelo do `LLM_URL`, conferido de tempos em tempos (a lista de modelos não muda a cada pedido).
static DIRECT_SEEN: Mutex<Option<(Instant, Option<(String, u32)>)>> = Mutex::new(None);
const DIRECT_CHECK: Duration = Duration::from_secs(30);

/// O LLM, se algum responde: o do `LLM_URL`, senão o de um nó de mídia que disse que o dele responde.
pub async fn available(app: &App) -> Option<Local> {
    if let Some(base) = direct() {
        let cached = DIRECT_SEEN.lock().unwrap().as_ref().filter(|(at, _)| at.elapsed() < DIRECT_CHECK).map(|(_, m)| m.clone());
        let seen = match cached {
            Some(m) => m,
            None => {
                let v = probe(&base).await;
                let m = (v["ok"] == true).then(|| (v["model"].as_str().unwrap_or_default().to_string(), v["ctx"].as_u64().unwrap_or(0) as u32));
                *DIRECT_SEEN.lock().unwrap() = Some((Instant::now(), m.clone()));
                m
            }
        };
        return seen.map(|(model, ctx)| Local { route: Route::Direct(base), model, place: "este servidor".into(), ctx });
    }
    let (node, model, ctx) = app.media.llm_node()?;
    let place = app.media.node_name(&node).unwrap_or_else(|| node.clone());
    Some(Local { route: Route::Node(node), model, place, ctx })
}

fn http(timeout: Duration) -> reqwest::Client {
    reqwest::Client::builder().connect_timeout(Duration::from_secs(5)).timeout(timeout).build().unwrap_or_default()
}

/// O LLM responde? Qual modelo ele serve (`/v1/models`, o primeiro) e quantos tokens cabem num pedido (`/props`,
/// `default_generation_settings.n_ctx`: o contexto de cada vaga, já dividido entre os pedidos simultâneos). O nó roda
/// isto para o principal.
pub async fn probe(base: &str) -> Value {
    let client = http(Duration::from_secs(4));
    let v = match client.get(format!("{base}/v1/models")).send().await {
        Ok(r) if r.status().is_success() => r.json::<Value>().await.unwrap_or(Value::Null),
        _ => return json!({ "ok": false }),
    };
    let model = v["data"][0]["id"].as_str().or_else(|| v["models"][0]["model"].as_str()).unwrap_or_default();
    let props = match client.get(format!("{base}/props")).send().await {
        Ok(r) if r.status().is_success() => r.json::<Value>().await.unwrap_or(Value::Null),
        _ => Value::Null,
    };
    json!({ "ok": !model.is_empty(), "model": model, "ctx": ctx_of(&props, &v) })
}

/// O contexto de um pedido: o de cada vaga (`/props`); sem ele, o do modelo (`/v1/models`, `meta.n_ctx`).
pub fn ctx_of(props: &Value, models: &Value) -> u64 {
    props["default_generation_settings"]["n_ctx"].as_u64().or_else(|| props["n_ctx"].as_u64()).or_else(|| models["data"][0]["meta"]["n_ctx"].as_u64()).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn contexto_do_llama_server() {
        let models = json!({ "data": [{ "id": "q", "meta": { "n_ctx": 32768 } }] });
        assert_eq!(ctx_of(&json!({ "default_generation_settings": { "n_ctx": 8192 } }), &models), 8192);
        assert_eq!(ctx_of(&Value::Null, &models), 32768);
        assert_eq!(ctx_of(&Value::Null, &Value::Null), 0);
    }
}

/// Um pedido no formato da OpenAI ao LLM desta máquina (o nó roda isto para o principal). Devolve o código e o corpo
/// da resposta, ou `error` se o LLM nem respondeu.
pub async fn chat(base: &str, body: &Value) -> Value {
    let res = http(CHAT_TIMEOUT).post(format!("{base}/v1/chat/completions")).json(body).send().await;
    match res {
        Ok(r) => {
            let status = r.status().as_u16();
            let body = r.json::<Value>().await.unwrap_or(Value::Null);
            json!({ "status": status, "body": body })
        }
        Err(e) if e.is_timeout() => json!({ "error": "timeout" }),
        Err(e) => json!({ "error": format!("o LLM não respondeu ({e})") }),
    }
}

/// Manda o pedido pelo caminho que houver (direto ou pelo nó) e devolve (código, corpo). `Err`: nem chegou.
pub async fn send(registry: &crate::media::registry::Registry, route: &Route, body: &Value) -> Result<(u16, Value), String> {
    let v = match route {
        Route::Direct(base) => chat(base, body).await,
        Route::Node(node) => registry.request_for(node, "llm.chat", json!({ "body": body }), CHAT_TIMEOUT + Duration::from_secs(5)).await?,
    };
    if let Some(e) = v["error"].as_str() {
        return Err(e.to_string());
    }
    Ok((v["status"].as_u64().unwrap_or(0) as u16, v["body"].clone()))
}
