package dev.padospeak.android

import android.Manifest
import android.annotation.SuppressLint
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioPlaybackCaptureConfiguration
import android.media.AudioRecord
import android.media.ImageReader
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import android.util.Log
import android.view.WindowManager
import androidx.core.app.ServiceCompat
import java.io.ByteArrayOutputStream
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Transmitir a tela: o WebView não tem `getDisplayMedia`, então o app captura a tela (MediaProjection, com o aviso
 * do sistema e a notificação "Transmitindo a tela") e manda para a página cada imagem em JPEG e o som dos outros apps
 * em PCM (client/src/lib/androidScreen.js transforma em trilhas da chamada). Começa depois que a pessoa aceita a
 * captura (MainActivity.askScreen) e para pela página, pela notificação, pelo sistema ou quando a chamada acaba.
 */
class ScreenService : Service() {
    companion object {
        const val EXTRA_CODE = "code"
        const val EXTRA_DATA = "data"
        const val EXTRA_LONG = "long"
        const val EXTRA_FPS = "fps"
        const val EXTRA_AUDIO = "audio"
        const val ACTION_STOP = "dev.padospeak.android.SCREEN_STOP"

        /** O maior lado da imagem: a ponte com a página não aguenta mais que isso com folga. */
        private const val MAX_LONG = 1280
        private const val MAX_FPS = 20
        private const val QUALITY = 70
        /** Tela parada: repete a última imagem (quem entra depois recebe a imagem logo). */
        private const val REPEAT_MS = 1000L
        private const val RATE = 48000
        /** 40 ms de som por mensagem. */
        private const val AUDIO_CHUNK = RATE / 25 * 2

        @Volatile
        var running = false
            private set

        fun stop(ctx: Context) {
            if (running) ctx.stopService(Intent(ctx, ScreenService::class.java))
        }
    }

    private val main = Handler(Looper.getMainLooper())
    private var projection: MediaProjection? = null
    private var display: VirtualDisplay? = null
    private var reader: ImageReader? = null
    private var thread: HandlerThread? = null
    private var handler: Handler? = null
    private var record: AudioRecord? = null
    private var audioThread: Thread? = null

    @Volatile
    private var stopping = false
    private var maxLong = MAX_LONG
    private var fps = 15
    private var width = 0
    private var height = 0
    private var dpi = 160
    private var last: ByteArray? = null
    private var lastAt = 0L
    private var checkedAt = 0L
    private var bitmap: Bitmap? = null
    private val out = ByteArrayOutputStream(256 * 1024)

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (projection != null) return START_NOT_STICKY
        val code = intent?.getIntExtra(EXTRA_CODE, 0) ?: 0
        val data: Intent? = if (Build.VERSION.SDK_INT >= 33) {
            intent?.getParcelableExtra(EXTRA_DATA, Intent::class.java)
        } else {
            @Suppress("DEPRECATION")
            intent?.getParcelableExtra(EXTRA_DATA)
        }
        // A notificação vem antes de pegar a captura (o Android 14 exige o serviço em primeiro plano já do tipo certo).
        try {
            val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION else 0
            ServiceCompat.startForeground(this, Notifier.SCREEN_ID, Notifier.screenNotification(this), type)
        } catch (e: Exception) {
            Log.w("PadoSpeak", "tela: serviço", e)
            return fail("AbortError", "O Android não deixou começar a transmissão agora.")
        }
        val p = try {
            if (data == null) null else getSystemService(MediaProjectionManager::class.java).getMediaProjection(code, data)
        } catch (e: Exception) {
            Log.w("PadoSpeak", "tela: captura", e)
            null
        } ?: return fail("NotAllowedError", "O Android não liberou a captura da tela.")
        projection = p
        maxLong = (intent?.getIntExtra(EXTRA_LONG, MAX_LONG) ?: MAX_LONG).coerceIn(320, MAX_LONG)
        fps = (intent?.getIntExtra(EXTRA_FPS, 15) ?: 15).coerceIn(1, MAX_FPS)
        val t = HandlerThread("PadoSpeak:tela").also { it.start() }
        thread = t
        val h = Handler(t.looper)
        handler = h
        // Android 14+: a volta antes de criar a tela virtual (senão o sistema recusa)
        p.registerCallback(object : MediaProjection.Callback() {
            override fun onStop() {
                main.post { stopSelf() }
            }

            override fun onCapturedContentResize(w: Int, h2: Int) {
                // um app só (Android 14+): o tamanho dele, e não o da tela
                handler?.post { if (!stopping) resize(w, h2) }
            }
        }, h)
        val (w, hh) = screenSize()
        try {
            val (sw, sh) = scaled(w, hh)
            width = sw
            height = sh
            val r = ImageReader.newInstance(sw, sh, PixelFormat.RGBA_8888, 2)
            reader = r
            display = p.createVirtualDisplay("PadoSpeak", sw, sh, dpi, DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, r.surface, null, h)
        } catch (e: Exception) {
            Log.w("PadoSpeak", "tela: tela virtual", e)
            return fail("AbortError", "Não deu para capturar a tela.")
        }
        val audio = intent?.getBooleanExtra(EXTRA_AUDIO, false) == true && startAudio(p)
        running = true
        Bridge.screenStarted(width, height, audio)
        h.post(tick)
        return START_NOT_STICKY
    }

    private fun fail(name: String, message: String): Int {
        Bridge.screenError(name, message)
        stopSelf()
        return START_NOT_STICKY
    }

    /** O tamanho da tela agora (gira junto com o celular). */
    private fun screenSize(): Pair<Int, Int> {
        dpi = resources.displayMetrics.densityDpi
        val wm = getSystemService(WindowManager::class.java)
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val b = wm.maximumWindowMetrics.bounds
            b.width() to b.height()
        } else {
            val m = android.util.DisplayMetrics()
            @Suppress("DEPRECATION")
            wm.defaultDisplay.getRealMetrics(m)
            m.widthPixels to m.heightPixels
        }
    }

    /** Cabe no maior lado pedido, mantendo a proporção (lados pares, como os codificadores de vídeo gostam). */
    private fun scaled(w: Int, h: Int): Pair<Int, Int> {
        val s = min(1.0, maxLong.toDouble() / max(w, h).coerceAtLeast(1))
        val sw = max(2, (w * s).roundToInt() and 1.inv())
        val sh = max(2, (h * s).roundToInt() and 1.inv())
        return sw to sh
    }

    /** A tela girou (ou o app transmitido mudou de tamanho): a imagem acompanha. */
    private fun resize(w: Int, h: Int) {
        val (sw, sh) = scaled(w, h)
        if (sw == width && sh == height) return
        val d = display ?: return
        try {
            val r = ImageReader.newInstance(sw, sh, PixelFormat.RGBA_8888, 2)
            d.surface = r.surface
            d.resize(sw, sh, dpi)
            reader?.close()
            reader = r
            width = sw
            height = sh
            last = null
            Bridge.screenSize(sw, sh)
        } catch (e: Exception) {
            Log.w("PadoSpeak", "tela: girar", e)
        }
    }

    private val tick = object : Runnable {
        override fun run() {
            if (stopping) return
            val started = SystemClock.uptimeMillis()
            // antes do Android 14 não há aviso de que a tela girou: confere de vez em quando
            if (Build.VERSION.SDK_INT < 34 && started - checkedAt > 700) {
                checkedAt = started
                val (w, h) = screenSize()
                resize(w, h)
            }
            val img = try {
                reader?.acquireLatestImage()
            } catch (_: Exception) {
                null
            }
            if (img != null) {
                try {
                    encode(img)?.let {
                        last = it
                        lastAt = started
                        Bridge.screenData(1, it)
                    }
                } catch (e: Exception) {
                    Log.w("PadoSpeak", "tela: imagem", e)
                } finally {
                    img.close()
                }
            } else {
                last?.let {
                    if (started - lastAt >= REPEAT_MS) {
                        lastAt = started
                        Bridge.screenData(1, it)
                    }
                }
            }
            val spent = SystemClock.uptimeMillis() - started
            handler?.postDelayed(this, max(5L, 1000L / fps - spent))
        }
    }

    private fun encode(img: android.media.Image): ByteArray? {
        val plane = img.planes.firstOrNull() ?: return null
        val w = img.width
        val h = img.height
        val pixel = plane.pixelStride
        val rowW = plane.rowStride / pixel
        var bmp = bitmap
        if (bmp == null || bmp.width != rowW || bmp.height != h) {
            bmp?.recycle()
            bmp = Bitmap.createBitmap(rowW, h, Bitmap.Config.ARGB_8888)
            bitmap = bmp
        }
        bmp!!.copyPixelsFromBuffer(plane.buffer)
        // a linha da imagem pode ter sobra no fim: só a parte de verdade vai
        val shown = if (rowW != w) Bitmap.createBitmap(bmp, 0, 0, w, h) else bmp
        out.reset()
        shown.compress(Bitmap.CompressFormat.JPEG, QUALITY, out)
        if (shown !== bmp) shown.recycle()
        return out.toByteArray()
    }

    /**
     * O som dos outros apps (Android 10+, com a permissão do microfone): vídeos, jogos e música. O som do próprio
     * PadoSpeak (as vozes da chamada) fica de fora.
     */
    @SuppressLint("MissingPermission")
    private fun startAudio(p: MediaProjection): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return false
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) return false
        return try {
            val config = AudioPlaybackCaptureConfiguration.Builder(p)
                .addMatchingUsage(AudioAttributes.USAGE_MEDIA)
                .addMatchingUsage(AudioAttributes.USAGE_GAME)
                .addMatchingUsage(AudioAttributes.USAGE_UNKNOWN)
                .excludeUid(Process.myUid())
                .build()
            val format = AudioFormat.Builder()
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setSampleRate(RATE)
                .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
                .build()
            val min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
            val rec = AudioRecord.Builder()
                .setAudioFormat(format)
                .setBufferSizeInBytes(max(min, AUDIO_CHUNK) * 4)
                .setAudioPlaybackCaptureConfig(config)
                .build()
            if (rec.state != AudioRecord.STATE_INITIALIZED) {
                rec.release()
                return false
            }
            rec.startRecording()
            record = rec
            audioThread = Thread({
                val buf = ByteArray(AUDIO_CHUNK)
                while (!stopping) {
                    val n = rec.read(buf, 0, buf.size)
                    if (n > 0) Bridge.screenData(2, buf.copyOf(n)) else if (n < 0) break
                }
            }, "PadoSpeak:som-da-tela").also { it.start() }
            true
        } catch (e: Exception) {
            Log.w("PadoSpeak", "tela: som", e)
            false
        }
    }

    override fun onDestroy() {
        stopping = true
        val wasRunning = running
        running = false
        handler?.removeCallbacksAndMessages(null)
        try {
            record?.stop()
        } catch (_: Exception) {
        }
        audioThread?.join(300)
        record?.release()
        record = null
        // a imagem e a tela virtual são da thread da tela: soltas lá, depois do quadro que estiver sendo feito
        val (d, r, b) = Triple(display, reader, bitmap)
        display = null
        reader = null
        bitmap = null
        val cleanup = Runnable {
            d?.release()
            r?.close()
            b?.recycle()
        }
        if (handler?.post(cleanup) != true) cleanup.run()
        thread?.quitSafely()
        try {
            projection?.stop()
        } catch (_: Exception) {
        }
        projection = null
        if (wasRunning) Bridge.screenEnded()
        super.onDestroy()
    }
}
