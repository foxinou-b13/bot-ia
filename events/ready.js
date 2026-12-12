/**
 * events/ready.js — au démarrage : on se présente et on vérifie l'essentiel.
 */
const { Events, ActivityType } = require('discord.js');
const { config, fournisseursIA } = require('../config');
const { enregistrerCommandes } = require('../utils/enregistrer');

module.exports = {
  nom: Events.ClientReady,
  uneFois: true,

  async executer(client) {
    console.log(`✅ Connecté en tant que ${client.user.tag} (${client.user.id})`);
    console.log(`   Serveurs : ${client.guilds.cache.size}`);
    console.log(`   IA : ${fournisseursIA().join(' → ') || 'aucune clé'}`);

    try {
      client.user.setPresence({
        activities: [{ name: 'vos questions · /aide', type: ActivityType.Watching }],
        status: 'online',
      });
    } catch { /* sans importance */ }

    // Rappel utile si une clé manque : ça évite de chercher pendant des heures.
    if (fournisseursIA().length === 0) {
      console.warn('⚠️ Aucune clé IA : /ask répondra par un message d\'indisponibilité.');
    }
    // On enregistre les commandes à chaque démarrage : plus rien à faire à la main.
    // Timeout pour ne jamais bloquer le bot si l'API REST est lente/rate-limitée.
    try {
      const envoi = await Promise.race([
        enregistrerCommandes(client),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout 15s')), 15000)),
      ]);
      if (envoi.ok) console.log(`   Commandes à jour (${envoi.nombre}).`);
      else console.warn('⚠️ Commandes non enregistrées :', envoi.raison || 'raison inconnue');
    } catch (erreur) {
      console.warn('⚠️ Commandes non enregistrées :', erreur.message);
    }

    console.log(`   Version ${config.version} prête.`);
  },
};
