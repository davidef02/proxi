# Roadmap
<!-- Format owned by the init-project skill. Edit only with these moves:
- New milestone: append `- [ ] Mxx <name>` to Milestones (next two-digit number) and a `## Mxx <name>` block (`Goal:` one sentence; `Exit:` observable bullets) just before `## Fog`. `Mxx <name>` is also the GitHub milestone title, character for character.
- Milestone reshaped: rewrite its `Goal:` / `Exit:` lines; a new name changes its `- [ ]` line, its `## ` heading and its GitHub title identically.
- Milestones reordered: the open milestones take consecutive numbers after the highest done one, in the new work order; rewrite each `- [ ]` line and `## ` heading, keep both lists sorted by number, and retitle them on GitHub.
- Milestone done: change its line to `- [x] Mxx <name> (YYYY-MM-DD): <outcome, at most 12 words>` and delete its `## Mxx` block.
- Milestone dropped: delete its `- [ ]` line and its block; its open issues move first, then its GitHub milestone is deleted.
- Vision changed: replace the `Vision:` line.
- New fog: append `- <idea>: <what is unclear, or which decision unlocks it>` under Fog.
- Fog graduated (now issues or a milestone): delete its line.
- Fog dropped (no longer wanted): delete its line.
Issues, counts and progress live on GitHub, never here. -->

Vision: Ottimizzare il processo di apprendimento riducendo al minimo l'attrito nello studio e applicando principi di science-based learning e science-based teaching: proximity learning (individuare sempre il prossimo nodo cognitivo ottimale nella zona di sviluppo prossimale), un tutor personalizzato sulla persona (didattica per scoperta motivata ispirata a 3Blue1Brown, verità incondizionate come radici del grafo di conoscenza, active recall e diagnosi immediata dei misconconcetti su lezioni HTML standalone costruite per nodi) e spaced repetition su Anki, rendendo immediata in ogni schermata la prossima azione utile (Continua o Ripasso).

## Milestones
- [x] M01 Riduzione attrito UI (2026-11-04): Mappa, top bar, pagina corso e sidebar snellite per ridurre l'attrito.
- [x] M02 Spaced repetition e Anki (2026-11-06): Collegamento bidirezionale Anki-app: ripassi importati, concetti deboli su mappa e probe mirato.
- [x] M03 Motore ZPD globale (2026-11-06): Conoscenza globale per significato, ancoraggio idee e confine ZPD senza sovraccarico contesto.
- [x] M04 Nuova identità (2026-11-11): App rinominata Proxi, repo pubblico pulito, ia-teacher archiviato.
- [x] M05 Backend Rust (2026-11-18): Backend e comandi in un unico binario Rust
- [ ] M06 App nativa Tauri
- [ ] M07 Interfaccia essenziale
- [ ] M08 Varietà di esercizi
- [ ] M09 Materiale del corso
- [ ] M10 Modelli locali

## M06 App nativa Tauri
Goal: Proxi si installa e si aggiorna come app Tauri su Windows, senza Electron, consumando meno risorse.
Exit:
- L'installer Windows è su GitHub Releases e l'app si aggiorna da Impostazioni con aggiornamenti firmati.
- RAM a riposo almeno −15% rispetto alla misura di M05 e installer Windows sotto i 15 MB; avvio a freddo non più lento.
- Finestra, tema, zoom, appunti, microfono, link esterni, istanza singola e segreti nel keychain funzionano come in Electron.
- Electron e l'aggiornamento via `git pull` sono rimossi.
- La CI compila Windows, macOS e Linux, e il README spiega come compilare per tutti e tre.
Settled:
- Shell: Tauri v2 su WebView2; wry custom, Electron, Avalonia e Wails (Go) scartati (ricerca 2026-11-18).
- Aggiornamenti firmati = firme Ed25519 (minisign) su latest.json di GitHub Releases; installer non firmato Authenticode (SmartScreen solo al primo avvio).
- UI: React mantenuto; Svelte 5 solo per eventuali rebuild futuri a pezzi.
- Target RAM (−15% vs M05) e avvio a freddo (non più lento) restano: se dopo #78 non passano, si apre un altro giro di ottimizzazione in M06, senza rilassare l'Exit.

## M07 Interfaccia essenziale
Goal: Ogni schermata è pulita come T3 Code e porta a Continua o Ripasso con un clic.
Exit:
- Su Windows c'è una sola riga in alto: toggle sidebar, "Proxi" una volta, percorso cliccabile, comandi della schermata, pulsanti finestra.
- Da ogni schermata fuori dalla sessione, mappa compresa, l'azione consigliata (Continua o Ripasso) è a un clic e ha la stessa forma ovunque.
- Alla fine di una lezione, di una Sintesi o di un esercizio superato c'è il passo successivo.
- La pagina del corso ha una sola azione principale; le altre sono in secondo piano.
- Non restano elementi decorativi da "app AI": contatori con icone e numeri "01", etichette in maiuscolo spaziato, asse e pillole sparse sulla mappa, statistiche token in sessione, "Riprova" doppio.
Settled:
- Riferimenti design: skill `frontend-design` e `antialgorithm` (github.com/mankidev/antialgorithm); ogni modifica di schermata ha una ragione di una frase legata a Proxi, non uno schema ripetuto.
- Out: nuovo tema, palette o font.
- macOS: semafori nella stessa riga; Linux: decorazioni native accettate.
- Pagina corso: via "Come stai andando"; "Lezione libera", "Riorganizza corso" ed "Esercizi" in un menu "⋯".
- Sidebar: Mappa, Corsi, Sessioni, Attività, Impostazioni; un "+" apre la creazione di corso o lezione singola.
- La lezione perde il link "‹ Indietro": si naviga dal percorso nella barra.
- In sessione la barra non mostra Continua/Ripasso.
- Continua/Ripasso: una sola forma non a scheda, uguale su ogni schermata; sulla mappa "Prossima: <titolo lezione>" è grande e il resto è piccolo e quieto.

## M08 Varietà di esercizi
Goal: Sessioni e lezioni alternano tipi di domanda scelti per evidenza e ripescano concetti di lezioni precedenti.
Exit:
- In sessione il tutor può porre: risposta breve (opzioni solo su richiesta), ordinamento di passi, completamento, trova l'errore, spiega con parole tue, classificazione di casi a confronto.
- Le risposte libere ricevono un esito (corretta, parziale, sbagliata) con una diagnosi e aggiornano il grafo come i quiz.
- La lezione HTML standalone ripropone i tipi correggibili senza modello: ordinamento, completamento, classificazione.
- Ogni lezione ha almeno una domanda che mescola un concetto nuovo con uno già studiato.
- `pedagogy.md` e `teach` dicono quando usare ciascun tipo, con fonti verificate.
- Da Ripasso si apre una guida in italiano per configurare Anki al meglio (FSRS, ritenzione desiderata, limiti giornalieri).
Settled:
- In sessione corregge il tutor stesso; nella lezione HTML le domande libere mostrano una risposta modello e ci si autovaluta.
- Out: automatizzare FSRS; lo si attiva a mano seguendo la guida.
- Le citazioni della ricerca didattica (report Gemini Flash, 2026-11-23) si riverificano prima di entrare in `pedagogy.md`.

## M09 Materiale del corso
Goal: Carico PDF, PowerPoint e documenti in un corso o in una lezione, e il tutor pianifica e insegna su quel materiale citando pagina e slide, come le fonti di NotebookLM.
Exit:
- Dalla pagina del corso e dalla lezione aggiungo e rimuovo file e li vedo in un pannello Materiale.
- Ogni fonte si accende o si spegne; il tutor usa solo quelle accese.
- Le spiegazioni citano fonte e pagina o slide; cliccando la citazione si apre il materiale in quel punto.
- Pianificando un capitolo con materiale acceso, il piano segue quel materiale.
- Si sincronizza solo il testo estratto; l'originale resta sul PC dove l'hai caricato, e sugli altri PC la citazione apre il testo estratto alla pagina o slide.
Settled:
- Approccio: al caricamento ogni file diventa Markdown diviso per pagina/slide, e il tutor lo consulta con i suoi strumenti di lettura e ricerca file; niente indice vettoriale in v1.
- Formati v1: PDF con testo, PPTX, DOCX, MD, TXT, immagini.
- Estrattori in Rust; niente Python, LibreOffice o Pandoc.
- La citazione apre l'originale alla pagina (PDF nel visualizzatore integrato); PPTX, e un PC senza l'originale, aprono il testo estratto.
- Out: OCR locale (le pagine scansionate le legge il modello cloud come immagini), audio e video, URL e YouTube, podcast e guide generate stile NotebookLM.

## M10 Modelli locali
Goal: Su un PC abbastanza potente i compiti semplici girano su modelli locali, scelti in Impostazioni, con ritorno automatico al cloud.
Exit:
- Impostazioni mostra RAM e GPU rilevate e se il PC regge i modelli locali.
- La dettatura funziona offline con Whisper locale.
- Estrazione dei concetti per la mappa e gli altri compiti semplici nati in M08-M09 possono andare, compito per compito, a un endpoint locale (Ollama, LM Studio).
- Se il modello locale non risponde, la richiesta passa al cloud e l'app lo segnala.
- Lezioni e sessioni restano sui modelli cloud.
Settled:
- L'app rileva e mostra le capacità del PC ma non attiva nulla da sola: si sceglie compito per compito.
- Modelli di testo tramite endpoint esterno compatibile OpenAI (Ollama, LM Studio); niente llama.cpp nell'installer, che resta sotto i 15 MB.
- Whisper locale scaricato al primo uso, come MiniLM.
- Out: lezioni, piani e sessioni su modelli locali.
- I modelli locali si scelgono alle issue: quelli del report (Qwen 2.5, Llama 3.2) sono datati.

## Fog
- Prossimo nodo ZPD tra corsi: Continua oggi avanza lineare nel singolo corso; da decidere se e come raccomandare il nodo ottimale tra tutti i corsi.
- Modello persistente dello studente: quali tratti ricordare tra le sessioni (ritmo, conoscenze di partenza, analogie preferite) e dove salvarli.
- Diagnosi dei misconcetti nella lezione HTML: la lezione standalone non diagnostica i distrattori sbagliati; da decidere se entra in M08 o dopo.
