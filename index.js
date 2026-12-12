/**
 * index.js — démarrage du bot Otaku.
 *
 * Ce fichier fait trois choses :
 *   1. démarre le bot Discord (commandes + événements)
 *   2. ouvre un petit serveur web /health pour Render et UptimeRobot
 *   3. empêche le bot de s'arrêter sur une erreur isolée
 */
const http = require('http');
const { Client, Collection, GatewayIntentBits, Partials } = require('discord.js');
const { config, verifierConfig, fournisseursIA } = require('./config');
const { chargerCommandes } = require('./utils/commandes');
const persistance = require('./utils/persistance');

// ─────────────────────────── 1. le bot ───────────────────────────
// Intents « privilégiés » : à activer dans le portail Discord (voir README).
// Si le portail ne les a pas encore activés, le bot redémarre en mode dégradé
// au lieu de tomber : les commandes restent utilisables.
const INTENTS_COMPLET = [
  GatewayIntentBits.Guilds,
  GatewayIntentBits.GuildMessages,
  GatewayIntentBits.MessageContent,
  GatewayIntentBits.GuildMembers,
];

const INTENTS_MINIMAL = [
  GatewayIntentBits.Guilds,
  GatewayIntentBits.GuildMessages,
];

const EVENEMENTS = [
  require('./events/ready'),
  require('./events/interactionCreate'),
  require('./events/messageCreate'),
  require('./events/guildMemberAdd'),
  require('./events/guildMemberRemove'),
  require('./events/messageDelete'),
  require('./events/messageUpdate'),
];

let intentsActuels = INTENTS_COMPLET;
let client = null;
let derniereConnexion = 0;          // horodatage de la dernière connexion Discord réussie
let derniereDeconnexion = Date.now();
let serveurHttp = null;
const demarre = Date.now();

// Contournement : sur certains hébergeurs (IP partagée), /gateway/bot peut répondre 429.
// @discordjs/rest peut alors attendre le retry_after en interne → le login "pend" très longtemps.
// On borne l'attente et on retombe sur les valeurs connues (gateway URL stable, 1 shard).
try {
  const { WebSocketManager: DjsWSManager } = require('@discordjs/ws');
  const originalFetchGatewayInformation = DjsWSManager.prototype.fetchGatewayInformation;
  DjsWSManager.prototype.fetchGatewayInformation = async function patchedFetchGatewayInformation(force = false) {
    // Comportement cache identique à l'original.
    if (this.gatewayInformation) {
      if (this.gatewayInformation.expiresAt <= Date.now()) {
        this.gatewayInformation = null;
      } else if (!force) {
        return this.gatewayInformation.data;
      }
    }
    try {
      const result = await Promise.race([
        originalFetchGatewayInformation.call(this, force),
        new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('gateway/bot timeout (rate limit probable)'), { status: 429 })), 8000)),
      ]);
      return result;
    } catch (error) {
      const status = error?.status ?? error?.statusCode ?? error?.cause?.status;
      const message = String(error?.message || '');
      const limite = status === 429 || /429|rate.?limit|too many|timeout/i.test(message);
      if (limite || status >= 500 || /ECONN|ENOTFOUND|fetch failed/i.test(message)) {
        console.warn(`⚠️ /gateway/bot indisponible (${status || message.slice(0, 120)}) — fallback gateway par défaut.`);
        const data = {
          url: 'wss://gateway.discord.gg',
          shards: 1,
          session_start_limit: {
            total: 1000,
            remaining: 999,
            reset_after: 60000,
            max_concurrency: 1,
          },
        };
        // Cache court pour réessayer l'API plus tard (quand le 429 est levé).
        this.gatewayInformation = { data, expiresAt: Date.now() + 10 * 60 * 1000 };
        return data;
      }
      throw error;
    }
  };
} catch (e) {
  console.warn('⚠️ Patch gateway non appliqué :', e.message);
}

/** Crée un client complet, avec ses commandes et ses événements. */
function creerClient(intents) {
  const nouveau = new Client({
    intents,
    partials: [Partials.Channel],
    shards: [0],
    shardCount: 1,
  });
  nouveau.commands = new Collection();

  const { commandes, problemes } = chargerCommandes();
  for (const [nom, commande] of commandes) nouveau.commands.set(nom, commande);
  if (nouveau.commands.size) {
    console.log(`📦 ${nouveau.commands.size} commande(s) chargée(s)`);
  }
  if (problemes.length) {
    console.warn('⚠️ Commandes ignorées :');
    for (const p of problemes) console.warn('   ·', p);
  }

  for (const evenement of EVENEMENTS) {
    const gestion = (...args) => Promise.resolve(evenement.executer(nouveau, ...args))
      .catch((erreur) => console.error(`⚠️ Événement ${evenement.nom} :`, erreur));
    if (evenement.uneFois) nouveau.once(evenement.nom, gestion);
    else nouveau.on(evenement.nom, gestion);
  }

  // Suivi des déconnexions pour le watchdog et /health.
  nouveau.on('shardDisconnect', (event, shardId) => {
    derniereDeconnexion = Date.now();
    console.warn(`⚠️ Shard ${shardId} déconnectée (code ${event?.code ?? '?'}).`);
  });
  nouveau.on('shardReconnecting', () => {
    // On repousse le timer : discord.js tente activement de revenir.
    derniereDeconnexion = Date.now();
    console.log('🔄 Reconnexion à Discord en cours…');
  });
  nouveau.on('shardResume', () => { derniereConnexion = Date.now(); console.log('✅ Reconnecté à Discord.'); });
  nouveau.on('shardReady', () => { derniereConnexion = Date.now(); });
  nouveau.on('invalidated', () => {
    console.error('❌ Session Discord invalidée — redémarrage.');
    process.exit(1);
  });

  // Debug connexion : utile pour diagnostiquer un login qui traîne (Render logs).
  // On filtre pour ne pas noyer les logs ; le token est déjà censuré par discord.js.
  nouveau.on('debug', (message) => {
    if (/\[WS|gateway|heartbeat|identify|session|429|token|hello|ready/i.test(message)) {
      console.log('🔎', message.slice(0, 500));
    }
  });
  nouveau.on('warn', (message) => console.warn('⚠️ Discord:', message));

  return nouveau;
}

function remplacerClient(nouveauxIntents) {
  intentsActuels = nouveauxIntents;
  if (client) {
    try { client.removeAllListeners(); } catch { /* rien */ }
    try { client.destroy(); } catch { /* rien */ }
  }
  client = creerClient(intentsActuels);
  return client;
}

client = creerClient(intentsActuels);

// ─────────────────────────── 2. santé (Render / UptimeRobot) ───────────────────────────

function etatJson() {
  const connecte = Boolean(client && client.isReady && client.isReady());
  return {
    statut: 'ok',
    connecte,
    deconnecteDepuisSecondes: connecte ? 0 : Math.floor((Date.now() - derniereDeconnexion) / 1000),
    serveurs: client?.guilds?.cache?.size ?? 0,
    ping: client?.ws?.ping ?? null,
    ia: fournisseursIA(),
    version: config.version,
    enLigneDepuisSecondes: Math.floor((Date.now() - demarre) / 1000),
    persistance: persistance.etat().mode,
  };
}

function demarrerServeur() {
  if (serveurHttp) return serveurHttp;
  const { creerLimite, adresseIp } = require('./utils/garde-ip');
  const gardeTestIA = creerLimite({ max: 3, fenetreMs: 60 * 60 * 1000 });   // 3 tests/heure/IP
  const serveur = http.createServer((requete, reponse) => {
    const urlBrute = requete.url || '/';
    const url = urlBrute.split('?')[0];

    if (url === '/health' || url === '/') {
      const corps = JSON.stringify(etatJson());
      reponse.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return reponse.end(corps);
    }

    if (url === '/test-ia') {
      // Teste les vraies clés IA depuis le serveur. Coûte de l'argent réel à CHAQUE
      // appel : réservé au propriétaire (JETON_SANTE), et sinon 3 tests/heure par IP.
      const jetonDemande = new URL(urlBrute, 'http://localhost').searchParams.get('jeton');
      if (config.sante.jeton && jetonDemande !== config.sante.jeton) {
        reponse.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        return reponse.end('Jeton requis : ajoute ?jeton=… (valeur de JETON_SANTE dans Render).');
      }
      if (!config.sante.jeton && gardeTestIA.Etat(adresseIp(requete)).bloque) {
        reponse.writeHead(429, { 'Content-Type': 'text/plain; charset=utf-8' });
        return reponse.end('Trop de tests récemment (3/heure). Patiente un peu, ou renseigne JETON_SANTE dans Render.');
      }
      const ia = require('./utils/ia');
      ia.demander({ systeme: 'Réponds en un mot.', messages: [{ role: 'user', contenu: 'Dis OK' }] })
        .then((r) => {
          reponse.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          reponse.end(JSON.stringify({ ok: true, fournisseur: r.fournisseur, reponse: r.texte.slice(0, 200) }));
        })
        .catch(() => {
          // jamais le détail de l'erreur en clair : il peut nommer des fournisseurs/clés
          reponse.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          reponse.end(JSON.stringify({ ok: false, erreur: 'test impossible — vois les logs Render pour le détail' }));
        });
      return;
    }

    if (url === '/diagnostic') {
      if (config.sante.jeton && new URL(urlBrute, 'http://localhost').searchParams.get('jeton') !== config.sante.jeton) {
        reponse.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        return reponse.end('Jeton requis (JETON_SANTE).');
      }
      const corps = JSON.stringify({
        ...etatJson(),
        commandes: [...(client?.commands?.keys() || [])].sort(),
        memoireMo: Math.round(process.memoryUsage().rss / 1048576),
        node: process.version,
        commit: process.env.RENDER_GIT_COMMIT || process.env.GIT_COMMIT || 'inconnu',
        modeles: { gemini: config.gemini.modele, groq: config.groq.modele },
      }, null, 2);
      reponse.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return reponse.end(corps);
    }

    reponse.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return reponse.end('Introuvable');
  });

  serveur.on('error', (erreur) => {
    console.error('⚠️ Serveur web :', erreur.message);
    if (erreur.code === 'EADDRINUSE' || erreur.code === 'EACCES') process.exit(1);
  });
  serveur.listen(config.port, '0.0.0.0', () => {
    console.log(`🌐 Santé du bot : http://0.0.0.0:${config.port}/health`);
  });
  serveurHttp = serveur;
  return serveur;
}

// ─────────────────────────── 3. démarrage ───────────────────────────

function attendre(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function estDisallowedIntents(erreur) {
  return erreur?.code === 'DisallowedIntents' || /disallowed intents/i.test(erreur?.message || '');
}

async function tenterLogin() {
  return Promise.race([
    client.login(config.token),
    new Promise((_, rej) => setTimeout(() => rej(new Error('Connexion Discord trop lente (120 s)')), 120000)),
  ]);
}

/** Connexion Discord avec reprise automatique. */
async function connecter() {
  let delai = 5000;
  const maxDelai = 5 * 60 * 1000;
  let tentative = 0;

  // Le watchdog relance le processus si le bot reste coincé « déconnecté »
  // trop longtemps (zombie web UP / Discord DOWN). Render le redémarre proprement.
  setInterval(() => {
    const connecte = Boolean(client && client.isReady && client.isReady());
    if (connecte) return;
    const secondes = Math.floor((Date.now() - derniereDeconnexion) / 1000);
    if (secondes > 10 * 60) {
      console.error(`⚠️ Bot déconnecté depuis ${secondes}s — redémarrage propre pour repartir à zéro.`);
      process.exit(1);
    }
  }, 60 * 1000).unref();

  for (;;) {
    tentative += 1;
    try {
      await tenterLogin();
      derniereConnexion = Date.now();
      console.log('✅ Session Discord ouverte.');
      return;
    } catch (erreur) {
      derniereDeconnexion = Date.now();

      // Code 4014 : le portail Discord n'autorise pas encore les intents privilégiés.
      if (estDisallowedIntents(erreur)) {
        console.warn('⚠️ Le portail Discord refuse les intents privilégiés.');
        console.warn('   → Developer Portal → Bot → active « Message Content Intent » et « Server Members Intent ».');
        console.warn('   Je redémarre en mode dégradé : commandes OK, surveillance des messages en pause.');
        try {
          remplacerClient(INTENTS_MINIMAL);
          await tenterLogin();
          derniereConnexion = Date.now();
          console.log('✅ Connecté en mode dégradé (commandes seulement).');
          return;
        } catch (seconde) {
          console.error('❌ Connexion impossible même en mode dégradé :', seconde.message);
          // on retombe sur la boucle de reprise normale
        }
      } else {
        console.error('❌ Connexion impossible :', erreur.message);
        console.error('   Vérifie que le token est bon et qu\'un seul bot utilise ce token.');
      }

      console.log(`⏳ Nouvelle tentative dans ${Math.round(delai / 1000)} s (tentative ${tentative}).`);
      await attendre(delai);
      delai = Math.min(delai * 2, maxDelai);

      // Client propre pour la prochaine tentative (un login raté peut laisser un état bancal).
      try {
        remplacerClient(intentsActuels);
      } catch (e) {
        console.error('⚠️ Recréation du client impossible :', e.message);
      }
    }
  }
}

async function demarrage() {
  // Le serveur de santé démarre TOUT DE SUITE : Render voit le port ouvert
  // même si la base ou Discord mettent du temps.
  demarrerServeur();

  const verification = verifierConfig();
  if (!verification.ok) {
    console.warn('⚠️ Configuration incomplète :');
    for (const p of verification.problemes) console.warn('   ·', p);
  }

  // Base de données externe (MongoDB Atlas gratuit) : les réglages survivent
  // aux redéploiements Render. Sans MONGODB_URI → mode fichier, comme avant.
  // Timeout dur pour ne jamais bloquer le démarrage du bot.
  try {
    const reliee = await Promise.race([
      persistance.initialiser(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('délai dépassé (10 s)')), 10000)),
    ]);
    if (reliee) {
      const n = await Promise.race([
        persistance.restaurer(),
        new Promise((_, rej) => setTimeout(() => rej(new Error('délai dépassé (10 s)')), 10000)),
      ]);
      console.log(`💾 Base de données reliée — ${n} fichier(s) restauré(s). Les réglages des serveurs sont durables.`);
    } else if (process.env.MONGODB_URI) {
      console.warn('⚠️ MONGODB_URI indiqué mais injoignable : je tourne en mode fichier local.');
    } else {
      console.log('💾 Mode fichier local (MONGODB_URI non défini : les réglages repartent à zéro à chaque redéploiement).');
    }
  } catch (erreur) {
    try { persistance.basculerFichier(); } catch { /* rien */ }
    console.error('⚠️ Persistance :', erreur.message, '— je continue en mode fichier local.');
  }

  if (!config.token) {
    console.error('❌ DISCORD_TOKEN manquant : le bot ne peut pas se connecter.');
    console.error('   Ajoute la variable DISCORD_TOKEN dans Render (Environment), puis redémarre.');
    return; // le serveur /health reste actif pour afficher l'état
  }


  // Test de diagnostic : le gateway Discord est-il joignable en websocket ?
  try {
    const WS = require('ws');
    await new Promise((resolve) => {
      const ws = new WS('wss://gateway.discord.gg/?v=10&encoding=json');
      const t = setTimeout(() => {
        console.warn('⚠️ Test gateway WS : pas de réponse en 10 s (réseau/firewall ?)');
        try { ws.terminate(); } catch { /* rien */ }
        resolve();
      }, 10000);
      ws.on('message', (d) => {
        clearTimeout(t);
        try {
          const msg = JSON.parse(String(d));
          console.log(`🔎 Test gateway WS : OK (op=${msg.op}, hello reçu).`);
        } catch {
          console.log('🔎 Test gateway WS : OK (message reçu).');
        }
        try { ws.close(); } catch { /* rien */ }
        resolve();
      });
      ws.on('error', (e) => {
        clearTimeout(t);
        console.warn('⚠️ Test gateway WS : erreur', e.message);
        resolve();
      });
    });
  } catch (e) {
    console.warn('⚠️ Test gateway WS impossible :', e.message);
  }

  await connecter();
}

demarrage().catch((erreur) => {
  console.error('⚠️ Démarrage :', erreur.message);
  // On ne quitte pas brutalement : le serveur /health reste debout pour le diagnostic.
});

// Le bot ne doit jamais tomber à cause d'une promesse oubliée.
process.on('unhandledRejection', (raison) => {
  console.error('⚠️ Promesse non gérée :', raison?.message || raison);
});
process.on('uncaughtException', (erreur) => {
  console.error('⚠️ Exception non attrapée :', erreur?.message || erreur);
});
process.on('SIGTERM', async () => {
  console.log('👋 Arrêt demandé par Render, je me déconnecte proprement.');
  try { await persistance.terminer(); } catch { /* rien */ }
  try { if (client) client.destroy(); } catch { /* rien */ }
  process.exit(0);
});

module.exports = { get client() { return client; } };
