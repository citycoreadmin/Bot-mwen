require('dotenv').config();

const fs = require('fs');
const path = require('path');
const {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  Events,
  GatewayIntentBits,
  ModalBuilder,
  PermissionFlagsBits,
  TextInputBuilder,
  TextInputStyle
} = require('discord.js');
const {
  startDashboard,
  getConfig,
  saveConfig,
  addLog,
  storeTranscript,
  formatTranscript,
  formatTicketReference,
  isTicketStaff,
  syncGuildTicketPermissions,
  syncPublishedTicketPanel,
  createTicket,
  beginTicketFeedback,
  scheduleTicketFeedback,
  chooseTicketFeedbackSatisfaction,
  submitTicketFeedback,
  stopTicketFeedback,
  clearTicketFeedbackTimer
} = require('./dashboard/server');

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
const lockFile = path.join(__dirname, '.botmwen.pid');

function acquireInstanceLock() {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(lockFile, `${process.pid}\n`, { flag: 'wx', mode: 0o600 });
      process.once('exit', () => {
        try {
          if (fs.readFileSync(lockFile, 'utf8').trim() === String(process.pid)) fs.unlinkSync(lockFile);
        } catch (error) {
          if (error.code !== 'ENOENT') console.error(`Could not release BOT MWEN process lock: ${error.message}`);
        }
      });
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const existingPid = Number(fs.readFileSync(lockFile, 'utf8').trim());
      try {
        process.kill(existingPid, 0);
        console.error(`BOT MWEN is already running as process ${existingPid}; refusing to start a duplicate bot.`);
        return false;
      } catch (processError) {
        if (processError.code !== 'ESRCH') {
          console.error(`Could not verify existing BOT MWEN process ${existingPid}: ${processError.message}`);
          return false;
        }
        fs.unlinkSync(lockFile);
      }
    }
  }
  console.error('Could not acquire the BOT MWEN process lock.');
  return false;
}

function canManageTicket(member, ticket, config, channel) {
  return Boolean(
    isTicketStaff(member, ticket, config) &&
    channel.permissionsFor(member)?.has(PermissionFlagsBits.ViewChannel)
  );
}

function canAccessTicket(member, ticket, config, channel) {
  return member?.id === ticket.openerId || canManageTicket(member, ticket, config, channel);
}

function ticketControls(status) {
  if (status === 'open') {
    return [
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('ticket:claim').setLabel('Claim Ticket').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId('ticket:close').setLabel('Close Ticket').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('ticket:transcript').setLabel('Transcript').setStyle(ButtonStyle.Secondary)
      )
    ];
  }

  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('ticket:reopen').setLabel('Reopen Ticket').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId('ticket:delete').setLabel('Delete Ticket').setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId('ticket:transcript').setLabel('Transcript').setStyle(ButtonStyle.Secondary)
    )
  ];
}

async function writeLog(guild, config, message) {
  const entry = addLog(config.guildId, message);
  console.log(`[ticket:${config.guildId}] ${message}`);
  if (!config.settings.logsChannelId) return;
  const channel = await guild.channels.fetch(config.settings.logsChannelId).catch(() => null);
  if (channel?.isTextBased() && channel.send) {
    await channel.send({ content: `**Ticket log** — ${message}` }).catch((error) => {
      console.error(`[ticket] Could not post to the configured log channel: ${error.message}`);
    });
  }
  return entry;
}

async function getTranscript(channel) {
  const messages = await channel.messages.fetch({ limit: 100 });
  return Buffer.from(formatTranscript(messages), 'utf8');
}

async function handleTicketButton(interaction, config) {
  const ticket = config.tickets.find((item) => item.channelId === interaction.channelId);
  if (!ticket) {
    await interaction.reply({ content: 'This channel is not a managed ticket.', ephemeral: true });
    return;
  }

  if (interaction.customId.startsWith('ticket:feedback:')) {
    console.log(`[ticket:${config.guildId}] Feedback button ${interaction.customId} clicked by ${interaction.user.id} in ${interaction.channelId}.`);
    if (interaction.message.id !== ticket.feedback?.messageId ||
        ticket.status !== 'awaiting_feedback' ||
        interaction.user.id !== ticket.openerId) {
      console.warn(`[ticket:${config.guildId}] Rejected feedback interaction from ${interaction.user.id}; only creator ${ticket.openerId} may respond to the active prompt.`);
      await interaction.reply({ content: 'Only the original ticket creator can respond to an active feedback request.', ephemeral: true });
      return;
    }
    if (interaction.customId === 'ticket:feedback:satisfied' ||
        interaction.customId === 'ticket:feedback:unsatisfied') {
      await interaction.deferUpdate();
      const satisfaction = interaction.customId.endsWith(':satisfied') ? 'satisfied' : 'unsatisfied';
      const result = await chooseTicketFeedbackSatisfaction(
        interaction.guild,
        interaction.channel,
        ticket,
        config,
        interaction.user.id,
        satisfaction
      );
      if (!result.ok) await interaction.followUp({ content: result.message, ephemeral: true });
      return;
    }
    const ratingMatch = /^ticket:feedback:rating:([1-5])$/.exec(interaction.customId);
    if (ratingMatch) {
      await interaction.deferUpdate();
      const result = await submitTicketFeedback(
        interaction.guild,
        interaction.channel,
        ticket,
        config,
        interaction.user.id,
        Number(ratingMatch[1])
      );
      if (!result.ok) await interaction.followUp({ content: result.message, ephemeral: true });
      else await interaction.followUp({ content: 'Thank you. Your feedback has been recorded and the ticket is now closed.', ephemeral: true });
      return;
    }
  }

  if (interaction.customId === 'ticket:claim') {
    if (!canManageTicket(interaction.member, ticket, config, interaction.channel)) {
      await interaction.reply({ content: 'Only authorized staff can claim tickets.', ephemeral: true });
      return;
    }
    if (ticket.status !== 'open') {
      await interaction.reply({ content: 'This ticket is closed.', ephemeral: true });
      return;
    }
    ticket.claimedBy = interaction.user.id;
    saveConfig(config);
    await interaction.message.edit({
      content: `Claimed by <@${interaction.user.id}>`,
      components: ticketControls(ticket.status)
    });
    await interaction.reply({ content: 'You claimed this ticket.', ephemeral: true });
    await writeLog(interaction.guild, config, `${interaction.user.tag} claimed ${formatTicketReference(ticket)} (${ticket.channelName}).`);
    return;
  }

  if (interaction.customId === 'ticket:close') {
    console.log(`[ticket:${config.guildId}] Close Ticket button clicked by ${interaction.user.id} for ${formatTicketReference(ticket)} in ${interaction.channelId}; current status=${ticket.status}.`);
    if (!canAccessTicket(interaction.member, ticket, config, interaction.channel)) {
      await interaction.reply({ content: 'You do not have permission to close this ticket.', ephemeral: true });
      return;
    }
    if (ticket.status !== 'open') {
      await interaction.reply({ content: 'This ticket is already closed.', ephemeral: true });
      return;
    }
    const staffMemberId = ticket.claimedBy || (
      canManageTicket(interaction.member, ticket, config, interaction.channel) ? interaction.user.id : null
    );
    await interaction.deferReply({ ephemeral: true });
    try {
      await beginTicketFeedback(
        interaction.guild,
        interaction.channel,
        ticket,
        config,
        interaction.user.id,
        staffMemberId
      );
      await interaction.editReply({
        content: ticket.status === 'awaiting_feedback'
          ? 'The ticket is awaiting feedback from its creator. It will close automatically after the configured timeout.'
          : 'The ticket has been closed. The creator already submitted feedback for this ticket.'
      });
    } catch (error) {
      console.error(`[ticket:${config.guildId}] Close Ticket button failed for ${formatTicketReference(ticket)} in channel ${interaction.channelId}: ${error.message}`);
      await interaction.editReply({
        content: 'Could not start the feedback request. The ticket remains open; please check the bot permissions and try again.'
      });
    }
    return;
  }

  if (interaction.customId === 'ticket:reopen') {
    if (!canManageTicket(interaction.member, ticket, config, interaction.channel)) {
      await interaction.reply({ content: 'Only authorized staff can reopen tickets.', ephemeral: true });
      return;
    }
    if (!['closed', 'awaiting_feedback'].includes(ticket.status)) {
      await interaction.reply({ content: 'This ticket is not closed or awaiting feedback.', ephemeral: true });
      return;
    }
    await stopTicketFeedback(interaction.guild, interaction.channel, ticket, config);
    ticket.status = 'open';
    ticket.closedAt = null;
    ticket.closedBy = null;
    saveConfig(config);
    await interaction.channel.permissionOverwrites.edit(ticket.openerId, { ViewChannel: true, SendMessages: true });
    await interaction.message.edit({
      content: `Ticket reopened by <@${interaction.user.id}>.`,
      components: ticketControls(ticket.status)
    });
    await interaction.reply({ content: 'Ticket reopened. Any pending feedback request was cancelled.', ephemeral: true });
    await writeLog(interaction.guild, config, `${interaction.user.tag} reopened ${formatTicketReference(ticket)} (${ticket.channelName}).`);
    return;
  }

  if (interaction.customId === 'ticket:transcript') {
    if (!canAccessTicket(interaction.member, ticket, config, interaction.channel)) {
      await interaction.reply({ content: 'You do not have permission to view this transcript.', ephemeral: true });
      return;
    }
    const transcript = await getTranscript(interaction.channel);
    await interaction.reply({
      content: `Transcript for ${ticket.channelName}.`,
      files: [new AttachmentBuilder(transcript, { name: `${ticket.channelName}-transcript.txt` })],
      ephemeral: true
    });
    return;
  }

  if (interaction.customId === 'ticket:delete') {
    if (!canManageTicket(interaction.member, ticket, config, interaction.channel)) {
      await interaction.reply({ content: 'Only authorized staff can delete tickets.', ephemeral: true });
      return;
    }
    const feedbackOverride = ticket.status === 'awaiting_feedback';
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`ticket:delete-confirm:${ticket.channelId}${feedbackOverride ? ':feedback-override' : ''}`)
        .setLabel(feedbackOverride ? 'Override Feedback & Delete' : 'Confirm Delete')
        .setStyle(ButtonStyle.Danger),
      new ButtonBuilder()
        .setCustomId('ticket:delete-cancel')
        .setLabel('Cancel')
        .setStyle(ButtonStyle.Secondary)
    );
    await interaction.reply({
      content: feedbackOverride
        ? 'Feedback is still pending. Permanently deleting now will cancel feedback and remove the creator’s access. This explicit staff override cannot be undone.'
        : 'Permanently delete this ticket channel? This cannot be undone.',
      components: [row],
      ephemeral: true
    });
  }
}

async function handleInteraction(interaction) {
  if (!interaction.inGuild()) return;
  const config = getConfig(interaction.guildId);

  if (interaction.isButton() && interaction.customId.startsWith('ticket:create:')) {
    const buttonId = interaction.customId.slice('ticket:create:'.length);
    const button = config.panel.buttons.find((item) => item.id === buttonId);
    if (!button) {
      console.warn(`[ticket:${config.guildId}] Panel button rejected because its ID is not in the loaded configuration (configuredButtons=${config.panel.buttons.length}). Verify the persistent ticket data mount.`);
      await interaction.reply({ content: 'This ticket option is no longer available.', ephemeral: true });
      return;
    }
    const modal = new ModalBuilder()
      .setCustomId(`ticket:submit:${button.id}`)
      .setTitle(button.name.slice(0, 45));
    const rows = button.questions.map((question, index) => {
      const input = new TextInputBuilder()
        .setCustomId(`answer_${index}`)
        .setLabel(question.label)
        .setStyle(question.paragraph ? TextInputStyle.Paragraph : TextInputStyle.Short)
        .setRequired(question.required);
      if (question.placeholder) input.setPlaceholder(question.placeholder);
      return new ActionRowBuilder().addComponents(input);
    });
    modal.addComponents(rows);
    await interaction.showModal(modal);
    return;
  }

  if (interaction.isModalSubmit() && interaction.customId.startsWith('ticket:submit:')) {
    const buttonId = interaction.customId.slice('ticket:submit:'.length);
    const button = config.panel.buttons.find((item) => item.id === buttonId);
    if (!button) {
      await interaction.reply({ content: 'This ticket option is no longer available.', ephemeral: true });
      return;
    }
    if (config.settings.preventDuplicates && config.tickets.some((ticket) =>
      ticket.openerId === interaction.user.id && ['open', 'awaiting_feedback'].includes(ticket.status)
    )) {
      await interaction.reply({ content: 'You already have an open ticket. Please use it before opening another.', ephemeral: true });
      return;
    }
    await interaction.deferReply({ ephemeral: true });
    const answers = button.questions.map((question, index) => ({
      question: question.label,
      answer: interaction.fields.getTextInputValue(`answer_${index}`)
    }));
    const { ticket, channel } = await createTicket(
      interaction.guild,
      config,
      button,
      interaction.user,
      client.user.id,
      answers
    );
    await interaction.editReply({ content: `Your ticket is ready: ${channel}` });
    await writeLog(interaction.guild, config, `${formatTicketReference(ticket)} opened by ${interaction.user.tag} (${button.name}).`);
    return;
  }

  if (interaction.isButton() && interaction.customId.startsWith('ticket:delete-confirm:')) {
    const confirmation = interaction.customId.slice('ticket:delete-confirm:'.length);
    const feedbackOverride = confirmation.endsWith(':feedback-override');
    const channelId = feedbackOverride
      ? confirmation.slice(0, -':feedback-override'.length)
      : confirmation;
    const ticket = config.tickets.find((item) => item.channelId === channelId);
    if (!ticket || interaction.channelId !== channelId) {
      await interaction.update({ content: 'This ticket is no longer available.', components: [] });
      return;
    }
    if (!canManageTicket(interaction.member, ticket, config, interaction.channel)) {
      await interaction.reply({ content: 'Only authorized staff can delete tickets.', ephemeral: true });
      return;
    }
    if (ticket.status === 'awaiting_feedback' && !feedbackOverride) {
      await interaction.reply({ content: 'Feedback is pending. Start the explicit Override Feedback & Delete confirmation before deleting this ticket.', ephemeral: true });
      return;
    }
    if (ticket.status === 'awaiting_feedback' && feedbackOverride) {
      console.warn(`[ticket:${config.guildId}] Authorized feedback override delete confirmed by ${interaction.user.id} for ${formatTicketReference(ticket)}.`);
    }
    await stopTicketFeedback(
      interaction.guild,
      interaction.channel,
      ticket,
      config,
      'Feedback was cancelled because an authorized staff member deleted this ticket using the explicit feedback override.'
    );
    storeTranscript(ticket.channelId, await getTranscript(interaction.channel));
    ticket.status = 'deleted';
    ticket.deletedAt = new Date().toISOString();
    saveConfig(config);
    await writeLog(interaction.guild, config, `${interaction.user.tag} deleted ${formatTicketReference(ticket)} (${ticket.channelName}).`);
    await interaction.update({ content: 'Ticket deleted.', components: [] });
    await interaction.channel.delete(`Ticket deleted by ${interaction.user.tag}`);
    return;
  }

  if (interaction.isButton() && interaction.customId === 'ticket:delete-cancel') {
    await interaction.update({ content: 'Ticket deletion cancelled.', components: [] });
    return;
  }

  if (interaction.isButton() && interaction.customId.startsWith('ticket:')) {
    await handleTicketButton(interaction, config);
  }
}

client.once(Events.ClientReady, async () => {
  console.log(`BOT MWEN connected as ${client.user.tag}`);
  console.log(`BOT MWEN is installed in ${client.guilds.cache.size} Discord server(s).`);
  for (const guild of client.guilds.cache.values()) {
    const config = getConfig(guild.id);
    console.info(`[storage] Server ticket configuration ready (buttons=${config.panel.buttons.length}, savedTickets=${config.tickets.length}, panelChannelConfigured=${Boolean(config.panel.channelId)}, panelPublished=${Boolean(config.panel.messageId && config.panel.publishedChannelId)}).`);
    try {
      await syncPublishedTicketPanel(guild, config, client.user);
    } catch (error) {
      console.error(`Could not refresh the saved ticket panel for ${guild.name} (${guild.id}): ${error.message}`);
    }
    try {
      await syncGuildTicketPermissions(guild, config, client.user.id);
    } catch (error) {
      console.error(`Could not synchronize ticket permissions for ${guild.name} (${guild.id}): ${error.message}`);
    }
    for (const ticket of config.tickets) {
      if (ticket.status !== 'awaiting_feedback') continue;
      try {
        scheduleTicketFeedback(guild, ticket, config);
      } catch (error) {
        console.error(`Could not restore the feedback timeout for ticket ${ticket.channelId}: ${error.message}`);
      }
    }
  }
});

client.on(Events.GuildCreate, (guild) => {
  const config = getConfig(guild.id);
  console.log(`BOT MWEN joined ${guild.name} (${guild.id}).`);
  if (client.isReady()) {
    syncPublishedTicketPanel(guild, config, client.user).catch((error) => {
      console.error(`Could not refresh the saved ticket panel for ${guild.name} (${guild.id}): ${error.message}`);
    });
    for (const ticket of config.tickets) {
      if (ticket.status !== 'awaiting_feedback') continue;
      try {
        scheduleTicketFeedback(guild, ticket, config);
      } catch (error) {
        console.error(`Could not restore the feedback timeout for ticket ${ticket.channelId}: ${error.message}`);
      }
    }
    syncGuildTicketPermissions(guild, config, client.user.id).catch((error) => {
      console.error(`Could not synchronize ticket permissions for ${guild.name} (${guild.id}): ${error.message}`);
    });
  }
});

client.on(Events.Error, (error) => {
  console.error(`Discord client error: ${error.message}`);
});

client.on(Events.ChannelDelete, (channel) => {
  if (!channel.guild) return;
  const config = getConfig(channel.guild.id);
  const ticket = config.tickets.find((item) => item.channelId === channel.id && item.status !== 'deleted');
  if (!ticket) return;
  clearTicketFeedbackTimer(channel.guild.id, channel.id);
  ticket.status = 'deleted';
  ticket.deletedAt = new Date().toISOString();
  saveConfig(config);
});

client.on(Events.InteractionCreate, (interaction) => {
  handleInteraction(interaction).catch(async (error) => {
    console.error(`Discord interaction failed: ${error.message}`);
    if (interaction.isRepliable() && interaction.deferred) {
      await interaction.editReply({ content: 'The ticket action failed. Please try again or contact a server administrator.' }).catch((replyError) => {
        console.error(`Could not report interaction failure: ${replyError.message}`);
      });
    } else if (interaction.isRepliable() && !interaction.replied) {
      await interaction.reply({ content: 'The ticket action failed. Please try again or contact a server administrator.', ephemeral: true }).catch((replyError) => {
        console.error(`Could not report interaction failure: ${replyError.message}`);
      });
    }
  });
});

if (require.main === module) {
  if (!acquireInstanceLock()) process.exit(1);

  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '0.0.0.0';
  const dashboardServer = startDashboard(client, { host, port });

  if (!process.env.DISCORD_TOKEN) {
    console.error('DISCORD_TOKEN is not set. The dashboard will run, but Discord ticket features are unavailable.');
  } else {
    client.login(process.env.DISCORD_TOKEN).catch((error) => {
      console.error(`Discord login failed: ${error.message}`);
    });
  }

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      console.log(`Received ${signal}; shutting down BOT MWEN.`);
      dashboardServer.close(() => {
        client.destroy();
        process.exit(0);
      });
    });
  }
}

module.exports = { handleTicketButton, handleInteraction };
