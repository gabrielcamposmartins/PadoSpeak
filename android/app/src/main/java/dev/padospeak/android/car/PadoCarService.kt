package dev.padospeak.android.car

import android.Manifest
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.os.Handler
import android.os.Looper
import androidx.car.app.CarAppService
import androidx.car.app.CarContext
import androidx.car.app.Screen
import androidx.car.app.Session
import androidx.car.app.hardware.CarHardwareManager
import androidx.car.app.hardware.common.CarValue
import androidx.car.app.hardware.common.OnCarDataAvailableListener
import androidx.car.app.hardware.info.CarInfo
import androidx.car.app.hardware.info.Model
import androidx.car.app.hardware.info.Speed
import androidx.car.app.validation.HostValidator
import androidx.core.content.ContextCompat
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import dev.padospeak.android.Bridge

/** Entrada do Android Auto: o carro abre uma sessão quando o celular conecta e a pessoa abre o PadoSpeak nele. */
class PadoCarService : CarAppService() {
    override fun createHostValidator(): HostValidator =
        if (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0) {
            HostValidator.ALLOW_ALL_HOSTS_VALIDATOR
        } else {
            // só o Android Auto de verdade (a lista de assinaturas que vem com a biblioteca)
            HostValidator.Builder(applicationContext).addAllowedHosts(androidx.car.app.R.array.hosts_allowlist_sample).build()
        }

    override fun onCreateSession(): Session = PadoSession()
}

class PadoSession : Session() {
    private var driving: Driving? = null
    private var off: (() -> Unit)? = null
    private var shownRing: String? = null
    private val main = Handler(Looper.getMainLooper())

    init {
        lifecycle.addObserver(object : DefaultLifecycleObserver {
            override fun onCreate(owner: LifecycleOwner) {
                CarHub.start(carContext)
                driving = Driving(carContext).also { it.start() }
                off = CarHub.listen { checkRing() }
            }

            override fun onDestroy(owner: LifecycleOwner) {
                off?.invoke()
                off = null
                driving?.stop()
                driving = null
                CarHub.stop()
            }
        })
    }

    override fun onCreateScreen(intent: Intent): Screen {
        main.post {
            askPermissions()
            handle(intent)
            checkRing()
        }
        return HomeScreen(carContext)
    }

    override fun onNewIntent(intent: Intent) = handle(intent)

    /** Botões da notificação de chamada no carro (Atender / Recusar). */
    private fun handle(intent: Intent) {
        val sm = carContext.getCarService(androidx.car.app.ScreenManager::class.java)
        when (intent.action) {
            ACTION_ANSWER -> {
                val name = Bridge.ringing?.second.orEmpty()
                CarHub.request("carAnswer")
                shownRing = Bridge.ringing?.first
                sm.popToRoot()
                sm.push(CallScreen(carContext, name))
            }
            ACTION_DECLINE -> CarHub.request("carDecline")
        }
    }

    /** Alguém está chamando: a tela de atender por cima de tudo (uma vez por chamada). */
    private fun checkRing() {
        val ring = Bridge.ringing
        if (ring == null) {
            shownRing = null
            return
        }
        if (ring.first == shownRing) return
        shownRing = ring.first
        val sm = carContext.getCarService(androidx.car.app.ScreenManager::class.java)
        sm.popToRoot()
        sm.push(IncomingCallScreen(carContext, ring.first, ring.second, ring.third))
    }

    /** Microfone (responder e assistente) e velocidade (status): pede uma vez, se faltar. */
    private fun askPermissions() {
        val wanted = buildList {
            add(Manifest.permission.RECORD_AUDIO)
            if (CarHub.statusOn()) add(Driving.SPEED)
        }.filter { ContextCompat.checkSelfPermission(carContext, it) != PackageManager.PERMISSION_GRANTED }
        if (wanted.isEmpty()) return
        try {
            carContext.requestPermissions(wanted) { granted, _ -> if (Driving.SPEED in granted) driving?.listenSpeed() }
        } catch (e: Exception) {
            android.util.Log.w("PadoSpeak", "permissões do carro", e)
        }
    }

    companion object {
        const val ACTION_ANSWER = "dev.padospeak.android.car.ANSWER"
        const val ACTION_DECLINE = "dev.padospeak.android.car.DECLINE"
    }
}

/** Modelo e velocidade do carro para o status "Dirigindo Onix 62 km/h". */
class Driving(private val car: CarContext) {
    companion object {
        const val SPEED = "com.google.android.gms.permission.CAR_SPEED"

        /** "Onix Plus Premier 1.0" → "Onix Plus": o nome curto do modelo (ou a marca, sem o modelo). */
        fun shortName(model: Model): String? {
            val name = model.name.takeIf { it.status == CarValue.STATUS_SUCCESS }?.value?.trim().orEmpty()
            if (name.isNotEmpty()) {
                val words = name.split(Regex("\\s+"))
                var out = words.first()
                if (words.size > 1 && out.length + words[1].length < 14 && !words[1].first().isDigit()) out += " " + words[1]
                return out.take(20)
            }
            return model.manufacturer.takeIf { it.status == CarValue.STATUS_SUCCESS }?.value?.trim()?.ifEmpty { null }?.take(20)
        }
    }

    private val exec = ContextCompat.getMainExecutor(car)
    private var info: CarInfo? = null
    private var listening = false
    private val onSpeed = OnCarDataAvailableListener<Speed> { s ->
        val v = s.displaySpeedMetersPerSecond?.takeIf { it.status == CarValue.STATUS_SUCCESS }?.value
            ?: s.rawSpeedMetersPerSecond.takeIf { it.status == CarValue.STATUS_SUCCESS }?.value
        CarHub.setSpeed(v?.let { it * 3.6f })
    }

    fun start() {
        CarHub.drivingStarted()
        try {
            val i = car.getCarService(CarHardwareManager::class.java).carInfo
            info = i
            i.fetchModel(exec) { m -> CarHub.setModel(shortName(m)) }
            listenSpeed()
        } catch (e: Exception) {
            // carro (ou Android Auto) sem os dados do veículo: fica só "Dirigindo"
            android.util.Log.w("PadoSpeak", "dados do carro", e)
        }
    }

    fun listenSpeed() {
        val i = info ?: return
        if (listening || ContextCompat.checkSelfPermission(car, SPEED) != PackageManager.PERMISSION_GRANTED) return
        try {
            i.addSpeedListener(exec, onSpeed)
            listening = true
        } catch (e: Exception) {
            android.util.Log.w("PadoSpeak", "velocidade do carro", e)
        }
    }

    fun stop() {
        if (listening) runCatching { info?.removeSpeedListener(onSpeed) }
        listening = false
    }
}
