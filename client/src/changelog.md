<!-- Notas de atualização mostradas no app (botão "!" no Início). A versão mais nova fica no topo. -->

## 1.27.0 — 28/12/2026

### Novidades
- **Escolher a fonte**: em Configurações → Formatação de texto, a nova seção “Fonte” troca a fonte do app. Além da padrão, já dá para usar a Cascadia Mono. O assistente também troca a fonte quando você pede.

### Correções
- **Mensagens que não saíam**: hoje o servidor oficial ficou travado e as mensagens davam erro de “o banco de dados não respondeu a tempo”. O banco foi reiniciado, o servidor agora grava as mudanças em servidores e canais de uma vez só, e um vigia reinicia o banco sozinho se ele parar de responder de novo.

## 1.26.0 — 15/12/2026

### Novidades
- **Transmitir a tela pelo celular**: no app do Android, o botão de transmitir a tela agora funciona, com o som dos outros apps junto. Para parar, use o botão da chamada ou o da notificação.

### Correções
- **Quedas no canal de voz**: em alguns aparelhos (principalmente os mais lentos) a ligação de áudio podia entrar num ciclo de reconexões e a pessoa caía e voltava do canal sem parar. Isso não acontece mais.
- **Menos uso de processador e de placa de vídeo**: fotos de perfil animadas ficam paradas e só animam com o mouse por cima, e stickers e GIFs animados param enquanto o app está em segundo plano. Com fotos animadas na tela, o app gastava até 30 vezes mais placa de vídeo, mesmo parado.

## 1.25.0 — 10/12/2026

### Novidades
- **Comandos na caixa de mensagem**: digite “/” para ver a lista. /r 12 responde à mensagem 12 (com texto depois, já manda a resposta), /f 12 favorita, /p 12 fixa, /nsfw 12 borra uma foto ou vídeo só para você, /d 12 exclui para você, /da 12 exclui para todos e /e 12 :) reage. Dá para juntar comandos: /r 12 /gato responde com um sticker.
- **Numerar as mensagens** (Configurações → Funcionalidade → Conversas): um número discreto no começo de cada mensagem, numa faixa clara na cor do sistema — é o número dos comandos. Escolha a contagem real (a mais antiga é a 1) ou os números de referência (a última mensagem é a 0).
- **Nome dos stickers**: cada sticker seu tem um nome de 2 a 10 letras ou números (o lápis em “Meus stickers” troca). Digite /nome para mandar; os stickers que vêm no app também valem (/coracao, /sorriso…), e os 3 que você mais usa aparecem no alto da lista.

### Correções
- **Android Auto**: ajustes para o PadoSpeak aparecer em mais versões do Android Auto e para as mensagens serem lidas e respondidas no carro.

## 1.24.0 — 09/12/2026

### Novidades
- **Android Auto**: o app do Android agora funciona no carro, com telas simples para as conversas (ouvir e responder por voz), as ligações, os canais de voz dos servidores e as chamadas recebidas. As mensagens que chegam podem ser lidas em voz alta enquanto você dirige (Configurações → Notificações → “No carro (Android Auto)”). Como o app não vem da Play Store, ative “Fontes desconhecidas” nas configurações de desenvolvedor do Android Auto.
- **Dirigindo**: com o celular no carro, o seu status mostra “Dirigindo”, com o nome do carro e a velocidade, como o “Jogando”. Dá para desligar ou escolher o nome do carro nas mesmas configurações.

### Correções
- **Notificações no Android**: ao abrir o app depois de um tempo, as mensagens que chegaram enquanto ele estava parado não viram mais uma notificação cada.
- **Chamadas no Android**: atendendo pela tela bloqueada, o som e o microfone continuam funcionando quando a tela apaga.

## 1.23.0 — 08/12/2026

### Novidades
- **Ditado**: nas caixas de texto das conversas, o botão de microfone transcreve o que você falar (até 4 minutos) e põe o texto na caixa para você revisar antes de enviar.
- **Transcrever áudios**: as mensagens de voz e os arquivos de áudio ganharam o botão “Transcrever”, que mostra o texto do áudio logo abaixo dele.

## 1.22.0 — 06/12/2026

### Correções
- Pequenos ajustes e correções.

## 1.21.0 — 05/12/2026

### Novidades
- **Buscar música pelo nome**: na aba Música, digite o nome da música (não precisa mais do link) e, quando parar de digitar, escolha entre os resultados do YouTube e do Spotify, com capa, artista e duração. Enter põe o primeiro na fila; colar um link continua funcionando como antes.

## 1.20.0 — 04/12/2026

### Novidades
- **Convidados pelo convite**: na janela de convite, os administradores do servidor podem deixar quem não tem conta entrar só com o nome. O convidado fica no servidor do convite, conversa nos canais e no privado com quem está nele, aparece na lista de membros enquanto está online e pode criar uma conta de verdade quando quiser, sem perder as conversas. A conta de convidado fica guardada no aparelho para voltar depois.
- **Entrada mais rápida**: quem abre um convite sem conta já cai na aba “Sem conta”, com a escolha do tema e da sua cor favorita. Quem já entrou antes neste aparelho continua indo direto para “Entrar”.

### Correções
- **Chamadas**: quando a conexão de alguém se refaz (trocar de rede, voltar ao app), a pessoa continua na chamada, e a chamada privada não acaba mais para as duas.

## 1.19.1 — 19/11/2026

### Novidades
- **Arrastar para atender**: no celular, arraste o botão da chamada recebida para a direita para atender ou para a esquerda para recusar.
- **Chamadas não atendidas na conversa**: quando ninguém atende, fica na conversa o aviso “Você ligou para…” e, para quem foi chamado, “Chamada não atendida de…”.

### Correções
- **Chamadas privadas**: quando uma das duas pessoas sai, a chamada acaba para as duas.
- **App para Android**: o áudio da chamada continua com a tela apagada; aproximar o rosto do celular apaga a tela; mensagens e “chamar atenção” avisam com som e vibração, também na tela bloqueada; virar a câmera na tela cheia não sai mais da tela cheia; e em Configurações → Notificações aparece o que pode estar bloqueando os avisos, com o botão para liberar. O aviso de que o app está conectado ficou discreto.

## 1.19.0 — 19/11/2026

### Novidades
- **App para Android**: baixe em Configurações → Apps. As chamadas tocam com a tela bloqueada, como as outras ligações, com o toque e a vibração do celular; as mensagens chegam como notificação, empilhadas por conversa, com som, vibração e “Responder”; a chamada continua com a tela apagada ou com outro app aberto; e o botão Câmera da conversa abre a câmera do celular. O app fica conectado em segundo plano (dá para desligar em Configurações → Notificações) e se atualiza sozinho.

### Correções
- **Celular**: o botão de enviar aparece assim que você começa a digitar (antes, só depois do espaço), e tocar nos botões não deixa mais um quadrado azul.
- **Chamadas**: quem abre o app enquanto a chamada está tocando passa a ver a chamada.
- **Supressão de ruído**: a opção fica em Configurações → Funcionalidade (saiu do topo e da barra da chamada).
- **Configurações**: a janela ocupa no máximo 70% da altura da tela e não muda de tamanho ao trocar de aba.

## 1.18.0 — 16/11/2026

### Correções
- Pequenos ajustes e correções.

## 1.17.0 — 16/11/2026

### Novidades
- **Trocar de senha**: em Configurações → Conta → Senha, digite a senha atual e escolha a nova (duas vezes, para conferir). Os outros aparelhos saem da conta e precisam entrar de novo com a senha nova; o aparelho em que você trocou continua conectado.

## 1.16.0 — 15/11/2026

### Novidades
- **Recolher os participantes nas chamadas**: com uma transmissão ou câmera em destaque, o botãozinho entre o destaque e os outros participantes recolhe a faixa de baixo e deixa a tela só para o destaque. No lugar fica uma prévia com os rostos e quem está falando; clicar nela mostra todos de novo. A escolha fica guardada, e no celular funciona igual na coluna do canto.

### Correções
- **Qualidade da transmissão**: o seletor de qualidade agora aparece só para quem está transmitindo a tela, muda a qualidade na hora e fica guardado para as próximas transmissões.
- **Músicas mais estáveis**: tocar músicas não deixa mais o servidor lento.

## 1.15.0 — 11/11/2026

### Novidades
- **Destaque automático nas chamadas**: quando alguém abre a câmera, a chamada sai da grade e destaca o vídeo sozinha. Uma transmissão de tela tem prioridade sobre as câmeras e, entre as câmeras, fica em destaque quem está falando (sem pular a cada palavra). Clicar num vídeo ou numa transmissão fixa o destaque nela (aparece um alfinete); clicar de novo volta para a grade. Quem escolhe “Grade” continua na grade.

## 1.14.0 — 08/11/2026

### Novidades
- **Gestos da câmera nas chamadas**: com a câmera ligada, faça 👍, 👎, ✌️, 🤟 ou acene 👋 e todos da chamada veem o emoji subir no seu vídeo. O ✌️ solta confete e o 🤟, corações na tela toda. Ligue em Configurações → Funcionalidade → “Reconhecer gestos da minha câmera”. Tudo é reconhecido no próprio aparelho, sem mandar sua imagem para lugar nenhum, e pesa pouco: quase nada sem mão na imagem e para sozinho com a câmera desligada.
- **Levantar a mão**: com os gestos ligados, aponte o dedo para cima ☝️ e um ✋ fica no seu vídeo até você clicar nele para abaixar.
- **Efeitos dos outros**: em Configurações → Funcionalidade, “Mostrar os efeitos de tela dos outros” desliga o confete e os corações dos outros, e “Recursos baixados” mostra e apaga os arquivos dos gestos guardados no aparelho.

### Correções
- **Cor dos painéis com imagem de fundo**: a cor escolhida para os painéis agora vale também quando há uma imagem de fundo.
- **Lista de membros mais limpa**: as etiquetas de cargo aparecem só ao abrir o perfil. A lista continua podendo ser filtrada e agrupada por cargo.

## 1.13.0 — 07/11/2026

### Novidades
- **Enquetes**: nos canais de texto dos servidores, o botão de gráfico acima da caixa de mensagem cria uma enquete com 2 a 10 opções, prazo de 1 hora a 1 semana (ou sem prazo) e, se quiser, várias respostas. Os votos aparecem para todos na hora, passar o mouse mostra quem votou, e quem criou pode encerrar antes do prazo.
- **Cor dos painéis**: em Configurações → Aparência, escolha a cor do fundo das janelas, listas e caixas, numa das cores prontas ou em qualquer outra. No tema claro ela fica bem suave e no escuro, profunda, sempre com o brilho e o vidro do Aero.
- **Miniatura da chamada onde você quiser**: segure e arraste a miniatura da chamada para qualquer lugar da tela. O lugar fica guardado, e um botãozinho nela a devolve ao canto.

### Correções
- **Conversas grandes mais leves**: em conversas e canais com muitas mensagens, escrever não fica mais lento. As mensagens mais antigas aparecem conforme você rola para cima.
- **Stickers mais rápidos**: os stickers ficam guardados no aparelho e aparecem na hora quando você abre o app, inclusive em “Meus stickers”.
- **Botões do servidor**: os botões ao lado de “Convidar” não passam mais da borda.
- **Configurações**: a janela de configurações ficou mais larga e não rola mais para o lado.

## 1.12.1 — 07/11/2026

### Correções
- **Músicas do YouTube**: links do YouTube voltam a entrar na fila, e as músicas começam a tocar mais rápido e param menos no meio.

## 1.12.0 — 07/11/2026

### Novidades
- **Cargos nos servidores**: quem pode gerenciar cargos cria cargos com nome e cor e escolhe quem tem cada um. O cargo aparece numa etiqueta embaixo do nome, na lista de membros e no perfil, sem esconder a mensagem pessoal. Um cargo também pode dar permissões a quem o tem, e a lista de membros pode ser agrupada por cargo.
- **Formatação direto na caixa de mensagem**: negrito, itálico, sublinhado, riscado, cores e emoticons aparecem já formatados enquanto você escreve, sem códigos. Vale também ao editar uma mensagem e no seu perfil.
- **Mais gente na chamada privada**: durante uma chamada numa conversa privada, “Chamar mais” convida amigos para a chamada. Quem não é da conversa entra só na chamada, sem ver as mensagens.
- **Miniatura da chamada**: fora da tela da chamada, uma miniatura com quem está em foco (ou o vídeo) fica no canto inferior esquerdo. Um clique nela volta para a chamada.
- **Tela automática**: a qualidade padrão do compartilhamento de tela começa em 1080p a 60 fps e se ajusta sozinha quando a internet ou o computador não dão conta. As qualidades fixas mantêm a resolução e o fps escolhidos.
- **Chamadas mais leves**: em canais de voz com mais gente, cada um envia o próprio áudio, câmera e tela uma vez só, e não uma cópia para cada pessoa. A chamada continua protegida e, se algo falhar, segue sem interrupção.
- **Músicas bloqueadas menos vezes**: menos músicas do YouTube param no meio ou deixam de tocar.

### Correções
- **Tela travada em 30 fps**: depois de uma queda da internet, o compartilhamento de tela voltava preso em 30 fps. Agora ele volta à qualidade de antes.
- **Vídeo abrindo**: enquanto a imagem de alguém abre, aparece “Conectando…”. O aviso de falha só aparece se a conexão ficar caída por um tempo.

## 1.11.1 — 28/10/2026

### Correções
- **Chamada ao trocar de app no celular**: ao voltar para o PadoSpeak, a câmera e o microfone religam sozinhos. Antes, a câmera desligava e o microfone ficava mudo. Com o app fora da tela, o celular não deixa filmar (e, no iPhone, nem usar o microfone), mas tudo volta assim que você abre o app de novo.
- **Chamadas mais leves**: o app usa bem menos processador e placa de vídeo durante as chamadas, principalmente com a conversa aberta ao lado.

## 1.11.0 — 27/10/2026

### Novidades
- **Chamada privada do tamanho que você quiser**: arraste a barrinha embaixo da chamada para aumentar ou diminuir o espaço dela (duplo clique volta ao tamanho padrão). Grande o bastante, as mensagens e a caixa de escrever saem e a chamada ocupa a janela toda; “Mostrar conversa” ou arrastar a barrinha para cima trazem a conversa de volta. O tamanho fica guardado.
- **Câmera do app no Android**: zoom (com os atalhos 0,6×, 1×, 2× e 5×, a barra ou a pinça na imagem), a grande-angular, troca de lente, lanterna, brilho e foco no toque. Só aparece o que a câmera do seu celular oferece.

### Correções
- **Tela cheia no celular e no iPad**: o botão de tela cheia do vídeo agora aparece na chamada do celular e funciona no iPhone e no iPad.
- **Virar a câmera no iPhone e no iPad**: trocar entre a câmera da frente e a de trás não desliga mais a câmera nem derruba a chamada, e a sua imagem não fica mais preta.

## 1.10.0 — 23/10/2026

### Novidades
- **Pesquisar mensagens**: a lupa no topo de um canal de texto ou de uma conversa privada (ou Ctrl+F) procura nas mensagens daquele canal ou do servidor todo. Não importa acento nem maiúscula, e nomes de arquivos e legendas também entram. Clique num resultado para ir até a mensagem, mesmo que ela seja antiga.
- **Mensagens fixadas**: o alfinete na mensagem (passe o mouse; no celular, segure a mensagem) a fixa para todos da conversa. As fixadas ficam no menu do alfinete, no topo do canal ou da conversa privada. Nos servidores, quem pode fixar é definido pela nova permissão “Fixar mensagens”, ligada para todos por padrão.
- **Favoritas**: a estrela na mensagem a guarda no menu da estrela, que só você vê. Ali aparecem as favoritas de todas as conversas, ou só as da conversa aberta, e um clique leva até cada uma.
- **Dois emoticons novos**: Gargalhada e Fogo.

## 1.9.9 — 20/10/2026

### Novidades
- **Prévia das mensagens não lidas**: na lista de conversas, a última mensagem que chegou aparece no lugar do recado da pessoa, até você abrir a conversa. Foto, áudio ou sticker aparecem como “Enviou uma foto”, “Enviou uma mensagem de voz” etc.
- **Tamanho da fonte**: em Configurações → Formatação de texto, escolha entre Pequena, Normal, Grande, Maior e Enorme. Vale para todo o app, neste aparelho. No celular as letras ficaram um pouco maiores.
- **Arrastar para responder**: no celular, arraste uma mensagem para a direita para respondê-la.
- **Arrastar avisos para dispensar**: no celular, o aviso de mensagem nova no topo some se você arrastá-lo para a direita.
- **Conversas no celular**: fotos e nomes maiores, e “Amigos online” fica acima de “Conversas”, recolhido (aberto enquanto você não tiver conversas).
- **Menu “Aa” no celular**: botões maiores e tudo em uma linha; negrito, itálico, sublinhado e riscado ficam juntos atrás da setinha.
- **Enviar ou gravar**: no celular, o botão de enviar aparece quando há algo digitado; sem texto, fica o microfone.
- **Abas dos stickers embaixo**, mais perto do dedo.

### Correções
- **O PadoSpeak abre mais rápido**, principalmente no celular: o app abre na hora com as suas conversas e se atualiza em seguida, e baixa bem menos dados na primeira abertura depois de uma atualização.
- **Câmera no Android**: o botão da câmera agora abre a câmera, já na traseira.
- **Editar mensagens no celular**: segure a mensagem e toque em “Editar”; a edição tem os botões “Cancelar” e “Salvar”.
- **Abrir uma conversa no celular** não abre mais o teclado sozinho.
- **Carregando mensagens**: aparece uma animação enquanto as mensagens chegam, e um botão “Tentar de novo” se elas não carregarem.

## 1.9.8 — 19/10/2026

### Novidades
- **A chamada não cai quando o PadoSpeak se atualiza**: quando o servidor reinicia para uma versão nova, o áudio continua e o app volta sozinho para a chamada em um ou dois segundos. Vale a partir da próxima atualização, para quem já estiver nesta versão.
- **A chamada aguenta a internet oscilar**: se a sua conexão cai por alguns segundos, o seu lugar na chamada fica guardado e o app volta sem ninguém perceber. Quando a internet some sem avisar ou troca (Wi-Fi ↔ 4G), o app percebe em poucos segundos e reconecta, e quem perdeu a internet de vez sai do canal em cerca de um minuto, em vez de ficar lá como fantasma.
- **A música continua de onde parou**: depois de o servidor reiniciar, a fila e a música tocando voltam no mesmo ponto.
- **Transmitir jogos sem travar o computador**: a imagem da tela e da câmera agora é codificada pela placa de vídeo (H.264), quando ela sabe fazer isso, e não mais pelo processador. Transmitir em 1080p a 60 fps para 3 pessoas caiu de uns 9 para menos de 2 núcleos do processador.
- **Uma chamada por conta**: com o PadoSpeak aberto em dois aparelhos, entrar na chamada por um tira o outro dela, com um aviso. Antes os dois podiam ficar na chamada ao mesmo tempo, gastando o dobro da sua internet.
- **Microfone que cai no meio da chamada**: se o microfone for desconectado (USB, Bluetooth), a chamada continua com o microfone padrão do sistema e o app avisa. Sem nenhum, você continua ouvindo, e a sua voz volta assim que um microfone for conectado. O app também avisa quando o microfone para de mandar som.
- **Som bloqueado pelo navegador**: quando o navegador impede o som da chamada de tocar sozinho, o app avisa, e um toque em qualquer lugar da tela resolve.
- **Chamada atendida em outro aparelho**: atender no computador faz o celular parar de tocar, e vice-versa.
- **Transmitir para várias pessoas**: a qualidade da sua tela e da câmera é dividida entre quem assiste, para não saturar a sua internet e picotar a voz de todos. Para quem só consegue se conectar pelo servidor, a transmissão vai mais leve.
- **Músicas começam mais rápido**: o servidor prepara cada música mais depressa, sem descompactar a cada vez o programa que busca o áudio.
- **Tempo da chamada**: cada canal de voz com gente mostra, à direita, há quanto tempo a chamada começou.
- **Stickers iguais em todo lugar**: a sua coleção agora é da conta, então o que você adiciona no celular aparece no app do Windows e vice-versa. Os stickers que estavam só no PC vão para a conta sozinhos.
- **Recolher os sons rápidos**: clique no título “Sons rápidos” para deixar só uma linha e dar mais espaço à lista de canais.
- **Jogos fora da atividade**: em Configurações → Atividade, escolha jogos que não aparecem como “Jogando …” no seu status.
- **Jogos detectados ficam guardados**: nas listas de jogos sem sobreposição e fora da atividade, os jogos que o PadoSpeak já reconheceu aparecem para adicionar com um clique, sem digitar o nome.

## 1.9.7 — 18/10/2026

### Novidades
- **Aviso de nova versão**: quando sai uma versão nova com o PadoSpeak aberto, aparece uma faixa verde com o botão “Atualizar”. No Windows ele instala e reabre o app; no celular e no navegador, recarrega já na versão nova. Numa chamada, a faixa avisa que ela cai ao atualizar.
- **Novas cenas do perfil**: Sakura, Ameixeira e Folhas verdes, em Configurações → Aparência.
- **Desligar a cena do perfil**: sem a cena, a imagem de fundo cobre também o topo, e a sua foto e o seu nome ganham um fundo para continuar fáceis de ler.
- **Sua imagem de fundo nos servidores**: num servidor sem imagem própria, aparece a sua imagem do Início (só para você).
- **Arquivos de servidores novos valem 7 dias**: o dono muda a validade nas configurações do servidor.
- **Termos ao criar a conta**: é preciso marcar que leu e aceita os Termos de Serviço e a Política de Privacidade.

### Correções
- **Borda de voz**: a cor de “em voz” (e de “ao vivo”) aparece só para quem está na mesma chamada; para os outros, a borda mostra o status da pessoa.
- **Canais privados**: quem não está na lista de um canal privado (mesmo o dono e os administradores, que veem o canal) não recebe avisos de mensagens nem de entradas na voz dele.

## 1.9.6 — 18/10/2026

### Novidades
- **Trocar o seu @**: em Configurações → Conta, escolha um novo nome de usuário. O app confere na hora se ele está livre: ninguém pode ter o mesmo @ que outra pessoa.
- **Escolher o @ ao criar a conta**: o campo “Usuário (@)” vem preenchido pelo nome de exibição e dá para mudar antes de criar.
- **Iniciar com o Windows abre a janela**: o PadoSpeak abre normalmente ao ligar o computador. Quem prefere que ele fique só perto do relógio marca “Abrir só na bandeja” em Configurações.
- **Jogos sem sobreposição**: em Configurações → Funcionalidade, escolha jogos (inclusive os programas que você adicionou ao status) em que a sobreposição não aparece.
- **Tela de permissões nova**: as pessoas ficam numa lista à esquerda e as permissões de quem você escolher aparecem à direita, em Geral, Voz e Música.
- **Permissão de efeitos sonoros**: o dono do servidor escolhe quem pode tocar os sons rápidos nos canais de voz.
- **Pausar música de outros**: virou uma permissão própria. A sua própria música você sempre pode pausar e retomar.
- **Novos emoticons e stickers**: Estrelas, Bolhas, Confete e Arco-íris.

### Correções
- **Criar conta pelo e-mail**: o @ era sempre tirado do e-mail, mesmo depois de você escolher um nome.

## 1.9.5 — 18/10/2026

### Novidades
- **Cortar os sons rápidos**: ao adicionar um som, escolha o trecho arrastando o começo e o fim sobre a forma da onda e ouça antes de salvar. Cada som pode ter até 15 segundos.
- **Espera para repetir o mesmo som**: depois de tocar um som, você espera alguns segundos para tocar o mesmo de novo (o botão mostra quanto falta). Os outros sons continuam livres.
- **Permissões de música**: em Configurações do servidor → Membros, o dono escolhe quem pode pôr músicas, pausar, voltar para a anterior, limpar a fila e pular, tirar da fila ou recomeçar a música de outras pessoas. As próprias músicas cada um sempre pode pular, tirar e recomeçar.
- **Permissões em categorias**: a tela de permissões ficou separada em Geral, Voz e Música, e as permissões de cada membro abrem e fecham na lista.
- **Painel “Voz conectada”**: agora tem silenciar o microfone, ensurdecer e um atalho para os dispositivos de áudio, no lugar dos botões de câmera e de compartilhar tela.
- **Mensagens de voz em sequência**: ao terminar de ouvir uma, a próxima logo abaixo começa sozinha.
- **Perfis abrem na hora**: o perfil já aberto uma vez aparece sem esperar carregar.

### Correções
- **“Conectando…” só para quem está conectando**: quando uma pessoa da chamada fica instável, os outros continuam vendo “Voz conectada”.
- **Canal de voz no status**: “em canal · servidor” aparece só para quem está no mesmo servidor.
- **Aura de quem fala**: ficou só o verde, sem o brilho branco antes.
- **Recuperar a senha**: o texto do campo de e-mail não fica mais por cima do ícone.

## 1.9.4 — 17/10/2026

### Novidades
- **Canto da sobreposição**: em Configurações → Funcionalidade, escolha numa telinha em qual canto da tela do jogo a sobreposição aparece (superior ou inferior, esquerdo ou direito).

### Correções
- **Sobreposição só nos jogos**: ela ficava por cima de tudo depois do primeiro jogo. Agora aparece só com o jogo em foco (inclusive os programas que você adicionou) e some ao trocar de janela.
- **Nomes com cor e emoticons**: a sobreposição e os cartões da voz mostravam o código da cor no nome; agora mostram a cor e os emoticons, também no balão do ícone do servidor e em “adicionado por” da música.

## 1.9.3 — 17/10/2026

### Novidades
- **Esconder meu perfil de…**: em Configurações → Conta, escolha pessoas que não veem sua foto, sua mensagem pessoal nem seu banner. Para elas aparece a inicial do seu nome, seu nome e seu status; conversas, chamadas e servidores continuam iguais (ex.: o servidor do trabalho).
- **Criar conta pelo e-mail**: a conta nova é criada com o e-mail (que serve para entrar e recuperar a senha) e a senha é digitada duas vezes. Logo depois chega o código para confirmar o e-mail.
- **Adicionar amigo no celular**: botão verde “Adicionar” na aba Amigos e, para quem ainda não tem amigos, um atalho em Conversas.
- **Emoticons nos nomes** dos cartões do canal de voz e da sobreposição nos jogos.
- **Voltar para a chamada**: em chamada num canal de voz, clicar no servidor de novo abre a tela da chamada.

### Correções
- **Músicas que apareciam tocando sem som**: quando o YouTube entrega um link que não serve o arquivo inteiro, o servidor percebe antes de tocar e busca o áudio de outro jeito. Transmissões ao vivo, que a fila não toca, agora são recusadas com aviso.

## 1.9.2 — 17/10/2026

### Novidades
- **Banner na grade do canal de voz**: o cartão de cada pessoa mostra a cor do banner do perfil dela, borrada atrás da foto.

### Correções
- **Canal de voz no tema do app**: a área da chamada (e a tela da chamada no celular) segue o tema claro ou escuro e a cena escolhida, em vez de ficar sempre azul escuro.

## 1.9.1 — 17/10/2026

### Novidades
- **Câmera no celular**: o botão Câmera abre a câmera do próprio celular (com o zoom, o flash e a tela cheia dela). A foto ou o vídeo volta para a caixa da conversa, pronto para enviar.
- **Listas que encolhem**: clique no título para recolher ou mostrar Conversas, Amigos online, Pedidos de amizade, Canais de texto, Canais de voz e Membros. Com os canais recolhidos, continuam aparecendo o canal aberto e o canal de voz em que você está.
- **Ordem dos canais**: quem pode gerenciar canais arrasta um canal com o mouse para mudar a ordem, e todos veem a ordem nova na hora.
- **Canal privado ao criar**: “Canal privado”, com a escolha de quem vê, também está no formulário de criar canal.
- **Sobreposição nos jogos**: o nome aparece ao lado de cada foto, e ela também aparece nos jogos em tela cheia do Windows 10 e 11 (na tela cheia exclusiva antiga, use “tela cheia sem bordas” no jogo).
- **Sons rápidos de qualquer duração**: o limite de 5 segundos saiu e cada som pode ter até 5 MB.
- **Tela de carregamento**: o gorro não gira mais, só pulsa.

### Correções
- **Transmissão de uma janela com som no app do Windows**: o app não trava mais, aparece só o dock do PadoSpeak (sem a barra branca embaixo) e o “Trocar” do dock volta a funcionar.
- **Música que às vezes não tocava**: quando o áudio de uma faixa falha (o YouTube recusou, a conexão caiu), o app tenta de novo sozinho e volta na posição certa.
- **Seu perfil no app do Windows**: clicar na sua foto no canto de cima abre o seu perfil em vez de “Usuário não encontrado”.
- **Conversas**: o X para tirar uma conversa da lista fica no meio da linha.

## 1.9.0 — 17/10/2026

### Novidades
- **Tela de entrada e carregamento no app do Windows**: enquanto você não entra, a janela tem só o tamanho do formulário. Ao abrir, aparece o ícone do PadoSpeak com o gorro girando e o que está carregando (procurando atualizações, abrindo o perfil, carregando mensagens). Depois de entrar, a janela vira a de sempre.
- **Atualização antes de abrir**: o app procura versão nova antes de tudo (no máximo 3 segundos). Se houver, baixa e instala na tela de carregamento e só então abre, já atualizado. Quando o PadoSpeak abre junto com o Windows, a atualização acontece em silêncio, na bandeja.
- **Jogando**: o status reconhece milhares de jogos a mais (a mesma lista de jogos que o Discord reconhece), além do Magilite.
- **Sobreposição nos jogos** (app do Windows): fotos pequenas de quem está na chamada, em coluna à esquerda, acendendo quando a pessoa fala, e a música tocando no canto de cima. Vem desligada; ligue em Configurações → Atividade. Aparece com o jogo em janela ou em tela cheia sem bordas.
- **Transmissão de tela**: com som ou sem som conforme a opção “Compartilhar áudio” do seletor, e o botão “Trocar” muda a janela ou a tela transmitida sem parar (quem assiste continua assistindo). No app do Windows, um dock por cima de tudo tem Trocar, Som, Parar e Ocultar, e não aparece na transmissão.
- **Seu perfil**: clicar na sua foto abre o seu perfil, como os outros veem, com “Personalizar perfil” e “Editar sons”.
- **Canal de voz em grade**: com mais de 4 pessoas, as fotos ficam bem maiores e se ajustam conforme entra mais gente.
- **Sons rápidos**: sem a espera de 2 segundos entre um som e outro.

### Correções
- **Gerenciador de Tarefas**: ao reabrir o app logo depois de fechar (por exemplo, numa atualização), os processos do WebView2 não aparecem mais separados do PadoSpeak.

## 1.8.2 — 16/10/2026

### Novidades
- **Notificações pelo botão direito**: no ícone de um servidor ou num canal de texto, escolha “Receber notificações” e “Apenas quando mencionado”. O canal pode ter a escolha própria ou seguir o servidor.
- **Menu de pessoa**: botão direito em membros do servidor, amigos, amigos online e conversas mostra as opções do perfil (mensagem, ligar, amizade, sons rápidos, “chamar atenção” e bloquear).
- **Bloquear**: desfaz a amizade e nenhum dos dois consegue mais mandar pedido de amizade ao outro. A lista de bloqueados fica em Configurações → Conta.
- **Tirar conversa da lista**: o X numa conversa privada a tira da lista. O histórico continua guardado e ela volta ao clicar em “Mensagem” para a pessoa (ou quando ela mandar mensagem nova).
- **Aba Notificações** nas Configurações, com tudo o que é aviso: notificações com o app fechado, sons, amigos, “chamar atenção” e um atalho para as notificações de cada servidor.
- **“Notificar meus amigos quando eu ficar online no: Desktop / Smartphone”**: você escolhe se os amigos recebem o “ficou online” e de qual aparelho. Começa só com Desktop, então abrir o app no celular não avisa ninguém.
- **Ocupado**: com o status Ocupado você não recebe notificações nem sons de aviso, só ligações.
- **Efeitos sonoros**: a caixa de som ao lado de “Sons rápidos” mostra o volume ao passar o mouse e, com um clique, muta os efeitos dos outros para você. Com o botão direito (no celular, toque longo), mute pessoas específicas para você; administradores do servidor podem mutar alguém para todos.
- **Sons rápidos**: as linhas do atalho acompanham a quantidade de sons (sem os botões “+ linha” e “− linha”).
- **Atalhos de voz com uma tecla só**: silenciar e ensurdecer podem usar Ctrl, Alt, Shift ou Win sozinhos (vale o toque: apertar e soltar sem outra tecla).

### Correções
- **Reagir a uma mensagem** não leva mais a conversa para o fim.
- **iPhone**: saiu a faixa branca embaixo das abas e o espaço entre o teclado e a caixa de texto.
- **Tela de entrada**: em telas baixas a foto não cobre mais as abas “Entrar / Criar conta”.
- **Prévia de stickers no app do Windows**: a prévia antes de enviar mostra a imagem em vez de “Sticker indisponível”.

## 1.8.1 — 16/10/2026

### Novidades
- **Avisos dos servidores**: quando um aviso vem de um servidor (mensagem, menção, chamar atenção, alguém entrando na voz ou transmitindo, membro novo), aparece uma bolinha vermelha no ícone daquele servidor e o número ao lado do canal. Somem ao abrir o servidor ou o canal. No celular, o total aparece na aba Servidores.
- **Recuperar a senha** ficou numa tela só: digite o e-mail, depois o código que chegou e a senha nova, e você já entra.
- **Sons rápidos**: o painel embaixo da lista de canais mostra só os sons que estão no atalho (de 1 a 3 linhas); sem nenhum, fica só “Sons rápidos — Nenhum”. Montar o atalho, a biblioteca e o volume ficam em Configurações → Sons.
- **Celular**: a tela de abertura do app instalado no iPhone e no iPad ganhou o céu com bolhas e a grama da tela de entrada, e a barra de navegação do Android fica branca no tema claro e preta no escuro.
- **Política de Privacidade e Termos de Serviço**: links na tela de entrada e em Configurações → Conta.

### Correções
- **Entrar com o Google no app do Windows**: depois de digitar o código que aparece no navegador, o app agora entra na conta.
- **Tela de entrada**: não mostra mais o endereço do servidor e cabe inteira em telas de notebook.
- **Celular**: um aviso de um servidor ainda não aberto no app não conta mais como conversa em “Conversas”.

## 1.8.0 — 16/10/2026

### Novidades
- **Sons rápidos**: botões de som logo abaixo da lista de canais (ou de amigos online). Na chamada, um toque toca o som para todos do canal ou da chamada privada. Cada pessoa tem uma biblioteca de até 10 sons (até 5 segundos), com ícone e cor, e escolhe 6 ou 9 para os botões. Quando alguém toca um som, aparece “Copiar para mim”; o perfil de cada pessoa também mostra os sons dela. O volume (ou desligar) fica em Configurações → Funcionalidade, e cada servidor pode desligar os sons nos canais dele.
- **Tela de chamada no celular**: a chamada ganhou uma tela própria, com vídeo, tela compartilhada e os botões ao alcance do polegar. A chamada recebida aparece em tela cheia, com o botão de atender grande, e toca e vibra até você atender. A seta para baixo minimiza: a chamada continua e uma faixa verde no alto leva de volta.
- **Menções**: escreva @usuario para avisar alguém num canal, ou @everyone para avisar todos que veem o canal. Ao digitar @ aparece a lista de membros. Quem é mencionado recebe o aviso mesmo com “só menções” ou com o canal silenciado, e a mensagem aparece destacada para ela.
- **Entrar com o e-mail**: em Configurações → Conta, vincule o seu e-mail (confirmado por um código). Depois disso dá para entrar com ele no lugar do usuário, e “Esqueci minha senha” manda um código para você entrar e criar uma senha nova.
- **Emojis ✔ e ✖**: (V) e (X), também nas reações.
- **Avisos de entrada por canal de voz**: nas configurações do servidor, escolha quais canais de voz avisam os membros quando alguém entra.
- **Tema**: a escolha entre Claro, Escuro e Sistema virou três cartões com prévia.

### Correções
- **Notificações no celular**: agora vibram e tocam (no Android), mostram a foto de quem mandou e, com o app aberto, vibram junto com o som. A chamada recebida com o app fechado fica na tela com Atender e Recusar.
- **“Ficou online” ao abrir o app no celular**: trocar de app ou bloquear a tela não faz mais você aparecer offline e online de novo para os amigos.
- **Barras do celular**: a barra das horas e a de navegação ficam com a cor do app, no tema claro e no escuro.
- **NSFW nos canais**: marcar uma foto como NSFW ao enviar agora funciona também nos canais de servidor.
- **Links no app do Windows**: abrem no navegador padrão.

## 1.7.0 — 16/10/2026

### Novidades
- **Jogando …** (app do Windows): o PadoSpeak reconhece o jogo em foco (Counter-Strike 2, League of Legends, VALORANT, jogos da Steam, Epic, Riot, Xbox…) e mostra “Jogando X” no seu status, na lista de membros e no perfil enquanto o jogo estiver aberto. Dá para desligar em Configurações → Funcionalidade → Atividade.
- **Som da transmissão só da janela**: ao transmitir uma janela, vai só o som daquele programa — não o do computador inteiro.
- **Sem retorno na transmissão**: o som do PadoSpeak (as vozes da chamada) não entra mais na sua transmissão de tela, nem transmitindo a tela inteira.
- **Diagnóstico da chamada mais completo**: por pessoa, o caminho da conexão (direto ou pelo relay), quanto de voz chega e sai, perdas e o histórico de quedas.

### Correções
- **Pessoas que paravam de ouvir alguém na chamada**: quando duas pessoas não conseguem se conectar direto (internet com CGNAT, 4G, rede de empresa ou faculdade), a voz agora passa pelo relay do servidor. Se a conexão com alguém cai no meio da chamada, o app reconecta sozinho — e quem estiver sem conexão aparece com o ícone de “sem conexão” na chamada.
- **Canal privado**: o status não mostra mais o nome do canal (“em um canal privado”).

## 1.6.7 — 15/10/2026

### Novidades
- **Marcar como NSFW ao enviar**: cada anexo na caixa de mensagem tem o botão “NSFW”. Marcada, a imagem (ou vídeo) chega borrada para todos e só aparece ao clicar; depois dá para borrar de novo.
- **Só para mim**: na barra de uma mensagem, “NSFW” borra uma foto ou vídeo só para você, e “Excluir para mim” some com a mensagem de outra pessoa só para você — em todos os seus aparelhos. Os outros continuam vendo normalmente.
- **Atalhos para silenciar e ensurdecer** (Configurações → Funcionalidade): padrão Ctrl+Shift+M e Ctrl+Shift+D, e dá para trocar. No app do Windows funcionam em qualquer lugar, mesmo com o PadoSpeak minimizado ou atrás de um jogo.
- **Foto de perfil em GIF animado** (até 2 MB): continua animada em vez de parar no primeiro quadro.
- **Muitas tentativas de login**: perto do bloqueio, o aviso diz quantas tentativas restam; bloqueado, mostra quanto tempo falta para tentar de novo.
- O nome dos arquivos enviados também fica guardado com criptografia no servidor.

### Correções
- **App do Windows e o perfil da conta**: o perfil do servidor (nome, foto, mensagem pessoal) é o que vale. Quem já tinha conta pelo site ou celular e instalou o app não perde mais o perfil; o perfil do PC é uma cópia para entrar sem internet.
- **Primeira vez no app do Windows**: dá para entrar direto com o usuário e a senha da conta do servidor (antes aparecia “senha incorreta”).
- **App do Windows**: quando o servidor recusa o login, a mensagem agora diz o motivo de verdade (ex.: muitas tentativas) em vez de “senha incorreta”.
- **Prévia do sticker** na caixa de mensagem: o sticker aparece inteiro, sem cortar.

## 1.6.6 — 15/10/2026

### Novidades
- **Volume de cada pessoa até 200%** na chamada (e no áudio de uma tela compartilhada). Acima de 100% o número fica laranja.
- **Volume no menu de clique direito** de quem está no canal de voz.
- **Quem está na voz** ao passar o mouse no ícone de um servidor.

### Correções
- **App do Windows e senha redefinida**: entrar com o código temporário agora pede a senha nova, que passa a valer no servidor e no perfil do PC. Quem esqueceu só a senha do perfil do PC entra com a senha da conta do servidor.

## 1.6.5 — 15/10/2026

### Novidades
- **Anexos na caixa de mensagem**: arquivos, fotos, vídeos, prints colados e stickers não abrem mais uma janela de confirmação. Eles ficam logo acima da caixa (cada um com um X), e o texto escrito vai junto ao enviar.
- **Salvar stickers de outras pessoas**: clique no sticker na conversa e escolha “Salvar em meus stickers”.
- **Reações rápidas**: a barra da mensagem mostra as 3 reações que você mais usa.
- **Setinha verde ao baixar**: o botão de baixar mostra uma setinha verde até o download terminar, com a porcentagem no canto da tela.
- No celular, **menu do clipe com recentes**: o que está copiado, o que chegou pelo “Compartilhar”, fotos da câmera e os últimos arquivos das conversas, além de Galeria, Câmera e Arquivos.
- No celular, botão **Colar** na barra de formatação.
- **Senha esquecida**: quando o administrador redefine a senha, a pessoa entra com o código temporário e cria uma senha nova.

### Correções
- **Câmera em tela cheia**: o botão de tirar foto ou gravar não some mais.
- No celular, o **Chamar atenção** ocupa o resto da linha dos botões.

## 1.6.4 — 15/10/2026

### Novidades
- Nova aba **Apps** nas configurações: botão para **baixar o app para Windows** e para **instalar o PadoSpeak** como app (celular, tablet e computador), em qualquer aparelho.
- **Imagens grandes, compridas ou largas**: clique na imagem aberta para ampliar e arraste (ou role) para ver as partes; outro clique volta a caber na tela. A visualização agora ocupa a tela inteira.
- **Compartilhar com o PadoSpeak** no Android: no app instalado, o PadoSpeak aparece no “Compartilhar” do celular (prints, fotos, vídeos, arquivos e links). Escolha a conversa e confira a prévia antes de enviar. Se não aparecer logo, reinstale o app pela aba Apps das configurações.
- Botão de **tela cheia** na janela da câmera (tirar foto ou gravar vídeo).
- A faixa para baixar o app para Windows volta a aparecer uma semana depois de fechada.

### Correções
- **Cores (Ctrl+1 a Ctrl+8)**: pintar um texto que já tem cor não bagunça mais as tags. A cor nova fica por fora da que já existe, ou troca a cor quando o trecho todo já é colorido. Cores uma dentro da outra aparecem certas.
- **Mensagens de voz no iPhone (app instalado)**: o microfone é pedido no próprio toque, a gravação sai em um formato que o iPhone toca e, se o navegador recusar as opções do gravador, usa as dele.
- No celular, o botão **Enviar** da mensagem de voz não fica mais fora da tela.
- No celular, o **Chamar atenção** fica na mesma linha dos outros botões de formatação.

## 1.6.3 — 15/10/2026

### Novidades
- **Contador de mensagens não lidas no ícone**: no app do Windows, uma bolinha verde com o número no ícone da barra de tarefas; no app instalado no celular ou no computador, o contador do próprio sistema.
- No navegador do computador, uma faixa no topo para **baixar o app para Windows** (dá para fechar no X).

## 1.6.2 — 15/10/2026

### Mensagens de voz
- Botão **Parar** durante a gravação e **prévia** antes de mandar: ouça, grave de novo, descarte ou envie.
- Velocidade de **1×, 1,25×, 1,5× e 2×** nas mensagens de voz (e na prévia da gravação).

### Formatação
- A paleta agora tem **8 cores**: Ctrl+1 a Ctrl+8 (entraram aqua e rosa).
- Nas configurações, cada cor da paleta é um quadrado colorido; no seletor de cor, a cor personalizada ficou alinhada.

### Correções
- Ao recusar um arquivo grande (um programa disfarçado), a mensagem do erro agora sempre aparece.

## 1.6.1 — 15/10/2026

### Correções
- Nas conversas privadas, os botões de câmera e de gravar áudio ficam da mesma altura do botão Enviar.
- A janela de configurações abre direto nas abas (sem o título repetido).

### Segurança
- Login com limite de tentativas: depois de 5 senhas erradas seguidas, é preciso esperar 15 minutos para tentar de novo.

## 1.6.0 — 15/10/2026

### Mensagens
- **Mensagens de voz** nas conversas e nos canais: toque no microfone, grave e envie. Dá para ouvir em 1×, 1,5× e 2×.
- **Câmera**: tire uma foto ou grave um vídeo direto da conversa (no computador e no celular).
- **Prévia antes de enviar** arquivos, fotos, vídeos e stickers, com a opção de **escrever algo junto**.
- **Vistos**: ✓ enviada, ✓✓ recebida e um olho quando a pessoa viu. Nos canais, clique no olho para ver quem viu. Dá para desligar em Configurações → Funcionalidade.
- **Atalhos de formatação**: Ctrl+B negrito, Ctrl+I itálico, Ctrl+U sublinhado, Ctrl+Shift+X riscado e Ctrl+1 a Ctrl+6 para as cores da sua paleta (personalizável em Configurações → Formatação de texto).
- **Cor das suas mensagens**: escolha em Configurações → Aparência.

### Servidores
- **Configurações do servidor** de cara nova: janela de tamanho fixo, botões só com ícone (o nome aparece ao passar o mouse).
- **Permissões**: todo mundo pode convidar por padrão; adicione pessoas à lista para dar ou tirar permissões personalizadas (lista com páginas).
- **Moderação de voz**: clique com o botão direito em alguém no canal de voz para silenciar só para você, silenciar para todos, mover para outro canal ou desconectar (as três últimas pedem permissão). Também dá para arrastar a pessoa para outro canal.
- **Perfil rápido**: clique em alguém no canal de voz para ver o perfil num balão.
- **Notificações por servidor**: escolha avisar de todas as mensagens, só quando te mencionarem (@usuário) ou nenhuma, além de quem entrar na voz, começar a transmitir ou entrar no servidor. Vale também para as notificações no celular.
- **Validade dos arquivos e das mensagens de voz**: o servidor escolhe quanto tempo eles ficam, e os administradores mudam a de cada arquivo.
- **Arquivos grandes**: acima do limite, o arquivo fica só 10 minutos (até 3 de cada vez, somando 3 GB).
- **Imagem de fundo** do servidor e da sua tela de início.
- **Cor das mensagens do servidor**: definida pelo usuário, preferência pela cor do usuário ou cor do servidor.
- **Registro**: quem entrou e saiu, quanto tempo cada um ficou na voz, mensagens e mudanças nas configurações, com filtros.

### Celular e navegador
- **Compartilhar a tela** também pelo app instalado (onde o navegador permite).
- **Na sua rede**: veja quem está com o PadoSpeak aberto no mesmo Wi-Fi, mesmo sem ser amigo.

### Outros
- **Notas de atualização**: este botão "!" no Início.
- Abas das configurações no tema escuro seguem a cor do sistema.

## 1.5.0 — 15/10/2026

### Servidores
- **Permissões por membro**: administrador, convidar pessoas e criar/editar canais (Configurações do servidor → Membros e permissões). O dono tem todas; só o dono dá ou tira administrador.
- **Canais privados**: em "Editar canal", escolha quem vê o canal de texto ou de voz (o dono e os administradores sempre veem). Mensagens, voz e música de um canal privado só chegam para quem tem acesso.
- **Editar canais**: renomeie canais pelo lápis ao lado do nome.
- **Convite só para quem pode convidar**: o botão e o código aparecem para quem tem a permissão.
- Configurações do servidor em abas; os arquivos agora aparecem em **cards** (com prévia das imagens); **sair/excluir o servidor** fica dentro das configurações.

### Arquivos
- **Compressão**: textos, documentos e afins são comprimidos antes do envio, guardados comprimidos no servidor e descomprimidos ao chegar — ocupam e baixam bem menos.
- Apagar uma mensagem com arquivo apaga o arquivo.

### Chamadas
- **Vídeo sob demanda**: câmeras e transmissões só conectam quando você clica em "Ver câmera" ou "Assistir transmissão" (ou pelas novas opções em Configurações → Vídeo e transmissões).
- Corrigido: às vezes uma chamada ficava em "Conectando…" para sempre.
- Fotos de perfil maiores nos cards grandes da chamada; membros na tela de voz; clicar em quem está ao vivo abre a transmissão; volume com ajuste fino (1%).

### Música
- **Favoritas** (estrelinha) e **Mais tocadas** do servidor (as 10 mais nas últimas 2 semanas), com botão para pôr na fila de novo.

### Mensagens
- **Reações** com emoticons; botão Início volta para a última conversa.

### App do Windows
- **Inicia com o Windows** (minimizado na bandeja). Dá para desligar em Configurações → Sistema.

## 1.4.0 — 14/10/2026

### Novidades

- **Arquivos nas conversas e nos canais:** imagens (clique para ver em tela cheia), vídeos com player, texto com as primeiras linhas e qualquer outro arquivo para baixar. Pelo clipe, arrastando para a conversa ou colando (Ctrl+V). Até 25 MB, guardados criptografados. Programas e scripts não podem ser enviados soltos, só dentro de um .zip.
- **Responder mensagens:** o trecho da mensagem original aparece acima da resposta; clicar leva até ela.
- **Configurações do servidor** (para o dono): nome, ícone com imagem e a lista dos arquivos enviados, com espaço usado e opção de apagar.
- **Notificações do Windows clicáveis:** levam direto para a conversa (ou para os pedidos de amizade).
- **Som de mensagem novo**, no estilo do Messenger.

### Correções

- As mensagens voltam a gerar notificação do Windows com a conversa aberta e a janela atrás de outro programa ou minimizada.
- Os sons tocam mesmo antes de clicar no app (entrar e sair da chamada, mensagem, chamar atenção, chamadas).
- O número de não lidas some ao voltar para a janela do app.
- No modo Foco, a tela compartilhada e os vídeos aparecem inteiros, sem cortar.

## 1.3.0 — 14/10/2026

### Novidades

- **PadoSpeak no celular e no tablet** em https://padospeak.padoru.org:
  - **Celular:** abas embaixo (Conversas, Amigos, Servidores, Eu); conversa, canal, chamada e música em tela cheia com "voltar"; "Aa" para formatação, emoticons e stickers; segurar a mensagem para editar ou apagar.
  - **Tablet:** na vertical, conversas e servidores numa gaveta (☰); na horizontal, o layout completo.
- **Instalar como app (PWA):** botão "Instalar" no Android, Chrome e Edge. No iPhone e no iPad, o passo a passo do Safari ("Adicionar à Tela de Início"). Ícone igual ao do app para Windows e telas de abertura da Apple.
- **Notificações push** com o app fechado (mensagens diretas, chamadas, "chamar atenção" e pedidos de amizade). No iPhone e no iPad, com o app instalado (iOS 16.4+).
- **Chamadas no celular:** a imagem de quem fala em destaque, sua câmera num canto que dá para arrastar e o botão para trocar a câmera frontal e a traseira.
- **Fotinha de quem escreveu** também nas conversas privadas.

### Correções

- As mensagens voltam a gerar notificação do Windows quando o PadoSpeak está aberto atrás de outro programa.
- O número vermelho de não lidas some ao voltar para a conversa aberta.
- A conversa continua no fim depois de mandar ou receber um sticker.

## 1.2.1 — 14/10/2026

### Correções

- **Perfis locais no mesmo PC**: cada perfil tem a sua própria sessão no servidor de comunidade. Trocar de perfil não leva mais a conta, os amigos e os servidores do perfil anterior.
- **Servidores de um host**: cada pessoa só vê os servidores para os quais foi convidada. Presença (online) só para quem divide um servidor ou é amigo.
- **Videochamada**: mudar o layout (Foco/Grade) não corta mais a imagem do vídeo.
- **Conversas**: as caixas de texto não mudam mais de tamanho ao receber mensagens. "Está digitando" aparece na barra de status.

### Novidades

- **Tela de login** com a foto de quem já entrou neste PC (o último perfil vem preenchido).
- **Cor do banner** do perfil personalizável.
- **Recuo** do texto das mensagens em relação ao "fulano diz:".

## 1.2.0 — 14/10/2026

### Novidades

- **Servidor de comunidade oficial** em https://padospeak.padoru.org (padrão do app), com TLS.
- **Mensagens guardadas com criptografia** (AES-256-GCM): as conversas existentes são cifradas na primeira abertura, sem perder nada.
- **Fica na bandeja do Windows**: fechar a janela mantém o PadoSpeak aberto perto do relógio, recebendo mensagens e chamadas (notificações do Windows). Para sair, botão direito no ícone → "Fechar o PadoSpeak".
- **Barra de título própria**, por cima da cena do perfil, no visual Aero.
- **Nome e "Sobre mim" com a barra de formatação** (cor, negrito, itálico, sublinhado, riscado e emoticons), como nas mensagens.
- **Música**: histórico das últimas 30 músicas, voltar para a anterior e recomeçar a música.
- **Configurações em duas colunas**.

### Correções

- A moldura da foto não estica mais ao lado de stickers.
- Uma música adicionada não começa mais a tocar num canal de voz que ficou vazio.

## 1.1.0 — 14/10/2026

Instalador do app desktop (Windows x64). A partir desta versão o PadoSpeak **se atualiza sozinho**: as próximas versões chegam ao abrir o app.

**Instalação:** baixe e execute `PadoSpeak-setup.exe`. Ele instala para o usuário atual, sem administrador. O instalador não é assinado com certificado de código, então o SmartScreen avisa — *Mais informações* → *Executar assim mesmo*. Na primeira vez, o Windows pede permissão de rede: libere em **redes privadas** para os outros PCs da rede te verem.

### Novidades
- **Visual Frutiger Aero**, claro (padrão) e escuro, com **cor do sistema** personalizável (paleta pronta ou seletor de cor) e cenas do perfil.
- **Perfil local:** o login fica no seu PC e funciona sem internet.
- **Rede local (LAN):** quem está com o PadoSpeak aberto na mesma rede aparece com a tag LAN. Conversa, chamada de voz e vídeo, stickers e "chamar atenção" vão direto entre os PCs. Quem está hospedando um servidor aparece com o botão para entrar.
- **Servidor de comunidade:** o app tenta conectar em padospeak.padoru.org (ou no endereço escolhido em Hostear). Se a conta lá tiver o mesmo usuário e senha, nome, foto, mensagem pessoal e cores são copiados do perfil local. Se a sessão expirar, o app pede login de novo sem sair do perfil local.
- **Hostear** agora fica dentro do app, depois de entrar, junto com o endereço do servidor.
- **Status próprio:** Online, Ausente, Ocupado e Offline (invisível), com aviso de "ficou online" e a opção de não receber avisos repetidos.
- **Chamar atenção:** a janela treme, pisca laranja na barra de tarefas e toca um som (até 3 vezes por minuto), com opção de desligar ou bloquear pessoas.
- **Barra de texto:** negrito, itálico, sublinhado, riscado, cor, emoticons Aero e **stickers**, inclusive GIFs próprios.
- **Cor no nome e na mensagem pessoal**, e emoticons no perfil.
- Ícone em vermelho mais intenso.
