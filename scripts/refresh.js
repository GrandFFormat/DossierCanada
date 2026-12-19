// Rafraîchissement TOLÉRANT des données fédérales.
//
// Remplace l'ancienne chaîne « scrape:a && scrape:b && … » qui s'arrêtait au
// PREMIER échec (un seul scraper bloqué faisait rater toute la mise à jour — cf.
// le 403 de LEGISinfo du 2026-08-09). Ici, chaque scraper est lancé à tour de
// rôle : s'il échoue (source bloquée, panne réseau…), on le note et on CONTINUE.
// Le scraper en échec garde simplement ses données de la veille (son data/*.json
// n'est pas réécrit), et le build assemble le site avec les données disponibles.
//
// Politique de sortie :
//   - Un scraper qui échoue N'ARRÊTE PAS la chaîne (données partielles = publiables).
//   - Un build qui échoue EST fatal : on ne publie pas un site cassé (exit 1).
//   - Le pré-rendu (SEO) est tolérant : en échec, les pages gardent celui de la
//     veille ; il est signalé comme un scraper en échec (alerte, pas de blocage).
//   - En CI, on écrit deux sorties dans $GITHUB_OUTPUT (builds_ok, failed) : le
//     workflow committe les données fraîches si builds_ok, PUIS échoue le run si
//     « failed » n'est pas vide, pour envoyer l'alerte courriel (voir refresh.yml).
//
// Lancé par « npm run refresh » (en local comme dans GitHub Actions).
import { execSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';

// Ordre d'exécution des scrapers. Chacun écrit son propre data/*.json à la fin ;
// ils sont indépendants (bill-summaries / bill-ai-summaries lisent bills.json, qui
// existe toujours — au pire dans sa version de la veille).
const SCRAPERS = [
  'scrape:bills',
  'scrape:bill-summaries',
  // Mémoires déposés en comité (Communes, GetBriefs) : cache, ~1,2 s entre requêtes.
  'scrape:bill-briefs',
  // Lois et règlements touchés (XML de première lecture, parl.ca) : cache permanent par projet.
  'scrape:bill-laws',
  'scrape:bill-ai-summaries',
  // « En bref » : une phrase par projet, tirée du résumé. Après lui, donc ; seulement les nouveaux.
  'scrape:bill-enbref',
  // Réunions de comité sur un projet de loi, résumées par Haiku depuis les Témoignages (≈ 4 ¢ la réunion).
  // 'scrape:debats' : retiré le 26 nov. 2026, la Chambre répond 403 aux serveurs de GitHub.
  // Il roule depuis le PC de Martin (scripts/debats-local.cmd, tâche planifiée « DossierCanada comités »).
  'scrape:deputes',
  'scrape:depute-emails',
  'scrape:votes',
  'scrape:ministers',
  'scrape:petitions',
  'scrape:senators',
  'scrape:senate-votes',
  'scrape:house-calendar',
  'scrape:officeholders',
  // Lobbying : lit une archive téléchargée à la main (data/source/, non versionnée).
  // En CI l'archive est absente → le scraper sort proprement sans rien réécrire, et
  // data/lobbying.json (versionné) continue d'alimenter le site.
  'scrape:lobbying',
];
// Assemblage du site à partir des data/*.json — critique : un échec ici est fatal.
const BUILDS = ['build:frontend', 'build:pages', 'build:bills', 'build:ministres'];
// Pré-rendu du contenu visible sans JavaScript (Chromium sans tête). Tolérant.
const PRERENDER = 'build:prerender';

function run(script) {
  console.log(`\n=== ${script} ===`);
  execSync(`npm run ${script}`, { stdio: 'inherit' });
}

const failedScrapers = [];
for (const s of SCRAPERS) {
  try {
    run(s);
  } catch {
    failedScrapers.push(s.replace(/^scrape:/, ''));
    console.error(`⚠ ${s} a échoué — on garde ses données précédentes et on continue.`);
  }
}

// PÉREMPTION DU LOBBYING — le seul jeu de données que la machine ne peut pas
// rafraîchir seule (l'hôte du registre bloque l'accès automatisé, l'archive est
// téléchargée à la main). Le scraper sort donc en code 0 sans rien faire : sans
// ce contrôle, les données vieilliraient en silence et personne ne le saurait.
// Le Commissariat republie environ tous les mois ; 40 jours laisse de la marge.
const LOBBY_MAX_DAYS = 40;
try {
  const lob = JSON.parse(readFileSync('data/lobbying.json', 'utf-8'));
  const days = Math.floor((Date.now() - new Date(lob.scrapedAt)) / 86400000);
  console.log(`\n  lobbying : données de ${days} jour(s)`);
  if (days > LOBBY_MAX_DAYS) {
    failedScrapers.push(`lobbying (données de ${days} j — retélécharger l'archive du registre)`);
    console.error(`⚠ Lobbying périmé : ${days} jours. Voir l'en-tête de scrapers/lobbying.js.`);
  }
} catch {
  console.warn('  lobbying : data/lobbying.json illisible ou absent — contrôle de fraîcheur sauté.');
}

// EN CI : les scrapers prennent ~10 min. Si quelqu'un pousse sur main pendant ce temps
// (2026-09-22 : deux commits pendant le run), on construisait sur l'ancienne version
// du site et le push final était refusé — la journée de données était perdue. On
// récupère donc main AVANT de construire ; les données fraîches (non committées) sont
// mises de côté puis réappliquées (--autostash). En cas d'échec, on construit quand
// même sur la version du début : le push final réessaiera (voir refresh.yml).
if (process.env.GITHUB_ACTIONS) {
  const bot = 'github-actions[bot]', botMail = '41898282+github-actions[bot]@users.noreply.github.com';
  try {
    execSync('git pull --rebase --autostash origin main', {
      stdio: 'inherit',
      env: { ...process.env, GIT_AUTHOR_NAME: bot, GIT_AUTHOR_EMAIL: botMail, GIT_COMMITTER_NAME: bot, GIT_COMMITTER_EMAIL: botMail },
    });
  } catch {
    console.error('⚠ git pull avant le build impossible — on construit sur la version du début du run.');
  }
}

let buildsOk = true;
for (const b of BUILDS) {
  try {
    run(b);
  } catch {
    buildsOk = false;
    console.error(`✖ ${b} a échoué — build interrompu, rien ne sera publié.`);
    break; // si build:frontend casse, inutile de tenter build:pages
  }
}

if (buildsOk) {
  try {
    run(PRERENDER);
  } catch {
    failedScrapers.push('prerender (pages publiées avec le pré-rendu précédent)');
    console.error(`⚠ ${PRERENDER} a échoué — les pages gardent leur pré-rendu précédent.`);
  }
}

console.log('\n──────── Résumé du rafraîchissement ────────');
console.log(`  scrapers en échec : ${failedScrapers.length ? failedScrapers.join(', ') : 'aucun'}`);
console.log(`  build            : ${buildsOk ? 'OK' : 'ÉCHEC'}`);

// Sorties pour GitHub Actions (ignorées en local, où $GITHUB_OUTPUT n'existe pas).
if (process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, `builds_ok=${buildsOk}\n`);
  appendFileSync(process.env.GITHUB_OUTPUT, `failed=${failedScrapers.join(',')}\n`);
}

// Fatal UNIQUEMENT si le build a cassé. Un scraper raté ne fait pas échouer ce
// process (sinon l'étape de commit serait sautée et on ne publierait pas les
// données fraîches des autres) : c'est le workflow qui transforme « failed » en
// échec de run pour l'alerte.
process.exit(buildsOk ? 0 : 1);
