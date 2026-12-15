import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

// GIF e WebP animados ficam redesenhando a tela sem parar (cada foto animada visível custava ~15% de GPU).
// Aqui eles mostram um quadro parado (desenhado uma vez num canvas) e só animam quando devem.

const isActive = () => typeof document === 'undefined' || (!document.hidden && document.hasFocus());
let active = isActive();
const subs = new Set();
const update = () => {
  const now = isActive();
  if (now === active) return;
  active = now;
  subs.forEach((f) => f());
};
if (typeof window !== 'undefined') {
  window.addEventListener('focus', update);
  window.addEventListener('blur', update);
  document.addEventListener('visibilitychange', update);
}

/** A janela do app está à vista e em foco (fora disso, nada anima). */
export function useWindowActive() {
  return useSyncExternalStore(
    (f) => (subs.add(f), () => subs.delete(f)),
    () => active,
  );
}

/** GIF com mais de um quadro ou WebP animado, pelos bytes. */
export function animatedBytes(all) {
  const ascii = (from, n) => String.fromCharCode(...all.subarray(from, from + n));
  if (ascii(0, 3) === 'GIF') {
    // cada quadro tem um bloco de controle 21 F9 04; a partir do segundo, é animado
    let frames = 0;
    for (let i = 0; i < all.length - 2; i++) if (all[i] === 0x21 && all[i + 1] === 0xf9 && all[i + 2] === 0x04 && ++frames > 1) return true;
    return false;
  }
  // WebP estendido (VP8X) com o bit de animação
  return ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP' && ascii(12, 4) === 'VP8X' && (all[20] & 0x02) !== 0;
}

/**
 * Imagem que pode ficar parada: com `play` falso, mostra o primeiro quadro num canvas (com a mesma classe, então o
 * CSS da imagem vale para ele também; `object-fit` funciona no canvas). `max` limita o lado maior do quadro guardado.
 */
export function StillImg({ src, play, className, alt = '', max = 512, onError, imgRef, ...rest }) {
  const img = useRef(null);
  const canvas = useRef(null);
  const [still, setStill] = useState(false);
  useEffect(() => setStill(false), [src]);
  const snap = () => {
    const i = img.current;
    const c = canvas.current;
    if (!i || !c || !i.naturalWidth) return;
    const k = Math.min(1, max / Math.max(i.naturalWidth, i.naturalHeight));
    c.width = Math.max(1, Math.round(i.naturalWidth * k));
    c.height = Math.max(1, Math.round(i.naturalHeight * k));
    try {
      c.getContext('2d').drawImage(i, 0, 0, c.width, c.height);
      setStill(true);
    } catch {
      setStill(false);
    }
  };
  const showImg = play || !still;
  return (
    <>
      <img
        ref={(el) => {
          img.current = el;
          if (typeof imgRef === 'function') imgRef(el);
          else if (imgRef) imgRef.current = el;
        }}
        src={src}
        alt={alt}
        className={className}
        onLoad={snap}
        onError={onError}
        style={showImg ? undefined : { display: 'none' }}
        draggable={false}
        {...rest}
      />
      <canvas ref={canvas} className={className} aria-hidden="true" style={showImg ? { display: 'none' } : undefined} />
    </>
  );
}
