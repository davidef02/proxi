// In-app Italian guide to set up FSRS, desired retention, daily limits and the Proxi subdecks in Anki (English Anki labels, Italian explanations).
import type { ReactNode } from "react";
import { ANKI_GUIDE_TITLE, goBack } from "../router.ts";

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-8">
      <h2 className="font-prose text-lg font-semibold">{title}</h2>
      <div className="mt-2 max-w-[60ch] space-y-3 font-prose text-[15px] leading-relaxed">{children}</div>
    </section>
  );
}

function Opt({ children }: { children: ReactNode }) {
  return <strong className="font-semibold">{children}</strong>;
}

export function AnkiGuidePage() {
  return (
    <div className="mx-auto w-full max-w-3xl px-8 py-10">
      <button type="button" onClick={goBack} className="text-xs text-muted-foreground hover:text-foreground hover:underline">
        <span aria-hidden="true">← </span>Indietro
      </button>

      <h1 className="mt-4 font-prose text-[26px] font-semibold leading-tight">{ANKI_GUIDE_TITLE}</h1>

      <p className="mt-2 max-w-[60ch] font-prose text-[15px] leading-relaxed text-muted-foreground">
        Questa guida si riferisce ad Anki 26.11. Le opzioni compaiono con il nome che hanno nell'interfaccia inglese di Anki, seguito da cosa fanno.
      </p>
      <p className="mt-2 max-w-[60ch] font-prose text-[15px] leading-relaxed text-muted-foreground">
        Tutte le impostazioni stanno nelle opzioni del mazzo. Nella lista dei mazzi di Anki clicca sull'ingranaggio accanto al mazzo Proxi e scegli{" "}
        <Opt>Options</Opt>. Le modifiche valgono per il preset del mazzo, cioè l'insieme di opzioni che più mazzi possono condividere.
      </p>

      <Section title="Attiva FSRS">
        <p>
          FSRS è l'algoritmo che decide quando ripresentarti ogni card, stimando quanto è probabile che tu la ricordi in quel giorno. Scorri fino in fondo alle opzioni e attiva l'interruttore{" "}
          <Opt>FSRS</Opt>. L'interruttore vale per tutti i preset, quindi basta attivarlo una volta.
        </p>
      </Section>

      <Section title="Ritenzione desiderata">
        <p>
          <Opt>Desired retention</Opt>, nella stessa sezione, è la probabilità di ricordare una card nel giorno in cui torna in ripasso. Lasciala a 0.90, cioè 90%, e ricorderai circa nove card su dieci. Alzandola i ripassi giornalieri crescono in fretta; abbassandola gli intervalli si allungano e dimentichi di più.
        </p>
      </Section>

      <Section title="Limiti giornalieri">
        <p>
          Nella sezione <Opt>Daily Limits</Opt> imposta <Opt>New cards/day</Opt> a 20 e <Opt>Maximum reviews/day</Opt> a 200.
        </p>
        <p>
          Ogni card nuova di oggi diventa un ripasso nei giorni seguenti. Se il carico di ripasso diventa troppo alto, abbassa <Opt>New cards/day</Opt>, per esempio a 10, invece di saltare i ripassi.
        </p>
      </Section>

      <Section title="Passi di apprendimento e risposte">
        <p>
          Tieni i <Opt>Learning steps</Opt> della sezione <Opt>New Cards</Opt> sotto un giorno, per esempio 10m. Dal giorno dopo in poi è FSRS a scegliere gli intervalli, e lo fa meglio di una serie di passi fissi.
        </p>
        <p>
          Quando non ricordi una card, rispondi <Opt>Again</Opt>, anche se la risposta ti era quasi venuta. FSRS impara dalle tue risposte, e un errore registrato come <Opt>Hard</Opt> gli fa credere che tu ricordi più di quanto accade.
        </p>
      </Section>

      <Section title="Applica il preset a Proxi e ai sottomazzi">
        <p>
          Proxi crea un mazzo Proxi con un sottomazzo per ogni capitolo, chiamato {"Proxi::<nome del capitolo>"}. Dopo aver impostato i valori nelle opzioni del mazzo Proxi, apri il menu della freccia accanto a{" "}
          <Opt>Save</Opt> e scegli <Opt>Save to All Subdecks</Opt>, così ogni sottomazzo riceve lo stesso preset.
        </p>
        <p>Quando un nuovo capitolo aggiunge un sottomazzo, ripeti questo passaggio.</p>
      </Section>

      <Section title="Ottimizza una volta al mese">
        <p>
          Circa una volta al mese torna nella sezione FSRS e premi <Opt>Optimize</Opt>. Anki ricalcola i parametri di FSRS sulla tua cronologia di ripasso, così le previsioni seguono la tua memoria. Farlo più spesso non serve.
        </p>
      </Section>
    </div>
  );
}
