// Fusion — Assemble bills + deputes + votes en un jeu prêt pour le frontend
//
// Lit les trois fichiers produits par les scrapers (chacun tape UNE source) et
// résout les jointures entre eux, une bonne fois, dans data/frontend.json :
//   - vote  → projet de loi : (session, billNumber) → id stable de bills.json
//   - projet → ses scrutins  : liste des divisions rattachées, avec résultat
//   - député → son bilan de votes : participation depuis son entrée en fonction
//
// On ne fabrique aucune donnée : on relie et on agrège des faits déjà vérifiés.
// Le rattachement se fait par des clés sûres (id de projet, PersonId de député,
// couple session+numéro de scrutin) — jamais par le nom ni par un numéro seul.
//
// Il écrit data/frontend.json, puis injecte les données du site dans
// data/site-data.js (blocs « const X = … » entre marqueurs) : un seul fichier
// partagé et mis en cache par toutes les pages, au lieu d'1,7 Mo recopié dans
// chaque page HTML. index.html le charge en <script> classique avant son script.
// Le sitemap, lui, est écrit par scripts/build-section-pages.js (liste des pages).

import { readFileSync, writeFileSync, existsSync, statSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { detectOmnibus } from './omnibus.js';
import { archiveLegislature } from '../scripts/archive-legislature.js';

// Listes nominatives (qui a voté quoi) : un fichier PAR VOTE, chargé au clic.
// Recopiées dans site-data.js, elles pesaient 1 Mo téléchargé sur chaque page
// pour un détail que presque personne n'ouvre. Ne restent partagés que les
// décomptes par parti / par groupe, eux nécessaires à l'affichage de la carte.
const BALLOTS_DIR = 'data/votes';
const ballotFiles = new Set();
const ballotPrefixes = new Set(); // « c- » (Communes), « s- » (Sénat)
function writeBallots(key, names) {
  ballotPrefixes.add(key.slice(0, 2));
  mkdirSync(BALLOTS_DIR, { recursive: true });
  const byName = (a, b) => a.n.localeCompare(b.n, 'fr');
  for (const g of ['yea', 'nay', 'third']) names[g].sort(byName);
  writeFileSync(`${BALLOTS_DIR}/${key}.json`, JSON.stringify(names), 'utf-8');
  ballotFiles.add(key + '.json');
}
/* Adresses officielles : celles de LEGISinfo et de la Chambre se déduisent de
   l'identifiant et de la session. Les recopier coûtait 76 Ko sur chaque page.
   On ne les retire QUE si la déduction redonne EXACTEMENT l'adresse publiée ;
   sinon l'adresse reste dans la donnée et c'est elle qui sert. */
const sameUrl = (u, d) => u && d && u.fr === d.fr && u.en === d.en;
const derivedBillUrl = (num, session) => ({
  en: `https://www.parl.ca/legisinfo/en/bill/${session}/${String(num).toLowerCase()}`,
  fr: `https://www.parl.ca/legisinfo/fr/projet-de-loi/${session}/${String(num).toLowerCase()}`,
});
const derivedMemberUrl = (id) => ({
  en: `https://www.ourcommons.ca/members/en/${id}`,
  fr: `https://www.ourcommons.ca/members/fr/${id}`,
});
const derivedVoteUrl = (number, session) => {
  const [parl, sess] = String(session || '').split('-');
  return {
    en: `https://www.ourcommons.ca/members/en/votes/${parl}/${sess}/${number}`,
    fr: `https://www.ourcommons.ca/members/fr/votes/${parl}/${sess}/${number}`,
  };
};
const derivedSenatorUrl = (slug) => ({
  en: `https://sencanada.ca/en/senators/${slug}/`,
  fr: `https://sencanada.ca/fr/senateurs/${slug}/`,
});
let urlsKept = 0;

/* ÉTIQUETTES RÉPÉTÉES — « Projet de loi émanant d'un député », les partis, les
   provinces : les mêmes objets bilingues recopiés 187 ou 337 fois. On les sort
   dans un dictionnaire et la donnée ne garde qu'un rang. Le site les remet en
   place au chargement (voir « rehydrate » dans assets/app.js), donc AUCUN code
   d'affichage ne change : la différence n'existe que sur le fil. */
/* DONNÉES PAR ONGLET — le noyau (data/site-data.js) est chargé par toutes les
   pages ; ces trois fichiers ne le sont qu'à l'ouverture de l'onglet qui les
   affiche. Ils REMPLISSENT les contenants déclarés vides par le noyau (même
   identité d'objet), donc le code d'affichage n'a rien à savoir de tout ça. */
const VIEW_DATA_FILES = {
  bills: 'data/d-bills.js',
  people: 'data/d-people.js',
  votes: 'data/d-votes.js',
  promesses: 'data/d-promises.js',
};
const viewData = { bills: {}, people: {}, votes: {}, promesses: {} };
// Ce que chaque fichier doit contenir. Si une source a échoué cette nuit, son jeu
// n'est pas dans viewData : on le REPREND tel quel dans le fichier existant, sinon
// une panne du Sénat effacerait les sénateur·rice·s du site.
const VIEW_DATA_VARS = {
  bills: ['bills', 'lobbying'], people: ['deputes', 'senators'], votes: ['votes', 'senateVotes'],
  promesses: ['promises', 'promisesInfo'],
};
function previousSets(path) {
  if (!existsSync(path)) return {};
  const out = {};
  for (const line of readFileSync(path, 'utf-8').split('\n')) {
    const push = /^(\w+)\.push\(\.\.\.(\[[\s\S]*\])\);$/.exec(line.trim());
    const assign = /^Object\.assign\((\w+), (\{[\s\S]*\})\);$/.exec(line.trim());
    const m = push || assign;
    if (m) { try { out[m[1]] = JSON.parse(m[2]); } catch { /* ligne illisible : on ne la reprend pas */ } }
  }
  return out;
}
function writeViewData(stamp) {
  const out = [];
  for (const [name, path] of Object.entries(VIEW_DATA_FILES)) {
    const sets = viewData[name];
    if (!Object.keys(sets).length) continue;
    const kept = previousSets(path);
    for (const varName of VIEW_DATA_VARS[name]) {
      if (sets[varName] === undefined && kept[varName] !== undefined) {
        sets[varName] = kept[varName];
        console.log(`  ⚠ ${varName} repris du fichier précédent (source non régénérée)`);
      }
    }
    const body = Object.entries(sets).map(([varName, data]) => (Array.isArray(data)
      ? `${varName}.push(...${JSON.stringify(data)});`
      : `Object.assign(${varName}, ${JSON.stringify(data)});`)).join('\n');
    const entete = [
      `// DossierCanada — données de l'onglet « ${name} ». Fichier GÉNÉRÉ par`,
      '// scrapers/build-frontend-data.js ; ne pas éditer à la main.',
      '// Chargé par le site quand on ouvre l\'onglet, PAS sur les autres pages.',
    ];
    // Rien de neuf ? On ne réécrit pas la date : sinon chaque nuit committerait
    // 200 Ko pour une ligne d'en-tête, sans qu'une donnée ait bougé.
    // (fins de ligne normalisées : le dépôt est en CRLF sur Windows, on écrit en LF)
    const sansEntete = (t) => t.replace(/\r\n/g, '\n').split('\n').slice(4).join('\n');
    const inchange = existsSync(path) && sansEntete(readFileSync(path, 'utf-8')) === body + '\n';
    if (!inchange) writeFileSync(path, [...entete, `// Généré le ${stamp}`, body, ''].join('\n'), 'utf-8');
    out.push(`${path} ${(statSync(path).size / 1024).toFixed(0)} Ko`);
  }
  return out;
}

const DICTS = {};
function dictify(rows, field, name) {
  const values = (DICTS[name] = DICTS[name] || []);
  const index = new Map(values.map((v, i) => [JSON.stringify(v), i]));
  for (const r of rows) {
    if (r[field] == null) { r[field] = null; continue; }
    const k = JSON.stringify(r[field]);
    if (!index.has(k)) { index.set(k, values.length); values.push(r[field]); }
    r[field] = index.get(k);
  }
}
// Renvoie l'adresse à garder en donnée : rien si elle se déduit, sinon l'adresse.
function keepUrl(url, derived) {
  if (sameUrl(url, derived)) return undefined;
  urlsKept++;
  return url;
}

// Un vote retiré de la source ne doit pas laisser son fichier derrière. On ne
// nettoie que les chambres effectivement régénérées (le Sénat peut manquer).
function pruneBallots() {
  if (!existsSync(BALLOTS_DIR)) return 0;
  let n = 0;
  for (const f of readdirSync(BALLOTS_DIR))
    if (ballotPrefixes.has(f.slice(0, 2)) && !ballotFiles.has(f)) { rmSync(`${BALLOTS_DIR}/${f}`); n++; }
  return n;
}

const BILLS_PATH = 'data/bills.json';
const DEPUTES_PATH = 'data/deputes.json';
const VOTES_PATH = 'data/votes.json';
const OUT_PATH = 'data/frontend.json';
const HTML_PATH = 'data/site-data.js';
const START_MARKER = '/* BILLS_DATA_START';
const END_MARKER = '/* BILLS_DATA_END */';
const DEP_START_MARKER = '/* DEPUTES_DATA_START';
const DEP_END_MARKER = '/* DEPUTES_DATA_END */';
const VOTES_START_MARKER = '/* VOTES_DATA_START';
const VOTES_END_MARKER = '/* VOTES_DATA_END */';
const COUNTS_START_MARKER = '/* COUNTS_DATA_START';
const COUNTS_END_MARKER = '/* COUNTS_DATA_END */';
const DICT_START_MARKER = '/* DICTS_DATA_START';
const DICT_END_MARKER = '/* DICTS_DATA_END */';
const SESSION_START_MARKER = '/* SESSION_DATA_START';
const SESSION_END_MARKER = '/* SESSION_DATA_END */';
const MIN_START_MARKER = '/* MINISTERS_DATA_START';
const MIN_END_MARKER = '/* MINISTERS_DATA_END */';
const MINISTERS_PATH = 'data/ministers.json';
const PET_START_MARKER = '/* PETITIONS_DATA_START';
const PET_END_MARKER = '/* PETITIONS_DATA_END */';
const PETITIONS_PATH = 'data/petitions.json';
const SENATORS_PATH = 'data/senators.json';
const SENATE_VOTES_PATH = 'data/senate-votes.json';
const CALENDAR_PATH = 'data/house-calendar.json';
const SIT_START_MARKER = '/* SITTINGS_DATA_START';
const SIT_END_MARKER = '/* SITTINGS_DATA_END */';
const SEN_START_MARKER = '/* SENATORS_DATA_START';
const SEN_END_MARKER = '/* SENATORS_DATA_END */';
const SENVOTES_START_MARKER = '/* SENATE_VOTES_DATA_START';
const SENVOTES_END_MARKER = '/* SENATE_VOTES_DATA_END */';

// Clé de rapprochement d'un nom de sénateur·rice : minuscule, sans accents ni
// ponctuation. "Ringuette, Pierrette" et lastName+firstName du roster convergent
// vers la même chaîne, ce qui permet la jointure bulletin → fiche par le nom
// (le Sénat n'expose pas d'identifiant stable comme le PersonId des Communes).
function normName(s) {
  return (s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[^a-z]/g, '');
}

function read(path) {
  return JSON.parse(readFileSync(path, 'utf-8'));
}

// Remplace le contenu entre deux marqueurs par `const <varName> = <data>;`.
// Cible : data/site-data.js (script classique partagé, pas de fetch à la volée).
// La session (« 45-1 ») est une seule chaîne : bloc court, sans en-tête généré.
function injectSession(html, session) {
  const s = html.indexOf(SESSION_START_MARKER), e = html.indexOf(SESSION_END_MARKER);
  if (s === -1 || e === -1) throw new Error('Marqueurs SESSION_DATA introuvables');
  const nl = html.includes('\r\n') ? '\r\n' : '\n';
  return html.slice(0, s) + `/* SESSION_DATA_START */${nl}const SESSION = ${JSON.stringify(session)};${nl}` + html.slice(e);
}

function injectBlock(html, startMarker, endMarker, varName, data, stamp) {
  const startIdx = html.indexOf(startMarker);
  const endIdx = html.indexOf(endMarker);
  if (startIdx === -1 || endIdx === -1) {
    throw new Error(`Marqueurs ${startMarker}/${endMarker} introuvables dans ${HTML_PATH}`);
  }
  const block =
    `${startMarker} — généré automatiquement par scrapers/build-frontend-data.js à partir des\n` +
    `   fichiers data/*.json (voir les scrapers). Ne pas éditer ce bloc à la main : relancer\n` +
    `   \`node scrapers/build-frontend-data.js\`. Généré le ${stamp} */\n` +
    `const ${varName} = ${JSON.stringify(data)};\n`;
  return html.slice(0, startIdx) + block + html.slice(endIdx);
}

function main() {
  const billsData = read(BILLS_PATH);
  const deputesData = read(DEPUTES_PATH);
  const votesData = read(VOTES_PATH);

  const bills = billsData.bills;
  const deputes = deputesData.deputes;
  const votes = votesData.votes;

  // Index (session, numéro de projet) → id stable. Le numéro seul ne suffit pas :
  // il est réutilisé d'une session à l'autre. On clé donc par session+numéro.
  const billIdByKey = new Map(bills.map((b) => [`${b.session}/${b.num}`, b.id]));

  // 1) Résout chaque vote vers l'id de projet de loi (ou null si motion/hors projet).
  const resolvedVotes = votes.map((v) => ({
    ...v,
    billId: v.billNumber ? billIdByKey.get(`${v.session}/${v.billNumber}`) ?? null : null,
  }));

  // Signale les votes rattachés à un projet qu'on n'a pas su résoudre (ne devrait
  // pas arriver dans une même session, mais on ne masque pas un trou éventuel).
  const unresolved = resolvedVotes.filter((v) => v.billNumber && v.billId == null);

  // 2) Attache à chaque projet la liste compacte de ses scrutins (divisions).
  const divisionsByBillId = new Map();
  for (const v of resolvedVotes) {
    if (v.billId == null) continue;
    if (!divisionsByBillId.has(v.billId)) divisionsByBillId.set(v.billId, []);
    divisionsByBillId.get(v.billId).push({
      number: v.number,
      date: v.date,
      description: v.description,
      result: v.result,
      passed: v.passed,
      totals: v.totals,
    });
  }
  const billsOut = bills.map((b) => ({
    ...b,
    divisions: (divisionsByBillId.get(b.id) ?? []).sort((a, z) => z.number - a.number),
  }));

  // 3) Calcule le bilan de votes de chaque député·e. Dénominateur honnête : seuls
  // les scrutins tenus À PARTIR de son entrée en fonction (memberSince) comptent —
  // on ne pénalise pas quelqu'un pour des votes d'avant son arrivée (élection
  // partielle). Un vote « pairé » est une position enregistrée, pas une absence.
  const deputesOut = deputes.map((d) => {
    const pid = String(d.id);
    let eligible = 0;
    const tally = { yea: 0, nay: 0, paired: 0 };
    for (const v of resolvedVotes) {
      if (d.memberSince && v.date && v.date < d.memberSince) continue;
      eligible++;
      const ballot = v.ballots[pid];
      if (ballot) tally[ballot]++;
    }
    const cast = tally.yea + tally.nay + tally.paired;
    return {
      ...d,
      votingRecord: {
        eligible,
        cast,
        ...tally,
        absent: eligible - cast,
        participationRate: eligible ? Number((cast / eligible).toFixed(3)) : null,
      },
    };
  });

  // Votants présents dans les scrutins mais absents du roster courant = ancien·ne·s
  // député·e·s parti·e·s depuis leur dernier vote. On les compte pour transparence
  // (ils seront nommables quand on ajoutera un roster historique).
  const currentIds = new Set(deputes.map((d) => String(d.id)));
  const formerVoterIds = new Set();
  for (const v of resolvedVotes) for (const pid in v.ballots) if (!currentIds.has(pid)) formerVoterIds.add(pid);

  // Session en cours (« 45-1 ») : sert aussi à déduire les adresses officielles.
  const session = billsData.session ?? votesData.session ?? null;

  const out = {
    generatedAt: new Date().toISOString(),
    session,
    meta: {
      counts: { bills: billsOut.length, deputes: deputesOut.length, votes: resolvedVotes.length },
      votesLinkedToBill: resolvedVotes.filter((v) => v.billId != null).length,
      formerMembersInVotes: formerVoterIds.size,
    },
    bills: billsOut,
    deputes: deputesOut,
    votes: resolvedVotes,
  };

  writeFileSync(OUT_PATH, JSON.stringify(out, null, 2));

  // ---- Parti / groupe parlementaire du parrain de chaque projet ----
  // Communes : bills.js fournit SponsorPersonId (= PersonId ourcommons) → jointure
  // directe au roster des députés, par une vraie clé. Sénat : le PersonId du parrain
  // appartient à un autre espace d'identifiants — on rapproche son nom OFFICIEL
  // (Nom + Prénom, fournis par LEGISinfo) du roster des sénateurs, exact puis repli
  // « nom + 1er prénom » seulement s'il est sans ambiguïté. Introuvable → null
  // (aucune pastille), jamais deviné.
  const deputeByIdMap = new Map(deputes.map((d) => [d.id, d]));
  const senatorsForSponsors = existsSync(SENATORS_PATH) ? read(SENATORS_PATH).senators : [];
  const spExact = new Map();
  const spLooseCount = new Map();
  const spLoose = new Map();
  const spLooseKey = (last, first) => normName(`${last}${(first || '').split(/\s+/)[0]}`);
  for (const s of senatorsForSponsors) {
    spExact.set(normName(`${s.lastName}${s.firstName}`), s);
    const lk = spLooseKey(s.lastName, s.firstName);
    spLooseCount.set(lk, (spLooseCount.get(lk) || 0) + 1);
    spLoose.set(lk, s);
  }
  function sponsorPartyOf(b) {
    if (b.sponsorPersonId) {
      const d = deputeByIdMap.get(b.sponsorPersonId);
      if (d && d.party && d.party.code) {
        return { kind: 'party', code: d.party.code, abbr: { en: d.party.code, fr: d.party.code }, name: { en: d.party.en, fr: d.party.fr } };
      }
    }
    if (b.sponsorName) {
      const lk = spLooseKey(b.sponsorName.last, b.sponsorName.first);
      const s = spExact.get(normName(`${b.sponsorName.last}${b.sponsorName.first}`)) ?? (spLooseCount.get(lk) === 1 ? spLoose.get(lk) : null);
      if (s && s.group && s.group.code) {
        return { kind: 'group', code: s.group.code, abbr: { en: s.group.en, fr: s.group.fr }, name: { en: s.group.enName || s.group.en, fr: s.group.frName || s.group.fr } };
      }
    }
    return null;
  }

  // Résumés « langage clair » générés par IA (scrapers/bill-ai-summaries.js),
  // ancrés dans le texte officiel et mis en cache par projet. Joints par id.
  const AI_SUMMARIES_PATH = 'data/bill-ai-summaries.json';
  const aiById = existsSync(AI_SUMMARIES_PATH) ? (read(AI_SUMMARIES_PATH).summaries ?? {}) : {};

  // Injecte les projets de loi (prêts pour billCard) dans data/site-data.js
  // entre les marqueurs BILLS_DATA — le prototype reste un fichier HTML autonome,
  // sans fetch. On ne garde que les champs consommés par le rendu.
  // « En bref » (19 déc. 2026) : la phrase claire de scrapers/bill-enbref.js. Absente : titre officiel.
  const enBref = existsSync('data/bills-enbref.json') ? read('data/bills-enbref.json') : {};
  const frontendBills = billsOut.map((b) => ({
    id: b.id,
    num: b.num,
    chamber: b.chamber,
    title: b.title,
    ...(b.shortTitle ? { shortTitle: b.shortTitle } : {}), // titre abrégé, pour les partages
    ...(enBref[b.id] ? { enBref: { fr: enBref[b.id].fr, en: enBref[b.id].en } } : {}),
    type: b.type,
    sponsor: b.sponsor,
    sponsorPersonId: b.sponsorPersonId ?? null,
    sponsorParty: sponsorPartyOf(b),
    state: b.state,
    reinstated: b.reinstated,
    // Omnibus : nombre de parties (et de sections), lu dans le sommaire officiel.
    // Le titre d'un omnibus ne nomme qu'une de ses lois : la fiche doit le dire.
    omnibus: (() => {
      const om = detectOmnibus(b.summary);
      return om.isOmnibus ? { parts: om.parts.length, divisions: om.divisions.length } : null;
    })(),
    // Les TEXTES (sommaire officiel + résumé IA) partent dans un fichier à part,
    // chargé à la demande — voir billTexts plus bas. Ils pesaient 1 035 Ko sur les
    // 3 Mo de la page alors qu'un visiteur en lit un ou deux.
    fullSummaryAvailable: b.fullSummaryAvailable ?? false,
    // Étape + date : la chambre et le numéro de lecture se lisent dans `stage`,
    // les recopier coûtait 25 Ko. Le détail complet reste dans data/frontend.json.
    milestones: b.milestones.map((m) => ({ stage: m.stage, date: m.date })),
    lastActivity: b.lastActivity,
    latestActivity: { fr: b.latestActivity.fr, en: b.latestActivity.en },
    url: keepUrl(b.url, derivedBillUrl(b.num, session)),
    // `divisions` (44 Ko) n'était lu par aucune page : il reste dans data/frontend.json.
  }));
  // VOTES NOMINAUX D'UN PROJET (case « Qui a voté pour, contre ou s'est abstenu », 30 oct. 2026,
  // portée de DossierQuébec). Ici seulement la tête de la case : les numéros des scrutins, du plus
  // ancien au plus récent, et le décompte du dernier. Les cartes se dessinent à l'ouverture avec
  // d-votes.js (chargé à ce moment-là) ; les noms, à l'ouverture de chaque carte.
  // Sénat : seulement les votes dont le titre porte « – <numéro> – » (rattachement net).
  const dvStage = (txt, isEn) => {
    const s = txt || '';
    let st = null;
    if (/^time allocation|^attribution de temps/i.test(s)) st = isEn ? 'Time allocation' : 'Attribution de temps';
    else if (/senate amendments|amendements du sénat/i.test(s)) st = isEn ? 'Senate amendments' : 'Amendements du Sénat';
    else if (/3rd reading|third reading|3e lecture|troisième lecture/i.test(s)) st = isEn ? '3rd reading' : '3e lecture';
    else if (/2nd reading|second reading|2e lecture|deuxième lecture/i.test(s)) st = isEn ? '2nd reading' : '2e lecture';
    else if (/report stage|étape du rapport|rapport de comité|committee report|recommittal/i.test(s)) st = isEn ? 'Report stage' : 'Étape du rapport';
    if (st && /amendment|amendement/i.test(s.replace(/senate amendments|amendements du sénat/i, ''))) st += isEn ? ' (amendment)' : ' (amendement)';
    return st;
  };
  const dvSenate = new Map();
  if (existsSync(SENATE_VOTES_PATH)) {
    const sd = read(SENATE_VOTES_PATH);
    for (const v of sd.votes) {
      if (!v.billNumber || !(` ${v.title?.en ?? ''} `).includes(` – ${v.billNumber} – `) || !(` ${v.title?.fr ?? ''} `).includes(` – ${v.billNumber} – `)) continue;
      const id = billIdByKey.get(`${sd.session}/${v.billNumber}`);
      if (id == null) continue;
      if (!dvSenate.has(id)) dvSenate.set(id, []);
      dvSenate.get(id).push(v);
    }
  }
  let dvBills = 0;
  for (const fb of frontendBills) {
    const com = resolvedVotes.filter((v) => v.billId === fb.id).sort((a, z) => a.number - z.number);
    const sen = (dvSenate.get(fb.id) ?? []).sort((a, z) => (a.date || '').localeCompare(z.date || '') || a.id - z.id);
    if (!com.length && !sen.length) continue;
    const all = [...com.map((v) => ({ v, s: 0 })), ...sen.map((v) => ({ v, s: 1 }))]
      .sort((a, z) => (a.v.date || '').localeCompare(z.v.date || '') || a.s - z.s || (a.v.number || a.v.id) - (z.v.number || z.v.id));
    const last = all[all.length - 1];
    const t = last.v.totals || {};
    const txt = (l) => last.s ? last.v.title?.[l] : last.v.description?.[l];
    fb.dv = { c: com.map((v) => v.number), y: t.yea || 0, n: t.nay || 0, t: (last.s ? t.abstention : t.paired) || 0 };
    if (sen.length) fb.dv.s = sen.map((v) => v.id);
    if (last.s) fb.dv.ls = 1;
    const fr = dvStage(txt('fr'), false), en = dvStage(txt('en'), true);
    if (fr && en) fb.dv.st = { fr, en };
    dvBills++;
  }
  console.log(`  case des votes nominaux : ${dvBills} projets`);
  // MÉMOIRES DÉPOSÉS EN COMITÉ (7 nov. 2026) : seul le NOMBRE va dans la page (fb.mb) ;
  // la liste vit dans data/bill-briefs.json (scrapers/bill-briefs.js), chargée à l'ouverture de la case.
  if (existsSync('data/bill-briefs.json')) {
    const bb = read('data/bill-briefs.json').bills || {};
    let mbBills = 0;
    for (const fb of frontendBills) {
      const n = bb[fb.id]?.briefs?.length || 0;
      if (n) { fb.mb = n; mbBills++; }
    }
    console.log(`  case des mémoires : ${mbBills} projets`);
  }
  // LOIS ET RÈGLEMENTS TOUCHÉS (7 nov. 2026) : les nombres [anglais, français] seulement (fb.lo) ;
  // la liste vit dans data/bill-laws.json (scrapers/bill-laws.js). Case affichée à partir de 2.
  if (existsSync('data/bill-laws.json')) {
    const bl = read('data/bill-laws.json').bills || {};
    let loBills = 0;
    for (const fb of frontendBills) {
      const e = bl[fb.id];
      const n = [e?.en?.length || 0, e?.fr?.length || 0];
      if (n[0] >= 2 || n[1] >= 2) { fb.lo = n; loBills++; }
    }
    console.log(`  case des lois touchées : ${loBills} projets`);
  }
  const sponsorResolved = frontendBills.filter((b) => b.sponsorParty).length;

  // TEXTES DES PROJETS — fichier séparé, chargé par le navigateur seulement quand
  // quelqu'un ouvre une fiche. Clés courtes (s / src / ai) : répétées 185 fois,
  // les noms longs coûtaient plus cher que leur lisibilité ne valait.
  const BILL_TEXTS_PATH = 'data/bill-texts.json';
  const billTexts = {};
  for (const b of billsOut) {
    const ai = aiById[String(b.id)];
    const s = b.summary ?? {};
    const entry = {};
    if (s.en || s.fr) { entry.s = { en: s.en ?? null, fr: s.fr ?? null }; entry.src = b.summarySource ?? null; }
    if (ai && (ai.en || ai.fr)) entry.ai = { en: ai.en ?? null, fr: ai.fr ?? null };
    if (Object.keys(entry).length) billTexts[b.id] = entry;
  }

  // QUI A VOTÉ POUR OU CONTRE — case sous chaque loi SANCTIONNÉE, rangée avec les
  // textes (chargée à l'ouverture d'une fiche). Vote retenu : l'appel nominal de
  // TROISIÈME LECTURE aux Communes (« 3rd reading and adoption of Bill C-x, … »),
  // rattaché par session + numéro (billId). Les amendements et sous-amendements à
  // la motion de 3e lecture sont exclus. Aucun appel nominal → v = { none: 1 }, la
  // page explique pourquoi il n'y a pas de liste. Rien n'est deviné.
  // Rangée d'un nom : [nom, code du parti, courriel ou 0, 1 si ne siège plus].
  const voteEmails = existsSync('data/depute-emails.json') ? read('data/depute-emails.json').emails : {};
  const people = votesData.people ?? {};
  const CAUCUS_CODE = { Liberal: 'LPC', Conservative: 'CPC', 'Bloc Québécois': 'BQ', NDP: 'NDP', 'Green Party': 'GPC', Independent: 'IND' };
  const rosterById = new Map(deputes.map((d) => [String(d.id), d]));
  let withList = 0, withoutList = 0, unnamed = 0;
  for (const b of billsOut) {
    if (!(b.milestones ?? []).some((m) => m.stage === 'royal_assent')) continue;
    const third = resolvedVotes.filter((v) => v.billId === b.id
      && new RegExp(`^3rd reading and adoption of Bill ${b.num},`).test(v.description?.en ?? '')
      && !/\((sub)?amendment\)\)?\s*$/i.test(v.description.en))
      .sort((a, z) => a.number - z.number);
    const entry = billTexts[b.id] ?? (billTexts[b.id] = {});
    if (!third.length) { entry.v = { none: 1 }; withoutList++; continue; }
    withList++;
    entry.v = { votes: third.map((v) => {
      const rows = { yea: [], nay: [], paired: [] };
      for (const pid in v.ballots) {
        const cur = rosterById.get(pid);
        let row;
        if (cur) row = [cur.name, (cur.party && cur.party.code) || 'IND', voteEmails[pid] || 0, 0];
        else if (people[pid]) row = [people[pid].name, CAUCUS_CODE[people[pid].caucus] || 'IND', 0, 1];
        else { unnamed++; continue; } // nom introuvable : on ne l'invente pas
        rows[v.ballots[pid]].push(row);
      }
      for (const k in rows) rows[k].sort((a, z) => a[0].localeCompare(z[0], 'fr'));
      // Projet scindé (C-5 : « (Part 1) », « (Part 2) ») : chaque vote porte sa partie.
      const part = (s) => { const m = (s || '').match(/\(((?:Part|Partie)\s+\d+)\)\s*$/); return m ? m[1] : null; };
      const out = { n: v.number, d: v.date, url: v.url, yea: rows.yea, nay: rows.nay };
      if (rows.paired.length) out.paired = rows.paired;
      const pe = part(v.description.en), pf = part(v.description.fr);
      if (pe || pf) out.part = { en: pe, fr: pf };
      return out;
    }) };
  }
  console.log(`  votes de 3e lecture des lois sanctionnées : ${withList} avec liste, ${withoutList} sans appel nominal${unnamed ? ` (⚠ ${unnamed} votant·e·s sans nom, omis)` : ''}`);
  writeFileSync(BILL_TEXTS_PATH, JSON.stringify(billTexts));

  // Courriels officiels (scrapers/depute-emails.js) — joints par PersonId.
  const EMAILS_PATH = 'data/depute-emails.json';
  const emailById = existsSync(EMAILS_PATH) ? read(EMAILS_PATH).emails : {};
  // Nombre de mandats (scrapers/mandats.js, relancé à la main après une élection) — joint par PersonId.
  const MANDATS_PATH = 'data/mandats.json';
  const mandatsById = existsSync(MANDATS_PATH) ? read(MANDATS_PATH).mandats : {};
  // Pages Wikipédia (scrapers/wikipedia.js) — joint par PersonId : { fr, en }.
  const WIKI_PATH = 'data/wikipedia.json';
  const wikiById = existsSync(WIKI_PATH) ? read(WIKI_PATH).liens : {};

  // Historique par législature (data/presences-par-legislature.json) : la
  // législature en cours est réécrite à chaque passage, les précédentes restent
  // figées. Chaque entrée : { cast, eligible, pl } (pl = projets parrainés).
  const HIST_PATH = 'data/presences-par-legislature.json';
  const legCourante = String(session || '').split('-')[0] || null;
  const hist = existsSync(HIST_PATH) ? read(HIST_PATH) : { legislatures: {} };
  if (!hist.legislatures) hist.legislatures = {};
  if (legCourante) {
    const plParPid = new Map();
    for (const b of bills) {
      if (b.sponsorPersonId == null || String(b.parliament) !== legCourante) continue;
      const k = String(b.sponsorPersonId);
      plParPid.set(k, (plParPid.get(k) || 0) + 1);
    }
    const courante = {};
    for (const d of deputesOut) {
      const vr = d.votingRecord;
      courante[d.id] = { cast: vr.cast, eligible: vr.eligible, pl: plParPid.get(String(d.id)) || 0 };
    }
    hist.courante = Number(legCourante);
    hist.legislatures[legCourante] = courante;
    writeFileSync(HIST_PATH, JSON.stringify(hist, null, 1) + '\n');
  }
  // Par député·e : [[législature, votes, admissibles, PL], ...], la plus récente d'abord.
  const legsDe = (pid) => Object.keys(hist.legislatures)
    .map(Number).sort((a, z) => z - a)
    .map((n) => { const r = hist.legislatures[n][pid]; return r ? [n, r.cast, r.eligible, r.pl] : null; })
    .filter(Boolean);

  // Députés prêts pour le rendu (roster fédéral + bilan de votes précalculé).
  const frontendDeputes = deputesOut.map((d) => ({
    legs: legsDe(d.id),
    id: d.id,
    email: emailById[d.id] ?? null,
    name: d.name,
    honorific: d.honorific,
    party: d.party,
    constituency: d.constituency,
    province: d.province,
    memberSince: d.memberSince,
    mandats: mandatsById[d.id]?.n ?? null,
    wiki: wikiById[d.id] ?? null,
    url: keepUrl(d.url, derivedMemberUrl(d.id)),
    votingRecord: d.votingRecord,
  }));

  // Scrutins prêts pour le rendu (résultat, totaux, décompte par parti, lien projet).
  // Les noms partent dans data/votes/c-<numéro>.json (chargé au clic).
  const partyOfPid = new Map(deputesOut.map((d) => [String(d.id), (d.party && d.party.code) || 'IND']));
  const nameOfPid = new Map(deputesOut.map((d) => [String(d.id), d.name]));
  const frontendVotes = resolvedVotes.map((v) => {
    const per = {};
    const names = { yea: [], nay: [], third: [] };
    for (const pid in v.ballots) {
      const raw = v.ballots[pid];
      const g = raw === 'yea' ? 'yea' : raw === 'nay' ? 'nay' : 'third';
      const code = partyOfPid.get(pid) || CAUCUS_CODE[votesData.people?.[pid]?.caucus] || 'IND';
      (per[code] = per[code] || { yea: 0, nay: 0, third: 0 })[g]++;
      // m = courriel (député·e en poste), f = ne siège plus : les ✉ / ⧉ de la case des votes d'un projet.
      const row = { n: nameOfPid.get(pid) || (votesData.people?.[pid]?.name) || '#' + pid, c: code };
      if (!nameOfPid.has(pid)) row.f = 1;
      else if (voteEmails[pid]) row.m = voteEmails[pid];
      names[g].push(row);
    }
    writeBallots('c-' + v.number, names);
    return {
      number: v.number,
      date: v.date,
      description: v.description,
      result: v.result,
      passed: v.passed,
      totals: v.totals,
      billNumber: v.billNumber,
      billId: v.billId,
      url: keepUrl(v.url, derivedVoteUrl(v.number, session)),
      per,
    };
  });

  const stamp = new Date().toISOString();
  let html = readFileSync(HTML_PATH, 'utf-8');
  html = injectSession(html, session);
  // Étiquettes répétées -> dictionnaire (voir dictify). À faire AVANT l'injection.
  dictify(frontendBills, 'type', 'types');
  dictify(frontendBills, 'latestActivity', 'activities');
  dictify(frontendBills, 'sponsorParty', 'parties');
  dictify(frontendDeputes, 'party', 'parties');
  dictify(frontendDeputes, 'province', 'provinces');
  // Les gros jeux ne vont plus dans le noyau : chacun part dans le fichier de son
  // onglet, chargé quand on l'ouvre (voir writeViewData plus bas).
  viewData.bills.bills = frontendBills;
  viewData.people.deputes = frontendDeputes;
  viewData.votes.votes = frontendVotes;

  /* PROMESSES — data/promises.json, saisi à la main (choisir une promesse est un
     acte éditorial) et vérifié par scripts/verifier-promesses.mjs : chaque
     citation doit exister mot pour mot dans la plateforme du parti, chaque preuve
     dans le sommaire officiel du projet de loi.
     On ne porte ICI que la promesse et sa preuve. Le titre du projet, son étape,
     sa date de sanction et son adresse officielle NE SONT PAS recopiés : la page
     les lit dans `bills`, qui est rafraîchi chaque nuit. Un projet qui avance
     change donc tout seul sur la page des promesses — et il n'existe aucune
     version figée qui pourrait le contredire. */
  const PROMISES_PATH = 'data/promises.json';
  if (existsSync(PROMISES_PATH)) {
    const prom = read(PROMISES_PATH);
    viewData.promesses.promises = prom.promises || [];
    const { promises: _, ...info } = prom;
    viewData.promesses.promisesInfo = info;
    console.log(`  promesses : ${(prom.promises || []).length} engagement(s) · ${(prom.promises || []).filter((p) => (p.actions || []).length).length} relié(s) à un projet de loi`);
  }
  // Ministres : fichier séparé (scrapers/ministers.js) — injecté s'il existe.
  if (existsSync(MINISTERS_PATH)) {
    const ministers = read(MINISTERS_PATH).ministers;
    html = injectBlock(html, MIN_START_MARKER, MIN_END_MARKER, 'ministers', ministers, stamp);
  }
  // Pétitions : fichier séparé (scrapers/petitions.js) — injecté s'il existe.
  if (existsSync(PETITIONS_PATH)) {
    const petitions = read(PETITIONS_PATH).petitions;
    html = injectBlock(html, PET_START_MARKER, PET_END_MARKER, 'petitions', petitions, stamp);
  }

  // Lobbying déclaré par projet de loi (scrapers/lobbying.js) — injecté s'il existe.
  // Alimenté par une archive téléchargée à la main (voir l'en-tête du scraper) :
  // le fichier survit aux rafraîchissements où l'archive n'a pas été mise à jour.
  const LOBBYING_PATH = 'data/lobbying.json';
  if (existsSync(LOBBYING_PATH)) {
    const lobbying = read(LOBBYING_PATH);
    // Il accompagne les projets : c'est la même page qui l'affiche.
    viewData.bills.lobbying = { updatedAt: lobbying.scrapedAt, bills: lobbying.bills };
  }

  // Calendrier des séances de la Chambre (scrapers/house-calendar.js) — injecté s'il existe.
  if (existsSync(CALENDAR_PATH)) {
    const sittingDays = read(CALENDAR_PATH).sittingDays;
    html = injectBlock(html, SIT_START_MARKER, SIT_END_MARKER, 'sittingDays', sittingDays, stamp);
  }

  // Titulaires à forte rotation (scrapers/officeholders.js) — noms validés qui
  // REMPLACENT les noms codés en dur du lexique ; sinon on garde le codé en dur.
  const OFFICEHOLDERS_PATH = 'data/officeholders.json';
  if (existsSync(OFFICEHOLDERS_PATH)) {
    const officeholders = read(OFFICEHOLDERS_PATH).officeholders;
    html = injectBlock(html, '/* OFFICEHOLDERS_DATA_START', '/* OFFICEHOLDERS_DATA_END */', 'officeholderNames', officeholders, stamp);
  }

  // Sénat : roster + votes nominatifs (fichiers séparés) — injectés s'ils existent.
  let senateStats = null;
  if (existsSync(SENATORS_PATH) && existsSync(SENATE_VOTES_PATH)) {
    const senators = read(SENATORS_PATH).senators;
    const senateVotesData = read(SENATE_VOTES_PATH);
    const senateSession = senateVotesData.session;
    const senateVotes = senateVotesData.votes;

    // Jointure bulletin → fiche (le Sénat n'expose pas ici d'identifiant stable
    // comme le PersonId des Communes). D'abord le nom complet normalisé, puis un
    // repli sur « nom + 1er prénom » qui tolère un 2e prénom ou des post-nominaux
    // présents d'un seul côté — et seulement si ce repli est SANS ambiguïté.
    const exactBySlug = new Map();
    const looseCount = new Map();
    const looseBySlug = new Map();
    const looseKey = (last, first) => normName(`${last}${(first || '').split(/\s+/)[0]}`);
    for (const s of senators) {
      exactBySlug.set(normName(`${s.lastName}${s.firstName}`), s.slug);
      const lk = looseKey(s.lastName, s.firstName);
      looseCount.set(lk, (looseCount.get(lk) || 0) + 1);
      looseBySlug.set(lk, s.slug);
    }
    const slugForBallot = (name) => {
      const exact = exactBySlug.get(normName(name));
      if (exact) return exact;
      const [last = '', first = ''] = name.split(',').map((p) => p.trim());
      const lk = looseKey(last, first);
      return looseCount.get(lk) === 1 ? looseBySlug.get(lk) : null;
    };

    const resolvedSenateVotes = senateVotes.map((v) => ({
      ...v,
      billId: v.billNumber ? billIdByKey.get(`${senateSession}/${v.billNumber}`) ?? null : null,
      ballots: v.ballots.map((b) => ({ ...b, slug: slugForBallot(b.name) })),
    }));

    // Bilan de votes par sénateur·rice : dénominateur = scrutins tenus depuis sa
    // nomination (on ne pénalise pas pour des votes d'avant son arrivée).
    const mineBySlug = new Map();
    for (const v of resolvedSenateVotes)
      for (const b of v.ballots)
        if (b.slug) {
          if (!mineBySlug.has(b.slug)) mineBySlug.set(b.slug, new Map());
          mineBySlug.get(b.slug).set(v.id, b.vote);
        }
    const senatorsOut = senators.map((s) => {
      let eligible = 0;
      const tally = { yea: 0, nay: 0, abstention: 0 };
      const mine = mineBySlug.get(s.slug);
      for (const v of resolvedSenateVotes) {
        if (s.appointedOn && v.date && v.date < s.appointedOn) continue;
        eligible++;
        const vote = mine ? mine.get(v.id) : undefined;
        if (vote) tally[vote]++;
      }
      const cast = tally.yea + tally.nay + tally.abstention;
      return {
        ...s,
        votingRecord: {
          eligible,
          cast,
          ...tally,
          absent: eligible - cast,
          participationRate: eligible ? Number((cast / eligible).toFixed(3)) : null,
        },
      };
    });

    // Bulletins sans fiche = ancien·ne·s sénateur·rice·s (parti·e·s depuis leur vote).
    const formerSenators = new Set();
    for (const v of resolvedSenateVotes) for (const b of v.ballots) if (!b.slug) formerSenators.add(normName(b.name));

    const frontendSenators = senatorsOut.map((s) => ({
      slug: s.slug,
      name: s.name,
      lastName: s.lastName,
      group: s.group,
      province: s.province,
      appointedOn: s.appointedOn,
      retirementOn: s.retirementOn,
      appointedBy: s.appointedBy,
      url: keepUrl(s.url, derivedSenatorUrl(s.slug)),
      votingRecord: s.votingRecord,
    }));
    // Comme aux Communes : décompte par groupe ici, noms dans data/votes/s-<id>.json.
    const groupOfSlug = new Map(senatorsOut.map((s) => [s.slug, s.group && s.group.code]));
    const nameOfSlug = new Map(senatorsOut.map((s) => [s.slug, s.name]));
    const frontendSenateVotes = resolvedSenateVotes.map((v) => {
      const per = {};
      const names = { yea: [], nay: [], third: [] };
      for (const b of v.ballots) {
        const g = b.vote === 'yea' ? 'yea' : b.vote === 'nay' ? 'nay' : 'third';
        const code = (b.slug && groupOfSlug.get(b.slug)) || b.affiliation || '—';
        (per[code] = per[code] || { yea: 0, nay: 0, third: 0 })[g]++;
        names[g].push({ n: (b.slug && nameOfSlug.get(b.slug)) || b.name, c: code });
      }
      writeBallots('s-' + v.id, names);
      return {
        id: v.id,
        date: v.date,
        title: v.title,
        billNumber: v.billNumber,
        billId: v.billId,
        totals: v.totals,
        result: v.result,
        passed: v.passed,
        url: v.url,
        per,
      };
    });

    dictify(frontendSenators, 'group', 'groups');
    dictify(frontendSenators, 'province', 'senateProvinces');
    dictify(frontendSenators, 'appointedBy', 'appointers');
    viewData.people.senators = frontendSenators;
    viewData.votes.senateVotes = frontendSenateVotes;

    senateStats = {
      senators: frontendSenators.length,
      votes: frontendSenateVotes.length,
      linked: resolvedSenateVotes.filter((v) => v.billId != null).length,
      former: formerSenators.size,
    };
  }

  // Le dictionnaire s'écrit en dernier : il s'est rempli au fil des blocs. Si une
  // chambre n'a pas été régénérée (source en panne), ses données restent celles du
  // tour précédent : on garde donc les entrées de dictionnaire qu'elles utilisent.
  const previous = /const DICTS = (\{[\s\S]*?\});\r?\n\/\* DICTS_DATA_END/.exec(html);
  if (previous) {
    try {
      const old = JSON.parse(previous[1]);
      for (const k in old) if (!DICTS[k]) DICTS[k] = old[k];
    } catch { /* premier passage : bloc vide */ }
  }
  html = injectBlock(html, DICT_START_MARKER, DICT_END_MARKER, 'DICTS', DICTS, stamp);
  // Les comptes restent dans le noyau : les titres des pages les affichent même
  // quand l'onglet correspondant n'est pas chargé (« 187 projets de loi »).
  html = injectBlock(html, COUNTS_START_MARKER, COUNTS_END_MARKER, 'COUNTS', {
    bills: (viewData.bills.bills || []).length,
    deputes: (viewData.people.deputes || []).length,
    senators: (viewData.people.senators || []).length,
    votes: (viewData.votes.votes || []).length,
    senateVotes: (viewData.votes.senateVotes || []).length,
  }, stamp);
  const viewFiles = writeViewData(stamp);
  writeFileSync(HTML_PATH, html);
  const ballotsRemoved = pruneBallots();

  // ⚠️ Plus de sitemap ici : ce bloc le réécrivait chaque nuit avec UNE seule
  // URL (apex), effaçant les 12 pages FR/EN. C'est build-section-pages.js qui
  // l'écrit désormais, depuis la même liste que les pages qu'il génère.

  console.log(`Fusion écrite dans ${OUT_PATH}`);
  console.log(`  ${frontendBills.length} projets · ${frontendDeputes.length} députés · ${frontendVotes.length} scrutins injectés dans ${HTML_PATH}`);
  console.log(`  ${billsOut.length} projets · ${deputesOut.length} députés · ${resolvedVotes.length} scrutins`);
  console.log(`  scrutins reliés à un projet : ${out.meta.votesLinkedToBill}`);
  console.log(`  parti du parrain résolu : ${sponsorResolved}/${frontendBills.length} projets`);
  console.log(`  textes des projets : ${Object.keys(billTexts).length} entrées dans ${BILL_TEXTS_PATH} (${(statSync(BILL_TEXTS_PATH).size / 1024).toFixed(0)} Ko, chargé à la demande)`);
  console.log(`  ancien·ne·s député·e·s présent·e·s dans les votes : ${formerVoterIds.size}`);
  console.log(`  adresses officielles déduites de l'identifiant${urlsKept ? ` · ${urlsKept} gardée(s) en donnée (déduction ≠ source)` : ' (toutes)'}`);
  console.log(`  données par onglet : ${viewFiles.join(' · ')}`);
  console.log(`  listes nominatives : ${ballotFiles.size} fichiers dans ${BALLOTS_DIR}/ (chargés au clic)${ballotsRemoved ? ` · ${ballotsRemoved} supprimé(s)` : ''}`);
  if (unresolved.length) {
    console.log(`  ⚠ ${unresolved.length} vote(s) avec projet non résolu : ${unresolved.map((v) => `#${v.number}→${v.billNumber}`).join(', ')}`);
  }
  if (senateStats) {
    console.log(`  Sénat : ${senateStats.senators} sénateur·rice·s · ${senateStats.votes} votes (${senateStats.linked} reliés à un projet) injectés`);
    if (senateStats.former) console.log(`  ⚠ ${senateStats.former} nom(s) de bulletin sans fiche au roster (ancien·ne·s sénateur·rice·s)`);
  }
}

main();
// Archives : copie de la législature en direct (data/archives/<n>/), après l'écriture des données.
archiveLegislature();
