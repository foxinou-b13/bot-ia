/**
 * utils/panneaux.js — les réponses visuelles du bot.
 * Un seul style, en français, jamais de jargon technique à l'écran.
 */
const { EmbedBuilder, MessageFlags } = require('discord.js');

const COULEUR = 0x5865f2;          // bleu Discord : sobre et lisible
const COULEUR_OK = 0x3ba55d;
const COULEUR_ATTENTION = 0xfaa61a;
const COULEUR_ERREUR = 0xed4245;

function base(titre, description, couleur) {
  return new EmbedBuilder()
    .setColor(couleur)
    .setTitle(titre)
    .setDescription(description || null);
}

const succes = (titre, description) => base(titre, description, COULEUR_OK);
const info = (titre, description) => base(titre, description, COULEUR);
const attention = (titre, description) => base(titre, description, COULEUR_ATTENTION);
const erreur = (titre, description) => base(titre, description, COULEUR_ERREUR);

/** Répond simplement, en gérant les deux cas (réponse ou suivi). */
async function repondre(interaction, embed, options = {}) {
  const paquet = { embeds: [embed] };
  if (options.ephemere !== false) paquet.flags = MessageFlags.Ephemeral;
  try {
    if (interaction.deferred && !interaction.replied) {
      // On édite le "réfléchit..." si la commande avait différé.
      const editPaquet = { embeds: [embed] };
      return await interaction.editReply(editPaquet);
    }
    if (interaction.replied) {
      return await interaction.followUp(paquet);
    }
    return await interaction.reply(paquet);
  } catch (erreur) {
    console.error('⚠️ Réponse interaction impossible :', erreur?.message || erreur);
    // Dernier recours : tenter un follow-up (marche parfois quand reply/edit a raté).
    try {
      return await interaction.followUp(paquet);
    } catch {
      return null;
    }
  }
}

const ok = (interaction, titre, description, options) =>
  repondre(interaction, succes(titre, description), options);
const oups = (interaction, titre, description, options) =>
  repondre(interaction, erreur(titre, description), options);

module.exports = { COULEUR, succes, info, attention, erreur, repondre, ok, oups };
