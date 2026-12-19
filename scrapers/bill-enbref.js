// Robot — « En bref » : une phrase claire par projet de loi fédéral (français + anglais), affichée à
// la place du titre officiel dans les listes. Le titre officiel reste dessous, en petit.
//
// Copié de DossierQuebec (scrapers/qc-enbref.js, 19 déc. 2026). Deux écarts voulus :
//  1. Le résumé vient de data/bill-ai-summaries.json. Un projet sans résumé est sauté.
//  2. LE TEMPS DU VERBE. Un projet en cours se dit au conditionnel, une loi sanctionnée au présent.
//     La phrase est donc refaite une seule fois, quand le projet reçoit la sanction (champ loi).
//
// Écrit data/bills-enbref.json : { id: { fr, en, loi } }. Sans ANTHROPIC_API_KEY : rien n'est fait.
// Usage : node scrapers/bill-enbref.js [--dry-run] [--limit 10] [--ids 14019015,13957880]

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';
import { netFr, sansVirguleAvantEt } from './texte-fr.js';

const MODEL = 'claude-sonnet-5'; // le même que DossierQuebec
const PARALLELE = 4;
const args = process.argv.slice(2);
const opt = (k) => (args.includes(k) ? args[args.indexOf(k) + 1] : null);
const IDS = opt('--ids')?.split(',') || null;
const LIMIT = Number(opt('--limit')) || Infinity;
const SEC = args.includes('--dry-run');
const FICHIER = 'data/bills-enbref.json';
const MAX_EN = 160, MAX_FR = 180;

const CONSIGNE = `You write the "In short" line of a Canadian federal bill for an independent, nonpartisan citizen website. It replaces the long official title in the list, so a visitor knows what the bill does before reading anything else.

Rules:
- French first, in Canadian French: ONE sentence, ${MAX_FR} characters at most. Plain everyday words, the way you'd tell a neighbour. No legal jargon, no section numbers.
- Say what changes and for whom. Keep the one key number if there is one (an amount, an age, a date). For an omnibus bill, name its two or three main subjects.
- Tense depends on the status given. "Enacted": present tense ("permet", "oblige" / "allows", "requires"). Any other status: conditional ("permettrait", "obligerait" / "would allow"). Never start with "Ce projet de loi", "Le projet", "Cette loi" or "This bill".
- Only facts from the official title and the summary. Never invent, never judge, no loaded verbs ("attaquer", "protéger", "sévir") unless the official text uses them.
- In French: « Chambre des communes », « Sénat », « Ottawa » or « le fédéral ».
- Then the same sentence in English, ${MAX_EN} characters at most, same meaning.
- French punctuation: never a semicolon. Never an em dash. Never a comma before « et ». Same in English: never a comma before "and", never an em dash.
- Amounts in French are written « 6 000 $ », with a space and the sign after. In English, "$6,000".

Answer with JSON only: {"fr": "...", "en": "..."}.`;

async function main() {
  const bills = JSON.parse(readFileSync('data/bills.json', 'utf8')).bills;
  const resumes = JSON.parse(readFileSync('data/bill-ai-summaries.json', 'utf8')).summaries ?? {};
  const phrases = existsSync(FICHIER) ? JSON.parse(readFileSync(FICHIER, 'utf8')) : {};

  const estLoi = (b) => b.state === 'loi';
  const aFaire = bills
    .filter((b) => resumes[b.id]?.fr && (!IDS || IDS.includes(String(b.id))))
    .filter((b) => !phrases[b.id] || (estLoi(b) && !phrases[b.id].loi))
    .slice(0, LIMIT === Infinity ? undefined : LIMIT);

  console.log(`Phrases « En bref » : ${bills.length} projets de loi, ${aFaire.length} phrases à écrire (FR + EN)`);
  if (SEC) {
    console.log(`  essai : estimation ${(aFaire.length * (1100 * 3 + 150 * 15) / 1e6).toFixed(2)} $ US, aucun appel au modèle`);
    return;
  }
  if (!aFaire.length) return;
  if (!process.env.ANTHROPIC_API_KEY) { console.log('  ANTHROPIC_API_KEY absente : phrases sautées, le fichier existant est gardé.'); return; }
  const client = new Anthropic();
  let faits = 0, rates = 0, entree = 0, sortie = 0;

  const un = async (b) => {
    try {
      const messages = [{ role: 'user', content: `Bill ${b.num}\nStatus: ${estLoi(b) ? 'Enacted' : 'Not enacted'}\nTitre officiel : ${b.title.fr}\nOfficial title: ${b.title.en}\n\nRésumé :\n${resumes[b.id].fr}` }];
      let j = null;
      for (let essai = 0; essai < 3; essai++) {
        const r = await client.messages.create({
          model: MODEL, max_tokens: 600, thinking: { type: 'disabled' }, system: CONSIGNE,
          output_config: { effort: 'low', format: { type: 'json_schema', schema: {
            type: 'object', additionalProperties: false, required: ['fr', 'en'],
            properties: { fr: { type: 'string' }, en: { type: 'string' } },
          } } },
          messages,
        });
        entree += r.usage.input_tokens; sortie += r.usage.output_tokens;
        const brut = r.content.find((x) => x.type === 'text')?.text || '{}';
        try { j = JSON.parse(brut); } catch { j = {}; }
        if (!j.en || !j.fr) { j = null; continue; }
        // Apostrophe courbe, montants espacés, pas de virgule devant « et » : voir texte-fr.js.
        j = { fr: netFr(j.fr.trim()), en: sansVirguleAvantEt(j.en.trim()) };
        // Guillemet mal fermé, phrase coupée : une vraie phrase finit par un point.
        if (!/[.!?»”"]$/.test(j.fr) || !/[.!?”"]$/.test(j.en) || j.en.length < 40) { j = null; continue; }
        if (j.en.length <= MAX_EN && j.fr.length <= MAX_FR) break;
        messages.push({ role: 'assistant', content: brut },
          { role: 'user', content: `Trop long (français ${j.fr.length}/${MAX_FR}, anglais ${j.en.length}/${MAX_EN} signes). Réécris les deux plus court, une phrase complète chacune.` });
        j = null;
      }
      if (!j) throw new Error('aucune phrase valable après 3 essais');
      phrases[b.id] = { ...j, loi: estLoi(b) };
      faits++;
      console.log(`  ${b.num} : ${j.fr}`);
    } catch (e) { rates++; console.warn(`  ${b.num} : sauté (${String(e.message).slice(0, 200)})`); }
  };

  const file = [...aFaire];
  await Promise.all(Array.from({ length: PARALLELE }, async () => { while (file.length) await un(file.shift()); }));
  if (faits) writeFileSync(FICHIER, JSON.stringify(phrases, null, 1));
  console.log(`${faits} phrases écrites${rates ? `, ${rates} sautées` : ''}, ${((entree * 3 + sortie * 15) / 1e6).toFixed(2)} $ US.`);
  if (!faits && rates) process.exitCode = 1;
}

main().catch((e) => { console.error(e); process.exit(1); });
