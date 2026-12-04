// Assistente por voz (veja voiceAgent.js): tira do microfone só o que é fala, em PCM 16 bits mono a 16 kHz.
// Reduz a taxa aqui mesmo (média de cada janela, que também tira o que passa de 8 kHz), mede a energia de cada
// quadro de 20 ms contra o ruído de fundo (que se adapta) e manda pedaços de 100 ms só enquanto há fala, com
// 300 ms de antes (o começo da palavra) e 700 ms de depois. Silêncio não gera nenhuma mensagem.
const OUT_RATE = 16000;
const FRAME = 320; // 20 ms a 16 kHz
const PREROLL = 15; // quadros (300 ms)
const HANGOVER = 35; // quadros (700 ms)
const SEND_EVERY = 5; // quadros (100 ms)
const OPEN_AFTER = 2; // quadros seguidos com fala

class VoiceTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / OUT_RATE;
    this.acc = 0;
    this.accN = 0;
    this.pos = 0;
    this.frame = new Float32Array(FRAME);
    this.fill = 0;
    this.floor = -60;
    this.loud = 0;
    this.quiet = 0;
    this.open = false;
    this.ring = [];
    this.out = [];
    this.paused = false;
    this.port.onmessage = (e) => {
      if (typeof e.data?.paused === 'boolean') {
        this.paused = e.data.paused;
        if (this.paused) this.close();
      }
    };
  }

  close() {
    if (this.open && this.out.length) this.flush();
    this.open = false;
    this.loud = 0;
    this.quiet = 0;
    this.ring = [];
  }

  flush() {
    const pcm = new Int16Array(this.out.length * FRAME);
    this.out.forEach((f, i) => {
      for (let j = 0; j < FRAME; j++) {
        const v = Math.max(-1, Math.min(1, f[j]));
        pcm[i * FRAME + j] = v < 0 ? v * 0x8000 : v * 0x7fff;
      }
    });
    this.out = [];
    this.port.postMessage(pcm.buffer, [pcm.buffer]);
  }

  onFrame(f) {
    let sum = 0;
    for (let i = 0; i < FRAME; i++) sum += f[i] * f[i];
    const db = 10 * Math.log10(sum / FRAME + 1e-12);
    // o ruído de fundo desce rápido e sobe devagar (~2,5 dB/s), para a fala não virar "ruído"
    this.floor = db < this.floor ? this.floor * 0.9 + db * 0.1 : Math.min(this.floor + 0.05, -20);
    const speech = db > Math.max(this.floor + 9, -50);
    if (!this.open) {
      this.ring.push(f);
      if (this.ring.length > PREROLL) this.ring.shift();
      this.loud = speech ? this.loud + 1 : 0;
      if (this.loud >= OPEN_AFTER) {
        this.open = true;
        this.quiet = 0;
        this.out = this.ring;
        this.ring = [];
        this.port.postMessage({ speech: true });
      }
      return;
    }
    this.out.push(f);
    this.quiet = speech ? 0 : this.quiet + 1;
    if (this.out.length >= SEND_EVERY) this.flush();
    if (this.quiet >= HANGOVER) {
      this.close();
      this.port.postMessage({ speech: false });
    }
  }

  process(inputs) {
    const ch = inputs[0]?.[0];
    if (!ch || this.paused) return true;
    for (let i = 0; i < ch.length; i++) {
      this.acc += ch[i];
      this.accN++;
      this.pos += 1;
      if (this.pos >= this.step) {
        this.pos -= this.step;
        this.frame[this.fill++] = this.acc / this.accN;
        this.acc = 0;
        this.accN = 0;
        if (this.fill === FRAME) {
          this.onFrame(this.frame);
          this.frame = new Float32Array(FRAME);
          this.fill = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('voice-tap', VoiceTap);
