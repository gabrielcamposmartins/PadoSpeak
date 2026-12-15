package dev.padospeak.android

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.webkit.JavascriptInterface
import android.webkit.WebView
import android.widget.Toast
import androidx.core.content.ContextCompat
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import dev.padospeak.android.car.CarHub
import org.json.JSONObject

/**
 * Ponte entre a página e o app: a página manda `PadoSpeakAndroid.postMessage(JSON)` (client/src/lib/android.js)
 * e recebe o evento `padospeak:android` na `window`. Só a página do próprio servidor fala com o app — o objeto
 * `PadoSpeakAndroid` nem existe em outras origens (WebMessageListener com a origem permitida).
 *
 * Fica fora da janela (MainActivity) porque a página continua viva sem ela: com "receber em segundo plano"
 * ligado, fechar o app pelos recentes não desconecta (WebHost guarda o WebView e o ConnectionService mantém o
 * processo), e as chamadas continuam tocando.
 */
object Bridge {
    const val NAME = "PadoSpeakAndroid"

    private lateinit var app: Context
    private var web: WebView? = null
    val origin: String = MainActivity.originOf(Uri.parse(BuildConfig.BASE_URL))
    private val main = Handler(Looper.getMainLooper())

    /** A página carregou o cliente (mandou "ready"). */
    var pageReady = false
        private set
    /** Conta conectada e "receber em segundo plano" ligado: o ConnectionService fica rodando. */
    var session = false
        private set
    var inCall = false
        private set
    /** Chamada tocando agora (para refazer a notificação se a pessoa sair da tela): dmId, nome, grupo. */
    var ringing: Triple<String, String, Boolean>? = null
        private set
    private var pendingOpen: String? = null

    fun init(ctx: Context) {
        app = ctx.applicationContext
        CarHub.init(app)
    }

    private fun activity(): MainActivity? = MainActivity.current?.get()

    /** A pessoa está olhando o app agora? */
    fun visible(): Boolean = activity()?.isVisibleNow() == true

    /** Liga a ponte num WebView novo (uma vez por WebView). */
    fun attach(web: WebView) {
        this.web = web
        pageReady = false
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(web, NAME, setOf(origin)) { _, message, sourceOrigin, isMainFrame, reply ->
                if (isMainFrame && MainActivity.originOf(sourceOrigin) == origin) message.data?.let { handle(it, reply) }
            }
        } else {
            // WebView muito antigo (sem atualização da Play Store): interface clássica, conferindo a origem.
            web.addJavascriptInterface(LegacyBridge(), NAME)
        }
    }

    /** O WebView acabou (o processo da página caiu): a chamada e o toque dele também. */
    fun detach() {
        web = null
        pageReady = false
        ScreenService.stop(app)
        if (inCall) onCallState(false, false, null)
        ringing = null
        Notifier.cancelRing(app)
    }

    /** A página começou a carregar de novo (recarregar, outra página do servidor). */
    fun pageStarted() {
        pageReady = false
        // a página nova não sabe da transmissão da anterior
        ScreenService.stop(app)
    }

    /** Mensagem da interface clássica (chega fora da thread principal). */
    internal fun fromLegacy(raw: String) {
        main.post {
            val url = web?.url ?: return@post
            if (MainActivity.originOf(Uri.parse(url)) == origin) handle(raw)
        }
    }

    private fun handle(raw: String, reply: JavaScriptReplyProxy? = null) {
        val m = try {
            JSONObject(raw)
        } catch (_: Exception) {
            return
        }
        when (m.optString("type")) {
            "ready" -> {
                pageReady = true
                send("visible", visible())
                pendingOpen?.let {
                    pendingOpen = null
                    send("open", it)
                }
                activity()?.onPageReady()
                CarHub.onPageReady()
            }
            "notify" -> {
                if (!visible()) Notifier.message(app, m.optString("title"), m.optString("body"), m.optString("url"), m.optString("tag"))
                // no carro (Android Auto): lida em voz alta
                CarHub.onMessage(m.optString("title"), m.optString("body"))
            }
            "ring" -> {
                val dm = if (m.isNull("dmId")) "" else m.optString("dmId")
                if (dm.isEmpty()) {
                    ringing = null
                    Notifier.cancelRing(app)
                    activity()?.onRingEnded()
                } else {
                    ringing = Triple(dm, m.optString("name"), m.optBoolean("group"))
                    if (!visible()) Notifier.ring(app, dm, m.optString("name"), m.optBoolean("group"))
                }
                CarHub.ringChanged()
            }
            "call" -> onCallState(m.optBoolean("active"), m.optBoolean("camera"), m.optString("text").ifEmpty { null })
            "session" -> {
                if (m.has("keepAlive")) prefs().edit().putBoolean(KEEP_ALIVE, m.optBoolean("keepAlive")).apply()
                // Conta conectada da última vez: ao reiniciar o celular ou atualizar o app, volta a conectar sozinho.
                prefs().edit().putBoolean("lastSession", m.optBoolean("on")).apply()
                setSession(m.optBoolean("on") && keepAlive())
            }
            "bars" -> activity()?.setBars(m.optString("top"), m.optString("bottom"))
            "open" -> {
                val uri = Uri.parse(m.optString("url"))
                if (uri.scheme == "http" || uri.scheme == "https") openOutside(uri)
            }
            "download" -> Downloads.http(app, m.optString("url"), m.optString("name"), null, web?.settings?.userAgentString)
            "blob" -> Downloads.blobChunk(app, m)
            "replied" -> Notifier.replied(app, m.optString("url"), m.optBoolean("ok"), m.optString("text"))
            "vibrate" -> vibrate(m.optJSONArray("pattern"))
            "nudge" -> if (!visible()) Notifier.nudge(app, m.optString("name"), m.optString("url"))
            "status" -> sendStatus()
            "fix" -> activity()?.fix(m.optString("what"))
            "screen:start" -> {
                screenReply = reply
                val a = activity()
                when {
                    reply == null -> screenError("NotSupportedError", "Atualize o WebView do Android para transmitir a tela.")
                    a == null || !visible() -> screenError("NotAllowedError", "Abra o PadoSpeak para começar a transmitir a tela.")
                    else -> a.askScreen(m.optInt("maxLong", 1280), m.optInt("fps", 15), m.optBoolean("audio"))
                }
            }
            "screen:stop" -> ScreenService.stop(app)
            else -> CarHub.handle(m.optString("type"), m)
        }
    }

    /** Vibra com o padrão da página (ms: espera, vibra, espera…); vazio para a vibração em andamento. */
    @Suppress("DEPRECATION")
    private fun vibrate(pattern: org.json.JSONArray?) {
        val vibrator = if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.S) {
            app.getSystemService(android.os.VibratorManager::class.java)?.defaultVibrator
        } else {
            app.getSystemService(android.os.Vibrator::class.java)
        } ?: return
        val ms = LongArray(pattern?.length() ?: 0) { pattern!!.optLong(it) }
        if (ms.isEmpty()) return vibrator.cancel()
        // a página manda vibra/pausa/vibra…; o Android começa com uma espera
        val timings = longArrayOf(0) + ms
        vibrator.vibrate(android.os.VibrationEffect.createWaveform(timings, -1))
    }

    /** O que pode estar impedindo os avisos (Configurações → Notificações, no app). */
    fun sendStatus() {
        val nm = app.getSystemService(android.app.NotificationManager::class.java)
        val power = app.getSystemService(android.os.PowerManager::class.java)
        val obj = JSONObject()
            .put("type", "status")
            .put("version", BuildConfig.VERSION_NAME)
            .put("notifications", androidx.core.app.NotificationManagerCompat.from(app).areNotificationsEnabled())
            .put("battery", power.isIgnoringBatteryOptimizations(app.packageName))
            .put("fullScreen", android.os.Build.VERSION.SDK_INT < 34 || nm.canUseFullScreenIntent())
            .put("connected", session)
            .put("bridge", if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) "listener" else "legacy")
        send(obj)
    }

    /** Abre um lugar do app (conversa, canal, atender a chamada) sem recarregar a página. */
    fun open(url: String) {
        if (pageReady) send("open", url) else pendingOpen = url
    }

    fun alive(): Boolean = web != null && pageReady

    private fun onCallState(active: Boolean, camera: Boolean, text: String?) {
        if (active) {
            val intent = Intent(app, CallService::class.java)
                .putExtra(CallService.EXTRA_CAMERA, camera)
                .putExtra(CallService.EXTRA_TEXT, text)
            try {
                ContextCompat.startForegroundService(app, intent)
            } catch (e: Exception) {
                // Android 12+: sem o app na tela não dá para começar o serviço; segue enquanto o app estiver aberto.
                android.util.Log.w("PadoSpeak", "serviço da chamada", e)
            }
        } else if (inCall) {
            app.stopService(Intent(app, CallService::class.java))
            ScreenService.stop(app)
        }
        val changed = inCall != active
        inCall = active
        if (changed) PageView.refresh()
        if (changed) activity()?.onCallChanged(active)
        // Acabou a chamada com o app fora da tela: hora boa para instalar uma atualização que estava esperando.
        if (changed && !active) Updater.installWhenIdle(app)
    }

    private const val KEEP_ALIVE = "keepAlive"

    private fun prefs() = app.getSharedPreferences("padospeak", Context.MODE_PRIVATE)

    /** "Receber chamadas e mensagens com o app em segundo plano" (ligado por padrão; a página guarda a escolha). */
    private fun keepAlive() = prefs().getBoolean(KEEP_ALIVE, true)

    /** Ao abrir o app: liga a conexão em segundo plano se a opção estiver ligada (a página corrige depois). */
    fun startIfWanted() {
        if (keepAlive()) setSession(true)
    }

    private fun setSession(on: Boolean) {
        if (on == session) return
        session = on
        if (on) {
            try {
                ContextCompat.startForegroundService(app, Intent(app, ConnectionService::class.java))
                activity()?.askBackgroundOnce()
            } catch (e: Exception) {
                android.util.Log.w("PadoSpeak", "conexão em segundo plano", e)
                session = false
            }
        } else {
            app.stopService(Intent(app, ConnectionService::class.java))
        }
    }

    /** Endereço fora do PadoSpeak: no navegador ou no app que abre esse tipo de link. */
    fun openOutside(uri: Uri) {
        val intent = when (uri.scheme?.lowercase()) {
            "http", "https", "mailto", "tel", "sms" -> Intent(Intent.ACTION_VIEW, uri)
            "intent" -> try {
                Intent.parseUri(uri.toString(), Intent.URI_INTENT_SCHEME).apply {
                    addCategory(Intent.CATEGORY_BROWSABLE)
                    component = null
                    selector = null
                }
            } catch (_: Exception) {
                null
            }
            else -> null
        } ?: return
        val from: Context = activity() ?: app.also { intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) }
        try {
            from.startActivity(intent)
        } catch (_: ActivityNotFoundException) {
            val fallback = intent.getStringExtra("browser_fallback_url")
            if (fallback != null && fallback.startsWith("http")) openOutside(Uri.parse(fallback))
            else Toast.makeText(app, app.getString(R.string.no_app_to_open), Toast.LENGTH_LONG).show()
        }
    }

    // ---------- Transmitir a tela (ScreenService, client/src/lib/androidScreen.js) ----------

    /** Por onde as imagens e o som da tela voltam para a página (a resposta do WebMessageListener). */
    @Volatile
    private var screenReply: JavaScriptReplyProxy? = null
    /** Mensagens da tela esperando a thread principal: com muitas, a imagem nova fica de fora (o som não). */
    private val screenQueued = java.util.concurrent.atomic.AtomicInteger()
    private val binary: Boolean by lazy { WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_ARRAY_BUFFER) }

    /** O app sabe transmitir a tela neste WebView (vai no user agent; a página confere). */
    fun screenSupported(): Boolean = WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)

    fun screenStarted(width: Int, height: Int, audio: Boolean) =
        send(JSONObject().put("type", "screen:started").put("width", width).put("height", height).put("audio", audio))

    fun screenSize(width: Int, height: Int) = send(JSONObject().put("type", "screen:size").put("width", width).put("height", height))

    fun screenError(name: String, message: String) {
        send(JSONObject().put("type", "screen:error").put("name", name).put("message", message))
    }

    fun screenEnded() {
        send("screen:ended")
        main.post { screenReply = null }
    }

    /** Uma imagem (1, JPEG) ou um pedaço de som (2, PCM) para a página, de qualquer thread. */
    fun screenData(kind: Int, data: ByteArray) {
        if (screenReply == null) return
        if (kind == 1 && screenQueued.get() > 2) return
        val msg = ByteArray(data.size + 1)
        msg[0] = kind.toByte()
        System.arraycopy(data, 0, msg, 1, data.size)
        screenQueued.incrementAndGet()
        main.post {
            try {
                val reply = screenReply ?: return@post
                if (binary) {
                    reply.postMessage(msg)
                } else {
                    val b64 = android.util.Base64.encodeToString(data, android.util.Base64.NO_WRAP)
                    reply.postMessage((if (kind == 1) "v" else "a") + b64)
                }
            } catch (e: Exception) {
                android.util.Log.w("PadoSpeak", "tela: ponte", e)
            } finally {
                screenQueued.decrementAndGet()
            }
        }
    }

    fun send(type: String, value: Any? = null) {
        val obj = JSONObject().put("type", type)
        when (value) {
            null -> {}
            is String -> obj.put(if (type == "open") "url" else "value", value)
            else -> obj.put("value", value)
        }
        send(obj)
    }

    fun send(obj: JSONObject) {
        main.post {
            val w = web ?: return@post
            val url = w.url ?: return@post
            if (MainActivity.originOf(Uri.parse(url)) != origin) return@post
            w.evaluateJavascript("window.dispatchEvent(new CustomEvent('padospeak:android',{detail:$obj}))", null)
        }
    }
}

class LegacyBridge {
    @JavascriptInterface
    fun postMessage(raw: String) = Bridge.fromLegacy(raw)
}
