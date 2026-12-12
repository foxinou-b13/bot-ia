/**
 * events/interactionCreate.js — reçoit toutes les commandes.
 * Règle d'or : l'utilisateur reçoit TOUJOURS une réponse, jamais de silence.
 */
const { Events, MessageFlags } = require('discord.js');
const panneaux = require('../utils/panneaux');

async function repondreErreur(interaction, titre, description) {
  const message = { embeds: [panneaux.erreur(titre, description)] };
  try {
    if (interaction.deferred && !interaction.replied) return await interaction.editReply(message);
    if (interaction.replied) return await interaction.followUp({ ...message, flags: MessageFlags.Ephemeral });
    return await interaction.reply({ ...message, flags: MessageFlags.Ephemeral });
  } catch {
    // Dernier recours
    try { return await interaction.followUp({ ...message, flags: MessageFlags.Ephemeral }); } catch { return null; }
  }
}

module.exports = {
  nom: Events.InteractionCreate,
  uneFois: false,

  async executer(client, interaction) {
    // ─── menus déroulants, boutons, sélecteurs, modales ───
    if (interaction.isMessageComponent?.() || interaction.isModalSubmit?.()) {
      // isMessageComponent couvre TOUS les composants : boutons, menus texte/salon/rôle/utilisateur/membres.
      // (Un ancien oubli du sélecteur de rôle faisait « l'application n'a pas répondu » — ne jamais retirer.)
      for (const commande of client.commands.values()) {
        if (typeof commande.composant !== 'function') continue;
        try {
          const pris = await commande.composant(interaction);
          if (pris) {
            if (!interaction.replied && !interaction.deferred) {
              await interaction.reply({
                embeds: [panneaux.attention('ℹ️ Action reçue', 'C\'est fait.')],
                flags: MessageFlags.Ephemeral,
              }).catch(() => null);
            }
            return;
          }
        } catch (erreur) {
          console.error(`⚠️ Composant ${interaction.customId} :`, erreur?.stack || erreur?.message || erreur);
          if (!interaction.replied && !interaction.deferred) {
            await repondreErreur(interaction, '❌ Petit souci', 'Je n\'ai pas pu enregistrer ce réglage. Réessaie.');
          } else if (interaction.deferred && !interaction.replied) {
            await repondreErreur(interaction, '❌ Petit souci', 'Je n\'ai pas pu enregistrer ce réglage. Réessaie.');
          }
          return;
        }
      }
      // Aucun handler n'a reconnu ce composant (bouton expiré / ancien message)
      if (!interaction.replied && !interaction.deferred) {
        try {
          await interaction.reply({
            embeds: [panneaux.attention('ℹ️ Action expirée', 'Ce bouton/menu vient d\'un ancien message. Relance la commande pour obtenir un panneau à jour.')],
            flags: MessageFlags.Ephemeral,
          });
        } catch { /* rien */ }
      }
      return;
    }

    if (!interaction.isChatInputCommand()) return;

    const commande = client.commands.get(interaction.commandName);
    if (!commande) {
      return panneaux.oups(interaction, '🤔 Commande inconnue',
        'Cette commande n\'existe pas (ou plus). Utilise `/aide` pour voir la liste à jour.');
    }

    // Filet de sécurité : si la commande prend trop longtemps sans répondre,
    // on envoie un accusé de réception pour éviter le "L'application n'a pas répondu".
    const garde = setTimeout(async () => {
      if (!interaction.replied && !interaction.deferred) {
        try {
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          console.warn(`⚠️ /${interaction.commandName} : defer automatique (commande lente)`);
        } catch {
          // Fallback brut (évite la file REST discord.js si elle est bloquée/rate-limitée)
          try {
            const resp = await fetch(`https://discord.com/api/v10/interactions/${interaction.id}/${interaction.token}/callback`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ type: 5, data: { flags: 64 } }),
            });
            if (resp.ok || resp.status === 204) {
              interaction.deferred = true;
              console.warn(`⚠️ /${interaction.commandName} : defer automatique (fallback brut)`);
            }
          } catch { /* la commande a peut-être répondu entre-temps */ }
        }
      }
    }, 2000);

    try {
      await commande.executer(interaction);
    } catch (erreur) {
      console.error(`⚠️ /${interaction.commandName} :`, erreur?.stack || erreur?.message || erreur);
      await repondreErreur(interaction, '❌ Une erreur est survenue',
        'Je n\'ai pas réussi à terminer cette action. Réessaie, et si ça se répète préviens un administrateur.');
    } finally {
      clearTimeout(garde);
    }

    // Dernier filet : la commande a fini sans répondre du tout.
    if (!interaction.replied && !interaction.deferred) {
      try {
        await interaction.reply({
          embeds: [panneaux.erreur('❌ Pas de réponse', "La commande s'est terminée sans réponse. Réessaie.")],
          flags: MessageFlags.Ephemeral,
        });
      } catch {
        try {
          await fetch(`https://discord.com/api/v10/interactions/${interaction.id}/${interaction.token}/callback`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 4, data: { content: "❌ La commande s'est terminée sans réponse. Réessaie.", flags: 64 } }),
          });
        } catch { /* rien */ }
      }
    } else if (interaction.deferred && !interaction.replied) {
      // Le defer a eu lieu (auto ou manuel) mais personne n'a finalisé la réponse.
      try {
        await interaction.editReply({
          embeds: [panneaux.erreur('❌ Pas de réponse', "La commande n'a pas pu envoyer sa réponse. Réessaie.")],
        });
      } catch {
        try {
          await fetch(`https://discord.com/api/v10/webhooks/${interaction.applicationId}/${interaction.token}/messages/@original`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: "❌ La commande n'a pas pu envoyer sa réponse. Réessaie.", embeds: [] }),
          });
        } catch { /* rien */ }
      }
    }
  },
};
