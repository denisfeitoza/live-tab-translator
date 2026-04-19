# Live Tab Translator

Extensão para navegadores Chromium que captura o áudio de uma aba do navegador e transcreve/traduz em tempo real de **inglês, árabe, urdu** (e outros idiomas) **para português brasileiro**.

Pensada para reuniões, calls e videoconferências em que você precisa **(1) não perder nada, (2) responder na hora e (3) revisar depois** — transcreve o que **os outros falam**, não o seu microfone.

## Como Funciona

1. A extensão captura o áudio da aba ativa via `chrome.tabCapture`.
2. O áudio é dividido em chunks (3–15s configuráveis) com **overlap de 250 ms** — sem perder palavras na borda dos chunks.
3. Antes de enviar pra API, há **detecção de silêncio (RMS)** — silêncio puro não consome cota.
4. Cada chunk vai pra **Groq Whisper v3 Turbo** (ou OpenAI Whisper) com o `prompt` do contexto anterior — Whisper não repete e mantém termos consistentes.
5. O texto é traduzido pelo **Groq Llama 3.3** (ou GPT-4o-mini, ou MyMemory) considerando as últimas frases + glossário/contexto da reunião.
6. Mostra no popup, no overlay flutuante e (em modo legendas) na frase grande no rodapé.
7. Em paralelo, grava o áudio original em arquivos WebM rotacionados para revisão depois.

## Quick Reply (responder na hora)

Disponível tanto **no popup** quanto **embutido no overlay** (botão `⚡` ou atalho `Alt+Shift+R`):

1. Escolha o idioma de origem da reunião (não use "auto" para essa função).
2. Digite a resposta em português.
3. `Cmd/Ctrl+Enter` ou clique em **Traduzir**.
4. Clique em **Copiar** e cole no chat/microfone.

> Bônus: na seção **"Última fala"** do popup há um botão **Responder** que pré-carrega a frase do interlocutor no quick reply do overlay — perfeito pra reagir rapidíssimo sem perder contexto.

## Card "Última fala" + ações rápidas

No topo do popup, um card destaca a última transcrição com botões:
- **Copiar** — copia a tradução da última frase.
- **Responder** — abre o quick reply do overlay com a frase pré-carregada.
- **Últimos 30s** — copia tudo que foi dito nos últimos 30 segundos.
- **Resumir** — gera um resumo executivo da reunião com IA (LLM Groq/OpenAI).

## Resumo da reunião (IA)

O botão **Resumir** abre um modal que envia toda a transcrição (últimas 220 falas) ao LLM e devolve em PT-BR:
1. Tópicos principais
2. Decisões tomadas
3. Pendências/Action items
4. Datas/Números mencionados
5. Riscos ou pontos sensíveis

Pode ser **copiado** ou **baixado em Markdown**. Requer Groq ou OpenAI (não funciona no MyMemory).

## Destacar frases (estrelas)

Cada item na lista tem uma estrela. Clique para marcar frases importantes. O botão **★** na barra da lista filtra só as marcadas. Ideal para flagrar decisões/ações no meio da reunião.

## Status rico (sempre saiba o que tá rolando)

A barra de status mostra:
- **Medidor de áudio em tempo real** (5 barras animadas).
- **Tempo desde a última transcrição** (`Xs atrás`).
- **Tamanho da fila** (chunks aguardando processamento).
- **Idioma detectado** (`EN`, `PT`, `AR`…).
- **Indicador de silêncio** (quando o áudio fica abaixo do threshold).

Tudo replicado em formato compacto no header do widget.

## Atalhos de teclado

| Atalho | Ação |
|---|---|
| `Alt+Shift+L` | Iniciar/parar captura |
| `Alt+Shift+W` | Mostrar/ocultar widget |
| `Alt+Shift+C` | Modo legendas (frase grande no rodapé do widget) |
| `Alt+Shift+P` | Passar clique pelo widget (não bloqueia o que está atrás) |
| `Alt+Shift+R` | Focar quick reply no widget |
| `Ctrl/Cmd+Enter` (no quick reply) | Traduzir |
| `Esc` (no widget) | Ocultar / fechar quick reply |

Personalize em `chrome://extensions/shortcuts`.

## Provedores Disponíveis

### Transcrição
| Provedor | Modelo | Velocidade | Custo |
|---|---|---|---|
| **Groq** (recomendado) | whisper-large-v3-turbo | ~10x mais rápido | Grátis |
| OpenAI | whisper-1 | Normal | ~$0.006/min |

### Tradução
| Provedor | Modelo | Velocidade | Custo |
|---|---|---|---|
| **Groq** (recomendado) | Llama 3.3 70B | Ultra-rápido | Grátis |
| OpenAI | GPT-4o-mini | Rápido | ~$0.00015/req |
| MyMemory | - | Normal | Grátis (limitado) |

## Instalação

### Pré-requisitos
- Chromium (Chrome, Brave, Edge, Arc, etc.)
- Chave da Groq ([obter grátis](https://console.groq.com/keys)) — **RECOMENDADO**
- Chave da OpenAI ([obter](https://platform.openai.com/api-keys)) — opcional

### Passos
1. Abra `chrome://extensions/`
2. Ative o **Modo do desenvolvedor**
3. **Carregar sem compactação** → selecione esta pasta
4. (Opcional) Em `chrome://extensions/shortcuts` confirme/troque atalhos

## Configuração

1. Clique no ícone da extensão → ⚙
2. Cole sua chave **Groq** (`gsk_...`)
3. (Opcional) Cole o **contexto/glossário da reunião** — empresas, nomes, termos. Isso é enviado pra cada tradução e melhora MUITO a qualidade (resolve pronomes, jargões, nomes próprios).
4. Ajuste:
   - **Provedor de transcrição/tradução**
   - **Idioma de origem** (recomendo fixar para reuniões; `auto` é instável quando há silêncio)
   - **Duração do chunk** (5–8s é o sweet spot)
   - **Mostrar overlay** + **Mostrar texto original**
   - **Salvar áudio original** + **Duração de cada arquivo**
5. **Salvar Configurações**

## Uso

1. Abra a aba com a reunião (Meet/Zoom/Teams/etc.)
2. Clique no ícone (ou `Alt+Shift+L`)
3. As transcrições aparecem no popup e no overlay
4. Para responder: digite no Quick Reply, copie, cole no chat
5. Para revisar depois: use **Buscar** + **Exportar** (TXT/MD/SRT/JSON)
6. `Alt+Shift+L` para parar

## Estrutura do Projeto

```
├── manifest.json              # MV3 + commands (atalhos)
├── background/
│   └── service-worker.js      # Orquestração, retry, contexto, quick translate
├── offscreen/
│   ├── offscreen.html
│   └── offscreen.js           # Captura + overlap recorders + silêncio (RMS)
├── popup/
│   ├── popup.html             # UI: captura, quick reply, busca, export
│   ├── popup.js
│   └── popup.css
├── content/
│   ├── overlay.js             # Widget flutuante: legendas, click-through, touch
│   └── overlay.css
└── icons/
```

## Por que Groq?

LPUs proprietárias rodam o Whisper **~10x mais rápido** que a OpenAI: delay de 2–4s em vez de 6–10s, gratuito no tier free, mesma qualidade (mesmo modelo Whisper large-v3).

## Novidades v1.4 (UX/UI)

- **Card "Última fala"** sempre no topo do popup com ações rápidas (copiar / responder / últimos 30s / resumir).
- **Quick Reply embutido no overlay** (botão `⚡` ou `Alt+Shift+R`) — sem precisar abrir o popup pra digitar resposta.
- **Botão "Responder"** que pré-carrega a frase do interlocutor no quick reply do widget.
- **Status rico**: tempo desde última transcrição, fila, idioma detectado e badge de silêncio (no popup e no header do widget).
- **Medidor de áudio em tempo real** (5 barras animadas no popup, 4 no widget — tira dúvida se a aba tá realmente captando som).
- **Botão "Últimos 30s"** copia rapidinho tudo dito nos últimos 30 segundos (popup + widget).
- **Resumir reunião** com IA (Groq Llama 3.3 ou GPT-4o-mini): tópicos, decisões, action items, datas, riscos. Copiar/baixar como Markdown.
- **Estrelas (★)** em cada frase + filtro "só destacadas" — flagre decisões em tempo real.
- **Toasts não-destrutivos** para erros/avisos (não poluem mais o histórico de transcrição).
- **Limpar com Desfazer** (snapshot por 6s antes de descartar de vez).
- **Posição/tamanho do widget persistidos** entre sessões.
- **Acessibilidade**: `aria-label` em todos os botões com ícone, `:focus-visible`, `prefers-reduced-motion`, contraste melhorado, suporte a `safe-area-inset` em mobile/tablet.

## Resiliência (v1.3)

Pensado para reuniões longas em produção (4–8h+):

- **Sem perda nas bordas**: chunks de transcrição se sobrepõem 250 ms (overlap recorders) — palavras na transição entre chunks deixam de cair no buraco.
- **Silêncio não consome cota**: detecção RMS em tempo real descarta chunks sem voz antes do envio.
- **Filtro de alucinações do Whisper**: "Thanks for watching", "Subscribe", "[Music]", etc. não entram no histórico nem na tradução.
- **Tradução com contexto**: as últimas N frases + seu glossário são enviadas como contexto ao LLM. Pronomes e jargões saem corretos.
- **Não traduz PT→PT**: se o Whisper detecta português, o texto vai direto sem passar pelo LLM (evita LLM "traduzindo" e inventando).
- **Retry com backoff**: 429/timeout/5xx não derrubam a frase — até 3 tentativas com delay exponencial.
- **Auto-restart se o offscreen morrer**: até 2 tentativas automáticas mantêm a captura viva sem ação manual.
- **Sobrevive a reload da página**: o widget é reinjetado e o histórico é restaurado do `storage`.
- **Sobrevive a morte do Service Worker** (limite de 30s/5min do MV3): keepalive via `chrome.alarms` + porta longa-vida com o offscreen.
- **Sobrevive a morte do offscreen document**: cada chunk de áudio é persistido em **IndexedDB** (file-backed). Na próxima captura, áudios pendentes são recuperados como `…-recovered-partXX.webm`.
- **Encerra automaticamente** quando a aba é fechada (libera mic/CPU, sem estado órfão).
- **Histórico generoso**: até 1.000 transcrições por aba no `storage` e até 200 mensagens visíveis no widget.

## Modos do widget

- **Padrão**: lista de mensagens (mais novo no topo)
- **Modo legendas (CC)**: só a última frase, em fonte grande, no rodapé do widget — ideal pra ler sem desviar olhar do Meet/Teams
- **Click-through (↗)**: o widget passa a ser "fantasma" — você clica nos botões da call por baixo dele (mas o header continua interativo pra mover/desativar)
- **Touch**: drag/resize funciona em tablets/conversíveis

## Buscar e exportar

- **Buscar**: filtre por texto traduzido OU original
- **Exportar**:
  - `.txt` — uma linha por entry
  - `.md` — formatado para Notion/Obsidian
  - `.srt` — legendas (use junto com o WebM gravado)
  - `.json` — dados crus (timestamps, idioma detectado, etc.)
  - **Copiar tudo** — pra área de transferência

## Reuniões longas: como salvar e juntar o áudio

Por padrão, cada arquivo cobre **3 minutos** (1/3/5/10/20 min). Reuniões longas geram vários arquivos com mesmo prefixo:

```
live-tab-translator-audio-2026-04-18T14-22-10-part01.webm
live-tab-translator-audio-2026-04-18T14-22-10-part02.webm
...
```

Para juntar tudo em um arquivo único (sem reencodar, instantâneo):

```bash
ls live-tab-translator-audio-2026-04-18T14-22-10-part*.webm | sort > list.txt
sed -i '' "s/^/file '/;s/$/'/" list.txt
ffmpeg -f concat -safe 0 -i list.txt -c copy reuniao-completa.webm
```

### Estimativa de uso (opus 128 kbps padrão)

| Duração | Tamanho aprox. | Nº de arquivos (3min) |
|---|---|---|
| 1 hora | ~60 MB | 20 |
| 4 horas | ~250 MB | 80 |
| 8 horas | ~500 MB | 160 |
| 24 horas | ~1.4 GB | 480 |

O widget mostra **tempo decorrido + tamanho estimado** em tempo real no header.

## Notas Importantes

- A extensão captura apenas o áudio da **aba do navegador**, não do microfone.
- O áudio continua sendo reproduzido normalmente (você ouve a call).
- As chaves API são armazenadas localmente. Para PC compartilhado, ative **"Guardar chaves só na memória"** — apagam ao fechar o Chrome.
- Usando 100% Groq (transcrição + tradução), o custo é **ZERO**.

## Changelog

### v1.3.0
- **Sem mais perda de palavras**: chunks com overlap de 250 ms.
- **Detecção de silêncio (RMS)**: chunks sem voz não vão pra API.
- **Filtro de alucinações Whisper**: "Thanks for watching" e cia. não poluem mais.
- **Tradução com contexto**: últimas frases + glossário/contexto da reunião.
- **Não traduz PT→PT** (detecção via Whisper `verbose_json`).
- **Retry com backoff exponencial** + categorização de erro (auth, rate-limit, server, timeout).
- **Auto-restart na morte do offscreen** (até 2 tentativas).
- **Quick Reply**: campo no popup para traduzir PT → idioma da reunião e copiar.
- **Busca + Export** (TXT/MD/SRT/JSON/copy).
- **Modo legendas** (CC): última frase em fonte grande no rodapé do widget.
- **Click-through**: widget vira "fantasma" (header ainda funciona).
- **Atalhos de teclado** (Alt+Shift+L/W/C/P) + Esc fecha widget.
- **Touch support** para drag/resize em tablets.
- Bugfix: ordem da lista no popup (sempre "mais novo no topo").
- Bugfix: `clearTranscriptions` usa a aba CAPTURADA, não a ativa.
- Bugfix: caps reais nas estruturas em RAM (sem leak no overlay/popup).
- Bugfix: removido `resize: both` do CSS que conflitava com o handle JS.
