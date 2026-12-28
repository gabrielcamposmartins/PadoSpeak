#!/usr/bin/env bash
# Vigia do banco do PadoSpeak (sqld, contêiner padospeak-db) na VM. Roda a cada minuto pelo
# padospeak-db-watchdog.timer; o deploy-vm.sh instala em /usr/local/bin/padospeak-db-watchdog.
#
# Em 28/12/2026 o sqld travou: uma transação ficou aberta segurando a escrita e as outras ficaram
# esperando girando a CPU (mais de 100 threads), até a VM inteira parar. O contêiner continuava "Up" e o
# Docker não percebe isso sozinho. Aqui o vigia pede a trava de escrita (BEGIN IMMEDIATE e ROLLBACK, sem
# gravar nada); se o banco não responde em 10 s duas vezes seguidas, reinicia o contêiner (o que já foi
# gravado fica). Log: journalctl -t padospeak-db-watchdog
set -uo pipefail

C=padospeak-db
STATE=/run/padospeak-db-watchdog # falhas seguidas e a hora do último reinício
LIMIT=10                         # segundos para o banco responder
FAILS_TO_RESTART=2
COOLDOWN=300 # depois de reiniciar, dá tempo ao banco de subir

log() {
  logger -t padospeak-db-watchdog -- "$*"
  echo "$*"
}

running=$(docker inspect -f '{{.State.Running}}' "$C" 2>/dev/null) || {
  log "contêiner $C não existe"
  exit 0
}
# parado de propósito (ou o Docker já está religando)
[[ $running == true ]] || exit 0

mkdir -p "$STATE"
now=$(date +%s)
last=$(cat "$STATE/restarted" 2>/dev/null || echo 0)
((now - last < COOLDOWN)) && exit 0

ip=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "$C" | awk '{print $1}')
body='{"requests":[{"type":"execute","stmt":{"sql":"BEGIN IMMEDIATE"}},{"type":"execute","stmt":{"sql":"ROLLBACK"}},{"type":"close"}]}'
resp=$(curl -s -m "$LIMIT" -H 'Content-Type: application/json' -d "$body" "http://$ip:8080/v2/pipeline")
ok=$(grep -o '"type":"ok"' <<<"$resp" | wc -l)
if ((ok >= 3)) && ! grep -q '"type":"error"' <<<"$resp"; then
  rm -f "$STATE/fails"
  exit 0
fi

fails=$(($(cat "$STATE/fails" 2>/dev/null || echo 0) + 1))
echo "$fails" >"$STATE/fails"
threads=$(ps -o nlwp= -p "$(docker inspect -f '{{.State.Pid}}' "$C")" 2>/dev/null | tr -d ' ')
log "banco sem resposta em $LIMIT s (falha $fails de $FAILS_TO_RESTART; ${threads:-?} threads; resposta: ${resp:0:200})"
((fails < FAILS_TO_RESTART)) && exit 0

log "reiniciando $C"
if docker restart -t 15 "$C" >/dev/null; then log "$C reiniciado"; else log "não consegui reiniciar $C"; fi
echo "$now" >"$STATE/restarted"
rm -f "$STATE/fails"
