package dev.padospeak.android.car

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Handler
import android.os.Looper
import android.util.Base64
import androidx.car.app.CarContext
import androidx.car.app.media.CarAudioRecord
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.concurrent.thread
import kotlin.math.sqrt

/**
 * Grava uma fala pelo microfone do carro (CarAudioRecord; em carros antigos, o do celular) até a pessoa parar de
 * falar, tocar em "Pronto" ou passar o tempo máximo. Entrega o WAV (16 kHz, mono) que o servidor transcreve, ou
 * `null` se ninguém falou.
 */
class Recorder(private val car: CarContext, private val onDone: (ByteArray?) -> Unit) {
    @Volatile private var stop = false
    @Volatile private var cancelled = false
    private val main = Handler(Looper.getMainLooper())

    companion object {
        const val RATE = 16000
        private const val CHUNK = RATE / 10 * 2 // 100 ms de áudio de 16 bits
        private const val MAX_MS = 20_000
        private const val WAIT_SPEECH_MS = 7_000
        private const val SILENCE_MS = 1_500
        private const val SPEECH_RMS = 650.0

        fun base64(wav: ByteArray): String = Base64.encodeToString(wav, Base64.NO_WRAP)

        /** Cabeçalho WAV (PCM 16 bits, mono) na frente do áudio. */
        fun wav(pcm: ByteArray): ByteArray {
            val h = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN)
            h.put("RIFF".toByteArray()).putInt(36 + pcm.size).put("WAVE".toByteArray())
            h.put("fmt ".toByteArray()).putInt(16).putShort(1).putShort(1).putInt(RATE).putInt(RATE * 2).putShort(2).putShort(16)
            h.put("data".toByteArray()).putInt(pcm.size)
            return h.array() + pcm
        }
    }

    private interface Source {
        fun read(buf: ByteArray, off: Int, size: Int): Int
        fun close()
    }

    @SuppressLint("MissingPermission")
    private fun open(): Source? {
        if (car.carAppApiLevel >= 5) {
            try {
                val r = CarAudioRecord.create(car)
                r.startRecording()
                return object : Source {
                    override fun read(buf: ByteArray, off: Int, size: Int) = r.read(buf, off, size)
                    override fun close() = r.stopRecording()
                }
            } catch (e: Exception) {
                android.util.Log.w("PadoSpeak", "microfone do carro", e)
            }
        }
        return try {
            val min = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
            val r = AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, maxOf(min, CHUNK * 4))
            if (r.state != AudioRecord.STATE_INITIALIZED) {
                r.release()
                return null
            }
            r.startRecording()
            object : Source {
                override fun read(buf: ByteArray, off: Int, size: Int) = r.read(buf, off, size)
                override fun close() {
                    runCatching { r.stop() }
                    r.release()
                }
            }
        } catch (e: Exception) {
            android.util.Log.w("PadoSpeak", "microfone do celular", e)
            null
        }
    }

    fun start() {
        thread(name = "padospeak-car-mic") {
            val src = open()
            if (src == null) {
                main.post { if (!cancelled) onDone(null) }
                return@thread
            }
            val out = ByteArrayOutputStream()
            val buf = ByteArray(CHUNK)
            var elapsed = 0
            var heard = false
            var quiet = 0
            try {
                while (!stop && elapsed < MAX_MS) {
                    var got = 0
                    while (got < CHUNK && !stop) {
                        val n = src.read(buf, got, CHUNK - got)
                        if (n <= 0) break
                        got += n
                    }
                    if (got <= 0) break
                    out.write(buf, 0, got)
                    elapsed += 100
                    val loud = rms(buf, got) > SPEECH_RMS
                    if (loud) {
                        heard = true
                        quiet = 0
                    } else {
                        quiet += 100
                    }
                    if (heard && quiet >= SILENCE_MS) break
                    if (!heard && elapsed >= WAIT_SPEECH_MS) break
                }
            } finally {
                runCatching { src.close() }
            }
            val pcm = out.toByteArray()
            // "Pronto" sem a fala passar do limiar ainda manda o que gravou (pode ser uma fala baixa)
            val result = if ((heard || stop) && pcm.size > CHUNK * 5) wav(pcm) else null
            main.post { if (!cancelled) onDone(result) }
        }
    }

    /** A pessoa tocou em "Pronto": para e entrega o que gravou. */
    fun finish() {
        stop = true
    }

    /** Saiu da tela: para sem entregar nada. */
    fun cancel() {
        cancelled = true
        stop = true
    }

    private fun rms(b: ByteArray, n: Int): Double {
        var sum = 0.0
        var count = 0
        var i = 0
        while (i + 1 < n) {
            val s = ((b[i + 1].toInt() shl 8) or (b[i].toInt() and 0xff)).toShort().toDouble()
            sum += s * s
            count++
            i += 2
        }
        return if (count == 0) 0.0 else sqrt(sum / count)
    }
}
