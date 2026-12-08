/**
 * O ícone do assistente (no trilho, no botão flutuante e na aba do celular): vira um círculo girando enquanto o seu
 * assistente pensa ou trabalha (o pedido escrito ou falado, mesmo com o balão fechado) e ondas de som enquanto a
 * resposta é falada.
 */
import { Sparkles, LoaderCircle, AudioLines } from 'lucide-react';
import { useStore } from '../store.js';

export function useAgentActivity() {
  return useStore((s) => {
    if (s.agentStatus || s.windowAgent?.state === 'thinking') return 'thinking';
    if (s.windowAgent?.state === 'speaking' && s.agentSpeaking) return 'speaking';
    return null;
  });
}

export default function AgentIcon({ size = 22 }) {
  const act = useAgentActivity();
  if (act === 'thinking') return <LoaderCircle size={size} className="spin agent-ico-busy" aria-hidden="true" />;
  if (act === 'speaking') return <AudioLines size={size} className="agent-ico-speak" aria-hidden="true" />;
  return <Sparkles size={size} aria-hidden="true" />;
}
