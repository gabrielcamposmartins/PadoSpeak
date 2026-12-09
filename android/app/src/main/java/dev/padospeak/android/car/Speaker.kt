package dev.padospeak.android.car

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import java.util.Locale

/**
 * Voz do celular (TextToSpeech, em português) para o carro: lê as mensagens recebidas e as respostas do assistente.
 * Sai como orientação de navegação, que o Android Auto toca no som do carro abaixando a música enquanto fala.
 */
object Speaker {
    private var tts: TextToSpeech? = null
    private var ready = false
    private val pending = ArrayDeque<Pair<String, String>>()
    private val done = HashMap<String, () -> Unit>()
    private val main = Handler(Looper.getMainLooper())
    private var audio: AudioManager? = null
    private var focus: AudioFocusRequest? = null
    private var count = 0

    private val attrs: AudioAttributes = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_ASSISTANCE_NAVIGATION_GUIDANCE)
        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
        .build()

    /** Fala `text` (depois do que já está na fila, ou no lugar dela com `flush`); `then` ao terminar. */
    fun say(ctx: Context, text: String, flush: Boolean = false, then: (() -> Unit)? = null) {
        val id = "u${++count}"
        if (then != null) done[id] = then
        val clean = text.replace(Regex("\\s+"), " ").trim().take(600)
        if (flush) {
            pending.clear()
            tts?.stop()
        }
        val engine = tts ?: create(ctx.applicationContext)
        if (!ready) {
            pending.addLast(clean to id)
            return
        }
        speak(engine, clean, id, flush)
    }

    fun stop() {
        pending.clear()
        done.clear()
        tts?.stop()
        release()
    }

    private fun create(app: Context): TextToSpeech {
        audio = app.getSystemService(AudioManager::class.java)
        val engine = TextToSpeech(app) { status ->
            main.post {
                if (status != TextToSpeech.SUCCESS) {
                    tts = null
                    pending.clear()
                    done.values.toList().also { done.clear() }.forEach { it() }
                    return@post
                }
                val t = tts ?: return@post
                val br = Locale("pt", "BR")
                if (t.isLanguageAvailable(br) >= TextToSpeech.LANG_AVAILABLE) t.language = br
                t.setAudioAttributes(attrs)
                ready = true
                while (pending.isNotEmpty()) {
                    val (text, id) = pending.removeFirst()
                    speak(t, text, id, false)
                }
            }
        }
        engine.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(utteranceId: String?) {}
            override fun onDone(utteranceId: String?) = finished(utteranceId)
            @Deprecated("Deprecated in Java")
            override fun onError(utteranceId: String?) = finished(utteranceId)
            override fun onStop(utteranceId: String?, interrupted: Boolean) = finished(utteranceId)
        })
        tts = engine
        return engine
    }

    private fun speak(t: TextToSpeech, text: String, id: String, flush: Boolean) {
        if (text.isEmpty()) return finished(id)
        grab()
        t.speak(text, if (flush) TextToSpeech.QUEUE_FLUSH else TextToSpeech.QUEUE_ADD, null, id)
    }

    private fun finished(id: String?) {
        main.post {
            id?.let { done.remove(it)?.invoke() }
            if (tts?.isSpeaking != true && pending.isEmpty()) release()
        }
    }

    /** Pede o som (a música abaixa enquanto fala). */
    private fun grab() {
        if (focus != null) return
        val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK).setAudioAttributes(attrs).build()
        focus = req
        audio?.requestAudioFocus(req)
    }

    private fun release() {
        focus?.let { audio?.abandonAudioFocusRequest(it) }
        focus = null
    }
}
