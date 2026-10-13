const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const session = require('express-session');
const RedisStore = require('connect-redis').default;
const { createClient } = require('redis');
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  PermissionFlagsBits
} = require('discord.js');

const app = express();
const configuredDataDirectory = process.env.BOT_MWEN_DATA_DIR?.trim() || process.env.DATA_DIR?.trim();
const dataDirectory = configuredDataDirectory || path.join(__dirname, 'data');
const dataDirectorySource = process.env.BOT_MWEN_DATA_DIR?.trim()
  ? 'BOT_MWEN_DATA_DIR'
  : process.env.DATA_DIR?.trim()
    ? 'DATA_DIR'
    : 'default';
const dataFile = path.join(dataDirectory, 'servers.json');
const legacyDataFile = path.join(dataDirectory, 'tickets.json');
const transcriptsDirectory = path.join(dataDirectory, 'transcripts');
const snowflakePattern = /^\d{17,20}$/;
const isSnowflake = (value) => typeof value === 'string' && snowflakePattern.test(value);
const validStyles = new Set(['primary', 'secondary', 'success', 'danger']);
const managementPermissions = PermissionFlagsBits.ManageGuild | PermissionFlagsBits.Administrator;
const guildPermissionCacheTtlMs = 30_000;
const ticketPermissionSyncInProgress = new Set();
const ticketFeedbackTimers = new Map();
const ticketFeedbackFinalizations = new Set();

function initialConfig(guildId) {
  return {
    guildId,
    panel: {
      title: 'BOT MWEN Support',
      description: 'Choose an option below to open a private support ticket.',
      channelId: '',
      buttons: [{
        id: 'general',
        name: 'General Support',
        style: 'primary',
        emoji: '🎫',
        categoryId: '',
        allowedStaffRoleIds: [],
        questions: [{ label: 'How can we help you?', placeholder: '', required: true, paragraph: true }]
      }],
      messageId: '',
      publishedChannelId: ''
    },
    settings: { logsChannelId: '', preventDuplicates: true, feedbackTimeoutHours: 24 },
    ticketCounter: 0,
    tickets: [],
    logs: []
  };
}

function writeConfigs() {
  fs.mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
  const tempFile = `${dataFile}.${process.pid}.tmp`;
  fs.writeFileSync(tempFile, JSON.stringify({ version: 2, servers: configs }, null, 2), { mode: 0o600 });
  fs.renameSync(tempFile, dataFile);
  fs.chmodSync(dataFile, 0o600);
}

function requireExplicitEmptyTicketStore() {
  return process.env.NODE_ENV === 'production' &&
    Boolean(process.env.RAILWAY_PUBLIC_DOMAIN || process.env.RAILWAY_PROJECT_ID) &&
    process.env.ALLOW_EMPTY_TICKET_DATA !== 'true';
}

function loadConfigs() {
  console.info(`[storage] Ticket data directory selected (source=${dataDirectorySource}, configured=${Boolean(configuredDataDirectory)}, serversFilePresent=${fs.existsSync(dataFile)}, legacyFilePresent=${fs.existsSync(legacyDataFile)}).`);
  fs.mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
  try {
    const stored = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    if (stored.version === 2 && stored.servers && typeof stored.servers === 'object' && !Array.isArray(stored.servers)) {
      const serverCount = Object.keys(stored.servers).length;
      if (serverCount === 0 && requireExplicitEmptyTicketStore()) {
        throw new Error(`Ticket data at ${dataFile} has no server configurations. Refusing to start with an empty Railway ticket store; verify the persistent volume before continuing.`);
      }
      console.info(`[storage] Loaded persistent ticket configuration (servers=${serverCount}, file=${dataFile}).`);
      return stored.servers;
    }
    throw new Error('Server configuration file has an unsupported format.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`Could not load dashboard data at ${dataFile}: ${error.message}`);
  }

  try {
    const legacy = JSON.parse(fs.readFileSync(legacyDataFile, 'utf8'));
    const guildId = legacy.guildId || process.env.GUILD_ID;
    if (!isSnowflake(guildId)) {
      throw new Error('The old single-server config has no valid guild ID. Set GUILD_ID temporarily to migrate it.');
    }
    const migrated = { ...initialConfig(guildId), ...legacy, guildId };
    const result = { [guildId]: migrated };
    const tempFile = `${dataFile}.${process.pid}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify({ version: 2, servers: result }, null, 2), { mode: 0o600 });
    fs.renameSync(tempFile, dataFile);
    fs.chmodSync(dataFile, 0o600);
    console.log(`Migrated existing ticket data for Discord server ${guildId}.`);
    return result;
  } catch (error) {
    if (error.code === 'ENOENT') {
      if (requireExplicitEmptyTicketStore()) {
        throw new Error(`Persistent ticket data was not found at ${dataFile}. Refusing to initialize defaults on Railway; verify that the volume is mounted at the selected data directory and that it contains servers.json (or the legacy tickets.json). Set BOT_MWEN_DATA_DIR or DATA_DIR to the exact volume mount path. Set ALLOW_EMPTY_TICKET_DATA=true only after confirming this is a deliberate first-time installation with no existing ticket data to preserve.`);
      }
      console.warn(`[storage] No existing ticket configuration found (file=${dataFile}); the bot can create an empty store.`);
      return {};
    }
    throw new Error(`Could not migrate dashboard data: ${error.message}`);
  }
}

let configs = loadConfigs();

function numberedTicketChannel(name) {
  const match = /^ticket-(\d+)$/.exec(name || '');
  if (!match) return 0;
  const number = Number(match[1]);
  return Number.isSafeInteger(number) ? number : 0;
}

function ticketNumberFromRecord(ticket) {
  const recordedNumber = Number(ticket.ticketNumber);
  return Number.isSafeInteger(recordedNumber) && recordedNumber > 0
    ? recordedNumber
    : numberedTicketChannel(ticket.channelName);
}

function formatTicketReference(ticket) {
  const number = ticketNumberFromRecord(ticket);
  return number
    ? `Ticket #${String(number).padStart(4, '0')}`
    : `Ticket ${ticket.channelName}`;
}

function highestTicketNumber(config, channelNames = []) {
  let highest = Number.isSafeInteger(config.ticketCounter) && config.ticketCounter > 0 ? config.ticketCounter : 0;
  highest = Math.max(highest, config.tickets.length);
  for (const ticket of config.tickets) highest = Math.max(highest, ticketNumberFromRecord(ticket));
  for (const name of channelNames) highest = Math.max(highest, numberedTicketChannel(name));
  return highest;
}

function getConfig(guildId) {
  if (!isSnowflake(guildId)) throw new Error('A valid guild ID is required to load server settings.');
  if (!configs[guildId]) {
    configs[guildId] = initialConfig(guildId);
    writeConfigs();
  }
  const config = configs[guildId];
  let changed = false;
  if (!Number.isInteger(config.settings.feedbackTimeoutHours) ||
      config.settings.feedbackTimeoutHours < 1 ||
      config.settings.feedbackTimeoutHours > 168) {
    config.settings.feedbackTimeoutHours = 24;
    changed = true;
  }
  const legacyStaffRoleIds = Array.isArray(config.settings.staffRoleIds)
    ? config.settings.staffRoleIds
    : [];
  for (const button of config.panel.buttons) {
    if (!Array.isArray(button.allowedStaffRoleIds)) {
      button.allowedStaffRoleIds = [...legacyStaffRoleIds];
      changed = true;
    }
  }
  for (const ticket of config.tickets) {
    if (!Array.isArray(ticket.allowedStaffRoleIds)) {
      const button = config.panel.buttons.find((item) => item.id === ticket.buttonId);
      ticket.allowedStaffRoleIds = [...(button?.allowedStaffRoleIds || [])];
      changed = true;
    }
  }
  if (Object.hasOwn(config.settings, 'staffRoleIds')) {
    delete config.settings.staffRoleIds;
    changed = true;
  }
  const highestExistingNumber = highestTicketNumber(config);
  if (config.ticketCounter !== highestExistingNumber) {
    config.ticketCounter = highestExistingNumber;
    changed = true;
  }
  if (changed) writeConfigs();
  return config;
}

function saveConfig(nextConfig) {
  if (!isSnowflake(nextConfig?.guildId)) throw new Error('A valid guild ID is required to save server settings.');
  const existingCounter = configs[nextConfig.guildId]?.ticketCounter || 0;
  nextConfig.ticketCounter = Math.max(existingCounter, highestTicketNumber(nextConfig));
  configs[nextConfig.guildId] = nextConfig;
  writeConfigs();
  return nextConfig;
}

function reserveTicketNumber(guildId, channelNames = []) {
  const config = getConfig(guildId);
  const currentNumber = highestTicketNumber(config, channelNames);
  if (currentNumber >= Number.MAX_SAFE_INTEGER) throw new Error('The ticket number counter has reached its safe limit.');
  config.ticketCounter = currentNumber + 1;
  saveConfig(config);
  return config.ticketCounter;
}

function addLog(guildId, message) {
  const config = getConfig(guildId);
  const entry = { at: new Date().toISOString(), message: String(message).slice(0, 1000) };
  config.logs.unshift(entry);
  config.logs.length = Math.min(config.logs.length, 1000);
  saveConfig(config);
  return entry;
}

function storeTranscript(ticketId, content) {
  if (!isSnowflake(ticketId)) throw new Error('Invalid ticket ID for transcript storage.');
  fs.mkdirSync(transcriptsDirectory, { recursive: true, mode: 0o700 });
  const transcriptFile = path.join(transcriptsDirectory, `${ticketId}.txt`);
  fs.writeFileSync(transcriptFile, content, { mode: 0o600 });
  fs.chmodSync(transcriptFile, 0o600);
}

function readTranscript(ticketId) {
  if (!isSnowflake(ticketId)) throw new Error('Invalid ticket ID for transcript storage.');
  try {
    return fs.readFileSync(path.join(transcriptsDirectory, `${ticketId}.txt`));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function formatTranscript(messages) {
  return [...messages.values()].reverse().map((message) => {
    const parts = [
      `[${message.createdAt.toISOString()}] ${message.author.tag}:`,
      message.content,
      ...message.embeds.flatMap((embed) => [
        embed.title || embed.data?.title || '',
        embed.description || embed.data?.description || '',
        ...(embed.fields || embed.data?.fields || []).map((field) => `${field.name}: ${field.value}`)
      ]),
      ...[...message.attachments.values()].map((attachment) => attachment.url)
    ];
    return parts.filter(Boolean).join(' ');
  }).join('\n') || 'No messages are available for this ticket.';
}

function ticketStaffRoleIds(ticket, config) {
  const button = config.panel.buttons.find((item) => item.id === ticket.buttonId);
  return Array.isArray(button?.allowedStaffRoleIds) ? button.allowedStaffRoleIds : [];
}

function isTicketStaff(member, ticket, config) {
  return Boolean(
    member?.permissions?.has(PermissionFlagsBits.Administrator) ||
    ticketStaffRoleIds(ticket, config).some((roleId) => member?.roles?.cache?.has(roleId))
  );
}

function ticketPermissionOverwrites(guild, openerId, staffRoleIds, botId) {
  const selectedRoleIds = new Set(staffRoleIds);
  const staffPermissions = [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.ReadMessageHistory
  ];
  return [
    {
      id: guild.roles.everyone.id,
      deny: staffPermissions
    },
    ...[...guild.roles.cache.values()]
      .filter((role) => role.id !== guild.roles.everyone.id)
      .map((role) => selectedRoleIds.has(role.id)
        ? { id: role.id, allow: staffPermissions }
        : { id: role.id, deny: staffPermissions }),
    {
      id: openerId,
      allow: staffPermissions
    },
    {
      id: botId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.ManageChannels
      ]
    }
  ];
}

async function syncTicketChannelPermissions(guild, channel, ticket, config, botId) {
  const roleIds = ticketStaffRoleIds(ticket, config);
  await channel.permissionOverwrites.set(
    ticketPermissionOverwrites(guild, ticket.openerId, roleIds, botId),
    'Synchronizing ticket category staff access'
  );
  ticket.allowedStaffRoleIds = [...roleIds];
}

async function syncGuildTicketPermissions(guild, config, botId) {
  if (ticketPermissionSyncInProgress.has(guild.id)) {
    throw new Error(`Ticket permission synchronization is already active for server ${guild.id}.`);
  }
  ticketPermissionSyncInProgress.add(guild.id);
  try {
    await guild.roles.fetch();
    const channels = [];
    for (const ticket of config.tickets) {
      const channel = await guild.channels.fetch(ticket.channelId).catch((error) => {
        if (error.code === 10003) return null;
        throw error;
      });
      if (channel) channels.push({ ticket, channel });
    }
    for (const { ticket, channel } of channels) {
      await channel.permissionOverwrites.set(
        ticketPermissionOverwrites(guild, ticket.openerId, [], botId),
        'Restricting ticket access before synchronizing staff roles'
      );
      ticket.allowedStaffRoleIds = [...ticketStaffRoleIds(ticket, config)];
    }
    saveConfig(config);
    for (const { ticket, channel } of channels) {
      await syncTicketChannelPermissions(guild, channel, ticket, config, botId);
    }
    saveConfig(config);
  } finally {
    ticketPermissionSyncInProgress.delete(guild.id);
  }
}

async function createTicket(guild, config, button, opener, botId, answers) {
  await guild.roles.fetch();
  const existingChannels = await guild.channels.fetch();
  const ticketNumber = reserveTicketNumber(config.guildId, [...existingChannels.values()].map((channel) => channel.name));
  const allowedStaffRoleIds = ticketStaffRoleIds({ buttonId: button.id }, config);
  const channel = await guild.channels.create({
    name: `ticket-${String(ticketNumber).padStart(4, '0')}`,
    type: ChannelType.GuildText,
    permissionOverwrites: ticketPermissionOverwrites(guild, opener.id, allowedStaffRoleIds, botId),
    reason: `Ticket #${String(ticketNumber).padStart(4, '0')} opened by ${opener.tag}`,
    ...(button.categoryId ? { parent: button.categoryId } : {})
  });
  const ticket = {
    ticketNumber,
    channelId: channel.id,
    channelName: channel.name,
    controlMessageId: '',
    openerId: opener.id,
    openerTag: opener.tag,
    buttonId: button.id,
    buttonName: button.name,
    allowedStaffRoleIds: [...allowedStaffRoleIds],
    status: 'open',
    claimedBy: null,
    createdAt: new Date().toISOString(),
    closedAt: null,
    answers
  };
  try {
    const answerEmbed = new EmbedBuilder()
      .setColor(0x6658e8)
      .setTitle(`#${String(ticketNumber).padStart(4, '0')} — ${button.name} — Ticket`)
      .setDescription(`Opened by ${opener.tag} (<@${opener.id}>)`)
      .setTimestamp();
    const staffMentions = allowedStaffRoleIds.map((roleId) => `<@&${roleId}>`).join(' ');
    await channel.send({
      content: staffMentions || undefined,
      embeds: [answerEmbed],
      allowedMentions: { roles: allowedStaffRoleIds }
    });
    for (const { question, answer } of answers) {
      const characters = Array.from(answer || '—');
      for (let offset = 0; offset < characters.length; offset += 1750) {
        const continued = offset > 0 ? ' (continued)' : '';
        await channel.send({
          content: `**${question}${continued}**\n${characters.slice(offset, offset + 1750).join('')}`,
          allowedMentions: { parse: [] }
        });
      }
    }
    const controlMessage = await channel.send({
      content: `Ticket #${String(ticketNumber).padStart(4, '0')} controls`,
      components: ticketControlRows('open')
    });
    ticket.controlMessageId = controlMessage.id;
    config.tickets.push(ticket);
    saveConfig(config);
  } catch (error) {
    await channel.delete('Ticket setup did not complete').catch((deleteError) => {
      console.error(`Could not clean up incomplete ticket channel ${channel.id}: ${deleteError.message}`);
    });
    throw error;
  }
  return { ticket, channel };
}

function validateConfig(input, currentConfig) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Configuration must be an object.');
  const { panel, settings } = input;
  if (!panel || typeof panel !== 'object' || !settings || typeof settings !== 'object') {
    throw new Error('Panel and ticket settings are required.');
  }
  const title = typeof panel.title === 'string' ? panel.title.trim() : '';
  if (panel.description !== undefined && typeof panel.description !== 'string') throw new Error('Panel description must be text.');
  const description = (panel.description || '').trim();
  if (!title || title.length > 100) throw new Error('Panel title must contain 1–100 characters.');
  if (description.length > 1000) throw new Error('Panel description cannot exceed 1,000 characters.');
  if (!isSnowflake(panel.channelId)) throw new Error('Select a valid panel channel.');
  if (!Array.isArray(panel.buttons) || panel.buttons.length < 1 || panel.buttons.length > 25) {
    throw new Error('A panel must contain between 1 and 25 buttons.');
  }
  const ids = new Set();
  const buttons = panel.buttons.map((item) => {
    if (!item || typeof item !== 'object') throw new Error('Each panel button must be an object.');
    const id = typeof item.id === 'string' ? item.id : '';
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!/^[a-z0-9_-]{1,32}$/.test(id) || ids.has(id)) {
      throw new Error('Panel button IDs must be unique lowercase letters, numbers, dashes, or underscores.');
    }
    ids.add(id);
    if (!name || name.length > 80) throw new Error('Button names must contain 1–80 characters.');
    if (!validStyles.has(item.style)) throw new Error(`"${name}" has an invalid button color.`);
    if (item.emoji && (typeof item.emoji !== 'string' || item.emoji.length > 100)) throw new Error(`"${name}" has an invalid emoji.`);
    if (item.emoji) {
      try {
        new ButtonBuilder().setEmoji(item.emoji);
      } catch {
        throw new Error(`"${name}" has an invalid emoji.`);
      }
    }
    if (item.categoryId && !isSnowflake(item.categoryId)) throw new Error(`"${name}" has an invalid ticket category.`);
    if (!Array.isArray(item.allowedStaffRoleIds) || item.allowedStaffRoleIds.length > 20 ||
        item.allowedStaffRoleIds.some((roleId) => !isSnowflake(roleId)) ||
        new Set(item.allowedStaffRoleIds).size !== item.allowedStaffRoleIds.length) {
      throw new Error(`Select up to 20 valid, unique allowed staff roles for "${name}".`);
    }
    if (!Array.isArray(item.questions) || item.questions.length < 1 || item.questions.length > 5) {
      throw new Error(`"${name}" must have between 1 and 5 form questions.`);
    }
    const questions = item.questions.map((question) => {
      if (!question || typeof question !== 'object') throw new Error(`"${name}" contains an invalid question.`);
      const label = typeof question.label === 'string' ? question.label.trim() : '';
      if (question.placeholder !== undefined && typeof question.placeholder !== 'string') {
        throw new Error(`The placeholder for "${label || 'this question'}" must be text.`);
      }
      if (typeof question.required !== 'boolean' || typeof question.paragraph !== 'boolean') {
        throw new Error(`"${label || 'This question'}" must have valid required and answer-format settings.`);
      }
      const placeholder = question.placeholder || '';
      if (!label || label.length > 45) throw new Error('Question labels must contain 1–45 characters.');
      if (placeholder.length > 100) throw new Error(`The placeholder for "${label}" cannot exceed 100 characters.`);
      return { label, placeholder, required: question.required, paragraph: question.paragraph };
    });
    return {
      id,
      name,
      style: item.style,
      emoji: item.emoji || '',
      categoryId: item.categoryId || '',
      allowedStaffRoleIds: item.allowedStaffRoleIds,
      questions
    };
  });
  if (settings.preventDuplicates !== undefined && typeof settings.preventDuplicates !== 'boolean') {
    throw new Error('Prevent duplicate tickets must be enabled or disabled.');
  }
  if (settings.logsChannelId && !isSnowflake(settings.logsChannelId)) throw new Error('Select a valid ticket log channel.');
  const feedbackTimeoutHours = settings.feedbackTimeoutHours ??
    currentConfig.settings?.feedbackTimeoutHours ??
    24;
  if (!Number.isInteger(feedbackTimeoutHours) || feedbackTimeoutHours < 1 || feedbackTimeoutHours > 168) {
    throw new Error('Feedback timeout must be between 1 and 168 hours.');
  }
  return {
    guildId: currentConfig.guildId,
    panel: {
      title,
      description,
      channelId: panel.channelId,
      buttons,
      messageId: currentConfig.panel.messageId,
      publishedChannelId: currentConfig.panel.publishedChannelId
    },
    settings: {
      logsChannelId: settings.logsChannelId || '',
      preventDuplicates: settings.preventDuplicates === true,
      feedbackTimeoutHours
    },
    tickets: currentConfig.tickets,
    logs: currentConfig.logs
  };
}

function publicUser(user) {
  return {
    id: user.id,
    username: user.global_name || user.username,
    avatar: user.avatar
      ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=96`
      : null
  };
}

function oauthRedirectPath() {
  if (!process.env.DISCORD_REDIRECT_URI) return null;
  try {
    const redirect = new URL(process.env.DISCORD_REDIRECT_URI);
    if (!['http:', 'https:'].includes(redirect.protocol) || redirect.username || redirect.password || redirect.hash) return null;
    return redirect.pathname;
  } catch {
    return null;
  }
}

function configuredOAuth() {
  return Boolean(process.env.DISCORD_CLIENT_ID && process.env.DISCORD_CLIENT_SECRET && oauthRedirectPath());
}

async function discordJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(10000),
    headers: { Accept: 'application/json', ...(options.headers || {}) }
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(`Discord API returned HTTP ${response.status}.`);
    error.status = response.status;
    if (response.status === 429) {
      const retryAfter = Number(response.headers.get('retry-after'));
      if (Number.isFinite(retryAfter) && retryAfter > 0) error.retryAfterMs = retryAfter * 1000;
    }
    throw error;
  }
  return payload;
}

async function refreshAccessToken(req) {
  if (!req.session?.accessToken) throw Object.assign(new Error('Sign in with Discord to continue.'), { status: 401 });
  if (req.session.tokenExpiresAt > Date.now() + 60000) return req.session.accessToken;
  if (!req.session.refreshToken) throw Object.assign(new Error('Your Discord authorization expired. Sign in again.'), { status: 401 });
  const tokens = await discordJson('https://discord.com/api/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.DISCORD_CLIENT_ID,
      client_secret: process.env.DISCORD_CLIENT_SECRET,
      grant_type: 'refresh_token',
      refresh_token: req.session.refreshToken
    })
  });
  req.session.accessToken = tokens.access_token;
  req.session.refreshToken = tokens.refresh_token || req.session.refreshToken;
  req.session.tokenExpiresAt = Date.now() + Number(tokens.expires_in || 3600) * 1000;
  return req.session.accessToken;
}

async function fetchUserGuilds(req) {
  const accessToken = await refreshAccessToken(req);
  return discordJson('https://discord.com/api/v10/users/@me/guilds', {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
}

async function fetchCachedUserGuilds(req, { forceRefresh = false } = {}) {
  const cachedGuilds = req.session?.guildPermissionsCache;
  if (!forceRefresh && Array.isArray(cachedGuilds) &&
      req.session.guildPermissionsCacheExpiresAt > Date.now()) {
    return cachedGuilds;
  }

  const guilds = await fetchUserGuilds(req);
  if (!Array.isArray(guilds)) {
    throw Object.assign(new Error('Discord returned an invalid server list.'), { status: 502 });
  }
  req.session.guildPermissionsCache = guilds.map(({ id, name, icon, owner, permissions }) => ({
    id,
    name,
    icon,
    owner,
    permissions
  }));
  req.session.guildPermissionsCacheExpiresAt = Date.now() + guildPermissionCacheTtlMs;
  return req.session.guildPermissionsCache;
}

function hasManagePermission(guild) {
  return guild.owner === true || (BigInt(guild.permissions || '0') & managementPermissions) !== 0n;
}

function sendError(res, status, message) {
  return res.status(status).json({ error: message });
}

function safeErrorDetails(error) {
  return {
    name: typeof error?.name === 'string' ? error.name.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) : 'Error',
    code: typeof error?.code === 'string' || typeof error?.code === 'number' ? String(error.code).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) : 'none',
    status: Number.isInteger(error?.status) ? error.status : 'none'
  };
}

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function validateOrigin(req, res, next) {
  const origin = req.get('origin');
  const expected = process.env.DASHBOARD_ORIGIN || `${req.protocol}://${req.get('host')}`;
  try {
    if (!origin || new URL(origin).origin !== new URL(expected).origin) {
      return sendError(res, 403, 'Request origin was not allowed.');
    }
  } catch {
    return sendError(res, 403, 'Request origin was not allowed.');
  }
  next();
}

function requireSessionAccess(req, res, next) {
  if (!configuredOAuth()) {
    return sendError(res, 503, 'Dashboard OAuth is not configured. Add DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET, and DISCORD_REDIRECT_URI to .env.');
  }
  if (!req.session?.userId || !req.session?.accessToken) return sendError(res, 401, 'Sign in with Discord to continue.');
  asyncRoute(async (request, response, done) => {
    try {
      await refreshAccessToken(request);
      done();
    } catch (error) {
      const details = safeErrorDetails(error);
      console.error(`Could not refresh dashboard authorization (name=${details.name}, code=${details.code}, status=${details.status}).`);
      if (error.status === 401 || error.status === 400) {
        request.session.destroy(() => {});
        return sendError(response, 401, 'Your Discord authorization expired. Sign in again.');
      }
      return sendError(response, 503, 'Could not refresh your Discord authorization. Please try again.');
    }
  })(req, res, next);
}

function requireManagedGuild(client) {
  return asyncRoute(async (req, res, next) => {
    if (!isSnowflake(req.params.guildId)) return sendError(res, 400, 'Invalid Discord server ID.');
    let userGuilds;
    try {
      userGuilds = await fetchCachedUserGuilds(req);
    } catch (error) {
      const details = safeErrorDetails(error);
      console.error(`Could not verify server permissions (name=${details.name}, code=${details.code}, status=${details.status}).`);
      if (error.status === 401 || error.status === 400) {
        req.session.destroy(() => {});
        return sendError(res, 401, 'Your Discord authorization expired. Sign in again.');
      }
      if (error.status === 429) {
        const waitSeconds = Math.max(1, Math.ceil((error.retryAfterMs || 5000) / 1000));
        return sendError(res, 503, `Discord is temporarily rate-limiting permission checks. Please wait ${waitSeconds} seconds, then try again.`);
      }
      if (error.status === 403) {
        return sendError(res, 503, 'Discord denied the permission check. Sign out and sign in again to restore the required authorization.');
      }
      return sendError(res, 503, 'Could not verify your server permissions with Discord. Please try again.');
    }
    const authorizedGuild = userGuilds.find((guild) => guild.id === req.params.guildId && hasManagePermission(guild));
    if (!authorizedGuild) return sendError(res, 403, 'You need Manage Server or Administrator permission for this server.');
    if (!client.isReady?.() || !client.user) return sendError(res, 503, 'BOT MWEN is not connected to Discord yet.');
    const guild = client.guilds.cache.get(req.params.guildId) || await client.guilds.fetch(req.params.guildId).catch(() => null);
    if (!guild) return sendError(res, 409, 'BOT MWEN is not installed in this server yet. Invite the bot, then sync your servers.');
    req.managedGuild = authorizedGuild;
    req.discordGuild = guild;
    req.serverConfig = getConfig(guild.id);
    next();
  });
}

function requireGuildMember() {
  return asyncRoute(async (req, res, next) => {
    if (ticketPermissionSyncInProgress.has(req.params.guildId)) {
      return sendError(res, 503, 'Ticket access settings are being updated. Please try again shortly.');
    }
    try {
      req.discordMember = await req.discordGuild.members.fetch(req.session.userId);
    } catch (error) {
      if (error.code === 10007) return sendError(res, 403, 'You are no longer a member of this Discord server.');
      const details = safeErrorDetails(error);
      console.error(`Could not verify dashboard member roles (name=${details.name}, code=${details.code}, status=${details.status}).`);
      return sendError(res, 503, 'Could not verify your Discord server roles. Please try again.');
    }
    next();
  });
}

function inviteUrl(guildId) {
  const permissionFlags = [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.EmbedLinks,
    PermissionFlagsBits.ReadMessageHistory,
    PermissionFlagsBits.ManageChannels
  ];
  const permissions = permissionFlags.reduce((value, flag) => value | flag, 0n);
  const url = new URL('https://discord.com/oauth2/authorize');
  url.searchParams.set('client_id', process.env.DISCORD_CLIENT_ID);
  url.searchParams.set('scope', 'bot applications.commands');
  url.searchParams.set('permissions', permissions.toString());
  url.searchParams.set('guild_id', guildId);
  url.searchParams.set('disable_guild_select', 'true');
  return url.toString();
}

function buildPanelMessage(panel) {
  const styles = {
    primary: ButtonStyle.Primary,
    secondary: ButtonStyle.Secondary,
    success: ButtonStyle.Success,
    danger: ButtonStyle.Danger
  };
  const embed = new EmbedBuilder()
    .setColor(0x6658e8)
    .setTitle(panel.title)
    .setDescription(panel.description || 'Choose an option below to open a private support ticket.');
  const buttons = panel.buttons.map((button) => {
    const component = new ButtonBuilder().setCustomId(`ticket:create:${button.id}`).setLabel(button.name).setStyle(styles[button.style]);
    if (button.emoji) component.setEmoji(button.emoji);
    return component;
  });
  const rows = [];
  for (let index = 0; index < buttons.length; index += 5) rows.push(new ActionRowBuilder().addComponents(buttons.slice(index, index + 5)));
  return { embeds: [embed], components: rows };
}

async function syncPublishedTicketPanel(guild, config, botUser) {
  const { channelId, messageId, publishedChannelId } = config.panel;
  if (!channelId || !messageId || publishedChannelId !== channelId) return false;

  const channel = await guild.channels.fetch(channelId).catch((error) => {
    if (error.code === 10003) return null;
    throw error;
  });
  if (!channel || ![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type)) {
    console.warn(`[ticket:${guild.id}] Saved panel channel is unavailable or not a supported text channel; leaving the saved panel configuration unchanged.`);
    return false;
  }
  const permissions = channel.permissionsFor(botUser);
  if (!permissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])) {
    console.warn(`[ticket:${guild.id}] Cannot refresh the saved ticket panel because the bot lacks channel permissions.`);
    return false;
  }
  const message = await channel.messages.fetch(messageId).catch((error) => {
    if (error.code === 10008) return null;
    throw error;
  });
  if (!message) {
    console.warn(`[ticket:${guild.id}] Saved ticket panel message no longer exists; leaving it unchanged rather than posting a duplicate.`);
    return false;
  }
  await message.edit(buildPanelMessage(config.panel));
  console.info(`[ticket:${guild.id}] Refreshed the existing ticket panel from saved configuration (buttons=${config.panel.buttons.length}).`);
  return true;
}

function addTicketLog(guild, guildConfig, message) {
  addLog(guildConfig.guildId, message);
  console.log(`[ticket:${guildConfig.guildId}] ${message}`);
  if (!guildConfig.settings.logsChannelId) return;
  return guild.channels.fetch(guildConfig.settings.logsChannelId).then((channel) => {
    if (!channel?.isTextBased() || !channel.send) throw new Error('The configured ticket log channel is unavailable or not text-based.');
    return channel.send({ content: `**Ticket log** — ${message}` });
  }).catch((error) => {
    console.error(`Could not post ticket log for ${guildConfig.guildId}: ${error.message}`);
  });
}

function ticketControlRows(status) {
  if (status === 'open') {
    return [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('ticket:claim').setLabel('Claim Ticket').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('ticket:close').setLabel('Close Ticket').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('ticket:transcript').setLabel('Transcript').setStyle(ButtonStyle.Secondary)
    )];
  }
  return [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('ticket:reopen').setLabel('Reopen Ticket').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('ticket:delete').setLabel('Delete Ticket').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId('ticket:transcript').setLabel('Transcript').setStyle(ButtonStyle.Secondary)
  )];
}

function feedbackButtonRows(stage) {
  if (stage === 'satisfaction') {
    return [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('ticket:feedback:satisfied').setLabel('Satisfied').setEmoji('✅').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId('ticket:feedback:unsatisfied').setLabel('Not Satisfied').setEmoji('❌').setStyle(ButtonStyle.Danger)
    )];
  }
  return [new ActionRowBuilder().addComponents(
    ...[1, 2, 3, 4, 5].map((rating) => new ButtonBuilder()
      .setCustomId(`ticket:feedback:rating:${rating}`)
      .setLabel(`${'⭐'.repeat(rating)} (${rating})`)
      .setStyle(rating >= 4 ? ButtonStyle.Success : rating >= 3 ? ButtonStyle.Primary : ButtonStyle.Secondary))
  )];
}

function feedbackTimerKey(guildId, channelId) {
  return `${guildId}:${channelId}`;
}

function clearTicketFeedbackTimer(guildId, channelId) {
  const key = feedbackTimerKey(guildId, channelId);
  const timer = ticketFeedbackTimers.get(key);
  if (timer) clearTimeout(timer);
  ticketFeedbackTimers.delete(key);
}

function scheduleTicketFeedback(guild, ticket, config) {
  clearTicketFeedbackTimer(config.guildId, ticket.channelId);
  if (ticket.status !== 'awaiting_feedback' || ticket.feedback?.cancelledAt || !ticket.feedback?.expiresAt) return;
  const expiresAt = Date.parse(ticket.feedback.expiresAt);
  if (!Number.isFinite(expiresAt)) throw new Error(`Ticket ${ticket.channelId} has an invalid feedback expiry.`);
  const key = feedbackTimerKey(config.guildId, ticket.channelId);
  const timeoutDelay = ticket.feedback.rating
    ? 0
    : Math.max(0, expiresAt - Date.now());
  const timer = setTimeout(async () => {
    ticketFeedbackTimers.delete(key);
    try {
      const channel = await guild.channels.fetch(ticket.channelId);
      if (!channel) throw new Error(`Ticket channel ${ticket.channelId} is unavailable for feedback finalization.`);
      await finalizeTicketFeedback(guild, channel, ticket, config, 'timeout');
    } catch (error) {
      console.error(`Could not finalize feedback for ticket ${ticket.channelId}: ${error.message}`);
      if (ticket.status === 'awaiting_feedback' && !ticket.feedback?.cancelledAt) {
        const retry = setTimeout(() => scheduleTicketFeedback(guild, ticket, config), 60_000);
        retry.unref?.();
        ticketFeedbackTimers.set(key, retry);
      }
    }
  }, timeoutDelay);
  timer.unref?.();
  ticketFeedbackTimers.set(key, timer);
}

async function beginTicketFeedback(guild, channel, ticket, config, closedBy, staffMemberId) {
  if (ticket.status !== 'open') throw new Error('Only open tickets can begin feedback.');
  clearTicketFeedbackTimer(config.guildId, ticket.channelId);

  if (ticket.feedback?.rating) {
    try {
      if (ticket.controlMessageId) {
        const controlMessage = await channel.messages.fetch(ticket.controlMessageId).catch((error) => {
          if (error.code === 10008) return null;
          throw error;
        });
        await controlMessage?.edit({
          content: `Ticket closed by <@${closedBy}>. Feedback was already submitted.`,
          components: ticketControlRows('closed')
        });
      }
      storeTranscript(ticket.channelId, formatTranscript(await channel.messages.fetch({ limit: 100 })));
      await channel.permissionOverwrites.edit(ticket.openerId, { ViewChannel: false });
      ticket.status = 'closed';
      ticket.closedAt = new Date().toISOString();
      saveConfig(config);
    } catch (error) {
      ticket.status = 'open';
      ticket.closedAt = null;
      try {
        await channel.permissionOverwrites.edit(ticket.openerId, { ViewChannel: true, SendMessages: true });
      } catch (permissionError) {
        console.error(`Could not restore ticket creator access after a failed close for ${ticket.channelId}: ${permissionError.message}`);
      }
      throw error;
    }
    await addTicketLog(guild, config, `${formatTicketReference(ticket)} was closed by <@${closedBy}>. Existing feedback was retained; no second rating was requested.`);
    return;
  }

  if (ticket.feedback?.startedAt && (ticket.feedback.cancelledAt || ticket.feedback.timedOutAt)) {
    ticket.feedbackHistory = [...(Array.isArray(ticket.feedbackHistory) ? ticket.feedbackHistory : []), ticket.feedback];
  }
  const now = new Date();
  const timeoutHours = config.settings.feedbackTimeoutHours || 24;
  ticket.status = 'awaiting_feedback';
  ticket.closedBy = closedBy;
  ticket.closedAt = null;
  ticket.feedback = {
    startedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + timeoutHours * 60 * 60 * 1000).toISOString(),
    closedBy,
    staffMemberId: staffMemberId || null,
    satisfaction: null,
    rating: null,
    messageId: ''
  };
  saveConfig(config);

  let feedbackMessage;
  try {
    try {
      await channel.permissionOverwrites.edit(ticket.openerId, {
        ViewChannel: true,
        ReadMessageHistory: true,
        SendMessages: true
      });
    } catch (error) {
      console.error(
        `[ticket:${config.guildId}] Could not preserve ViewChannel/ReadMessageHistory/SendMessages for ticket creator ${ticket.openerId} in ${channel.id} while awaiting feedback: ${error.message} (Discord code: ${error.code ?? 'unknown'}).`
      );
      throw error;
    }
    try {
      feedbackMessage = await channel.send({
        content: `Ticket #${String(Number(ticket.ticketNumber) || 0).padStart(4, '0')} is awaiting feedback from <@${ticket.openerId}>. Only the ticket creator can respond.`,
        embeds: [
          new EmbedBuilder()
            .setColor(0x6658e8)
            .setTitle('How was your support?')
            .setDescription('Please select whether you were satisfied with the support, then choose a 1–5 star rating.')
            .addFields(
              { name: 'Ticket', value: formatTicketReference(ticket), inline: true },
              { name: 'Staff member', value: staffMemberId ? `<@${staffMemberId}>` : 'Not recorded', inline: true }
            )
            .setTimestamp()
        ],
        components: feedbackButtonRows('satisfaction'),
        allowedMentions: { users: [ticket.openerId] }
      });
      console.log(`[ticket:${config.guildId}] Created in-channel feedback message ${feedbackMessage.id} for ${formatTicketReference(ticket)} in ${channel.id}; creator ${ticket.openerId}, timeout ${timeoutHours}h.`);
    } catch (error) {
      console.error(
        `[ticket:${config.guildId}] Discord refused to send the in-channel feedback prompt for ${formatTicketReference(ticket)} in ${channel.id}: ${error.message} (Discord code: ${error.code ?? 'unknown'}).`
      );
      throw error;
    }
    ticket.feedback.messageId = feedbackMessage.id;
    saveConfig(config);
    if (ticket.controlMessageId) {
      const controlMessage = await channel.messages.fetch(ticket.controlMessageId).catch((error) => {
        if (error.code === 10008) return null;
        throw error;
      });
      await controlMessage?.edit({
        content: `Ticket #${String(Number(ticket.ticketNumber) || 0).padStart(4, '0')} is awaiting feedback. Closed by <@${closedBy}>.`,
        components: ticketControlRows('awaiting_feedback')
      });
    }
    scheduleTicketFeedback(guild, ticket, config);
    await addTicketLog(guild, config, `${formatTicketReference(ticket)} was closed by <@${closedBy}> and is awaiting feedback for ${timeoutHours} hour(s).`);
  } catch (error) {
    clearTicketFeedbackTimer(config.guildId, ticket.channelId);
    try {
      await feedbackMessage?.edit({
        content: 'The feedback request could not be started. Please contact ticket staff.',
        components: []
      });
    } catch (cleanupError) {
      console.error(`Could not disable the incomplete feedback prompt for ${ticket.channelId}: ${cleanupError.message}`);
    }
    if (ticket.controlMessageId) {
      try {
        const controlMessage = await channel.messages.fetch(ticket.controlMessageId);
        await controlMessage?.edit({
          content: `Ticket reopened because the feedback request could not be started.`,
          components: ticketControlRows('open')
        });
      } catch (cleanupError) {
        console.error(`Could not restore open-ticket controls for ${ticket.channelId}: ${cleanupError.message}`);
      }
    }
    ticket.status = 'open';
    ticket.closedBy = null;
    ticket.feedback = null;
    saveConfig(config);
    throw error;
  }
}

async function chooseTicketFeedbackSatisfaction(guild, channel, ticket, config, userId, satisfaction) {
  if (ticket.status !== 'awaiting_feedback' || userId !== ticket.openerId) {
    return { ok: false, message: 'Only the original ticket creator can respond while feedback is open.' };
  }
  if (ticket.feedback?.cancelledAt || ticket.feedback?.finalizationStartedAt) {
    return { ok: false, message: 'This feedback request is no longer accepting responses.' };
  }
  if (!['satisfied', 'unsatisfied'].includes(satisfaction)) {
    return { ok: false, message: 'That feedback choice is invalid.' };
  }
  if (ticket.feedback?.satisfaction || ticket.feedback?.rating) {
    return { ok: false, message: 'A feedback choice has already been submitted.' };
  }
  ticket.feedback.satisfaction = satisfaction;
  ticket.feedback.satisfactionAt = new Date().toISOString();
  saveConfig(config);
  const message = await channel.messages.fetch(ticket.feedback.messageId);
  await message.edit({
    content: `Your satisfaction response was recorded. Please rate the service below. Only you can submit this rating.`,
    components: feedbackButtonRows('rating')
  });
  return { ok: true };
}

async function submitTicketFeedback(guild, channel, ticket, config, userId, rating) {
  if (ticket.status !== 'awaiting_feedback' || userId !== ticket.openerId) {
    return { ok: false, message: 'Only the original ticket creator can respond while feedback is open.' };
  }
  if (ticket.feedback?.cancelledAt || ticket.feedback?.finalizationStartedAt) {
    return { ok: false, message: 'This feedback request is no longer accepting responses.' };
  }
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    return { ok: false, message: 'Select a rating between one and five stars.' };
  }
  if (!ticket.feedback?.satisfaction) {
    return { ok: false, message: 'Choose a satisfaction response before submitting a rating.' };
  }
  if (ticket.feedback.rating || ticket.feedback.submittedAt) {
    return { ok: false, message: 'Feedback has already been submitted for this ticket.' };
  }
  ticket.feedback.rating = rating;
  ticket.feedback.submittedAt = new Date().toISOString();
  saveConfig(config);
  try {
    await finalizeTicketFeedback(guild, channel, ticket, config, 'submitted');
  } catch (error) {
    scheduleTicketFeedback(guild, ticket, config);
    throw error;
  }
  return { ok: true };
}

async function finalizeTicketFeedback(guild, channel, ticket, config, result) {
  if (ticket.status !== 'awaiting_feedback' || ticket.feedback?.cancelledAt) return;
  const key = feedbackTimerKey(config.guildId, ticket.channelId);
  if (ticketFeedbackFinalizations.has(key)) return;
  ticketFeedbackFinalizations.add(key);
  clearTicketFeedbackTimer(config.guildId, ticket.channelId);
  let accessRevoked = false;
  let finalized = false;
  const feedback = ticket.feedback;
  try {
    if (result === 'timeout' && !ticket.feedback.rating) {
      ticket.feedback.timedOutAt = new Date().toISOString();
      ticket.feedback.finalizationStartedAt = ticket.feedback.timedOutAt;
      saveConfig(config);
    }
    const satisfactionLabel = feedback.satisfaction === 'satisfied' ? 'Satisfied' :
      feedback.satisfaction === 'unsatisfied' ? 'Not satisfied' : 'Not received';
    const ratingLabel = Number.isInteger(feedback.rating) ? `${feedback.rating}/5 stars` : 'Not received';
    const staffLabel = feedback.staffMemberId ? `<@${feedback.staffMemberId}>` : 'Not recorded';
    const conclusion = result === 'timeout' && !feedback.rating
      ? 'The feedback period expired before a star rating was submitted.'
      : 'The ticket creator submitted feedback.';
    if (feedback.messageId) {
      const message = await channel.messages.fetch(feedback.messageId).catch((error) => {
        if (error.code === 10008) return null;
        throw error;
      });
      await message?.edit({
        content: `Feedback recorded for ${formatTicketReference(ticket)}.\n${conclusion}\nSatisfaction: **${satisfactionLabel}** · Rating: **${ratingLabel}**`,
        components: []
      });
    }
    if (ticket.status !== 'awaiting_feedback' || feedback.cancelledAt) return;
    storeTranscript(ticket.channelId, formatTranscript(await channel.messages.fetch({ limit: 100 })));
    if (ticket.status !== 'awaiting_feedback' || feedback.cancelledAt) return;
    await channel.permissionOverwrites.edit(ticket.openerId, { ViewChannel: false });
    accessRevoked = true;
    if (ticket.controlMessageId) {
      const controlMessage = await channel.messages.fetch(ticket.controlMessageId).catch((error) => {
        if (error.code === 10008) return null;
        throw error;
      });
      if (ticket.status !== 'awaiting_feedback' || feedback.cancelledAt) return;
      await controlMessage?.edit({
        content: `Ticket closed after feedback. Staff member: ${staffLabel}.`,
        components: ticketControlRows('closed')
      });
    }
    if (ticket.status !== 'awaiting_feedback' || feedback.cancelledAt) return;
    ticket.status = 'closed';
    ticket.closedAt = new Date().toISOString();
    feedback.finalizedAt = ticket.closedAt;
    saveConfig(config);
    finalized = true;
    await addTicketLog(
      guild,
      config,
      `Feedback report for ${formatTicketReference(ticket)} (${ticket.channelName}): staff member ${staffLabel}; satisfaction ${satisfactionLabel}; rating ${ratingLabel}. ${conclusion}`
    );
  } catch (error) {
    if (!finalized && ticket.status === 'awaiting_feedback' && !feedback.cancelledAt) {
      ticket.status = 'awaiting_feedback';
      ticket.closedAt = null;
      delete feedback.finalizedAt;
      if (accessRevoked) {
        try {
          await channel.permissionOverwrites.edit(ticket.openerId, { ViewChannel: true, SendMessages: true });
        } catch (permissionError) {
          console.error(`Could not restore ticket creator access after feedback finalization failed for ${ticket.channelId}: ${permissionError.message}`);
        }
      }
    }
    throw error;
  } finally {
    ticketFeedbackFinalizations.delete(key);
  }
}

async function stopTicketFeedback(guild, channel, ticket, config, reason = 'Feedback was cancelled because this ticket was reopened.') {
  clearTicketFeedbackTimer(config.guildId, ticket.channelId);
  if (ticket.status !== 'awaiting_feedback' || ticket.feedback?.cancelledAt) return;
  ticket.feedback.cancelledAt = new Date().toISOString();
  saveConfig(config);
  if (ticket.feedback.messageId) {
    try {
      const message = await channel.messages.fetch(ticket.feedback.messageId).catch((error) => {
        if (error.code === 10008) return null;
        throw error;
      });
      await message?.edit({
        content: reason,
        components: []
      });
    } catch (error) {
      delete ticket.feedback.cancelledAt;
      saveConfig(config);
      scheduleTicketFeedback(guild, ticket, config);
      throw error;
    }
  }
  saveConfig(config);
}

function createDashboard(client) {
  app.locals.discordClient = client;
  app.disable('x-powered-by');
  const trustProxy = process.env.TRUST_PROXY?.trim().toLowerCase() === 'true' || Boolean(
    process.env.RAILWAY_PUBLIC_DOMAIN ||
    process.env.RAILWAY_PROJECT_ID ||
    process.env.RAILWAY_SERVICE_ID
  );
  if (trustProxy) app.set('trust proxy', 1);
  else app.set('trust proxy', false);
  if (process.env.NODE_ENV === 'production' && !trustProxy) {
    throw new Error('TRUST_PROXY=true is required in production behind Railway HTTPS so secure dashboard cookies and client protocol are recognized.');
  }
  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('X-Frame-Options', 'DENY');
    res.set('Referrer-Policy', 'same-origin');
    res.set('Cache-Control', 'no-store');
    res.set('Content-Security-Policy', "default-src 'self'; img-src 'self' https://cdn.discordapp.com data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    next();
  });
  app.use(express.json({ limit: '32kb', strict: true }));
  if (process.env.NODE_ENV === 'production' && !process.env.SESSION_SECRET?.trim()) {
    throw new Error('SESSION_SECRET must be configured in production so dashboard sessions remain valid across restarts.');
  }
  const redisUrl = process.env.REDIS_URL?.trim();
  if (process.env.NODE_ENV === 'production' && !redisUrl) {
    throw new Error('REDIS_URL must be configured in production; dashboard authentication requires a persistent session store.');
  }
  const secret = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
  if (!process.env.SESSION_SECRET) console.warn('SESSION_SECRET is not set; dashboard sessions will be invalidated when the process restarts.');
  const redisClient = redisUrl ? createClient({ url: redisUrl }) : null;
  const sessionStoreKind = redisClient ? 'redis' : 'memory';
  app.locals.sessionStoreKind = sessionStoreKind;
  console.info(
    `[config] Runtime configuration (nodeEnv=${process.env.NODE_ENV || 'unset'}, railway=${Boolean(process.env.RAILWAY_PROJECT_ID || process.env.RAILWAY_SERVICE_ID)}, oauthConfigured=${configuredOAuth()}, clientIdConfigured=${Boolean(process.env.DISCORD_CLIENT_ID)}, clientSecretConfigured=${Boolean(process.env.DISCORD_CLIENT_SECRET)}, redirectUriConfigured=${Boolean(oauthRedirectPath())}, sessionSecretConfigured=${Boolean(process.env.SESSION_SECRET?.trim())}, redisUrlConfigured=${Boolean(redisUrl)}, proxyTrusted=${trustProxy}, dashboardOriginConfigured=${Boolean(process.env.DASHBOARD_ORIGIN)}).`
  );
  console.info(`[session] Session store selected: ${sessionStoreKind}.`);
  if (redisClient) {
    redisClient.on('error', (error) => {
      const details = safeErrorDetails(error);
      console.error(`Dashboard Redis session store error (name=${details.name}, code=${details.code}).`);
    });
    app.locals.sessionStoreReady = redisClient.connect().then(() => {
      console.info('[session] Redis connection established; Redis-backed sessions are active.');
    });
    app.locals.redisClient = redisClient;
  } else {
    app.locals.sessionStoreReady = Promise.resolve();
  }
  const sessionOptions = {
    name: 'botmwen.sid',
    secret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: 'auto',
      maxAge: 8 * 60 * 60 * 1000
    }
  };
  if (redisClient) sessionOptions.store = new RedisStore({ client: redisClient, prefix: 'botmwen:sess:' });
  if (process.env.NODE_ENV === 'production' && !sessionOptions.store) {
    throw new Error('Production dashboard sessions must use Redis; refusing to start with Express MemoryStore.');
  }
  app.use(session(sessionOptions));

  app.get('/', (req, res) => {
    delete req.session.dashboardGuildId;
    res.sendFile(path.join(__dirname, 'index.html'));
  });
  app.get('/servers/:guildId', (req, res) => {
    if (!isSnowflake(req.params.guildId)) return sendError(res, 400, 'Invalid Discord server ID.');
    req.session.dashboardGuildId = req.params.guildId;
    res.sendFile(path.join(__dirname, 'index.html'));
  });
  app.get('/api/session', (req, res) => {
    res.json({
      configured: configuredOAuth(),
      authenticated: Boolean(req.session?.userId && req.session?.accessToken),
      user: req.session?.userId
        ? { id: req.session.userId, username: req.session.username, avatar: req.session.avatar }
        : null
    });
  });

  app.get('/auth/login', (req, res) => {
    if (!configuredOAuth()) return sendError(res, 503, 'Set DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET, and DISCORD_REDIRECT_URI in .env.');
    const state = crypto.randomBytes(32).toString('hex');
    req.session.oauthState = state;
    const url = new URL('https://discord.com/oauth2/authorize');
    url.searchParams.set('client_id', process.env.DISCORD_CLIENT_ID);
    url.searchParams.set('redirect_uri', process.env.DISCORD_REDIRECT_URI);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', 'identify guilds');
    url.searchParams.set('state', state);
    req.session.save((error) => {
      if (error) {
        console.error(`[OAuth] Could not save sign-in state (secureRequest=${req.secure}, proxyTrust=${trustProxy}).`);
        return sendError(res, 500, 'Could not start Discord sign-in.');
      }
      console.info(`[OAuth] Sign-in state saved (secureRequest=${req.secure}, proxyTrust=${trustProxy}, redisStore=${Boolean(redisClient)}).`);
      res.redirect(url.toString());
    });
  });

  const oauthCallbackHandler = asyncRoute(async (req, res) => {
    if (!configuredOAuth()) return res.redirect('/?authError=not-configured');
    if (typeof req.query.error === 'string') return res.redirect('/?authError=denied');
    const { code, state } = req.query;
    const expectedState = req.session.oauthState;
    let stateFailure = null;
    if (typeof code !== 'string') stateFailure = 'missing_code';
    else if (typeof state !== 'string') stateFailure = 'missing_callback_state';
    else if (typeof expectedState !== 'string') stateFailure = 'missing_session_state';
    else if (Buffer.byteLength(state) !== Buffer.byteLength(expectedState) ||
        !crypto.timingSafeEqual(Buffer.from(state), Buffer.from(expectedState))) stateFailure = 'state_mismatch';
    if (stateFailure) {
      console.warn(`[OAuth] Callback state rejected (${stateFailure}, secureRequest=${req.secure}, proxyTrust=${trustProxy}, redisStore=${Boolean(redisClient)}).`);
      return res.redirect('/?authError=invalid-state');
    }
    const returnTo = isSnowflake(req.session.dashboardGuildId)
      ? `/servers/${req.session.dashboardGuildId}`
      : '/';
    let tokens;
    try {
      tokens = await discordJson('https://discord.com/api/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: process.env.DISCORD_CLIENT_ID,
          client_secret: process.env.DISCORD_CLIENT_SECRET,
          grant_type: 'authorization_code',
          code,
          redirect_uri: process.env.DISCORD_REDIRECT_URI
        })
      });
    } catch (error) {
      console.error(`[OAuth] Discord token exchange failed (status=${Number.isInteger(error.status) ? error.status : 'network'}).`);
      throw error;
    }
    const user = await discordJson('https://discord.com/api/v10/users/@me', {
      headers: { Authorization: `Bearer ${tokens.access_token}` }
    });
    const authorizedGuilds = await discordJson('https://discord.com/api/v10/users/@me/guilds', {
      headers: { Authorization: `Bearer ${tokens.access_token}` }
    });
    if (!authorizedGuilds.some(hasManagePermission)) return res.redirect('/?authError=permissions');
    try {
      await new Promise((resolve, reject) => req.session.regenerate((error) => error ? reject(error) : resolve()));
    } catch (error) {
      console.error('[OAuth] Could not rotate the dashboard session after sign-in.');
      throw error;
    }
    req.session.userId = user.id;
    req.session.username = user.global_name || user.username;
    req.session.avatar = publicUser(user).avatar;
    req.session.accessToken = tokens.access_token;
    req.session.refreshToken = tokens.refresh_token;
    req.session.tokenExpiresAt = Date.now() + Number(tokens.expires_in || 3600) * 1000;
    await new Promise((resolve, reject) => req.session.save((error) => error ? reject(error) : resolve()));
    console.info(`[OAuth] Sign-in completed and session saved (secureRequest=${req.secure}, proxyTrust=${trustProxy}, redisStore=${Boolean(redisClient)}).`);
    res.redirect(returnTo);
  });
  const configuredCallbackPath = oauthRedirectPath();
  if (configuredCallbackPath) app.get(configuredCallbackPath, oauthCallbackHandler);
  if (configuredCallbackPath !== '/auth/callback') app.get('/auth/callback', oauthCallbackHandler);
  app.use((req, res, next) => {
    if (oauthRedirectPath() && req.path === oauthRedirectPath()) return oauthCallbackHandler(req, res, next);
    next();
  });

  app.post('/auth/logout', validateOrigin, (req, res) => {
    req.session.destroy((error) => {
      if (error) return sendError(res, 500, 'Could not end the dashboard session.');
      res.clearCookie('botmwen.sid', { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production' });
      res.json({ ok: true });
    });
  });

  app.get('/api/servers', requireSessionAccess, asyncRoute(async (req, res) => {
    const guilds = await fetchCachedUserGuilds(req, { forceRefresh: true });
    const manageable = guilds.filter(hasManagePermission).map((guild) => {
      const iconExtension = guild.icon?.startsWith('a_') ? 'gif' : 'png';
      const botInstalled = Boolean(client.isReady?.() && client.guilds.cache.has(guild.id));
      return {
        id: guild.id,
        name: guild.name,
        icon: guild.icon ? `https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.${iconExtension}?size=128` : null,
        botInstalled,
        inviteUrl: botInstalled ? null : inviteUrl(guild.id)
      };
    }).sort((a, b) => a.name.localeCompare(b.name));
    res.json({ servers: manageable, botReady: Boolean(client.isReady?.()) });
  }));

  app.post('/api/servers/:guildId/select', validateOrigin, requireSessionAccess, requireManagedGuild(client), (req, res) => {
    req.session.activeGuildId = req.params.guildId;
    res.json({ ok: true, guildId: req.params.guildId, name: req.managedGuild.name });
  });

  const managed = [requireSessionAccess, requireManagedGuild(client)];
  app.get('/api/servers/:guildId/config', ...managed, requireGuildMember(), (req, res) => {
    const current = req.serverConfig;
    res.json({
      panel: current.panel,
      settings: current.settings,
      tickets: current.tickets.filter((ticket) => isTicketStaff(req.discordMember, ticket, current)),
      ticketStats: {
        total: current.tickets.length,
        open: current.tickets.filter((ticket) => ticket.status === 'open').length,
        awaitingFeedback: current.tickets.filter((ticket) => ticket.status === 'awaiting_feedback').length,
        closed: current.tickets.filter((ticket) => ticket.status === 'closed').length,
        deleted: current.tickets.filter((ticket) => ticket.status === 'deleted').length
      },
      logs: current.logs
    });
  });

  app.put('/api/servers/:guildId/config', validateOrigin, ...managed, asyncRoute(async (req, res) => {
    let nextConfig;
    try {
      nextConfig = validateConfig(req.body, req.serverConfig);
    } catch (error) {
      return sendError(res, 400, error.message);
    }
    const guild = req.discordGuild;
    const [channels, roles] = await Promise.all([guild.channels.fetch(), guild.roles.fetch()]);
    const byId = new Map([...channels.values()].filter(Boolean).map((channel) => [channel.id, channel]));
    const panelChannel = byId.get(nextConfig.panel.channelId);
    if (!panelChannel || ![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(panelChannel.type)) {
      return sendError(res, 400, 'Choose a text channel from the selected server for the panel.');
    }
    if (nextConfig.settings.logsChannelId) {
      const logChannel = byId.get(nextConfig.settings.logsChannelId);
      if (!logChannel || ![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(logChannel.type)) {
        return sendError(res, 400, 'Choose a text channel from the selected server for ticket logs.');
      }
    }
    for (const button of nextConfig.panel.buttons) {
      if (button.categoryId && byId.get(button.categoryId)?.type !== ChannelType.GuildCategory) {
        return sendError(res, 400, `Choose a valid category from the selected server for "${button.name}".`);
      }
    }
    for (const button of nextConfig.panel.buttons) {
      if (button.allowedStaffRoleIds.some((roleId) => {
        const role = roles.get(roleId);
        return !role || role.id === guild.id;
      })) {
        return sendError(res, 400, `Choose allowed staff roles from the selected server for "${button.name}".`);
      }
    }
    const ticketChannels = [];
    for (const ticket of nextConfig.tickets) {
      const channel = await guild.channels.fetch(ticket.channelId).catch((error) => {
        if (error.code === 10003) return null;
        throw error;
      });
      if (channel) ticketChannels.push({ ticket, channel });
    }
    if (ticketPermissionSyncInProgress.has(guild.id)) {
      return sendError(res, 503, 'Ticket access settings are already being updated. Please try again shortly.');
    }
    ticketPermissionSyncInProgress.add(guild.id);
    let policySaved = false;
    try {
      for (const { ticket, channel } of ticketChannels) {
        await channel.permissionOverwrites.set(
          ticketPermissionOverwrites(guild, ticket.openerId, [], client.user.id),
          'Restricting ticket access before applying staff role changes'
        );
        ticket.allowedStaffRoleIds = [...ticketStaffRoleIds(ticket, nextConfig)];
      }
      saveConfig(nextConfig);
      policySaved = true;
      for (const { ticket, channel } of ticketChannels) {
        await syncTicketChannelPermissions(guild, channel, ticket, nextConfig, client.user.id);
      }
    } catch (error) {
      if (!policySaved) throw error;
      console.error(`Ticket settings were saved, but staff access could not be restored on every ticket channel: ${error.message}`);
      return sendError(res, 503, 'Ticket settings were saved, but access could not be updated on every ticket channel. Check the bot’s channel permissions, then save the settings again.');
    } finally {
      ticketPermissionSyncInProgress.delete(guild.id);
    }
    req.serverConfig = nextConfig;
    res.json({ ok: true, panel: nextConfig.panel, settings: nextConfig.settings });
  }));

  app.get('/api/servers/:guildId/discord-data', ...managed, asyncRoute(async (req, res) => {
    const guild = req.discordGuild;
    const [channels, roles] = await Promise.all([guild.channels.fetch(), guild.roles.fetch()]);
    res.json({
      guildId: guild.id,
      guildName: guild.name,
      channels: [...channels.values()]
        .filter((channel) => channel && (
          channel.type === ChannelType.GuildText ||
          channel.type === ChannelType.GuildAnnouncement ||
          channel.type === ChannelType.GuildCategory
        ))
        .map((channel) => ({
          id: channel.id,
          name: channel.name,
          type: channel.type === ChannelType.GuildCategory ? 'category' : 'text',
          parentId: channel.parentId
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      roles: [...roles.values()]
        .filter((role) => role.id !== guild.id)
        .map((role) => ({ id: role.id, name: role.name }))
        .sort((a, b) => a.name.localeCompare(b.name))
    });
  }));

  app.post('/api/servers/:guildId/publish', validateOrigin, ...managed, asyncRoute(async (req, res) => {
    const guildConfig = req.serverConfig;
    const guild = req.discordGuild;
    const channel = await guild.channels.fetch(guildConfig.panel.channelId).catch((error) => {
      if (error.code === 10003) return null;
      throw error;
    });
    if (!channel || ![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type)) {
      return sendError(res, 400, 'Choose a text channel for the ticket panel.');
    }
    const permissions = channel.permissionsFor(client.user);
    if (!permissions?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])) {
      return sendError(res, 403, 'The bot needs View Channel, Send Messages, and Embed Links in the selected panel channel.');
    }
    const message = buildPanelMessage(guildConfig.panel);
    if (guildConfig.panel.messageId && guildConfig.panel.publishedChannelId === channel.id) {
      const previous = await channel.messages.fetch(guildConfig.panel.messageId).catch((error) => {
        if (error.code === 10008) return null;
        throw error;
      });
      if (previous) await previous.edit(message);
      else guildConfig.panel.messageId = (await channel.send(message)).id;
    } else {
      guildConfig.panel.messageId = (await channel.send(message)).id;
    }
    guildConfig.panel.publishedChannelId = channel.id;
    saveConfig(guildConfig);
    res.json({ ok: true, channelId: channel.id, messageId: guildConfig.panel.messageId });
  }));

  app.get('/api/servers/:guildId/tickets/:ticketId/transcript', ...managed, requireGuildMember(), asyncRoute(async (req, res) => {
    if (!isSnowflake(req.params.ticketId)) return sendError(res, 400, 'Invalid ticket ID.');
    const ticket = req.serverConfig.tickets.find((item) => item.channelId === req.params.ticketId);
    if (!ticket) return sendError(res, 404, 'Ticket not found.');
    if (!isTicketStaff(req.discordMember, ticket, req.serverConfig)) {
      return sendError(res, 403, 'Only this ticket category’s allowed staff roles or a Discord Administrator can view its transcript.');
    }
    let transcript;
    if (ticket.status === 'deleted') {
      const saved = readTranscript(ticket.channelId);
      if (!saved) return sendError(res, 404, 'No saved transcript is available for this deleted ticket.');
      transcript = saved.toString('utf8');
    } else {
      const channel = await req.discordGuild.channels.fetch(ticket.channelId);
      transcript = formatTranscript(await channel.messages.fetch({ limit: 100 }));
    }
    const filename = `${ticket.channelName.replace(/[^a-z0-9-]/gi, '-')}-transcript.txt`;
    res.set('Content-Type', 'text/plain; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(transcript);
  }));

  app.post('/api/servers/:guildId/tickets/:ticketId/:action', validateOrigin, ...managed, requireGuildMember(), asyncRoute(async (req, res) => {
    if (!isSnowflake(req.params.ticketId)) return sendError(res, 400, 'Invalid ticket ID.');
    const guildConfig = req.serverConfig;
    const ticket = guildConfig.tickets.find((item) => item.channelId === req.params.ticketId);
    if (!ticket) return sendError(res, 404, 'Ticket not found.');
    if (!isTicketStaff(req.discordMember, ticket, guildConfig)) {
      return sendError(res, 403, 'Only this ticket category’s allowed staff roles or a Discord Administrator can manage it.');
    }
    const action = req.params.action;
    if (!['claim', 'close', 'reopen', 'delete'].includes(action)) return sendError(res, 404, 'Unknown ticket action.');
    if (action === 'delete' && req.body.confirm !== true) return sendError(res, 400, 'Ticket deletion requires explicit confirmation.');
    if (action === 'delete' && ticket.status === 'awaiting_feedback' && req.body.overrideFeedback !== true) {
      return sendError(res, 409, 'Feedback is pending. Confirm the explicit feedback override before deleting this ticket.');
    }
    const guild = req.discordGuild;
    const channel = await guild.channels.fetch(ticket.channelId).catch(() => null);
    if (!channel) {
      clearTicketFeedbackTimer(guildConfig.guildId, ticket.channelId);
      ticket.status = 'deleted';
      ticket.deletedAt = ticket.deletedAt || new Date().toISOString();
      saveConfig(guildConfig);
      return sendError(res, 404, 'Ticket channel no longer exists.');
    }
    if (action === 'claim') {
      if (ticket.status !== 'open') return sendError(res, 409, 'Ticket is not open.');
      ticket.claimedBy = req.session.userId;
      if (ticket.controlMessageId) {
        const message = await channel.messages.fetch(ticket.controlMessageId).catch((error) => {
          if (error.code === 10008) return null;
          throw error;
        });
        await message?.edit({
          content: `${formatTicketReference(ticket)} claimed by <@${req.session.userId}>.`,
          components: ticketControlRows('open')
        });
      }
      saveConfig(guildConfig);
      addTicketLog(guild, guildConfig, `Dashboard staff member <@${req.session.userId}> claimed ${formatTicketReference(ticket)} (${ticket.channelName}).`);
      return res.json({ ok: true, status: ticket.status, claimedBy: ticket.claimedBy });
    }
    if (action === 'close') {
      if (ticket.status !== 'open') return sendError(res, 409, 'Ticket is not open.');
      await beginTicketFeedback(
        guild,
        channel,
        ticket,
        guildConfig,
        req.session.userId,
        ticket.claimedBy || req.session.userId
      );
    } else if (action === 'reopen') {
      if (!['closed', 'awaiting_feedback'].includes(ticket.status)) return sendError(res, 409, 'Ticket is not closed or awaiting feedback.');
      await stopTicketFeedback(guild, channel, ticket, guildConfig);
      ticket.status = 'open';
      ticket.closedAt = null;
      ticket.closedBy = null;
      await channel.permissionOverwrites.edit(ticket.openerId, { ViewChannel: true, SendMessages: true });
      if (ticket.controlMessageId) {
        const message = await channel.messages.fetch(ticket.controlMessageId).catch(() => null);
        await message?.edit({ content: 'Ticket reopened from the dashboard.', components: ticketControlRows('open') });
      }
    } else {
      if (ticket.status === 'awaiting_feedback') {
        console.warn(`[ticket:${guildConfig.guildId}] Dashboard feedback override delete confirmed by ${req.session.userId} for ${formatTicketReference(ticket)}.`);
      }
      await stopTicketFeedback(
        guild,
        channel,
        ticket,
        guildConfig,
        'Feedback was cancelled because an authorized staff member deleted this ticket using the explicit feedback override.'
      );
      storeTranscript(ticket.channelId, formatTranscript(await channel.messages.fetch({ limit: 100 })));
      ticket.status = 'deleted';
      ticket.deletedAt = new Date().toISOString();
      saveConfig(guildConfig);
      addTicketLog(guild, guildConfig, `Dashboard administrator deleted ${formatTicketReference(ticket)} (${ticket.channelName}).`);
      await channel.delete('Ticket deleted from the BOT MWEN dashboard');
      return res.json({ ok: true, status: ticket.status });
    }
    saveConfig(guildConfig);
    if (action === 'reopen') {
      addTicketLog(guild, guildConfig, `Dashboard administrator reopened ${formatTicketReference(ticket)} (${ticket.channelName}).`);
    }
    res.json({ ok: true, status: ticket.status });
  }));

  app.use((req, res) => sendError(res, 404, 'Route not found.'));
  app.use((error, req, res, next) => {
    const details = safeErrorDetails(error);
    const route = typeof req.route?.path === 'string'
      ? req.route.path
      : req.path.replace(/\b\d{17,20}\b/g, ':id');
    console.error(`Dashboard request failed (${req.method} ${route}; name=${details.name}, code=${details.code}, status=${details.status}).`);
    if (res.headersSent) return next(error);
    if (error.status === 429) {
      const waitSeconds = Math.max(1, Math.ceil((error.retryAfterMs || 5000) / 1000));
      return sendError(res, 503, `Discord is temporarily rate-limiting server checks. Please wait ${waitSeconds} seconds, then sync again.`);
    }
    const status = Number.isInteger(error.status) ? error.status : 500;
    res.status(status).json({ error: status === 500 ? 'The dashboard request failed. Check the server log for details.' : error.message });
  });

  return app;
}

function startDashboard(client, options = {}) {
  const host = options.host || process.env.HOST || '0.0.0.0';
  const port = Number(options.port ?? process.env.PORT ?? 3000);
  const dashboard = createDashboard(client);
  const server = require('node:http').createServer(dashboard);
  server.on('error', (error) => {
    console.error(`Dashboard server failed to start: ${error.message}`);
    process.exitCode = 1;
  });
  dashboard.locals.sessionStoreReady.then(() => {
    server.listen(port, host, () => {
      const address = server.address();
      console.log(`BOT MWEN Dashboard is running at http://${host}:${address.port} (sessionStore=${dashboard.locals.sessionStoreKind}).`);
    });
  }).catch((error) => {
    const details = safeErrorDetails(error);
    console.error(`Could not connect to dashboard Redis session store (name=${details.name}, code=${details.code}).`);
    process.exitCode = 1;
  });
  return server;
}

module.exports = {
  startDashboard,
  getConfig,
  saveConfig,
  addLog,
  validateConfig,
  storeTranscript,
  readTranscript,
  formatTranscript,
  feedbackButtonRows,
  beginTicketFeedback,
  scheduleTicketFeedback,
  chooseTicketFeedbackSatisfaction,
  submitTicketFeedback,
  finalizeTicketFeedback,
  stopTicketFeedback,
  clearTicketFeedbackTimer,
  hasManagePermission,
  inviteUrl,
  isTicketStaff,
  ticketStaffRoleIds,
  ticketPermissionOverwrites,
  syncGuildTicketPermissions,
  syncPublishedTicketPanel,
  createTicket,
  reserveTicketNumber,
  formatTicketReference
};
