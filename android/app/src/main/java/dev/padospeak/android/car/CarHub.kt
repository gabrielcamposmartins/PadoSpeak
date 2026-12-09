package dev.padospeak.android.car

import android.content.Context
import android.os.Handler
import android.os.Looper
import dev.padospeak.android.Bridge
import dev.padospeak.android.BuildConfig
import dev.padospeak.android.MainActivity
import dev.padospeak.android.WebHost
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * O PadoSpeak no carro (Android Auto): o que as telas do carro mostram vem da página (o mesmo WebView do app, que
 * continua conectado sem a janela), pela ponte. A página manda `carState` (conversas, contatos, chamada) a cada
 * mudança enquanto o carro está conectado e responde aos pedidos das telas (client/src/lib/car.js).
 *
 * Também guarda as opções do carro (ler as mensagens em voz alta, "Dirigindo …" no status, nome do carro) e
 * manda a atividade "Dirigindo Onix 62 km/h" para a página pôr no status.
 */
object CarHub {
    private lateinit var app: Context
    private val main = Handler(Looper.getMainLooper())
    private val listeners = LinkedHashSet<() -> Unit>()
    private val waiting = HashMap<String, (JSONObject) -> Unit>()

    /** Uma sessão do carro está aberta (o celular está projetando no carro). */
    var connected = false
        private set

    /** Último retrato da página: { conversations: [...], contacts: [...], call: {...} | null, unread }. */
    var state: JSONObject? = null
        private set

    /** Últimas mensagens de cada conversa aberta no carro (`carMessages`). */
    val messages = HashMap<String, JSONArray>()

    /** Erro de uma ação pedida pelo carro (ligar), para a tela mostrar e limpar. */
    var error: String? = null

    fun init(ctx: Context) {
        if (!::app.isInitialized) app = ctx.applicationContext
    }

    /** Avisa a cada mudança (na thread principal); devolve a função que para de avisar. */
    fun listen(f: () -> Unit): () -> Unit {
        listeners += f
        return { listeners -= f }
    }

    fun changed() = main.post { listeners.toList().forEach { it() } }

    // ---------- Sessão do carro ----------

    fun start(ctx: Context) {
        init(ctx)
        Bridge.init(app)
        connected = true
        ensurePage()
        dev.padospeak.android.PageView.refresh()
        Bridge.send(JSONObject().put("type", "car").put("value", true))
        changed()
    }

    fun stop() {
        connected = false
        dev.padospeak.android.PageView.refresh()
        Bridge.send(JSONObject().put("type", "car").put("value", false))
        drivingStopped()
        Speaker.stop()
        waiting.clear()
        messages.clear()
        changed()
        // saiu do carro: uma atualização que estava esperando pode instalar agora
        dev.padospeak.android.Updater.installWhenIdle(app)
    }

    /** Sem a página (app fechado e sem "receber em segundo plano"): abre em segundo plano para o carro. */
    private fun ensurePage() {
        if (WebHost.web != null) return
        WebHost.create(app).apply {
            webViewClient = MainActivity.PageClient()
            loadUrl(BuildConfig.BASE_URL)
        }
    }

    /** A página (re)carregou: conta de novo que o carro está conectado e o status de dirigindo. */
    fun onPageReady() {
        if (!::app.isInitialized) return
        if (connected) {
            Bridge.send(JSONObject().put("type", "car").put("value", true))
            pushDriving(force = true)
        }
    }

    // ---------- Ponte ----------

    /** Mensagens da página para o carro; `false` se o tipo não é do carro. */
    fun handle(type: String, m: JSONObject): Boolean {
        when (type) {
            "carState" -> {
                state = m
                changed()
            }
            "carMessages" -> {
                messages[m.optString("dmId")] = m.optJSONArray("items") ?: JSONArray()
                changed()
            }
            "carHeard", "carReply", "carDone" -> {
                val key = type + m.optString("id")
                main.post { waiting.remove(key)?.invoke(m) }
            }
            "carError" -> {
                error = m.optString("text").ifEmpty { null }
                changed()
            }
            "carPrefs" -> {
                m.optJSONObject("set")?.let { set ->
                    if (set.has("read")) setPref(KEY_READ, set.optBoolean("read"))
                    if (set.has("status")) setPref(KEY_STATUS, set.optBoolean("status"))
                    if (set.has("name")) setName(set.optString("name"))
                }
                sendPrefs()
            }
            else -> return false
        }
        return true
    }

    /** Pede algo à página (`carMessages`, `carCall`, `carSend`…). */
    fun request(type: String, payload: JSONObject = JSONObject()) {
        Bridge.send(payload.put("type", type))
    }

    /** Espera a resposta `kind` (carHeard, carReply, carDone) do pedido `id`. */
    fun await(kind: String, id: String, cb: (JSONObject) -> Unit) {
        waiting[kind + id] = cb
    }

    fun forget(id: String) {
        waiting.keys.filter { it.endsWith(id) }.forEach { waiting.remove(it) }
    }

    fun newId(): String = System.currentTimeMillis().toString(36) + (0..9999).random()

    /** Alguém está chamando ou a chamada parou de tocar (a sessão do carro mostra a tela de atender). */
    fun ringChanged() = changed()

    /** Mensagem que viraria notificação: no carro, lida em voz alta (se a pessoa quiser e não estiver em chamada). */
    fun onMessage(title: String, body: String) {
        if (!connected || !readAloud() || Bridge.inCall || body.isBlank()) return
        val who = title.ifBlank { "PadoSpeak" }
        Speaker.say(app, "$who: $body")
    }

    // ---------- Opções ----------

    private const val KEY_READ = "carRead"
    private const val KEY_STATUS = "carStatus"
    private const val KEY_NAME = "carName"

    private fun prefs() = app.getSharedPreferences("padospeak", Context.MODE_PRIVATE)

    fun readAloud() = prefs().getBoolean(KEY_READ, true)
    fun statusOn() = prefs().getBoolean(KEY_STATUS, true)
    private fun customName() = prefs().getString(KEY_NAME, "").orEmpty()

    fun setPref(key: String, on: Boolean) {
        prefs().edit().putBoolean(key, on).apply()
        if (key == KEY_STATUS) {
            if (on) pushDriving(force = true) else sendDriving(null)
        }
        if (key == KEY_READ && !on) Speaker.stop()
        changed()
    }

    fun toggleRead() {
        setPref(KEY_READ, !readAloud())
        sendPrefs()
    }

    private fun setName(name: String) {
        prefs().edit().putString(KEY_NAME, name.trim().take(40)).apply()
        pushDriving(force = true)
    }

    fun sendPrefs() {
        Bridge.send(
            JSONObject().put("type", "carPrefs").put("read", readAloud()).put("status", statusOn()).put("name", customName()),
        )
    }

    // ---------- "Dirigindo Onix 62 km/h" ----------

    private var driving = false
    private var since = 0L
    private var model: String? = null
    private var speed: Int? = null
    private var lastAt = 0L
    private var lastSpeed: Int? = null

    fun drivingStarted() {
        driving = true
        since = System.currentTimeMillis()
        pushDriving(force = true)
    }

    fun drivingStopped() {
        if (!driving) return
        driving = false
        speed = null
        lastSpeed = null
        sendDriving(null)
    }

    fun setModel(name: String?) {
        model = name?.trim()?.ifEmpty { null }
        pushDriving(force = true)
    }

    /** Velocidade em km/h (a do painel do carro); só manda quando muda de verdade e no máximo a cada 10 s. */
    fun setSpeed(kmh: Float?) {
        speed = kmh?.let { abs(it).roundToInt() }
        pushDriving(force = false)
    }

    private fun pushDriving(force: Boolean) {
        if (!driving || !::app.isInitialized || !statusOn()) return
        val now = System.currentTimeMillis()
        val s = speed
        val moved = s != null && (lastSpeed == null || abs(s - lastSpeed!!) >= 3 || (s == 0) != (lastSpeed == 0))
        if (!force && !(moved && now - lastAt >= 10_000) && now - lastAt < 60_000) return
        lastAt = now
        lastSpeed = s
        val v = JSONObject().put("since", since)
        val name = customName().ifEmpty { model.orEmpty() }
        if (name.isNotEmpty()) v.put("name", name)
        if (s != null) v.put("speed", s)
        sendDriving(v)
    }

    private fun sendDriving(v: JSONObject?) {
        Bridge.send(JSONObject().put("type", "driving").put("value", v ?: JSONObject.NULL))
    }
}
