package dev.padospeak.android.car

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.BitmapShader
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.RadialGradient
import android.graphics.RectF
import android.graphics.Shader
import android.graphics.Typeface
import android.util.LruCache
import androidx.car.app.model.CarIcon
import androidx.core.content.ContextCompat
import androidx.core.graphics.drawable.IconCompat
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

/**
 * O visual do app (Aero) nas telas do carro: o Android Auto desenha os moldes, mas as imagens são nossas. Fotos
 * quadradas com a moldura de presença (verde online, azul em voz, amarelo ausente, vermelho ocupado, cinza offline),
 * a letra sobre a cor da pessoa com brilho quando não há foto, o ícone do servidor e os botões redondos de gel.
 */
object Gel {
    private const val SIZE = 128

    /** Moldura de presença: as mesmas cores do app (styles.css, `.frame.*`). */
    private val FRAMES = mapOf(
        "on" to intArrayOf(0xFFDCFCC2.toInt(), 0xFF82DA4D.toInt(), 0xFF3C9C15.toInt()),
        "voice" to intArrayOf(0xFFD6F4FF.toInt(), 0xFF5CC8F5.toInt(), 0xFF0B7DC0.toInt()),
        "live" to intArrayOf(0xFFFFD9D3.toInt(), 0xFFF56B58.toInt(), 0xFFBF1B0C.toInt()),
        "away" to intArrayOf(0xFFFFF1C4.toInt(), 0xFFFFC94A.toInt(), 0xFFD98A00.toInt()),
        "busy" to intArrayOf(0xFFFFC4C4.toInt(), 0xFFE0393F.toInt(), 0xFF9E1020.toInt()),
        "off" to intArrayOf(0xFF8796A3.toInt(), 0xFF55626E.toInt(), 0xFF323D48.toInt()),
    )

    /** Botões de gel: claro em cima, a cor no meio, escuro embaixo. */
    val BLUE = intArrayOf(0xFF8FD8FF.toInt(), 0xFF1A8FD6.toInt(), 0xFF0B5A9C.toInt())
    val GREEN = intArrayOf(0xFFC8F7A8.toInt(), 0xFF4FB82A.toInt(), 0xFF2A7A0E.toInt())
    val PURPLE = intArrayOf(0xFFDCC6FF.toInt(), 0xFF8A55D6.toInt(), 0xFF4B1D8F.toInt())
    val RED = intArrayOf(0xFFFFB3A8.toInt(), 0xFFE8432F.toInt(), 0xFF9E1A0C.toInt())

    private val drawn = LruCache<String, Bitmap>(80)

    // ---------- Fotos (baixadas em segundo plano; a tela se redesenha quando chegam) ----------

    private val photos = LruCache<String, Bitmap>(60)
    private val failed = HashSet<String>()
    private val pending = HashSet<String>()
    private val pool = Executors.newFixedThreadPool(2)

    private fun photo(url: String?): Bitmap? {
        if (url.isNullOrEmpty() || !url.startsWith("https://") && !url.startsWith("http://")) return null
        photos.get(url)?.let { return it }
        synchronized(pending) {
            if (url in failed || url in pending) return null
            pending += url
        }
        pool.execute {
            val bmp = try {
                download(url)
            } catch (_: Exception) {
                null // sem foto: fica a letra (o endereço leva o login: nunca vai para o log)
            }
            synchronized(pending) {
                pending -= url
                if (bmp == null) failed += url
            }
            if (bmp != null) {
                photos.put(url, bmp)
                CarHub.changed()
            }
        }
        return null
    }

    private fun download(url: String): Bitmap? {
        val c = URL(url).openConnection() as HttpURLConnection
        c.connectTimeout = 8000
        c.readTimeout = 8000
        c.instanceFollowRedirects = true
        try {
            if (c.responseCode != 200 || c.contentLengthLong > 4_000_000) return null
            val bytes = c.inputStream.use { it.readBytes() }
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
            var sample = 1
            while (bounds.outWidth / (sample * 2) >= SIZE && bounds.outHeight / (sample * 2) >= SIZE) sample *= 2
            return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample })
        } finally {
            c.disconnect()
        }
    }

    // ---------- Desenho ----------

    private fun icon(bmp: Bitmap): CarIcon = CarIcon.Builder(IconCompat.createWithBitmap(bmp)).build()

    private fun parseColor(c: String?, fallback: Int): Int = try {
        if (c.isNullOrEmpty()) fallback else Color.parseColor(c)
    } catch (_: IllegalArgumentException) {
        fallback
    }

    private fun mix(a: Int, b: Int, t: Float): Int = Color.rgb(
        (Color.red(a) + (Color.red(b) - Color.red(a)) * t).toInt(),
        (Color.green(a) + (Color.green(b) - Color.green(a)) * t).toInt(),
        (Color.blue(a) + (Color.blue(b) - Color.blue(a)) * t).toInt(),
    )

    private fun vertical(r: RectF, colors: IntArray) =
        LinearGradient(0f, r.top, 0f, r.bottom, colors, floatArrayOf(0f, 0.45f, 1f), Shader.TileMode.CLAMP)

    /** Foto cortada no quadrado, ou a letra sobre a cor com brilho (como as fotos sem imagem do app). */
    private fun picture(canvas: Canvas, r: RectF, radius: Float, text: String, color: Int, img: Bitmap?) {
        val p = Paint(Paint.ANTI_ALIAS_FLAG)
        if (img != null) {
            val scale = maxOf(r.width() / img.width, r.height() / img.height)
            val m = Matrix().apply {
                setScale(scale, scale)
                postTranslate(r.left + (r.width() - img.width * scale) / 2, r.top + (r.height() - img.height * scale) / 2)
            }
            p.shader = BitmapShader(img, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP).apply { setLocalMatrix(m) }
            canvas.drawRoundRect(r, radius, radius, p)
        } else {
            p.shader = LinearGradient(r.left, r.top, r.right, r.bottom, mix(color, Color.WHITE, 0.5f), color, Shader.TileMode.CLAMP)
            canvas.drawRoundRect(r, radius, radius, p)
            val t = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                this.color = Color.WHITE
                typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
                textSize = r.height() * (if (text.length > 1) 0.36f else 0.46f)
                textAlign = Paint.Align.CENTER
                setShadowLayer(3f, 0f, 1.5f, 0x55000000)
            }
            canvas.drawText(text, r.centerX(), r.centerY() - (t.descent() + t.ascent()) / 2, t)
        }
        // o brilho de vidro na metade de cima
        val gloss = RectF(r.left, r.top, r.right, r.top + r.height() * 0.5f)
        p.shader = LinearGradient(0f, gloss.top, 0f, gloss.bottom, 0x66FFFFFF, 0x0DFFFFFF, Shader.TileMode.CLAMP)
        canvas.save()
        canvas.clipRect(gloss)
        canvas.drawRoundRect(r, radius, radius, p)
        canvas.restore()
    }

    private fun initial(name: String) = name.trim().take(1).uppercase().ifEmpty { "?" }

    private fun initials(name: String) =
        name.trim().split(Regex("\\s+")).take(2).mapNotNull { it.firstOrNull()?.uppercase() }.joinToString("").ifEmpty { "?" }

    /** Foto de alguém com a moldura de presença. `p`: { name, avatar, color, status }. */
    fun avatar(p: JSONObject, status: String? = null): CarIcon {
        val st = status ?: p.optString("status").ifEmpty { "on" }
        val name = p.optString("name")
        val url = p.optString("avatar").ifEmpty { null }
        val img = photo(url)
        val key = "a|$name|${p.optString("color")}|$st|${img != null}|$url"
        drawn.get(key)?.let { return icon(it) }
        val bmp = Bitmap.createBitmap(SIZE, SIZE, Bitmap.Config.ARGB_8888)
        val c = Canvas(bmp)
        val outer = RectF(4f, 4f, SIZE - 4f, SIZE - 4f)
        val frame = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            shader = vertical(outer, FRAMES[st] ?: FRAMES.getValue("on"))
            setShadowLayer(4f, 0f, 2f, 0x66000000)
        }
        c.drawRoundRect(outer, 16f, 16f, frame)
        val inner = RectF(outer.left + 8f, outer.top + 8f, outer.right - 8f, outer.bottom - 8f)
        picture(c, inner, 10f, initial(name), parseColor(p.optString("color"), 0xFF3A8EE0.toInt()), img)
        drawn.put(key, bmp)
        return icon(bmp)
    }

    /** Ícone do servidor: a imagem dele, ou as iniciais sobre a cor escolhida, num quadrado de gel. */
    fun guild(g: JSONObject): CarIcon {
        val name = g.optString("name")
        val url = g.optString("icon").ifEmpty { null }
        val img = photo(url)
        val key = "g|$name|${g.optString("color")}|${img != null}|$url"
        drawn.get(key)?.let { return icon(it) }
        val bmp = Bitmap.createBitmap(SIZE, SIZE, Bitmap.Config.ARGB_8888)
        val c = Canvas(bmp)
        val r = RectF(6f, 6f, SIZE - 6f, SIZE - 6f)
        val edge = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = 0x66000000
            setShadowLayer(4f, 0f, 2f, 0x66000000)
        }
        c.drawRoundRect(r, 26f, 26f, edge)
        picture(c, RectF(r.left + 2f, r.top + 2f, r.right - 2f, r.bottom - 2f), 24f, initials(name), parseColor(g.optString("color"), 0xFFE07A2E.toInt()), img)
        drawn.put(key, bmp)
        return icon(bmp)
    }

    /** Botão redondo de gel com o ícone branco (as opções do Início e os canais de voz). */
    fun orb(ctx: Context, iconRes: Int, colors: IntArray = BLUE): CarIcon {
        val key = "o|$iconRes|${colors.joinToString()}"
        drawn.get(key)?.let { return icon(it) }
        val bmp = Bitmap.createBitmap(SIZE, SIZE, Bitmap.Config.ARGB_8888)
        val c = Canvas(bmp)
        val r = RectF(6f, 6f, SIZE - 6f, SIZE - 6f)
        val body = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            shader = vertical(r, colors)
            setShadowLayer(5f, 0f, 2.5f, 0x77000000)
        }
        c.drawOval(r, body)
        // aro claro e o reflexo oval em cima, como os botões da chamada no app
        val ring = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            strokeWidth = 2.5f
            color = 0x99FFFFFF.toInt()
        }
        c.drawOval(RectF(r.left + 1.5f, r.top + 1.5f, r.right - 1.5f, r.bottom - 1.5f), ring)
        val shine = RectF(r.left + r.width() * 0.18f, r.top + r.height() * 0.06f, r.right - r.width() * 0.18f, r.top + r.height() * 0.48f)
        c.drawOval(
            shine,
            Paint(Paint.ANTI_ALIAS_FLAG).apply {
                shader = LinearGradient(0f, shine.top, 0f, shine.bottom, 0x88FFFFFF.toInt(), 0x10FFFFFF, Shader.TileMode.CLAMP)
            },
        )
        val glow = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            shader = RadialGradient(r.centerX(), r.bottom, r.width() * 0.6f, 0x55FFFFFF, 0x00FFFFFF, Shader.TileMode.CLAMP)
        }
        c.drawOval(r, glow)
        ContextCompat.getDrawable(ctx, iconRes)?.mutate()?.let { d ->
            d.setTint(Color.WHITE)
            val s = (SIZE * 0.25f).toInt()
            d.setBounds(s, s, SIZE - s, SIZE - s)
            d.draw(c)
        }
        drawn.put(key, bmp)
        return icon(bmp)
    }
}
