package dev.padospeak.android.car

import android.Manifest
import android.content.pm.PackageManager
import android.os.Handler
import android.os.Looper
import androidx.car.app.CarContext
import androidx.car.app.CarToast
import androidx.car.app.Screen
import androidx.car.app.constraints.ConstraintManager
import androidx.car.app.model.Action
import androidx.car.app.model.ActionStrip
import androidx.car.app.model.CarColor
import androidx.car.app.model.CarIcon
import androidx.car.app.model.GridItem
import androidx.car.app.model.GridTemplate
import androidx.car.app.model.ItemList
import androidx.car.app.model.ListTemplate
import androidx.car.app.model.MessageTemplate
import androidx.car.app.model.Pane
import androidx.car.app.model.PaneTemplate
import androidx.car.app.model.Row
import androidx.car.app.model.Template
import androidx.core.content.ContextCompat
import androidx.core.graphics.drawable.IconCompat
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import dev.padospeak.android.Bridge
import dev.padospeak.android.R
import org.json.JSONObject

/**
 * Telas do PadoSpeak no carro: poucas opções grandes, quase tudo por voz. O Android Auto limita o que aparece com
 * o carro andando (listas curtas, sem teclado); as mensagens são lidas em voz alta e as respostas são faladas.
 */
abstract class HubScreen(car: CarContext) : Screen(car) {
    private var off: (() -> Unit)? = null
    protected val main = Handler(Looper.getMainLooper())

    init {
        lifecycle.addObserver(object : DefaultLifecycleObserver {
            override fun onStart(owner: LifecycleOwner) {
                off = CarHub.listen { onHubChanged() }
            }

            override fun onStop(owner: LifecycleOwner) {
                off?.invoke()
                off = null
            }

            override fun onDestroy(owner: LifecycleOwner) = closed()
        })
    }

    open fun onHubChanged() = invalidate()

    /** A tela saiu da pilha (voltar, ou o carro desconectou). */
    open fun closed() {}

    fun icon(res: Int): CarIcon = CarIcon.Builder(IconCompat.createWithResource(carContext, res)).build()

    /** Botão redondo de gel com o ícone (o visual do app). */
    fun orb(res: Int, colors: IntArray = Gel.BLUE): CarIcon = Gel.orb(carContext, res, colors)

    fun toast(text: String) = CarToast.makeText(carContext, text, CarToast.LENGTH_LONG).show()

    fun action(title: String, iconRes: Int? = null, color: CarColor? = null, primary: Boolean = false, onClick: () -> Unit): Action {
        val b = Action.Builder().setTitle(title).setOnClickListener { onClick() }
        if (iconRes != null) b.setIcon(icon(iconRes))
        if (color != null) b.setBackgroundColor(color)
        if (primary && carContext.carAppApiLevel >= 4) b.setFlags(Action.FLAG_PRIMARY)
        return b.build()
    }

    /** Quantas linhas cabem numa lista agora (o carro andando mostra menos). */
    fun listLimit(): Int = try {
        if (carContext.carAppApiLevel >= 2) {
            carContext.getCarService(ConstraintManager::class.java).getContentLimit(ConstraintManager.CONTENT_LIMIT_TYPE_LIST)
        } else {
            6
        }
    } catch (_: Exception) {
        6
    }

    fun micAllowed() = ContextCompat.checkSelfPermission(carContext, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    /** Sem a conta aberta no celular, nada para mostrar. */
    fun notLogged(title: String): Template =
        MessageTemplate.Builder("Abra o PadoSpeak no celular e entre na sua conta.")
            .setTitle(title)
            .setHeaderAction(Action.BACK)
            .build()

    fun loading(title: String): Template = ListTemplate.Builder().setTitle(title).setHeaderAction(Action.BACK).setLoading(true).build()
}

/** Início: Mensagens, Ligar, Canais de voz e Assistente (e a chamada em andamento, quando houver). */
class HomeScreen(car: CarContext) : HubScreen(car) {
    override fun onGetTemplate(): Template {
        val st = CarHub.state
        val items = ItemList.Builder()
        val call = st?.optJSONObject("call")
        if (call != null) {
            val where = call.optString("channel").ifEmpty { call.optString("name") }
            items.addItem(grid("Em chamada", where, R.drawable.ic_car_call, Gel.GREEN) { screenManager.push(CallScreen(carContext, where)) })
        }
        val unread = st?.optInt("unread") ?: 0
        items.addItem(grid("Mensagens", if (unread > 0) "$unread não lidas" else null, R.drawable.ic_car_chat) { screenManager.push(ConversationsScreen(carContext)) })
        items.addItem(grid("Ligar", null, R.drawable.ic_car_call) { screenManager.push(ContactsScreen(carContext)) })
        val guilds = st?.optJSONArray("guilds")
        val inVoice = (0 until (guilds?.length() ?: 0)).sumOf { guilds!!.getJSONObject(it).optInt("count") }
        items.addItem(grid("Canais de voz", if (inVoice > 0) "$inVoice ${if (inVoice == 1) "pessoa" else "pessoas"} em voz" else null, R.drawable.ic_car_listen) { screenManager.push(ServersScreen(carContext)) })
        items.addItem(grid("Assistente", null, R.drawable.ic_car_assistant, Gel.PURPLE) { screenManager.push(AssistantScreen(carContext)) })
        val read = Action.Builder()
            .setTitle(if (CarHub.readAloud()) "Ler mensagens: sim" else "Ler mensagens: não")
            .setOnClickListener {
                CarHub.toggleRead()
                toast(if (CarHub.readAloud()) "As mensagens recebidas serão lidas" else "As mensagens não serão lidas")
            }
            .build()
        return GridTemplate.Builder()
            .setTitle("PadoSpeak")
            .setHeaderAction(Action.APP_ICON)
            .setActionStrip(ActionStrip.Builder().addAction(read).build())
            .setSingleList(items.build())
            .build()
    }

    private fun grid(title: String, text: String?, iconRes: Int, colors: IntArray = Gel.BLUE, onClick: () -> Unit): GridItem {
        val b = GridItem.Builder().setTitle(title).setImage(orb(iconRes, colors), GridItem.IMAGE_TYPE_LARGE).setOnClickListener { onClick() }
        if (!text.isNullOrEmpty()) b.setText(text)
        return b.build()
    }
}

/** Conversas: as não lidas primeiro; tocar abre a conversa para ouvir e responder. */
class ConversationsScreen(car: CarContext) : HubScreen(car) {
    override fun onGetTemplate(): Template {
        val st = CarHub.state ?: return loading("Mensagens")
        val list = st.optJSONArray("conversations") ?: return notLogged("Mensagens")
        val items = ItemList.Builder().setNoItemsMessage("Nenhuma conversa ainda")
        for (i in 0 until minOf(list.length(), listLimit())) {
            val c = list.getJSONObject(i)
            val unread = c.optInt("unread")
            val title = if (unread > 0) "${c.optString("name")} · $unread ${if (unread == 1) "nova" else "novas"}" else c.optString("name")
            items.addItem(
                Row.Builder()
                    .setTitle(title)
                    .addText(c.optString("last").ifEmpty { "Toque para ouvir" })
                    .setImage(Gel.avatar(c), Row.IMAGE_TYPE_LARGE)
                    .setOnClickListener { screenManager.push(ConversationScreen(carContext, c.optString("id"), c.optString("name"), c.optString("userId"))) }
                    .build(),
            )
        }
        return ListTemplate.Builder().setTitle("Mensagens").setHeaderAction(Action.BACK).setSingleList(items.build()).build()
    }
}

/** Uma conversa: as últimas mensagens, "Ouvir" (lê em voz alta), "Responder" (por voz) e "Ligar". */
class ConversationScreen(car: CarContext, private val dmId: String, private val name: String, private val userId: String) : HubScreen(car) {
    private var lastAt = -1L

    init {
        refresh()
    }

    private fun refresh() {
        CarHub.request("carMessages", JSONObject().put("dmId", dmId))
        CarHub.request("carRead", JSONObject().put("dmId", dmId))
    }

    override fun onHubChanged() {
        // chegou mensagem nova nesta conversa com a tela aberta: busca de novo (e marca como lida)
        val list = CarHub.state?.optJSONArray("conversations")
        val at = (0 until (list?.length() ?: 0)).map { list!!.getJSONObject(it) }.firstOrNull { it.optString("id") == dmId }?.optLong("at") ?: 0L
        if (lastAt >= 0 && at > lastAt) refresh()
        lastAt = at
        invalidate()
    }

    override fun onGetTemplate(): Template {
        val items = CarHub.messages[dmId]
        val pane = Pane.Builder()
        if (items == null) {
            pane.setLoading(true)
        } else {
            if (items.length() == 0) pane.addRow(Row.Builder().setTitle("Nenhuma mensagem ainda").build())
            for (i in maxOf(0, items.length() - 4) until items.length()) {
                val m = items.getJSONObject(i)
                pane.addRow(Row.Builder().setTitle(m.optString("author")).addText(m.optString("text")).build())
            }
            pane.addAction(action("Ouvir", R.drawable.ic_car_listen, CarColor.PRIMARY, primary = true) { listen() })
            pane.addAction(action("Responder", R.drawable.ic_car_reply) { screenManager.push(ReplyScreen(carContext, dmId, name)) })
        }
        val strip = ActionStrip.Builder().addAction(
            action("Ligar", R.drawable.ic_car_call) {
                CarHub.request("carCall", JSONObject().put("userId", userId))
                screenManager.push(CallScreen(carContext, name))
            },
        ).build()
        return PaneTemplate.Builder(pane.build()).setTitle(name).setHeaderAction(Action.BACK).setActionStrip(strip).build()
    }

    /** Lê as mensagens desde a minha última (ou as últimas três), juntando as seguidas da mesma pessoa. */
    private fun listen() {
        val items = CarHub.messages[dmId] ?: return
        val all = (0 until items.length()).map { items.getJSONObject(it) }
        val mineAt = all.indexOfLast { it.optBoolean("mine") }
        var pick = all.drop(mineAt + 1)
        if (pick.isEmpty()) pick = all.takeLast(3)
        if (pick.isEmpty()) return toast("Nenhuma mensagem para ouvir")
        val text = StringBuilder()
        var last = ""
        for (m in pick.takeLast(6)) {
            val who = m.optString("author")
            if (who != last) text.append(if (who == "Você") "Você disse: " else "$who disse: ")
            text.append(m.optString("text").trimEnd('.', ' ')).append(". ")
            last = who
        }
        Speaker.say(carContext, text.toString(), flush = true)
    }

    override fun closed() = Speaker.stop()
}

/** Contatos (amigos, os online primeiro): tocar liga na hora. */
class ContactsScreen(car: CarContext) : HubScreen(car) {
    override fun onGetTemplate(): Template {
        val st = CarHub.state ?: return loading("Ligar")
        val list = st.optJSONArray("contacts") ?: return notLogged("Ligar")
        val items = ItemList.Builder().setNoItemsMessage("Adicione amigos no PadoSpeak para ligar")
        for (i in 0 until minOf(list.length(), listLimit())) {
            val c = list.getJSONObject(i)
            items.addItem(
                Row.Builder()
                    .setTitle(c.optString("name"))
                    .addText(statusText(c.optString("status"), c.optBoolean("online")))
                    .setImage(Gel.avatar(c), Row.IMAGE_TYPE_LARGE)
                    .setOnClickListener {
                        CarHub.request("carCall", JSONObject().put("userId", c.optString("id")))
                        screenManager.push(CallScreen(carContext, c.optString("name")))
                    }
                    .build(),
            )
        }
        return ListTemplate.Builder().setTitle("Ligar").setHeaderAction(Action.BACK).setSingleList(items.build()).build()
    }

    private fun statusText(status: String, online: Boolean) = when (status) {
        "voice" -> "Na chamada com você"
        "away" -> "Ausente"
        "busy" -> "Ocupado"
        "off" -> "Offline"
        else -> if (online) "Online" else "Offline"
    }
}

/** Servidores: quem está em voz em cada um; tocar mostra os canais de voz. */
class ServersScreen(car: CarContext) : HubScreen(car) {
    init {
        // os servidores que ainda não foram abertos no app vêm agora
        CarHub.request("carGuilds")
    }

    override fun onGetTemplate(): Template {
        val st = CarHub.state ?: return loading("Canais de voz")
        val list = st.optJSONArray("guilds") ?: return notLogged("Canais de voz")
        val items = ItemList.Builder().setNoItemsMessage("Você ainda não está em nenhum servidor")
        for (i in 0 until minOf(list.length(), listLimit())) {
            val g = list.getJSONObject(i)
            items.addItem(
                Row.Builder()
                    .setTitle(g.optString("name"))
                    .addText(summary(g))
                    .setImage(Gel.guild(g), Row.IMAGE_TYPE_LARGE)
                    .setBrowsable(true)
                    .setOnClickListener { screenManager.push(VoiceChannelsScreen(carContext, g.optString("id"), g.optString("name"))) }
                    .build(),
            )
        }
        return ListTemplate.Builder().setTitle("Canais de voz").setHeaderAction(Action.BACK).setSingleList(items.build()).build()
    }

    /** "Geral: Bia, Léo" (o canal mais cheio), ou que não há ninguém. */
    private fun summary(g: JSONObject): String {
        if (!g.optBoolean("loaded")) return "Carregando…"
        val channels = g.optJSONArray("channels") ?: return "Sem canais de voz"
        if (channels.length() == 0) return "Sem canais de voz"
        val busy = (0 until channels.length()).map { channels.getJSONObject(it) }.filter { it.optInt("count") > 0 }.sortedByDescending { it.optInt("count") }
        if (busy.isEmpty()) return "Ninguém em voz agora"
        val top = busy.first()
        val people = top.optJSONArray("people")
        val names = (0 until (people?.length() ?: 0)).map { people!!.getJSONObject(it).optString("name") }
        val more = top.optInt("count") - names.size
        val who = names.joinToString(", ") + if (more > 0) " e mais $more" else ""
        return "${top.optString("name")}: $who" + if (busy.size > 1) " · +${busy.size - 1} canais" else ""
    }
}

/** Os canais de voz de um servidor, com quem está em cada um: tocar entra no canal. */
class VoiceChannelsScreen(car: CarContext, private val guildId: String, private val guildName: String) : HubScreen(car) {
    override fun onGetTemplate(): Template {
        val st = CarHub.state ?: return loading(guildName)
        val list = st.optJSONArray("guilds")
        val g = (0 until (list?.length() ?: 0)).map { list!!.getJSONObject(it) }.firstOrNull { it.optString("id") == guildId }
        if (g == null || !g.optBoolean("loaded")) return loading(guildName)
        val channels = g.optJSONArray("channels")
        val items = ItemList.Builder().setNoItemsMessage("Nenhum canal de voz neste servidor")
        for (i in 0 until minOf(channels?.length() ?: 0, listLimit())) {
            val ch = channels!!.getJSONObject(i)
            val mine = ch.optBoolean("mine")
            val people = ch.optJSONArray("people")
            val names = (0 until (people?.length() ?: 0)).map { people!!.getJSONObject(it).optString("name") }
            val more = ch.optInt("count") - names.size
            val text = when {
                names.isEmpty() -> "Vazio · toque para entrar"
                else -> names.joinToString(", ") + if (more > 0) " e mais $more" else ""
            }
            val row = Row.Builder()
                .setTitle(if (mine) "${ch.optString("name")} · você está aqui" else ch.optString("name"))
                .addText(text)
                // quem está no canal: a foto da primeira pessoa; vazio, o alto-falante
                .setImage(if (names.isNotEmpty()) Gel.avatar(people!!.getJSONObject(0), "voice") else orb(R.drawable.ic_car_listen, if (mine) Gel.GREEN else Gel.BLUE), Row.IMAGE_TYPE_LARGE)
                .setOnClickListener {
                    if (!mine) CarHub.request("carJoin", JSONObject().put("channelId", ch.optString("id")))
                    screenManager.push(CallScreen(carContext, ch.optString("name"), ch.optString("id")))
                }
            items.addItem(row.build())
        }
        return ListTemplate.Builder().setTitle(guildName).setHeaderAction(Action.BACK).setSingleList(items.build()).build()
    }
}

/**
 * A chamada (conversa ou canal de voz): quem está nela, microfone e desligar. Fecha sozinha quando a chamada acaba.
 * `target`: o canal de voz em que está entrando (até entrar, a chamada anterior não conta).
 */
class CallScreen(car: CarContext, private val name: String, private val target: String? = null) : HubScreen(car) {
    private fun current(): JSONObject? = CarHub.state?.optJSONObject("call")?.takeIf { target == null || it.optString("channelId") == target }

    private var started = current() != null
    private val giveUp = Runnable {
        if (!started) {
            toast(CarHub.error ?: "Não deu para ligar")
            CarHub.error = null
            screenManager.remove(this)
        }
    }

    init {
        CarHub.error = null
        if (!started) main.postDelayed(giveUp, 20_000)
    }

    override fun onHubChanged() {
        val call = current()
        CarHub.error?.let {
            CarHub.error = null
            if (!started) {
                toast(it)
                return screenManager.remove(this)
            }
        }
        if (call != null) {
            started = true
        } else if (started) {
            toast("Chamada encerrada")
            return screenManager.remove(this)
        }
        invalidate()
    }

    override fun onGetTemplate(): Template {
        val call = current()
        val pane = Pane.Builder()
        val channel = call?.optString("channel")?.ifEmpty { null } ?: target?.let { name }
        val who = channel ?: call?.optString("name")?.ifEmpty { null } ?: name.ifEmpty { "Chamada" }
        val status = when {
            call == null -> if (target != null) "Entrando…" else "Ligando…"
            call.optBoolean("waiting") -> "Chamando…"
            call.optBoolean("muted") -> "Microfone desligado"
            channel != null -> listOfNotNull(call.optString("guild").ifEmpty { null }, "Em voz").joinToString(" · ")
            else -> "Em chamada"
        }
        pane.addRow(Row.Builder().setTitle(who).addText(status).setImage(orb(if (channel != null) R.drawable.ic_car_listen else R.drawable.ic_car_call, Gel.GREEN), Row.IMAGE_TYPE_LARGE).build())
        // quem está junto, com a foto e a moldura azul de voz (o painel cabe poucas linhas)
        val people = call?.optJSONArray("people")
        val total = people?.length() ?: 0
        val rows = if (total > 3) 2 else total
        for (i in 0 until rows) {
            val p = people!!.getJSONObject(i)
            pane.addRow(Row.Builder().setTitle(p.optString("name")).addText(if (p.optBoolean("muted")) "Microfone desligado" else "Em voz").setImage(Gel.avatar(p, "voice"), Row.IMAGE_TYPE_LARGE).build())
        }
        if (total > 3) {
            val rest = (2 until total).map { people!!.getJSONObject(it).optString("name") }
            pane.addRow(Row.Builder().setTitle("E mais ${rest.size}").addText(rest.joinToString(", ")).build())
        }
        pane.addAction(
            action(if (channel != null) "Sair" else "Desligar", R.drawable.ic_car_hangup, CarColor.RED, primary = true) {
                CarHub.request("carHangup")
                screenManager.remove(this)
            },
        )
        if (call != null) {
            val muted = call.optBoolean("muted")
            pane.addAction(action(if (muted) "Ligar microfone" else "Desligar microfone", if (muted) R.drawable.ic_car_mic else R.drawable.ic_car_mic_off) { CarHub.request("carMute") })
        }
        return PaneTemplate.Builder(pane.build()).setTitle(if (channel != null) "Canal de voz" else "Chamada").setHeaderAction(Action.BACK).build()
    }

    override fun closed() = main.removeCallbacks(giveUp)
}

/** Alguém está chamando: Atender ou Recusar. */
class IncomingCallScreen(car: CarContext, private val dmId: String, private val name: String, private val group: Boolean) : HubScreen(car) {
    init {
        Speaker.say(carContext, if (group) "$name está chamando você para uma chamada em grupo." else "$name está ligando.", flush = true)
    }

    override fun onHubChanged() {
        if (Bridge.ringing?.first != dmId) {
            // parou de tocar (atendeu no celular, desistiu, recusou)
            if (screenManager.top === this) screenManager.pop() else screenManager.remove(this)
            return
        }
        invalidate()
    }

    override fun onGetTemplate(): Template =
        MessageTemplate.Builder(if (group) "$name está chamando você para a chamada do grupo" else "$name está ligando")
            .setTitle("Chamada recebida")
            .setIcon(orb(R.drawable.ic_car_call, Gel.GREEN))
            .addAction(
                action("Atender", R.drawable.ic_car_call, CarColor.GREEN, primary = true) {
                    Speaker.stop()
                    CarHub.request("carAnswer")
                    screenManager.pop()
                    screenManager.push(CallScreen(carContext, name))
                },
            )
            .addAction(
                action("Recusar", R.drawable.ic_car_hangup, CarColor.RED) {
                    Speaker.stop()
                    CarHub.request("carDecline")
                    screenManager.pop()
                },
            )
            .build()
}

/** Responder por voz: grava a fala, mostra (e lê) o texto entendido e manda depois do "Enviar". */
class ReplyScreen(car: CarContext, private val dmId: String, private val name: String) : HubScreen(car) {
    private enum class Stage { LISTEN, WORKING, CONFIRM }

    private var stage = Stage.LISTEN
    private var text = ""
    private var recorder: Recorder? = null
    private var id = ""

    init {
        begin()
    }

    private fun begin() {
        stage = Stage.LISTEN
        if (!micAllowed()) {
            toast("Libere o microfone para o PadoSpeak no celular")
            return
        }
        Speaker.say(carContext, "Fale a mensagem para $name.", flush = true) { record() }
    }

    private fun record() {
        if (stage != Stage.LISTEN || recorder != null) return
        recorder = Recorder(carContext) { wav ->
            recorder = null
            if (wav == null) {
                toast("Não ouvi nada")
                Speaker.say(carContext, "Não ouvi nada.")
                return@Recorder screenManager.remove(this)
            }
            stage = Stage.WORKING
            invalidate()
            id = CarHub.newId()
            CarHub.await("carHeard", id) { r ->
                val heard = r.optString("text")
                if (heard.isEmpty()) {
                    toast(r.optString("error").ifEmpty { "Não deu para entender" })
                    screenManager.remove(this)
                    return@await
                }
                text = heard
                stage = Stage.CONFIRM
                invalidate()
                Speaker.say(carContext, "Enviar para $name: $heard?", flush = true)
            }
            CarHub.request("carAudio", JSONObject().put("id", id).put("purpose", "reply").put("wav", Recorder.base64(wav)))
        }.also { it.start() }
        invalidate()
    }

    private fun send() {
        val sendId = CarHub.newId()
        CarHub.await("carDone", sendId) { r ->
            val ok = r.optBoolean("ok")
            toast(if (ok) "Mensagem enviada" else r.optString("error").ifEmpty { "Não deu para mandar" })
            if (ok) Speaker.say(carContext, "Mensagem enviada.")
        }
        CarHub.request("carSend", JSONObject().put("id", sendId).put("dmId", dmId).put("text", text))
        screenManager.remove(this)
    }

    override fun onGetTemplate(): Template {
        val title = "Responder a $name"
        return when (stage) {
            Stage.LISTEN -> MessageTemplate.Builder(if (recorder != null) "Ouvindo… fale a mensagem." else "Prepare-se para falar.")
                .setTitle(title)
                .setIcon(orb(R.drawable.ic_car_mic))
                .setHeaderAction(Action.BACK)
                .addAction(action("Pronto", primary = true) { recorder?.finish() })
                .addAction(action("Cancelar") { screenManager.remove(this) })
                .build()
            Stage.WORKING -> MessageTemplate.Builder("Entendendo o que você disse…")
                .setTitle(title)
                .setHeaderAction(Action.BACK)
                .setLoading(true)
                .build()
            Stage.CONFIRM -> MessageTemplate.Builder("“$text”")
                .setTitle("Enviar para $name?")
                .setHeaderAction(Action.BACK)
                .addAction(action("Enviar", R.drawable.ic_car_send, CarColor.PRIMARY, primary = true) { send() })
                .addAction(
                    action("Falar de novo") {
                        text = ""
                        begin()
                        invalidate()
                    },
                )
                .build()
        }
    }

    override fun closed() {
        recorder?.cancel()
        recorder = null
        if (id.isNotEmpty() && stage == Stage.WORKING) CarHub.forget(id)
        if (stage != Stage.CONFIRM) Speaker.stop()
    }
}

/** O assistente por voz: grava o pedido, mostra o que entendeu, lê a resposta e confirma ações quando ele pede. */
class AssistantScreen(car: CarContext) : HubScreen(car) {
    private enum class Stage { LISTEN, WORKING, ANSWER }

    private var stage = Stage.LISTEN
    private var heard = ""
    private var answer = ""
    private var confirm = false
    private var recorder: Recorder? = null
    private var id = ""

    init {
        if (micAllowed()) {
            Speaker.say(carContext, "Pode falar.", flush = true) { record() }
        } else {
            stage = Stage.ANSWER
            answer = "Libere o microfone para o PadoSpeak no celular."
        }
    }

    private fun record() {
        if (stage != Stage.LISTEN || recorder != null) return
        recorder = Recorder(carContext) { wav ->
            recorder = null
            if (wav == null) return@Recorder show("Não ouvi nada. Toque em Falar de novo.", false)
            stage = Stage.WORKING
            invalidate()
            id = CarHub.newId()
            CarHub.await("carHeard", id) { r ->
                heard = r.optString("text")
                if (heard.isEmpty()) {
                    CarHub.forget(id)
                    show(r.optString("error").ifEmpty { "Não deu para entender." }, false)
                } else {
                    invalidate()
                }
            }
            CarHub.await("carReply", id) { r -> show(r.optString("text").ifEmpty { r.optString("error").ifEmpty { "O assistente não respondeu." } }, r.optBoolean("needsConfirm")) }
            CarHub.request("carAudio", JSONObject().put("id", id).put("purpose", "assistant").put("wav", Recorder.base64(wav)))
        }.also { it.start() }
        invalidate()
    }

    private fun show(text: String, needsConfirm: Boolean) {
        stage = Stage.ANSWER
        answer = text
        confirm = needsConfirm
        invalidate()
        Speaker.say(carContext, if (needsConfirm) "$text Posso fazer?" else text, flush = true)
    }

    private fun decide(approve: Boolean) {
        Speaker.stop()
        stage = Stage.WORKING
        heard = if (approve) "Sim, pode fazer." else "Não."
        invalidate()
        id = CarHub.newId()
        CarHub.await("carReply", id) { r -> show(r.optString("text").ifEmpty { r.optString("error").ifEmpty { "Pronto." } }, r.optBoolean("needsConfirm")) }
        CarHub.request("carConfirm", JSONObject().put("id", id).put("approve", approve))
    }

    override fun onGetTemplate(): Template {
        val title = "Assistente"
        return when (stage) {
            Stage.LISTEN -> MessageTemplate.Builder(if (recorder != null) "Ouvindo… faça o seu pedido." else "Prepare-se para falar.")
                .setTitle(title)
                .setIcon(orb(R.drawable.ic_car_assistant, Gel.PURPLE))
                .setHeaderAction(Action.BACK)
                .addAction(action("Pronto", primary = true) { recorder?.finish() })
                .addAction(action("Cancelar") { screenManager.remove(this) })
                .build()
            Stage.WORKING -> MessageTemplate.Builder(if (heard.isEmpty()) "Entendendo…" else "Você: “$heard”")
                .setTitle(title)
                .setHeaderAction(Action.BACK)
                .setLoading(true)
                .build()
            Stage.ANSWER -> {
                val b = MessageTemplate.Builder(answer).setTitle(title).setIcon(orb(R.drawable.ic_car_assistant, Gel.PURPLE)).setHeaderAction(Action.BACK)
                if (confirm) {
                    b.addAction(action("Sim", color = CarColor.GREEN, primary = true) { decide(true) })
                    b.addAction(action("Não") { decide(false) })
                } else {
                    b.addAction(
                        action("Falar de novo", R.drawable.ic_car_mic, primary = true) {
                            // tela nova no lugar desta (o Android Auto limita quantas telas seguidas uma tarefa abre)
                            screenManager.pop()
                            screenManager.push(AssistantScreen(carContext))
                        },
                    )
                    b.addAction(action("Fechar") { screenManager.remove(this) })
                }
                b.build()
            }
        }
    }

    override fun closed() {
        recorder?.cancel()
        recorder = null
        if (id.isNotEmpty()) CarHub.forget(id)
        Speaker.stop()
    }
}
