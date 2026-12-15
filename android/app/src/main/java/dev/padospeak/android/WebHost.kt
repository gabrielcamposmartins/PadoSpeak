package dev.padospeak.android

import android.annotation.SuppressLint
import android.content.Context
import android.content.MutableContextWrapper
import android.view.View
import android.Manifest
import android.content.pm.PackageManager
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import androidx.webkit.WebSettingsCompat
import androidx.webkit.WebViewFeature

/**
 * Guarda o WebView da página fora da janela: fechar o app (voltar, recentes) destrói só a janela; a página
 * continua viva e conectada, e a próxima janela usa o mesmo WebView, no mesmo lugar, sem recarregar. O contexto
 * do WebView troca entre a janela e o app (MutableContextWrapper).
 */
object WebHost {
    var web: WebView? = null

    val context: MutableContextWrapper?
        get() = web?.context as? MutableContextWrapper

    /** WebView novo da página, já com a ponte (`ctx`: a janela, ou o app quando ela não está aberta). */
    @SuppressLint("SetJavaScriptEnabled")
    fun create(ctx: Context): WebView {
        val app = ctx.applicationContext
        val web = PageView(MutableContextWrapper(ctx))
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        web.setBackgroundColor(app.getColor(R.color.launch_bg))
        web.overScrollMode = View.OVER_SCROLL_NEVER
        // O processo da página continua importante fora da tela: sem isto o WebView o rebaixa e o Android o
        // mata em segundo plano, e o app recarregava a página ao voltar.
        web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
        with(web.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = false
            setSupportMultipleWindows(true)
            javaScriptCanOpenWindowsAutomatically = true
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            // O layout do app já se ajusta; o tamanho de letra do sistema não deve quebrar as telas.
            textZoom = 100
            // PadoSpeakScreen: este app transmite a tela (client/src/lib/androidScreen.js; os APKs antigos não)
            val screen = if (Bridge.screenSupported()) " PadoSpeakScreen/1" else ""
            userAgentString = "$userAgentString PadoSpeakAndroid/${BuildConfig.VERSION_NAME}$screen"
        }
        // O tema escuro é do próprio app (prefers-color-scheme), não o escurecimento automático do WebView.
        if (WebViewFeature.isFeatureSupported(WebViewFeature.ALGORITHMIC_DARKENING)) {
            WebSettingsCompat.setAlgorithmicDarkeningAllowed(web.settings, false)
        }
        CookieManager.getInstance().apply {
            setAcceptCookie(true)
            setAcceptThirdPartyCookies(web, false)
        }
        web.setDownloadListener { url, userAgent, contentDisposition, mimetype, _ ->
            Downloads.fromWebView(app, web, url, userAgent, contentDisposition, mimetype)
        }
        web.webChromeClient = BackgroundChrome(app)
        Bridge.init(app)
        Bridge.attach(web)
        this.web = web
        return web
    }
}

/**
 * O WebView da página. Com a tela apagada (ou a janela por cima da tela bloqueada que apagou), o Chromium trata a
 * página como escondida e pausa o som e o microfone da chamada. Em chamada, e com o carro conectado, ela continua
 * "visível" para ele; fora disso, vale a visibilidade de verdade.
 */
class PageView(ctx: Context) : WebView(ctx) {
    private var real = View.VISIBLE

    override fun onWindowVisibilityChanged(visibility: Int) {
        real = visibility
        super.onWindowVisibilityChanged(if (keepVisible()) View.VISIBLE else visibility)
    }

    /** Começou ou acabou a chamada (ou o carro conectou): aplica de novo. */
    fun refreshVisibility() {
        super.onWindowVisibilityChanged(if (keepVisible()) View.VISIBLE else real)
        if (keepVisible()) onResume()
    }

    private fun keepVisible() = Bridge.inCall || dev.padospeak.android.car.CarHub.connected

    companion object {
        /** Reaplica no WebView da página (na thread principal). */
        fun refresh() {
            val web = WebHost.web as? PageView ?: return
            web.post { web.refreshVisibility() }
        }
    }
}

/**
 * A página sem a janela (app fechado, tela do carro): libera o microfone só para a página do próprio servidor e só se
 * a pessoa já deu a permissão ao app (sem janela não dá para perguntar). Assim a ligação feita pelo Android Auto
 * funciona com o app fechado. A câmera fica para quando a janela estiver aberta.
 */
class BackgroundChrome(private val app: Context) : WebChromeClient() {
    override fun onPermissionRequest(request: PermissionRequest) {
        val mic = PermissionRequest.RESOURCE_AUDIO_CAPTURE
        val allowed = MainActivity.originOf(request.origin) == Bridge.origin &&
            mic in request.resources &&
            app.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        if (allowed) request.grant(arrayOf(mic)) else request.deny()
    }
}
