// Definition du serveur MCP et des outils de lecture Whoop et Lichess.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { whoop, toIso, daysAgoIso } from './whoop.js';
import { status as tokenStatus, NeedsAuthorization } from './tokens.js';
import { lichess, lichessUsername } from './lichess.js';
import { chesscom } from './chesscom.js';

const rangeSchema = {
  start: z
    .string()
    .optional()
    .describe('Debut de periode, AAAA-MM-JJ ou ISO 8601. Par defaut : il y a 7 jours.'),
  end: z
    .string()
    .optional()
    .describe('Fin de periode, AAAA-MM-JJ ou ISO 8601. Par defaut : maintenant.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe('Nombre maximum d\'enregistrements a renvoyer (defaut 25, plafond 200).'),
};

function parseRange(args, defaultDays = 7) {
  return {
    start: args?.start ? toIso(args.start) : daysAgoIso(defaultDays),
    end: args?.end ? toIso(args.end, { endOfDay: true }) : undefined,
    limit: args?.limit,
  };
}

function ok(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

function fail(error) {
  const hint =
    error instanceof NeedsAuthorization
      ? error.message
      : `Erreur lors de l'appel : ${error.message}`;
  return { isError: true, content: [{ type: 'text', text: hint }] };
}

function guard(handler) {
  return async (args) => {
    try {
      return await handler(args || {});
    } catch (error) {
      return fail(error);
    }
  };
}

export function createServer() {
  const server = new McpServer(
    { name: 'whoop', version: '1.0.0' },
    {
      instructions:
        'Donnees Whoop personnelles en lecture seule : recuperation, sommeil, cycles et strain, ' +
        'entrainements, profil et mesures corporelles. Les dates acceptent AAAA-MM-JJ. ' +
        'Un cycle Whoop est une journee physiologique, qui ne commence pas a minuit. ' +
        'Le serveur expose aussi les parties d\'echecs Lichess du meme joueur (outils lichess_*), ' +
        'avec un champ "jour" aligne sur la journee Whoop (une partie jouee apres minuit compte pour la veille).',
    },
  );

  const readOnly = { readOnlyHint: true, openWorldHint: true };

  server.registerTool(
    'whoop_today',
    {
      title: 'Point du jour',
      description:
        'Synthese du jour : derniere recuperation, dernier sommeil et cycle en cours (strain). ' +
        'A utiliser pour une question generale du type "comment je vais aujourd\'hui".',
      inputSchema: {},
      annotations: readOnly,
    },
    guard(async () => {
      const [recovery, sleep, cycles] = await Promise.all([
        whoop.recovery({ limit: 1 }),
        whoop.sleep({ limit: 1 }),
        whoop.cycles({ limit: 1 }),
      ]);
      return ok({
        derniere_recuperation: recovery[0] ?? null,
        dernier_sommeil: sleep[0] ?? null,
        cycle_courant: cycles[0] ?? null,
      });
    }),
  );

  server.registerTool(
    'whoop_recovery',
    {
      title: 'Recuperation',
      description:
        'Scores de recuperation sur une periode : pourcentage de recuperation, VFC (HRV rmssd), ' +
        'frequence cardiaque de repos, SpO2, temperature cutanee.',
      inputSchema: rangeSchema,
      annotations: readOnly,
    },
    guard(async (args) => ok(await whoop.recovery(parseRange(args)))),
  );

  server.registerTool(
    'whoop_sleep',
    {
      title: 'Sommeil',
      description:
        'Sessions de sommeil sur une periode : duree des stages (leger, profond, REM), ' +
        'performance, efficacite, regularite, besoin de sommeil, frequence respiratoire.',
      inputSchema: rangeSchema,
      annotations: readOnly,
    },
    guard(async (args) => ok(await whoop.sleep(parseRange(args)))),
  );

  server.registerTool(
    'whoop_cycles',
    {
      title: 'Cycles et strain',
      description:
        'Cycles physiologiques Whoop sur une periode, avec le strain, les calories (kilojoules) ' +
        'et les frequences cardiaques moyenne et maximale.',
      inputSchema: rangeSchema,
      annotations: readOnly,
    },
    guard(async (args) => ok(await whoop.cycles(parseRange(args)))),
  );

  server.registerTool(
    'whoop_workouts',
    {
      title: 'Entrainements',
      description:
        'Seances enregistrees sur une periode : type d\'activite, strain, zones de frequence ' +
        'cardiaque, distance, denivele, energie depensee.',
      inputSchema: rangeSchema,
      annotations: readOnly,
    },
    guard(async (args) => ok(await whoop.workouts(parseRange(args, 30)))),
  );

  server.registerTool(
    'whoop_profile',
    {
      title: 'Profil',
      description: 'Profil Whoop de base : identifiant utilisateur, prenom, nom, adresse e-mail.',
      inputSchema: {},
      annotations: readOnly,
    },
    guard(async () => ok(await whoop.profile())),
  );

  server.registerTool(
    'whoop_body_measurement',
    {
      title: 'Mesures corporelles',
      description: 'Taille, poids et frequence cardiaque maximale enregistres dans Whoop.',
      inputSchema: {},
      annotations: readOnly,
    },
    guard(async () => ok(await whoop.bodyMeasurement())),
  );

  server.registerTool(
    'whoop_auth_status',
    {
      title: 'Etat de l\'autorisation',
      description:
        'Diagnostic : indique si un jeton Whoop valide est enregistre, ses scopes et sa date ' +
        'd\'expiration. N\'appelle pas l\'API Whoop.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    guard(async () => ok(await tokenStatus())),
  );

  // ---------------------------------------------------------------- Lichess

  const gamesSchema = {
    start: z.string().optional().describe('Debut de periode, AAAA-MM-JJ ou ISO 8601. Par defaut : il y a 7 jours.'),
    end: z.string().optional().describe('Fin de periode, AAAA-MM-JJ ou ISO 8601. Par defaut : maintenant.'),
    max: z.number().int().min(1).max(700).optional().describe('Nombre maximum de parties (defaut 300, plafond 700).'),
    cadence: z
      .string()
      .optional()
      .describe('Filtre de cadence, valeurs separees par des virgules : ultraBullet, bullet, blitz, rapid, classical, correspondence.'),
    classees: z.boolean().optional().describe('true pour les parties classees seulement, false pour les amicales seulement.'),
    joueur: z.string().max(40).optional().describe('Pseudo Lichess a interroger, par exemple celui d\'un eleve. Par defaut : le compte du serveur.'),
  };

  function gamesArgs(args, defaultMax) {
    return {
      start: args.start || daysAgoIso(7),
      end: args.end,
      max: args.max || defaultMax,
      perfType: args.cadence,
      rated: args.classees,
      joueur: args.joueur,
    };
  }

  server.registerTool(
    'lichess_profile',
    {
      title: 'Profil Lichess',
      description:
        'Profil Lichess d\'un joueur : classement et nombre de parties par cadence, ' +
        `totaux de victoires, nulles et defaites, temps de jeu. Sans argument : ${lichessUsername()}.`,
      inputSchema: { joueur: z.string().max(40).optional().describe('Pseudo Lichess a interroger. Par defaut : le compte du serveur.') },
      annotations: readOnly,
    },
    guard(async (args) => ok(await lichess.profile(args?.joueur))),
  );

  server.registerTool(
    'lichess_games',
    {
      title: 'Parties Lichess',
      description:
        'Liste compacte des parties sur une periode, dans l\'ordre chronologique, au format TSV : ' +
        'identifiant, jour (aligne sur la journee Whoop), date et heure de Paris, cadence, temps, couleur (B ou N), ' +
        'resultat (G gagnee, N nulle, P perdue), classements, variation de classement, type de fin, nombre de coups, ' +
        'ouverture, temps restant aux deux pendules en secondes, precision si la partie a ete analysee. ' +
        'Si "tronque" vaut true, relancer avec start egal a "reprendre_a_partir_de".',
      inputSchema: gamesSchema,
      annotations: readOnly,
    },
    guard(async (args) => ok(await lichess.games(gamesArgs(args, 300)))),
  );

  server.registerTool(
    'lichess_daily',
    {
      title: 'Resultats Lichess par jour',
      description:
        'Resultats agreges par journee (parties standard) : nombre de parties, victoires, nulles, defaites, ' +
        'score en pourcentage, variation de classement, detail par cadence, premiere et derniere heure de jeu. ' +
        'Le jour est aligne sur la journee Whoop, ce qui permet de croiser avec la recuperation et le sommeil. ' +
        'Si "tronque" vaut true, relancer avec start egal a "reprendre_a_partir_de".',
      inputSchema: gamesSchema,
      annotations: readOnly,
    },
    guard(async (args) => ok(await lichess.daily(gamesArgs(args, 700)))),
  );

  server.registerTool(
    'lichess_game',
    {
      title: 'Detail d\'une partie',
      description:
        'Une partie complete : PGN, coups, temps a la pendule coup par coup, ouverture et, si la partie ' +
        'a ete analysee sur Lichess, evaluations et erreurs. A utiliser pour commenter une partie precise.',
      inputSchema: { id: z.string().min(8).max(12).describe('Identifiant Lichess de la partie (8 caracteres).') },
      annotations: readOnly,
    },
    guard(async (args) => ok(await lichess.game(args.id.slice(0, 8)))),
  );

  server.registerTool(
    'lichess_rating_history',
    {
      title: 'Historique de classement',
      description:
        'Evolution du classement Lichess par cadence. Chaque point vaut [annee, mois (0 = janvier), jour, classement].',
      inputSchema: {
        cadence: z.string().optional().describe('Nom de cadence a garder, par exemple Blitz, Bullet ou Rapid. Par defaut : Bullet, Blitz et Rapid.'),
        depuis: z.string().optional().describe('Ne garder que les points a partir de cette date, AAAA-MM-JJ.'),
        joueur: z.string().max(40).optional().describe('Pseudo Lichess a interroger. Par defaut : le compte du serveur.'),
      },
      annotations: readOnly,
    },
    guard(async (args) => {
      const wanted = args.cadence ? [args.cadence.toLowerCase()] : ['bullet', 'blitz', 'rapid'];
      const since = args.depuis ? Date.parse(`${args.depuis}T00:00:00Z`) : 0;
      const history = await lichess.ratingHistory(args.joueur);
      return ok(
        history
          .filter((entry) => wanted.includes(entry.name.toLowerCase()))
          .map((entry) => ({
            cadence: entry.name,
            points: entry.points.filter(([y, m, d]) => Date.UTC(y, m, d) >= since),
          })),
      );
    }),
  );

  /* ---------------- Chess.com ---------------- */

  const ccSchema = {
    ...gamesSchema,
    joueur: z.string().max(40).optional().describe('Pseudo Chess.com a interroger, par exemple celui d\'un eleve.'),
  };

  server.registerTool(
    'chesscom_profile',
    {
      title: 'Profil Chess.com',
      description:
        'Profil et classements Chess.com d\'un joueur : classement par cadence (bullet, blitz, rapid, daily), ' +
        'meilleur classement, bilan victoires nulles defaites, classement tactique et meilleur Puzzle Rush.',
      inputSchema: { joueur: z.string().max(40).describe('Pseudo Chess.com.') },
      annotations: readOnly,
    },
    guard(async (args) => {
      const [profil, stats] = await Promise.all([chesscom.profile(args.joueur), chesscom.stats(args.joueur)]);
      return ok({
        joueur: profil?.username,
        nom: profil?.name || '',
        pays: (profil?.country || '').split('/').pop(),
        inscrit_le: profil?.joined ? new Date(profil.joined * 1000).toISOString().slice(0, 10) : null,
        derniere_connexion: profil?.last_online ? new Date(profil.last_online * 1000).toISOString().slice(0, 10) : null,
        classements: ['chess_bullet', 'chess_blitz', 'chess_rapid', 'chess_daily'].reduce((acc, k) => {
          const v = stats?.[k];
          if (v) {
            acc[k.replace('chess_', '')] = {
              actuel: v.last?.rating ?? null,
              meilleur: v.best?.rating ?? null,
              G: v.record?.win ?? 0,
              N: v.record?.draw ?? 0,
              P: v.record?.loss ?? 0,
            };
          }
          return acc;
        }, {}),
        tactique: stats?.tactics?.highest?.rating ?? null,
        puzzle_rush: stats?.puzzle_rush?.best?.score ?? null,
      });
    }),
  );

  server.registerTool(
    'chesscom_games',
    {
      title: 'Parties Chess.com',
      description:
        'Liste compacte des parties Chess.com sur une periode, memes colonnes que lichess_games : ' +
        'identifiant, jour, date et heure de Paris, cadence, temps, couleur, resultat (G, N, P), classements, ' +
        'variation de classement, type de fin, nombre de coups, ouverture, precision si la partie a ete analysee. ' +
        'Chess.com date une partie a sa fin et ne publie pas les pendules coup par coup.',
      inputSchema: ccSchema,
      annotations: readOnly,
    },
    guard(async (args) => ok(await chesscom.games(gamesArgs(args, 300)))),
  );

  server.registerTool(
    'chesscom_daily',
    {
      title: 'Resultats Chess.com par jour',
      description:
        'Resultats Chess.com agreges par journee : parties, victoires, nulles, defaites, score en pourcentage, ' +
        'variation de classement, detail par cadence, premiere et derniere heure de jeu.',
      inputSchema: ccSchema,
      annotations: readOnly,
    },
    guard(async (args) => ok(await chesscom.daily(gamesArgs(args, 700)))),
  );

  /* ------- Le resume de plusieurs joueurs en un seul appel ------- */

  server.registerTool(
    'echecs_resume_eleves',
    {
      title: 'Resume de plusieurs joueurs',
      description:
        'Pour chaque eleve de la liste, ce qu\'il a joue sur la periode, sur Lichess et sur Chess.com : ' +
        'nombre de parties, victoires, nulles, defaites, variation de classement, ouvertures les plus jouees, ' +
        'et les parties a revoir (les defaites les plus recentes, avec leur identifiant). ' +
        'A appeler une fois avant une journee de cours plutot qu\'un outil par eleve. ' +
        'Un eleve qui n\'a pas joue est rendu avec parties a zero, ce qui est une information en soi.',
      inputSchema: {
        eleves: z
          .array(
            z.object({
              nom: z.string().max(60).describe('Prenom de l\'eleve, pour relire le resultat.'),
              lichess: z.string().max(40).optional().describe('Pseudo Lichess, si connu.'),
              chesscom: z.string().max(40).optional().describe('Pseudo Chess.com, si connu.'),
            }),
          )
          .min(1)
          .max(40)
          .describe('Les eleves a interroger.'),
        start: z.string().optional().describe('Debut de periode, AAAA-MM-JJ. Par defaut : il y a 7 jours.'),
        end: z.string().optional().describe('Fin de periode, AAAA-MM-JJ. Par defaut : maintenant.'),
        a_revoir: z.number().int().min(0).max(5).optional().describe('Nombre de defaites a remonter par eleve (defaut 2).'),
      },
      annotations: readOnly,
    },
    guard(async (args) => {
      const start = args.start || daysAgoIso(7);
      const end = args.end;
      const nRevoir = args.a_revoir ?? 2;

      const lire = async (source, pseudo) => {
        if (!pseudo) return null;
        try {
          const r = await (source === 'lichess' ? lichess : chesscom).games({ start, end, max: 200, joueur: pseudo });
          const lignes = (r.tsv || '').split('\n').slice(1).filter(Boolean);
          const cols = (r.tsv || '').split('\n')[0].split('\t');
          const idx = (nom) => cols.indexOf(nom);
          const parties = lignes.map((l) => l.split('\t'));
          const compte = (code) => parties.filter((p) => p[idx('resultat')] === code).length;
          const ouvertures = {};
          for (const p of parties) {
            const o = p[idx('ouverture')];
            if (o) ouvertures[o] = (ouvertures[o] || 0) + 1;
          }
          return {
            source,
            pseudo,
            parties: parties.length,
            G: compte('G'),
            N: compte('N'),
            P: compte('P'),
            diff: parties.reduce((a, p) => a + (Number(p[idx('diff')]) || 0), 0),
            ouvertures: Object.entries(ouvertures).sort((a, b) => b[1] - a[1]).slice(0, 3)
              .map(([nom, n]) => `${nom} (${n})`),
            a_revoir: parties.filter((p) => p[idx('resultat')] === 'P').slice(-nRevoir)
              .map((p) => ({ id: p[idx('id')], date: p[idx('date')], couleur: p[idx('couleur')], ouverture: p[idx('ouverture')] })),
          };
        } catch (error) {
          return { source, pseudo, erreur: String(error.message).slice(0, 160) };
        }
      };

      const resultats = [];
      for (const eleve of args.eleves) {
        const [li, cc] = await Promise.all([lire('lichess', eleve.lichess), lire('chesscom', eleve.chesscom)]);
        const comptes = [li, cc].filter(Boolean);
        resultats.push({
          nom: eleve.nom,
          a_joue: comptes.some((c) => (c.parties || 0) > 0),
          total_parties: comptes.reduce((a, c) => a + (c.parties || 0), 0),
          comptes,
        });
      }
      return ok({ periode: { start, end: end || 'maintenant' }, eleves: resultats });
    }),
  );

  return server;
}
