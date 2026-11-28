// Client minimal de l'API publique Chess.com (aucune authentification requise).
// Documentation : https://www.chess.com/news/view/published-data-api
//
// Meme logique et memes colonnes que lichess.js, pour que les deux plateformes
// se lisent de la meme facon. Chess.com publie les parties par archive
// mensuelle : on ne telecharge que les mois couverts par la periode demandee.

const API_BASE = 'https://api.chess.com/pub';
const USERNAME = process.env.CHESSCOM_USERNAME || '';
const TIMEZONE = process.env.LICHESS_TIMEZONE || 'Europe/Paris';
// Chess.com refuse les requetes sans User-Agent identifiable.
const USER_AGENT = 'whoop-mcp (serveur MCP personnel)';

function resolve(joueur) {
  const name = typeof joueur === 'string' ? joueur.trim() : '';
  const user = name || USERNAME;
  if (!user) {
    throw new Error('Aucun pseudo Chess.com : passe "joueur", ou definis CHESSCOM_USERNAME.');
  }
  return user.toLowerCase();
}

function toMs(value, { endOfDay = false } = {}) {
  if (value === undefined || value === null || value === '') return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return Date.parse(endOfDay ? `${value}T23:59:59.999Z` : `${value}T00:00:00.000Z`);
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new Error(`Date illisible : ${value}. Utilise AAAA-MM-JJ ou un ISO 8601 complet.`);
  }
  return ms;
}

async function getJson(path) {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
  });
  const text = await res.text();
  if (res.status === 404) throw new Error(`Chess.com : pseudo introuvable (${path}).`);
  if (!res.ok) throw new Error(`Chess.com ${res.status} sur ${path} : ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

const partsFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function localParts(ms) {
  const parts = {};
  for (const part of partsFormatter.formatToParts(new Date(ms))) parts[part.type] = part.value;
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`,
    hour: Number(parts.hour),
  };
}

// Chess.com ne donne pas "gagnee / nulle / perdue" directement : le gagnant
// porte "win", et le perdant porte la raison de sa defaite.
const NULLES = new Set(['agreed', 'repetition', 'stalemate', 'insufficient', '50move', 'timevsinsufficient']);

function resultat(mine, theirs) {
  if (mine === 'win') return 'G';
  if (NULLES.has(mine) || NULLES.has(theirs)) return 'N';
  return 'P';
}

function coupsDuPgn(pgn) {
  if (!pgn) return 0;
  const corps = pgn.split(/\n\s*\n/).pop() || '';
  const numeros = corps.match(/(\d+)\.(?!\.)/g);
  if (!numeros) return 0;
  return Number(numeros[numeros.length - 1].replace('.', '')) || 0;
}

function ouvertureDuPgn(pgn) {
  const m = (pgn || '').match(/openings\/([A-Za-z0-9-]+)/);
  if (!m) return '';
  return m[1].replace(/-/g, ' ').replace(/\s+\d.*$/, '').trim();
}

function compact(game, me, cutoffHour) {
  const isWhite = (game.white?.username || '').toLowerCase() === me;
  const mine = isWhite ? game.white : game.black;
  const theirs = isWhite ? game.black : game.white;
  // Chess.com date la partie a sa fin ; Lichess la date a son debut.
  const ms = (game.end_time || 0) * 1000;
  const local = localParts(ms);
  const day = localParts(ms - cutoffHour * 3_600_000).date;
  return {
    id: (game.url || '').split('/').pop() || '',
    date: local.date,
    heure: local.time,
    heure_num: local.hour,
    jour: day,
    cadence: game.time_class || '',
    variante: game.rules === 'chess' ? 'standard' : game.rules || '',
    temps: game.time_control || '',
    classee: game.rated ? 1 : 0,
    couleur: isWhite ? 'B' : 'N',
    resultat: resultat(mine?.result, theirs?.result),
    elo: mine?.rating ?? null,
    elo_adv: theirs?.rating ?? null,
    diff: null, // calcule plus bas, Chess.com ne le fournit pas par partie
    fin: mine?.result === 'win' ? theirs?.result || 'win' : mine?.result || '',
    coups: coupsDuPgn(game.pgn),
    eco: '',
    ouverture: ouvertureDuPgn(game.pgn),
    pendule: null,
    pendule_adv: null,
    precision: isWhite ? game.accuracies?.white ?? null : game.accuracies?.black ?? null,
    gaffes: null,
  };
}

// La variation de classement se deduit de la partie classee precedente dans la
// meme cadence, ce qui est exact des que la periode demandee est continue.
function remplirDiff(games) {
  const precedent = new Map();
  for (const g of games) {
    if (!g.classee || g.elo === null) continue;
    const p = precedent.get(g.cadence);
    g.diff = p === undefined ? null : g.elo - p;
    precedent.set(g.cadence, g.elo);
  }
  return games;
}

function moisEntre(debutMs, finMs) {
  const out = [];
  const d = new Date(debutMs);
  const curseur = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
  const fin = new Date(finMs);
  while (curseur.getTime() <= fin.getTime()) {
    out.push([curseur.getUTCFullYear(), String(curseur.getUTCMonth() + 1).padStart(2, '0')]);
    curseur.setUTCMonth(curseur.getUTCMonth() + 1);
  }
  return out;
}

async function lireParties({ start, end, max, perfType, rated, cutoffHour = 5, joueur }) {
  const me = resolve(joueur);
  const debut = toMs(start) ?? Date.now() - 7 * 86_400_000;
  const fin = toMs(end, { endOfDay: true }) ?? Date.now();
  const cadences = perfType
    ? new Set(perfType.split(',').map((c) => c.trim().toLowerCase()).filter(Boolean))
    : null;

  let games = [];
  for (const [annee, mois] of moisEntre(debut, fin)) {
    let archive;
    try {
      archive = await getJson(`/player/${encodeURIComponent(me)}/games/${annee}/${mois}`);
    } catch (error) {
      if (String(error.message).includes('404')) continue;
      throw error;
    }
    for (const game of archive?.games || []) {
      const ms = (game.end_time || 0) * 1000;
      if (ms < debut || ms > fin) continue;
      const ligne = compact(game, me, cutoffHour);
      if (cadences && !cadences.has(ligne.cadence)) continue;
      if (rated !== undefined && Boolean(ligne.classee) !== Boolean(rated)) continue;
      games.push(ligne);
    }
  }
  games.sort((a, b) => (a.date + a.heure).localeCompare(b.date + b.heure));
  remplirDiff(games);
  let tronque = false;
  if (max && games.length > max) {
    games = games.slice(0, max);
    tronque = true;
  }
  const last = games[games.length - 1];
  return {
    me,
    games,
    tronque,
    resume: tronque && last ? `${last.date}T${last.heure}:00` : null,
    lastId: last?.id ?? null,
  };
}

const COLUMNS = [
  'id', 'jour', 'date', 'heure', 'cadence', 'temps', 'classee', 'couleur', 'resultat',
  'elo', 'elo_adv', 'diff', 'fin', 'coups', 'eco', 'ouverture', 'precision',
];

function toTsv(games) {
  const lines = [COLUMNS.join('\t')];
  for (const game of games) {
    lines.push(COLUMNS.map((k) => (game[k] === null || game[k] === undefined ? '' : game[k])).join('\t'));
  }
  return lines.join('\n');
}

function aggregateByDay(games) {
  const days = new Map();
  for (const game of games) {
    if (game.variante !== 'standard') continue;
    let day = days.get(game.jour);
    if (!day) {
      day = { jour: game.jour, parties: 0, G: 0, N: 0, P: 0, diff: 0, classees: 0, cadences: {}, heures: [], precisions: [] };
      days.set(game.jour, day);
    }
    day.parties += 1;
    day[game.resultat] += 1;
    if (game.classee) {
      day.classees += 1;
      day.diff += game.diff || 0;
    }
    const speed = (day.cadences[game.cadence] ||= { parties: 0, G: 0, N: 0, P: 0, diff: 0, elo_fin: null });
    speed.parties += 1;
    speed[game.resultat] += 1;
    if (game.classee) {
      speed.diff += game.diff || 0;
      if (game.elo !== null) speed.elo_fin = game.elo;
    }
    day.heures.push(game.heure_num);
    if (game.precision !== null) day.precisions.push(game.precision);
  }
  return [...days.values()].map((day) => {
    const { heures, precisions, ...rest } = day;
    return {
      ...rest,
      score_pct: Math.round((100 * (day.G + day.N / 2)) / day.parties),
      premiere_heure: Math.min(...heures),
      derniere_heure: Math.max(...heures),
      precision_moy: precisions.length
        ? Math.round(precisions.reduce((a, b) => a + b, 0) / precisions.length)
        : null,
    };
  });
}

export const chesscom = {
  profile: (joueur) => getJson(`/player/${encodeURIComponent(resolve(joueur))}`),
  stats: (joueur) => getJson(`/player/${encodeURIComponent(resolve(joueur))}/stats`),
  async games(options) {
    const { me, games, tronque, resume, lastId } = await lireParties(options);
    return { joueur: me, total: games.length, tronque, reprendre_a_partir_de: resume, derniere_id: lastId, tsv: toTsv(games) };
  },
  async daily(options) {
    const { me, games, tronque, resume } = await lireParties(options);
    return { joueur: me, parties_lues: games.length, tronque, reprendre_a_partir_de: resume, jours: aggregateByDay(games) };
  },
};

export const _internals = { compact, resultat, coupsDuPgn, ouvertureDuPgn, moisEntre, aggregateByDay, toTsv };
