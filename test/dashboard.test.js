const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { ChannelType, PermissionFlagsBits } = require('discord.js');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const testDataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-mwen-dashboard-test-'));
process.env.BOT_MWEN_DATA_DIR = testDataDirectory;
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.GUILD_ID = '';
process.env.DISCORD_CLIENT_ID = '';
process.env.DISCORD_CLIENT_SECRET = '';
process.env.DISCORD_REDIRECT_URI = '';
process.env.NODE_ENV = 'test';
process.env.TRUST_PROXY = 'true';
delete process.env.RAILWAY_PUBLIC_DOMAIN;
process.env.RAILWAY_PROJECT_ID = 'test-railway-project';
process.env.ALLOW_EMPTY_TICKET_DATA = 'true';

const {
  startDashboard,
  getConfig,
  saveConfig,
  validateConfig,
  formatTranscript,
  storeTranscript,
  readTranscript,
  isTicketStaff,
  createTicket,
  reserveTicketNumber,
  formatTicketReference,
  syncPublishedTicketPanel,
  beginTicketFeedback,
  chooseTicketFeedbackSatisfaction,
  submitTicketFeedback,
  scheduleTicketFeedback
} = require('../dashboard/server');
const { handleInteraction } = require('../index');
let server;
let baseUrl;
let ticketOverwrites;
let editedControlMessages;
let sentTicketMessages;
let nextFeedbackMessageId;
const manageableGuildId = '1544534104152875018';
const administratorGuildId = '1544534104152875019';
const unmanageableGuildId = '1544534104152875020';
const panelChannelId = '1544534104152875021';
const staffRoleId = '1544534104152875022';
const moderatorRoleId = '1544534104152875025';
const otherRoleId = '1544534104152875026';
const generalTicketId = '1544534104152875027';
const reportTicketId = '1544534104152875028';

before(async () => {
  const roles = new Map([
    [manageableGuildId, { id: manageableGuildId, name: '@everyone', managed: false }],
    [staffRoleId, { id: staffRoleId, name: 'Staff', managed: false }],
    [moderatorRoleId, { id: moderatorRoleId, name: 'Moderator', managed: false }],
    [otherRoleId, { id: otherRoleId, name: 'Other', managed: false }]
  ]);
  ticketOverwrites = new Map();
  editedControlMessages = new Map();
  sentTicketMessages = [];
  nextFeedbackMessageId = 1544534104152875050n;
  const makeTicketChannel = (id) => {
    const messages = new Map();
    const channel = {
      id,
      name: `ticket-${id}`,
      type: ChannelType.GuildText,
      permissionOverwrites: {
        set: async (overwrites) => ticketOverwrites.set(id, overwrites),
        edit: async (memberId, permissions) => ticketOverwrites.set(`${id}:${memberId}`, permissions)
      },
      messages: {
        fetch: async (messageId) => typeof messageId === 'string'
          ? messages.get(messageId) || {
            id: messageId,
            edit: async (message) => editedControlMessages.set(`${id}:${messageId}`, message)
          }
          : new Map(messages)
      },
      send: async (message) => {
        const id = String(nextFeedbackMessageId++);
        const sentMessage = {
          id,
          content: message.content,
          components: message.components,
          createdAt: new Date(),
          author: { tag: 'BOT MWEN' },
          embeds: message.embeds || [],
          attachments: new Map(),
          edit: async (updated) => {
            Object.assign(sentMessage, updated);
            return sentMessage;
          }
        };
        messages.set(id, sentMessage);
        sentTicketMessages.push({ channelId: channel.id, ...message, id });
        return sentMessage;
      },
      delete: async () => {}
    };
    return channel;
  };
  const channels = new Map([[
    panelChannelId,
    {
      id: panelChannelId,
      name: 'support',
      type: ChannelType.GuildText,
      parentId: null,
      permissionsFor: () => ({ has: () => true })
    }
  ], [generalTicketId, makeTicketChannel(generalTicketId)], [reportTicketId, makeTicketChannel(reportTicketId)]]);
  const guild = {
    id: manageableGuildId,
    name: 'Installed Test Server',
    channels: { fetch: async (channelId) => channelId ? channels.get(channelId) : channels },
    members: {
      fetch: async (memberId) => ({
        id: memberId,
        permissions: { has: () => false },
        roles: { cache: new Map([[staffRoleId, roles.get(staffRoleId)]]) }
      })
    },
    roles: {
      everyone: roles.get(manageableGuildId),
      cache: roles,
      fetch: async () => roles
    }
  };
  const guilds = new Map([[manageableGuildId, guild]]);
  const client = {
    user: { id: '1544534104152875023' },
    isReady: () => true,
    guilds: { cache: guilds, fetch: async (guildId) => guilds.get(guildId) || null }
  };
  server = startDashboard(client, { host: '127.0.0.1', port: 0 });
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  fs.rmSync(testDataDirectory, { recursive: true, force: true });
});

test('serves the dashboard and reports OAuth setup status', async () => {
  const page = await fetch(baseUrl);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /BOT MWEN/);

  const invalidServerRoute = await fetch(`${baseUrl}/servers/not-a-discord-id`);
  assert.equal(invalidServerRoute.status, 400);

  const session = await fetch(`${baseUrl}/api/session`);
  assert.equal(session.status, 200);
  assert.deepEqual(await session.json(), {
    configured: false,
    authenticated: false,
    user: null
  });
});

test('refuses to initialize an empty Railway ticket store without explicit first-install approval', () => {
  const initialStores = [
    null,
    JSON.stringify({ version: 2, servers: {} })
  ];
  const serverPath = path.resolve(__dirname, '../dashboard/server.js');

  for (const initialStore of initialStores) {
    const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-mwen-empty-railway-data-'));
    const dataFile = path.join(dataDirectory, 'servers.json');
    if (initialStore) fs.writeFileSync(dataFile, initialStore);
    const childEnvironment = {
      ...process.env,
      NODE_ENV: 'production',
      RAILWAY_PUBLIC_DOMAIN: 'bot-mwen-test.up.railway.app',
      BOT_MWEN_DATA_DIR: dataDirectory
    };
    delete childEnvironment.DATA_DIR;
    delete childEnvironment.ALLOW_EMPTY_TICKET_DATA;
    delete childEnvironment.DISCORD_TOKEN;
    delete childEnvironment.DISCORD_CLIENT_SECRET;
    delete childEnvironment.SESSION_SECRET;

    try {
      const result = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(serverPath)})`], {
        cwd: path.resolve(__dirname, '..'),
        env: childEnvironment,
        encoding: 'utf8'
      });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Refusing to (?:initialize defaults|start with an empty Railway ticket store)/);
      assert.equal(fs.existsSync(dataFile), Boolean(initialStore));
      if (initialStore) assert.equal(fs.readFileSync(dataFile, 'utf8'), initialStore);
    } finally {
      fs.rmSync(dataDirectory, { recursive: true, force: true });
    }
  }
});

test('uses DATA_DIR as a Railway volume path and preserves the empty-store startup guard', () => {
  const parentDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-mwen-data-dir-alias-'));
  const dataDirectory = path.join(parentDirectory, 'mounted-volume');
  const childEnvironment = {
    ...process.env,
    NODE_ENV: 'production',
    RAILWAY_PUBLIC_DOMAIN: 'bot-mwen-test.up.railway.app',
    DATA_DIR: dataDirectory
  };
  delete childEnvironment.BOT_MWEN_DATA_DIR;
  delete childEnvironment.ALLOW_EMPTY_TICKET_DATA;
  delete childEnvironment.DISCORD_TOKEN;
  delete childEnvironment.DISCORD_CLIENT_SECRET;
  delete childEnvironment.SESSION_SECRET;
  const serverPath = path.resolve(__dirname, '../dashboard/server.js');

  try {
    const result = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(serverPath)})`], {
      cwd: path.resolve(__dirname, '..'),
      env: childEnvironment,
      encoding: 'utf8'
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(`Persistent ticket data was not found at ${dataDirectory.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/servers\\.json`));
    assert.match(result.stderr, /Set BOT_MWEN_DATA_DIR or DATA_DIR to the exact volume mount path/);
    assert.match(result.stdout, /source=DATA_DIR/);
    assert.equal(fs.existsSync(dataDirectory), false);
  } finally {
    fs.rmSync(parentDirectory, { recursive: true, force: true });
  }
});

test('treats Railway service identity as production and does not create a missing data directory', () => {
  const parentDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-mwen-railway-service-'));
  const dataDirectory = path.join(parentDirectory, 'volume');
  const childEnvironment = {
    ...process.env,
    NODE_ENV: 'production',
    RAILWAY_SERVICE_ID: 'test-service-id',
    BOT_MWEN_DATA_DIR: dataDirectory
  };
  delete childEnvironment.RAILWAY_PUBLIC_DOMAIN;
  delete childEnvironment.RAILWAY_PROJECT_ID;
  delete childEnvironment.DATA_DIR;
  delete childEnvironment.ALLOW_EMPTY_TICKET_DATA;
  delete childEnvironment.DISCORD_TOKEN;
  delete childEnvironment.DISCORD_CLIENT_SECRET;
  delete childEnvironment.SESSION_SECRET;
  const serverPath = path.resolve(__dirname, '../dashboard/server.js');

  try {
    const result = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(serverPath)})`], {
      cwd: path.resolve(__dirname, '..'),
      env: childEnvironment,
      encoding: 'utf8'
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Persistent ticket data was not found/);
    assert.equal(fs.existsSync(dataDirectory), false);
  } finally {
    fs.rmSync(parentDirectory, { recursive: true, force: true });
  }
});

test('allows missing Railway ticket data only with explicit first-install approval', () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-mwen-first-install-'));
  const childEnvironment = {
    ...process.env,
    NODE_ENV: 'production',
    RAILWAY_PUBLIC_DOMAIN: 'bot-mwen-test.up.railway.app',
    BOT_MWEN_DATA_DIR: dataDirectory,
    ALLOW_EMPTY_TICKET_DATA: 'true'
  };
  delete childEnvironment.DATA_DIR;
  delete childEnvironment.DISCORD_TOKEN;
  delete childEnvironment.DISCORD_CLIENT_SECRET;
  delete childEnvironment.SESSION_SECRET;
  const serverPath = path.resolve(__dirname, '../dashboard/server.js');

  try {
    const result = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(serverPath)})`], {
      cwd: path.resolve(__dirname, '..'),
      env: childEnvironment,
      encoding: 'utf8'
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /source=BOT_MWEN_DATA_DIR/);
    assert.equal(fs.existsSync(path.join(dataDirectory, 'servers.json')), false);
  } finally {
    fs.rmSync(dataDirectory, { recursive: true, force: true });
  }
});

test('requires a persistent session secret before starting in production', () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-mwen-production-session-'));
  const dataFile = path.join(dataDirectory, 'servers.json');
  fs.writeFileSync(dataFile, JSON.stringify({ version: 2, servers: { [manageableGuildId]: {} } }));
  const childEnvironment = {
    ...process.env,
    NODE_ENV: 'production',
    BOT_MWEN_DATA_DIR: dataDirectory,
    ALLOW_EMPTY_TICKET_DATA: 'true'
  };
  delete childEnvironment.SESSION_SECRET;
  delete childEnvironment.DISCORD_TOKEN;
  delete childEnvironment.DISCORD_CLIENT_SECRET;
  const serverPath = path.resolve(__dirname, '../dashboard/server.js');

  try {
    const result = spawnSync(process.execPath, [
      '-e',
      `require(${JSON.stringify(serverPath)}).startDashboard({}, { host: '127.0.0.1', port: 0 })`
    ], {
      cwd: path.resolve(__dirname, '..'),
      env: childEnvironment,
      encoding: 'utf8'
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /SESSION_SECRET must be configured in production/);
    assert.equal(fs.readFileSync(dataFile, 'utf8'), JSON.stringify({ version: 2, servers: { [manageableGuildId]: {} } }));
  } finally {
    fs.rmSync(dataDirectory, { recursive: true, force: true });
  }
});

test('requires Redis-backed sessions before starting in production', () => {
  const dataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-mwen-production-redis-'));
  const dataFile = path.join(dataDirectory, 'servers.json');
  fs.writeFileSync(dataFile, JSON.stringify({ version: 2, servers: { [manageableGuildId]: {} } }));
  const childEnvironment = {
    ...process.env,
    NODE_ENV: 'production',
    TRUST_PROXY: 'true',
    SESSION_SECRET: 'test-only-session-secret',
    BOT_MWEN_DATA_DIR: dataDirectory,
    ALLOW_EMPTY_TICKET_DATA: 'true'
  };
  delete childEnvironment.REDIS_URL;
  delete childEnvironment.DISCORD_TOKEN;
  delete childEnvironment.DISCORD_CLIENT_SECRET;
  const serverPath = path.resolve(__dirname, '../dashboard/server.js');

  try {
    const result = spawnSync(process.execPath, [
      '-e',
      `require(${JSON.stringify(serverPath)}).startDashboard({}, { host: '127.0.0.1', port: 0 })`
    ], {
      cwd: path.resolve(__dirname, '..'),
      env: childEnvironment,
      encoding: 'utf8'
    });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /REDIS_URL must be configured in production/);
    assert.equal(fs.readFileSync(dataFile, 'utf8'), JSON.stringify({ version: 2, servers: { [manageableGuildId]: {} } }));
  } finally {
    fs.rmSync(dataDirectory, { recursive: true, force: true });
  }
});

test('does not allow configuration or bot actions without OAuth setup', async () => {
  const login = await fetch(`${baseUrl}/auth/login`);
  assert.equal(login.status, 503);
  assert.match((await login.json()).error, /DISCORD_CLIENT_ID/);

  const config = await fetch(`${baseUrl}/api/servers/${manageableGuildId}/config`);
  assert.equal(config.status, 503);

  const publish = await fetch(`${baseUrl}/api/servers/${manageableGuildId}/publish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: '{}'
  });
  assert.equal(publish.status, 503);
});

test('refreshes the existing published ticket panel from its saved configuration', async () => {
  const guildId = '1544534104152875095';
  const panelChannelId = '1544534104152875096';
  const panelMessageId = '1544534104152875097';
  const config = getConfig(guildId);
  config.panel = {
    ...config.panel,
    title: 'Saved support panel',
    description: 'Saved description',
    channelId: panelChannelId,
    messageId: panelMessageId,
    publishedChannelId: panelChannelId,
    buttons: [{
      id: 'saved_report',
      name: 'Report Player',
      style: 'danger',
      emoji: '',
      categoryId: '',
      allowedStaffRoleIds: [],
      questions: [{ label: 'What happened?', placeholder: '', required: true, paragraph: true }]
    }]
  };
  saveConfig(config);
  let editedPanel;
  const message = { edit: async (payload) => { editedPanel = payload; } };
  const channel = {
    id: panelChannelId,
    type: ChannelType.GuildText,
    permissionsFor: () => ({ has: () => true }),
    messages: { fetch: async (id) => id === panelMessageId ? message : null }
  };
  const guild = {
    id: guildId,
    channels: { fetch: async (id) => id === panelChannelId ? channel : null }
  };

  assert.equal(await syncPublishedTicketPanel(guild, config, { id: '1544534104152875098' }), true);
  assert.equal(editedPanel.embeds[0].data.title, 'Saved support panel');
  assert.equal(editedPanel.components[0].components[0].data.custom_id, 'ticket:create:saved_report');
  assert.equal(editedPanel.components[0].components[0].data.label, 'Report Player');
  assert.notEqual(editedPanel.components[0].components[0].data.disabled, true);
  assert.equal(config.panel.messageId, panelMessageId);
  assert.equal(config.panel.publishedChannelId, panelChannelId);
});

test('rejects unknown routes', async () => {
  const response = await fetch(`${baseUrl}/api/not-a-route`);
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: 'Route not found.' });
});

test('OAuth lists only manageable servers and scopes configuration to an installed server', async () => {
  const originalFetch = global.fetch;
  const guilds = [
    { id: manageableGuildId, name: 'Installed Test Server', icon: 'abc123', owner: false, permissions: '32' },
    { id: administratorGuildId, name: 'Invite Test Server', icon: null, owner: false, permissions: '8' },
    { id: unmanageableGuildId, name: 'Member Only Server', icon: null, owner: false, permissions: '0' }
  ];
  process.env.DISCORD_CLIENT_ID = 'test-application-id';
  process.env.DISCORD_CLIENT_SECRET = 'test-application-secret';
  process.env.DISCORD_REDIRECT_URI = `${baseUrl}/auth/discord/callback`;
  let guildListRequests = 0;
  let rateLimitGuildList = false;
  let failGuildList = false;
  const dashboardMarkup = await originalFetch(`${baseUrl}/servers/${manageableGuildId}`, {
    headers: { 'X-Forwarded-Proto': 'https' },
    redirect: 'manual'
  });
  assert.equal(dashboardMarkup.status, 200);
  assert.match(dashboardMarkup.headers.get('content-type'), /text\/html/);
  const deepLinkCookie = dashboardMarkup.headers.get('set-cookie').split(';')[0];
  global.fetch = async (url, options = {}) => {
    const target = new URL(url);
    if (target.hostname !== 'discord.com') return originalFetch(url, options);
    if (target.pathname === '/api/oauth2/token') {
      const tokenRequest = new URLSearchParams(options.body);
      assert.equal(tokenRequest.get('redirect_uri'), process.env.DISCORD_REDIRECT_URI);
      return Response.json({
        access_token: 'test-access-token',
        refresh_token: 'test-refresh-token',
        expires_in: 3600
      });
    }
    if (target.pathname === '/api/v10/users/@me') {
      assert.equal(options.headers.Authorization, 'Bearer test-access-token');
      return Response.json({ id: '1544534104152875024', username: 'Test Manager', avatar: null });
    }
    if (target.pathname === '/api/v10/users/@me/guilds') {
      assert.equal(options.headers.Authorization, 'Bearer test-access-token');
      guildListRequests += 1;
      if (failGuildList) {
        return Response.json({ message: 'Internal Discord test error' }, { status: 500 });
      }
      if (rateLimitGuildList) {
        return Response.json({ message: 'Rate limited' }, {
          status: 429,
          headers: { 'Retry-After': '2' }
        });
      }
      return Response.json(guilds);
    }
    throw new Error(`Unexpected mocked Discord API request: ${target.pathname}`);
  };

  try {
    const login = await originalFetch(`${baseUrl}/auth/login`, {
      headers: { Cookie: deepLinkCookie, 'X-Forwarded-Proto': 'https' },
      redirect: 'manual'
    });
    assert.equal(login.status, 302);
    assert.match(login.headers.get('set-cookie'), /; Secure;/i);
    assert.match(login.headers.get('set-cookie'), /SameSite=Lax/i);
    const loginCookie = login.headers.get('set-cookie').split(';')[0];
    const authorizeUrl = new URL(login.headers.get('location'));
    assert.equal(authorizeUrl.searchParams.get('scope'), 'identify guilds');
    assert.equal(authorizeUrl.searchParams.get('redirect_uri'), process.env.DISCORD_REDIRECT_URI);
    const state = authorizeUrl.searchParams.get('state');
    assert.ok(state);

    const callbackWithWrongState = await originalFetch(
      `${process.env.DISCORD_REDIRECT_URI}?code=mock-code&state=wrong-state`,
      { headers: { Cookie: loginCookie, 'X-Forwarded-Proto': 'https' }, redirect: 'manual' }
    );
    assert.equal(callbackWithWrongState.status, 302);
    assert.equal(callbackWithWrongState.headers.get('location'), '/?authError=invalid-state');

    const callback = await originalFetch(
      `${process.env.DISCORD_REDIRECT_URI}?code=mock-code&state=${encodeURIComponent(state)}`,
      { headers: { Cookie: loginCookie, 'X-Forwarded-Proto': 'https' }, redirect: 'manual' }
    );
    assert.equal(callback.status, 302);
    assert.equal(callback.headers.get('location'), `/servers/${manageableGuildId}`);
    assert.match(callback.headers.get('set-cookie'), /; Secure;/i);
    const cookie = callback.headers.get('set-cookie').split(';')[0];

    const callbackWithoutState = await originalFetch(process.env.DISCORD_REDIRECT_URI, {
      headers: { 'X-Forwarded-Proto': 'https' },
      redirect: 'manual'
    });
    assert.equal(callbackWithoutState.status, 302);
    assert.equal(callbackWithoutState.headers.get('location'), '/?authError=invalid-state');

    const listed = await originalFetch(`${baseUrl}/api/servers`, {
      headers: { Cookie: cookie, 'X-Forwarded-Proto': 'https' }
    });
    assert.equal(listed.status, 200);
    const { servers, botReady } = await listed.json();
    assert.equal(botReady, true);
    assert.deepEqual(servers.map((item) => [item.id, item.botInstalled]), [
      [manageableGuildId, true],
      [administratorGuildId, false]
    ]);
    assert.match(servers[0].icon, /cdn\.discordapp\.com/);
    assert.equal(new URL(servers[1].inviteUrl).searchParams.get('guild_id'), administratorGuildId);
    assert.equal(guildListRequests, 2, 'OAuth and server sync should use the session access token');

    const managementPage = await originalFetch(`${baseUrl}/servers/${manageableGuildId}`, {
      headers: { Cookie: cookie, 'X-Forwarded-Proto': 'https' }
    });
    assert.equal(managementPage.status, 200);
    assert.match(managementPage.headers.get('content-type'), /text\/html/);
    const managementHtml = await managementPage.text();
    assert.match(managementHtml, /Select a server/);
    assert.match(managementHtml, /data-view="settings"/);
    assert.match(managementHtml, /function renderSettings\(\)/);
    assert.match(managementHtml, /function renderOverview\(\)/);
    assert.match(managementHtml, /data-action="ticket-claim"/);
    assert.match(managementHtml, /data-role-search/);
    assert.match(managementHtml, /class="role-option-checkbox" type="checkbox"/);
    assert.match(managementHtml, /Feedback timeout/);
    assert.match(managementHtml, /awaiting_feedback/);
    assert.doesNotMatch(managementHtml, /Use Ctrl\/Cmd to select multiple roles/);
    assert.match(managementHtml, /href="\/servers\/\$\{escapeHtml\(server\.id\)\}"/);

    const synced = await originalFetch(`${baseUrl}/api/servers`, { headers: { Cookie: cookie } });
    assert.equal(synced.status, 200);
    assert.equal(guildListRequests, 3, 'Sync Servers should refresh permissions with Discord');
    rateLimitGuildList = true;
    const rateLimitedSync = await originalFetch(`${baseUrl}/api/servers`, { headers: { Cookie: cookie } });
    assert.equal(rateLimitedSync.status, 503);
    assert.match((await rateLimitedSync.json()).error, /wait 2 seconds, then sync again/);
    assert.equal(guildListRequests, 4);
    rateLimitGuildList = false;
    failGuildList = true;
    const originalConsoleError = console.error;
    const diagnostics = [];
    console.error = (...values) => diagnostics.push(values.join(' '));
    try {
      const failedSync = await originalFetch(`${baseUrl}/api/servers`, { headers: { Cookie: cookie } });
      assert.equal(failedSync.status, 500);
      assert.deepEqual(await failedSync.json(), {
        error: 'The dashboard request failed. Check the server log for details.'
      });
    } finally {
      console.error = originalConsoleError;
      failGuildList = false;
    }
    assert.match(diagnostics.join('\n'), /GET \/api\/servers/);
    assert.match(diagnostics.join('\n'), /status=500/);
    assert.doesNotMatch(diagnostics.join('\n'), /test-access-token|test-refresh-token|Internal Discord test error/);

    const selected = await originalFetch(`${baseUrl}/api/servers/${manageableGuildId}/select`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(selected.status, 200);
    assert.deepEqual(await selected.json(), {
      ok: true,
      guildId: manageableGuildId,
      name: 'Installed Test Server'
    });

    const discordData = await originalFetch(`${baseUrl}/api/servers/${manageableGuildId}/discord-data`, {
      headers: { Cookie: cookie }
    });
    assert.equal(discordData.status, 200);
    const availableRoles = await discordData.json();
    assert.deepEqual(availableRoles.roles.map((role) => role.id), [moderatorRoleId, otherRoleId, staffRoleId]);

    const configResponse = await originalFetch(`${baseUrl}/api/servers/${manageableGuildId}/config`, {
      headers: { Cookie: cookie }
    });
    assert.equal(configResponse.status, 200);
    assert.equal(guildListRequests, 5, 'Manage, configuration, and Discord data should reuse recent verified permissions');
    const config = await configResponse.json();
    assert.deepEqual(config.ticketStats, { total: 0, open: 0, awaitingFeedback: 0, closed: 0, deleted: 0 });
    const generalButton = {
      ...config.panel.buttons[0],
      allowedStaffRoleIds: [staffRoleId]
    };
    const reportButton = {
      ...config.panel.buttons[0],
      id: 'report',
      name: 'Report Player',
      allowedStaffRoleIds: [staffRoleId]
    };
    config.panel.buttons = [generalButton, reportButton];
    config.tickets = [
      {
        ticketNumber: 1,
        channelId: generalTicketId,
        channelName: 'ticket-0001',
        controlMessageId: '1544534104152875041',
        openerId: '1544534104152875031',
        openerTag: 'General Opener',
        buttonId: 'general',
        buttonName: 'General Support',
        allowedStaffRoleIds: [staffRoleId],
        status: 'open',
        claimedBy: null,
        createdAt: '2026-10-12T00:00:00.000Z',
        answers: []
      },
      {
        ticketNumber: 2,
        channelId: reportTicketId,
        channelName: 'ticket-0002',
        controlMessageId: '1544534104152875042',
        openerId: '1544534104152875032',
        openerTag: 'Report Opener',
        buttonId: 'report',
        buttonName: 'Report Player',
        allowedStaffRoleIds: [staffRoleId],
        status: 'open',
        claimedBy: null,
        createdAt: '2026-10-12T00:00:00.000Z',
        answers: []
      }
    ];
    saveConfig({ ...getConfig(manageableGuildId), panel: config.panel, tickets: config.tickets });
    const selectedRoles = [staffRoleId, moderatorRoleId];
    const saved = await originalFetch(`${baseUrl}/api/servers/${manageableGuildId}/config`, {
      method: 'PUT',
      headers: { Cookie: cookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        panel: {
          ...config.panel,
          channelId: panelChannelId,
          buttons: [
            { ...generalButton, allowedStaffRoleIds: selectedRoles },
            { ...reportButton, allowedStaffRoleIds: [moderatorRoleId] }
          ]
        },
        settings: { ...config.settings, feedbackTimeoutHours: 12 }
      })
    });
    assert.equal(saved.status, 200);
    const savedConfig = getConfig(manageableGuildId);
    assert.deepEqual(savedConfig.panel.buttons.map((button) => button.allowedStaffRoleIds), [
      selectedRoles,
      [moderatorRoleId]
    ]);
    assert.equal(savedConfig.settings.feedbackTimeoutHours, 12);
    const persistedConfig = JSON.parse(fs.readFileSync(path.join(testDataDirectory, 'servers.json'), 'utf8'))
      .servers[manageableGuildId];
    assert.deepEqual(persistedConfig.panel.buttons.map((button) => button.allowedStaffRoleIds), [
      selectedRoles,
      [moderatorRoleId]
    ]);
    const generalOverwrites = ticketOverwrites.get(generalTicketId);
    const reportOverwrites = ticketOverwrites.get(reportTicketId);
    assert.ok(generalOverwrites.find((overwrite) => overwrite.id === staffRoleId).allow.includes(PermissionFlagsBits.ViewChannel));
    assert.ok(generalOverwrites.find((overwrite) => overwrite.id === moderatorRoleId).allow.includes(PermissionFlagsBits.ViewChannel));
    assert.ok(reportOverwrites.find((overwrite) => overwrite.id === moderatorRoleId).allow.includes(PermissionFlagsBits.ViewChannel));
    assert.ok(reportOverwrites.find((overwrite) => overwrite.id === staffRoleId).deny.includes(PermissionFlagsBits.ViewChannel));
    assert.ok(reportOverwrites.find((overwrite) => overwrite.id === otherRoleId).deny.includes(PermissionFlagsBits.ViewChannel));
    const invalidRoleConfig = await originalFetch(`${baseUrl}/api/servers/${manageableGuildId}/config`, {
      method: 'PUT',
      headers: { Cookie: cookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        panel: {
          ...savedConfig.panel,
          buttons: [
            generalButton,
            { ...reportButton, allowedStaffRoleIds: ['1544534104152875099'] }
          ]
        },
        settings: savedConfig.settings
      })
    });
    assert.equal(invalidRoleConfig.status, 400);

    const removedRole = await originalFetch(`${baseUrl}/api/servers/${manageableGuildId}/config`, {
      method: 'PUT',
      headers: { Cookie: cookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        panel: {
          ...savedConfig.panel,
          buttons: [
            { ...generalButton, allowedStaffRoleIds: [staffRoleId] },
            { ...reportButton, allowedStaffRoleIds: [moderatorRoleId] }
          ]
        },
        settings: savedConfig.settings
      })
    });
    assert.equal(removedRole.status, 200);
    assert.deepEqual(getConfig(manageableGuildId).panel.buttons.map((button) => button.allowedStaffRoleIds), [
      [staffRoleId],
      [moderatorRoleId]
    ]);
    assert.ok(ticketOverwrites.get(generalTicketId)
      .find((overwrite) => overwrite.id === moderatorRoleId).deny.includes(PermissionFlagsBits.ViewChannel));

    const managerConfig = await originalFetch(`${baseUrl}/api/servers/${manageableGuildId}/config`, {
      headers: { Cookie: cookie }
    });
    const managerData = await managerConfig.json();
    assert.deepEqual(managerData.tickets.map((ticket) => ticket.buttonId), ['general']);
    assert.deepEqual(managerData.ticketStats, { total: 2, open: 2, awaitingFeedback: 0, closed: 0, deleted: 0 });
    assert.deepEqual(managerData.panel.buttons.map((button) => button.name), ['General Support', 'Report Player']);
    assert.equal(managerData.settings.feedbackTimeoutHours, 12);
    assert.ok(managerData.panel.buttons.every((button) => button.questions.length > 0));
    const claimed = await originalFetch(`${baseUrl}/api/servers/${manageableGuildId}/tickets/${generalTicketId}/claim`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(claimed.status, 200);
    assert.deepEqual(await claimed.json(), {
      ok: true,
      status: 'open',
      claimedBy: '1544534104152875024'
    });
    assert.equal(getConfig(manageableGuildId).tickets.find((ticket) => ticket.channelId === generalTicketId).claimedBy,
      '1544534104152875024');
    assert.match(editedControlMessages.get(`${generalTicketId}:1544534104152875041`).content, /Ticket #0001 claimed/);
    const closed = await originalFetch(`${baseUrl}/api/servers/${manageableGuildId}/tickets/${generalTicketId}/close`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(closed.status, 200);
    assert.equal((await closed.json()).status, 'awaiting_feedback');
    assert.equal(getConfig(manageableGuildId).tickets.find((ticket) => ticket.channelId === generalTicketId).status,
      'awaiting_feedback');
    assert.ok(sentTicketMessages.some((message) => message.channelId === generalTicketId && /awaiting feedback/.test(message.content)));
    assert.ok(sentTicketMessages.some((message) => message.channelId === generalTicketId && message.embeds?.[0]));
    const pendingDelete = await originalFetch(`${baseUrl}/api/servers/${manageableGuildId}/tickets/${generalTicketId}/delete`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true })
    });
    assert.equal(pendingDelete.status, 409);
    assert.match((await pendingDelete.json()).error, /explicit feedback override/);
    assert.notDeepEqual(ticketOverwrites.get(`${generalTicketId}:1544534104152875031`), { ViewChannel: false });
    const reopened = await originalFetch(`${baseUrl}/api/servers/${manageableGuildId}/tickets/${generalTicketId}/reopen`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(reopened.status, 200);
    assert.equal((await reopened.json()).status, 'open');
    assert.match(editedControlMessages.get(`${generalTicketId}:1544534104152875041`).content, /Ticket reopened/);
    const transcriptResponse = await originalFetch(
      `${baseUrl}/api/servers/${manageableGuildId}/tickets/${generalTicketId}/transcript`,
      { headers: { Cookie: cookie } }
    );
    assert.equal(transcriptResponse.status, 200);
    assert.match(await transcriptResponse.text(), /Feedback was cancelled because this ticket was reopened/);
    const deleted = await originalFetch(`${baseUrl}/api/servers/${manageableGuildId}/tickets/${generalTicketId}/delete`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true })
    });
    assert.equal(deleted.status, 200);
    assert.equal((await deleted.json()).status, 'deleted');
    const savedTranscript = await originalFetch(
      `${baseUrl}/api/servers/${manageableGuildId}/tickets/${generalTicketId}/transcript`,
      { headers: { Cookie: cookie } }
    );
    assert.equal(savedTranscript.status, 200);
    assert.match(await savedTranscript.text(), /Feedback was cancelled because this ticket was reopened/);
    const deniedClaim = await originalFetch(`${baseUrl}/api/servers/${manageableGuildId}/tickets/${reportTicketId}/claim`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(deniedClaim.status, 403);
    const deniedTranscript = await originalFetch(
      `${baseUrl}/api/servers/${manageableGuildId}/tickets/${reportTicketId}/transcript`,
      { headers: { Cookie: cookie } }
    );
    assert.equal(deniedTranscript.status, 403);
    const deniedAction = await originalFetch(`${baseUrl}/api/servers/${manageableGuildId}/tickets/${reportTicketId}/close`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(deniedAction.status, 403);

    const forbidden = await originalFetch(`${baseUrl}/api/servers/${unmanageableGuildId}/config`, {
      headers: { Cookie: cookie }
    });
    assert.equal(forbidden.status, 403);
    assert.match((await forbidden.json()).error, /Manage Server or Administrator permission/);
    const forbiddenSelection = await originalFetch(`${baseUrl}/api/servers/${unmanageableGuildId}/select`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(forbiddenSelection.status, 403);
    assert.match((await forbiddenSelection.json()).error, /Manage Server or Administrator permission/);
    const notInstalled = await originalFetch(`${baseUrl}/api/servers/${administratorGuildId}/select`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(notInstalled.status, 409);
    const csrf = await originalFetch(`${baseUrl}/api/servers/${manageableGuildId}/select`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: 'https://attacker.invalid', 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(csrf.status, 403);
  } finally {
    global.fetch = originalFetch;
    process.env.DISCORD_CLIENT_ID = '';
    process.env.DISCORD_CLIENT_SECRET = '';
    process.env.DISCORD_REDIRECT_URI = '';
  }
});

test('validates Discord panel and modal component limits', () => {
  const questions = Array.from({ length: 5 }, (_, index) => ({
    label: `Question ${index + 1}`,
    placeholder: '',
    required: index !== 1,
    paragraph: index === 4
  }));
  const panel = {
    title: 'Support',
    description: '',
    channelId: '12345678901234567',
    buttons: Array.from({ length: 25 }, (_, index) => ({
      id: `option-${index}`,
      name: `Option ${index + 1}`,
      style: 'primary',
      emoji: '',
      categoryId: '',
      allowedStaffRoleIds: [],
      questions
    }))
  };
  const settings = { logsChannelId: '', preventDuplicates: true, feedbackTimeoutHours: 24 };

  const currentConfig = {
    guildId: manageableGuildId,
    panel: { messageId: '', publishedChannelId: '' },
    tickets: [],
    logs: []
  };
  const validated = validateConfig({ panel, settings }, currentConfig);
  assert.equal(validated.settings.feedbackTimeoutHours, 24);
  assert.equal(validated.panel.buttons.length, 25);
  assert.ok(validated.panel.buttons.every((button) => button.allowedStaffRoleIds.length === 0));
  const twentyRoleIds = Array.from({ length: 20 }, (_, index) => String(1700000000000000000n + BigInt(index)));
  const multiRoleConfig = validateConfig({
    panel: { ...panel, buttons: [{ ...panel.buttons[0], allowedStaffRoleIds: twentyRoleIds }] },
    settings
  }, currentConfig);
  assert.deepEqual(multiRoleConfig.panel.buttons[0].allowedStaffRoleIds, twentyRoleIds);
  assert.throws(() => validateConfig({
    panel: { ...panel, buttons: [{ ...panel.buttons[0], allowedStaffRoleIds: [...twentyRoleIds, '1700000000000000020'] }] },
    settings
  }, currentConfig), /up to 20 valid/);
  assert.throws(() => validateConfig({
    panel: { ...panel, buttons: [{ ...panel.buttons[0], allowedStaffRoleIds: [staffRoleId, staffRoleId] }] },
    settings
  }, currentConfig), /up to 20 valid/);
  assert.throws(() => validateConfig({
    panel: { ...panel, buttons: [...panel.buttons, { ...panel.buttons[0], id: 'extra' }] },
    settings
  }, currentConfig), /1 and 25 buttons/);
  assert.throws(() => validateConfig({
    panel: {
      ...panel,
      buttons: [{ ...panel.buttons[0], questions: [...questions, {
        label: 'Question 6', placeholder: '', required: true, paragraph: false
      }] }]
    },
    settings
  }, currentConfig), /1 and 5 form questions/);
  for (const hours of [1, 168]) {
    assert.equal(validateConfig({ panel, settings: { ...settings, feedbackTimeoutHours: hours } }, currentConfig)
      .settings.feedbackTimeoutHours, hours);
  }
  for (const hours of [0, 169, 1.5]) {
    assert.throws(() => validateConfig({
      panel,
      settings: { ...settings, feedbackTimeoutHours: hours }
    }, currentConfig), /between 1 and 168 hours/);
  }
});

test('ticket staff roles are category-specific and Discord Administrators bypass them', () => {
  const config = {
    panel: {
      buttons: [
        { id: 'general', allowedStaffRoleIds: [staffRoleId] },
        { id: 'report', allowedStaffRoleIds: [moderatorRoleId] }
      ]
    }
  };
  const generalTicket = { buttonId: 'general' };
  const reportTicket = { buttonId: 'report' };
  const staffMember = {
    permissions: { has: () => false },
    roles: { cache: new Map([[staffRoleId, true]]) }
  };
  const administrator = {
    permissions: { has: (permission) => permission === PermissionFlagsBits.Administrator },
    roles: { cache: new Map() }
  };

  assert.equal(isTicketStaff(staffMember, generalTicket, config), true);
  assert.equal(isTicketStaff(staffMember, reportTicket, config), false);
  assert.equal(isTicketStaff(administrator, reportTicket, config), true);
  assert.equal(isTicketStaff(staffMember, { buttonId: 'unconfigured' }, config), false);
  assert.equal(isTicketStaff(staffMember, generalTicket, {
    panel: { buttons: [{ id: 'general', allowedStaffRoleIds: [] }] }
  }), false);
});

test('ticket feedback is creator-only, one-time, logged, and saved with the final transcript', async () => {
  const guildId = '1544534104152875060';
  const ticketId = '1544534104152875061';
  const creatorId = '1544534104152875062';
  const staffId = '1544534104152875063';
  const config = getConfig(guildId);
  config.settings.feedbackTimeoutHours = 24;
  config.settings.logsChannelId = '1544534104152875073';
  const ticket = {
    ticketNumber: 9,
    channelId: ticketId,
    channelName: 'ticket-0009',
    controlMessageId: '1544534104152875064',
    openerId: creatorId,
    buttonId: 'general',
    status: 'open',
    claimedBy: staffId
  };
  config.tickets.push(ticket);
  const messages = new Map();
  let nextMessageId = '1544534104152875065';
  const channel = {
    id: ticketId,
    name: ticket.channelName,
    permissionOverwrites: {
      edit: async (memberId, permissions) => ticketOverwrites.set(`${ticketId}:${memberId}`, permissions)
    },
    messages: {
      fetch: async (messageId) => typeof messageId === 'string'
        ? messages.get(messageId) || { id: messageId, edit: async (updated) => Object.assign({}, updated) }
        : new Map(messages)
    },
    send: async (payload) => {
      const message = {
        id: nextMessageId,
        content: payload.content,
        components: payload.components,
        createdAt: new Date(),
        author: { tag: 'BOT MWEN' },
        embeds: payload.embeds || [],
        attachments: new Map(),
        edit: async (updated) => Object.assign(message, updated)
      };
      nextMessageId = String(BigInt(nextMessageId) + 1n);
      messages.set(message.id, message);
      return message;
    }
  };
  const loggedReports = [];
  const logChannel = {
    isTextBased: () => true,
    send: async (payload) => loggedReports.push(payload.content)
  };
  const guild = {
    channels: {
      fetch: async (channelId) => channelId === ticketId ? channel :
        channelId === config.settings.logsChannelId ? logChannel : null
    }
  };

  await beginTicketFeedback(guild, channel, ticket, config, staffId, staffId);
  assert.equal(ticket.status, 'awaiting_feedback');
  assert.equal(ticket.feedback.staffMemberId, staffId);
  const satisfactionButtons = messages.get(ticket.feedback.messageId).components[0].components;
  assert.deepEqual(satisfactionButtons.map((component) => component.data.custom_id), [
    'ticket:feedback:satisfied',
    'ticket:feedback:unsatisfied'
  ]);
  assert.equal(satisfactionButtons[0].data.label, 'Satisfied');
  assert.equal(satisfactionButtons[1].data.label, 'Not Satisfied');
  assert.equal(satisfactionButtons[0].data.emoji.name, '✅');
  assert.equal(satisfactionButtons[1].data.emoji.name, '❌');
  assert.deepEqual(messages.get(ticket.feedback.messageId).embeds[0].data.fields.map((field) => field.name), [
    'Ticket',
    'Staff member'
  ]);
  assert.deepEqual(ticketOverwrites.get(`${ticketId}:${creatorId}`), {
    ViewChannel: true,
    ReadMessageHistory: true,
    SendMessages: true
  }, 'creator retains channel and message access during feedback');

  const denied = await chooseTicketFeedbackSatisfaction(guild, channel, ticket, config, '1544534104152875066', 'satisfied');
  assert.equal(denied.ok, false);
  assert.equal(ticket.feedback.satisfaction, null);

  const chosen = await chooseTicketFeedbackSatisfaction(guild, channel, ticket, config, creatorId, 'satisfied');
  assert.equal(chosen.ok, true);
  assert.equal(ticket.feedback.satisfaction, 'satisfied');
  assert.equal((await chooseTicketFeedbackSatisfaction(guild, channel, ticket, config, creatorId, 'unsatisfied')).ok, false);
  assert.equal((await submitTicketFeedback(guild, channel, ticket, config, '1544534104152875066', 5)).ok, false);
  assert.equal((await submitTicketFeedback(guild, channel, ticket, config, creatorId, 6)).ok, false);
  const ratingButtons = messages.get(ticket.feedback.messageId).components[0].components;
  assert.deepEqual(ratingButtons.map((component) => component.data.custom_id), [
    'ticket:feedback:rating:1',
    'ticket:feedback:rating:2',
    'ticket:feedback:rating:3',
    'ticket:feedback:rating:4',
    'ticket:feedback:rating:5'
  ]);
  assert.deepEqual(ratingButtons.map((component) => component.data.label), [
    '⭐ (1)',
    '⭐⭐ (2)',
    '⭐⭐⭐ (3)',
    '⭐⭐⭐⭐ (4)',
    '⭐⭐⭐⭐⭐ (5)'
  ]);

  const submitted = await submitTicketFeedback(guild, channel, ticket, config, creatorId, 5);
  assert.equal(submitted.ok, true);
  assert.equal(ticket.status, 'closed');
  assert.equal(ticket.feedback.rating, 5);
  assert.equal(ticketOverwrites.get(`${ticketId}:${creatorId}`).ViewChannel, false);
  assert.match(readTranscript(ticketId).toString('utf8'), /Rating: \*\*5\/5 stars\*\*/);
  assert.ok(config.logs.some((entry) => /Ticket #0009.*staff member <@1544534104152875063>.*Satisfied.*5\/5 stars/.test(entry.message)));
  assert.ok(loggedReports.some((content) => /Ticket #0009.*satisfaction Satisfied; rating 5\/5 stars/.test(content)));

  const duplicate = await submitTicketFeedback(guild, channel, ticket, config, creatorId, 5);
  assert.equal(duplicate.ok, false);
  assert.equal(config.logs.filter((entry) => /Feedback report for Ticket #0009/.test(entry.message)).length, 1);
});

test('production Discord button handler runs Close, satisfaction, and rating interactions in-channel', async () => {
  const guildId = '1544534104152875075';
  const ticketId = '1544534104152875076';
  const creatorId = '1544534104152875077';
  const staffId = '1544534104152875078';
  const staffRole = '1544534104152875079';
  const config = getConfig(guildId);
  config.settings.feedbackTimeoutHours = 6;
  config.panel.buttons[0].allowedStaffRoleIds = [staffRole];
  const ticket = {
    ticketNumber: 21,
    channelId: ticketId,
    channelName: 'ticket-0021',
    controlMessageId: '1544534104152875080',
    openerId: creatorId,
    openerTag: 'TicketCreator#0001',
    buttonId: config.panel.buttons[0].id,
    buttonName: config.panel.buttons[0].name,
    status: 'open',
    claimedBy: staffId,
    createdAt: new Date().toISOString()
  };
  config.tickets.push(ticket);

  const messages = new Map();
  const channelEdits = [];
  const interactionReplies = [];
  let sentPayload;
  let nextMessageId = '1544534104152875081';
  const channel = {
    id: ticketId,
    name: ticket.channelName,
    permissionsFor: () => ({ has: () => true }),
    permissionOverwrites: {
      edit: async (userId, permissions) => channelEdits.push({ userId, permissions })
    },
    messages: {
      fetch: async (messageId) => typeof messageId === 'string'
        ? messages.get(messageId)
        : new Map(messages)
    },
    send: async (payload) => {
      sentPayload = payload;
      const message = {
        id: nextMessageId,
        content: payload.content,
        components: payload.components,
        createdAt: new Date(),
        author: { tag: 'BOT MWEN' },
        embeds: [],
        attachments: new Map(),
        edit: async (updated) => Object.assign(message, updated)
      };
      messages.set(message.id, message);
      return message;
    }
  };
  const guild = { id: guildId };
  const staffMember = { id: staffId, permissions: { has: () => false }, roles: { cache: new Map([[staffRole, true]]) } };
  const baseInteraction = (customId, user, message) => ({
    guild,
    guildId,
    channel,
    channelId: ticketId,
    customId,
    user,
    member: staffMember,
    message,
    inGuild: () => true,
    isButton: () => true,
    isModalSubmit: () => false,
    deferReply: async (options) => interactionReplies.push({ type: 'deferReply', options }),
    editReply: async (payload) => interactionReplies.push({ type: 'editReply', ...payload }),
    deferUpdate: async () => interactionReplies.push({ type: 'deferUpdate' }),
    followUp: async (payload) => interactionReplies.push({ type: 'followUp', ...payload }),
    reply: async (payload) => interactionReplies.push({ type: 'reply', ...payload })
  });

  const controlMessage = { id: ticket.controlMessageId, edit: async () => {} };
  await handleInteraction(baseInteraction(
    'ticket:close',
    { id: staffId, tag: 'Staff#0001' },
    controlMessage
  ), config);

  assert.equal(ticket.status, 'awaiting_feedback');
  assert.equal(sentPayload.allowedMentions.users[0], creatorId);
  assert.match(sentPayload.content, new RegExp(`<@${creatorId}>`));
  assert.ok(sentPayload.embeds?.length, 'feedback prompt includes an embed in the ticket channel');
  assert.deepEqual(sentPayload.components[0].components.map((component) => component.data.label), ['Satisfied', 'Not Satisfied']);
  assert.deepEqual(channelEdits[0], {
    userId: creatorId,
    permissions: { ViewChannel: true, ReadMessageHistory: true, SendMessages: true }
  });
  assert.ok(Date.parse(ticket.feedback.expiresAt) - Date.now() > 5 * 60 * 60 * 1000);
  assert.ok(interactionReplies.some((response) => response.type === 'deferReply'));
  assert.ok(interactionReplies.some((response) => response.type === 'editReply' && /awaiting feedback/.test(response.content)));

  const promptMessage = messages.get(ticket.feedback.messageId);
  await handleInteraction(baseInteraction(
    'ticket:feedback:satisfied',
    { id: creatorId, tag: 'TicketCreator#0001' },
    promptMessage
  ), config);
  assert.equal(ticket.feedback.satisfaction, 'satisfied');
  assert.deepEqual(promptMessage.components[0].components.map((component) => component.data.custom_id), [
    'ticket:feedback:rating:1',
    'ticket:feedback:rating:2',
    'ticket:feedback:rating:3',
    'ticket:feedback:rating:4',
    'ticket:feedback:rating:5'
  ]);

  await handleInteraction(baseInteraction(
    'ticket:feedback:rating:4',
    { id: creatorId, tag: 'TicketCreator#0001' },
    promptMessage
  ), config);
  assert.equal(ticket.status, 'closed');
  assert.equal(ticket.feedback.rating, 4);
  assert.equal(ticket.feedback.staffMemberId, staffId);
  assert.ok(channelEdits.some((edit) => edit.userId === creatorId && edit.permissions.ViewChannel === false));
  assert.match(readTranscript(ticketId).toString('utf8'), /Rating: \*\*4\/5 stars\*\*/);
  assert.ok(config.logs.some((entry) => /Ticket #0021.*<@1544534104152875078>.*Satisfied.*4\/5 stars/.test(entry.message)));

  const deniedInteraction = baseInteraction(
    'ticket:feedback:satisfied',
    { id: '1544534104152875082', tag: 'Unauthorized#0001' },
    promptMessage
  );
  await handleInteraction({
    ...deniedInteraction,
    guildId,
    inGuild: () => true,
    isButton: () => true,
    isModalSubmit: () => false
  });
  assert.ok(interactionReplies.some((response) => response.type === 'reply' && /Only the original ticket creator/.test(response.content)));
});

test('production Close Ticket interaction logs Discord send-permission failures and leaves ticket open', async () => {
  const guildId = '1544534104152875083';
  const ticketId = '1544534104152875084';
  const staffId = '1544534104152875085';
  const staffRole = '1544534104152875086';
  const config = getConfig(guildId);
  config.panel.buttons[0].allowedStaffRoleIds = [staffRole];
  const ticket = {
    ticketNumber: 22,
    channelId: ticketId,
    channelName: 'ticket-0022',
    controlMessageId: '1544534104152875087',
    openerId: '1544534104152875088',
    buttonId: config.panel.buttons[0].id,
    status: 'open',
    claimedBy: staffId
  };
  config.tickets.push(ticket);
  const channel = {
    id: ticketId,
    permissionsFor: () => ({ has: () => true }),
    permissionOverwrites: { edit: async () => {} },
    messages: {
      fetch: async () => ({ edit: async () => {} })
    },
    send: async () => {
      const error = new Error('Missing Access');
      error.code = 50013;
      throw error;
    }
  };
  const responses = [];
  const interaction = {
    guild: { id: guildId },
    channel,
    channelId: ticketId,
    customId: 'ticket:close',
    user: { id: staffId, tag: 'Staff#0001' },
    member: {
      id: staffId,
      permissions: { has: () => false },
      roles: { cache: new Map([[staffRole, true]]) }
    },
    message: { id: ticket.controlMessageId },
    deferReply: async () => responses.push('deferred'),
    editReply: async (payload) => responses.push(payload.content)
  };
  const errors = [];
  const originalConsoleError = console.error;
  console.error = (message) => errors.push(String(message));
  try {
    await handleInteraction({
      ...interaction,
      guildId,
      inGuild: () => true,
      isButton: () => true,
      isModalSubmit: () => false
    });
  } finally {
    console.error = originalConsoleError;
  }

  assert.equal(ticket.status, 'open');
  assert.equal(ticket.feedback, null);
  assert.ok(errors.some((message) => /Discord refused to send the in-channel feedback prompt.*Discord code: 50013/.test(message)));
  assert.ok(errors.some((message) => /Close Ticket button failed/.test(message)));
  assert.ok(responses.includes('deferred'));
  assert.ok(responses.some((message) => /ticket remains open/.test(message)));
});

test('pending feedback can only be deleted after the authorized explicit override confirmation', async () => {
  const guildId = '1544534104152875090';
  const ticketId = '1544534104152875091';
  const staffId = '1544534104152875092';
  const staffRole = '1544534104152875093';
  const creatorId = '1544534104152875094';
  const config = getConfig(guildId);
  config.panel.buttons[0].allowedStaffRoleIds = [staffRole];
  const ticket = {
    ticketNumber: 23,
    channelId: ticketId,
    channelName: 'ticket-0023',
    controlMessageId: '1544534104152875095',
    openerId: creatorId,
    buttonId: config.panel.buttons[0].id,
    status: 'awaiting_feedback',
    feedback: {
      startedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      messageId: '1544534104152875096'
    }
  };
  config.tickets.push(ticket);
  let deleteRequested;
  let deleted = false;
  const messages = new Map([[
    ticket.feedback.messageId,
    {
      id: ticket.feedback.messageId,
      createdAt: new Date(),
      author: { tag: 'BOT MWEN' },
      content: 'Feedback request',
      embeds: [],
      attachments: new Map(),
      edit: async (payload) => Object.assign(messages.get(ticket.feedback.messageId), payload)
    }
  ]]);
  const channel = {
    id: ticketId,
    permissionsFor: () => ({ has: () => true }),
    permissionOverwrites: { edit: async () => {} },
    messages: {
      fetch: async (messageId) => typeof messageId === 'string'
        ? messages.get(messageId)
        : new Map(messages)
    },
    delete: async () => { deleted = true; }
  };
  const guild = { id: guildId };
  const staffMember = {
    id: staffId,
    permissions: { has: () => false },
    roles: { cache: new Map([[staffRole, true]]) }
  };
  const interaction = (customId) => ({
    guild,
    guildId,
    channel,
    channelId: ticketId,
    customId,
    user: { id: staffId, tag: 'Staff#0001' },
    member: staffMember,
    message: { id: ticket.controlMessageId },
    inGuild: () => true,
    isButton: () => true,
    isModalSubmit: () => false,
    reply: async (payload) => { deleteRequested = payload; },
    update: async (payload) => { deleteRequested = payload; }
  });

  await handleInteraction(interaction('ticket:delete'));
  const confirmationId = deleteRequested.components[0].components[0].data.custom_id;
  assert.equal(confirmationId, `ticket:delete-confirm:${ticketId}:feedback-override`);
  assert.match(deleteRequested.content, /explicit staff override/);

  await handleInteraction(interaction(`ticket:delete-confirm:${ticketId}`));
  assert.equal(deleted, false, 'legacy delete confirmation cannot bypass pending feedback');

  await handleInteraction(interaction(confirmationId));
  assert.equal(deleted, true);
  assert.equal(ticket.status, 'deleted');
  assert.match(readTranscript(ticketId).toString('utf8'), /Feedback was cancelled because an authorized staff member deleted this ticket/);
});

test('feedback timeout closes the ticket, saves a transcript, and reports missing feedback', async () => {
  const guildId = '1544534104152875067';
  const ticketId = '1544534104152875068';
  const creatorId = '1544534104152875069';
  const staffId = '1544534104152875070';
  const config = getConfig(guildId);
  config.settings.feedbackTimeoutHours = 1;
  config.settings.logsChannelId = '1544534104152875074';
  const ticket = {
    ticketNumber: 10,
    channelId: ticketId,
    channelName: 'ticket-0010',
    controlMessageId: '1544534104152875071',
    openerId: creatorId,
    buttonId: 'general',
    status: 'open'
  };
  config.tickets.push(ticket);
  const messages = new Map();
  const channel = {
    id: ticketId,
    name: ticket.channelName,
    permissionOverwrites: {
      edit: async (memberId, permissions) => ticketOverwrites.set(`${ticketId}:${memberId}`, permissions)
    },
    messages: {
      fetch: async (messageId) => typeof messageId === 'string'
        ? messages.get(messageId) || { id: messageId, edit: async (updated) => Object.assign({}, updated) }
        : new Map(messages)
    },
    send: async (payload) => {
      const message = {
        id: '1544534104152875072',
        content: payload.content,
        components: payload.components,
        createdAt: new Date(),
        author: { tag: 'BOT MWEN' },
        embeds: [],
        attachments: new Map(),
        edit: async (updated) => Object.assign(message, updated)
      };
      messages.set(message.id, message);
      return message;
    }
  };
  const loggedReports = [];
  const logChannel = {
    isTextBased: () => true,
    send: async (payload) => loggedReports.push(payload.content)
  };
  const guild = {
    channels: {
      fetch: async (channelId) => channelId === ticketId ? channel :
        channelId === config.settings.logsChannelId ? logChannel : null
    }
  };
  await beginTicketFeedback(guild, channel, ticket, config, staffId, staffId);
  ticket.feedback.expiresAt = new Date(Date.now() + 10).toISOString();
  saveConfig(config);
  scheduleTicketFeedback(guild, ticket, config);
  await new Promise((resolve, reject) => {
    const deadline = Date.now() + 1000;
    const checkStatus = () => {
      if (ticket.status === 'closed') return resolve();
      if (Date.now() >= deadline) return reject(new Error('Feedback timeout did not finalize the ticket.'));
      setTimeout(checkStatus, 15);
    };
    checkStatus();
  });

  assert.equal(ticket.feedback.rating, null);
  assert.equal(ticketOverwrites.get(`${ticketId}:${creatorId}`).ViewChannel, false);
  assert.match(readTranscript(ticketId).toString('utf8'), /feedback period expired before a star rating was submitted/i);
  assert.ok(config.logs.some((entry) => /Ticket #0010.*Not received.*Not received/.test(entry.message)));
  assert.ok(loggedReports.some((content) => /Ticket #0010.*satisfaction Not received; rating Not received/.test(content)));
});

test('creates sequential, persistent per-server tickets with category permissions under concurrency', async () => {
  const guildId = '1544534104152875033';
  const independentGuildId = '1544534104152875034';
  const config = getConfig(guildId);
  const button = {
    ...config.panel.buttons[0],
    allowedStaffRoleIds: [moderatorRoleId],
    categoryId: '1544534104152875035'
  };
  config.panel.buttons = [button];
  config.tickets.push({
    ticketNumber: 7,
    channelId: '1544534104152875036',
    channelName: 'ticket-0007',
    buttonId: button.id,
    status: 'deleted'
  });
  saveConfig(config);

  const createdChannels = [];
  const messages = [];
  let nextChannelId = 1544534104152875040;
  let nextMessageId = 1;
  const roles = new Map([
    [guildId, { id: guildId, name: '@everyone' }],
    [moderatorRoleId, { id: moderatorRoleId, name: 'Moderator' }],
    [otherRoleId, { id: otherRoleId, name: 'Other' }]
  ]);
  const existingChannels = new Map([[
    '1544534104152875037',
    { id: '1544534104152875037', name: 'ticket-0012' }
  ]]);
  const guild = {
    id: guildId,
    roles: {
      everyone: roles.get(guildId),
      cache: roles,
      fetch: async () => roles
    },
    channels: {
      fetch: async (channelId) => channelId
        ? [...existingChannels.values(), ...createdChannels].find((channel) => channel.id === channelId) || null
        : new Map([...existingChannels, ...createdChannels.map((channel) => [channel.id, channel])]),
      create: async (options) => {
        const channel = {
          id: String(nextChannelId++),
          name: options.name,
          permissionOptions: options.permissionOverwrites,
          parent: options.parent,
          send: async (message) => {
            messages.push({ channelName: channel.name, ...message });
            return { id: String(nextMessageId++) };
          },
          delete: async () => {}
        };
        createdChannels.push(channel);
        return channel;
      }
    }
  };
  const botId = '1544534104152875038';
  const openTicket = (username) => createTicket(
    guild,
    config,
    button,
    { id: String(nextChannelId + 100), username, tag: `${username}#0001` },
    botId,
    [{ question: 'How can we help?', answer: `Help from ${username}` }]
  );

  const [{ ticket: first, channel: firstChannel }, { ticket: second, channel: secondChannel }] =
    await Promise.all([openTicket('FirstUser'), openTicket('SecondUser')]);
  assert.deepEqual([first.ticketNumber, second.ticketNumber].sort(), [13, 14]);
  assert.deepEqual([firstChannel.name, secondChannel.name].sort(), ['ticket-0013', 'ticket-0014']);
  assert.equal(firstChannel.parent, button.categoryId);
  assert.equal(firstChannel.permissionOptions.find((overwrite) => overwrite.id === moderatorRoleId).allow
    .includes(PermissionFlagsBits.ViewChannel), true);
  assert.equal(firstChannel.permissionOptions.find((overwrite) => overwrite.id === otherRoleId).deny
    .includes(PermissionFlagsBits.ViewChannel), true);
  const welcomeMessages = messages.filter((message) => message.embeds);
  assert.equal(welcomeMessages.length, 2);
  assert.ok(welcomeMessages.every((message) => /#001[34]/.test(message.embeds[0].data.title)));
  assert.ok(welcomeMessages.some((message) => message.embeds[0].data.description.includes('FirstUser#0001')));
  assert.ok(welcomeMessages.some((message) => message.embeds[0].data.description.includes('SecondUser#0001')));
  assert.equal(firstChannel.name.includes('FirstUser'), false);
  assert.equal(messages.filter((message) => /Ticket #001[34] controls/.test(message.content)).length, 2);
  assert.equal(formatTicketReference(first), 'Ticket #0013');
  assert.equal(getConfig(guildId).ticketCounter, 14);
  assert.deepEqual(getConfig(guildId).tickets.slice(-2).map((ticket) => ticket.ticketNumber), [13, 14]);

  const stored = JSON.parse(fs.readFileSync(path.join(testDataDirectory, 'servers.json'), 'utf8'));
  assert.equal(stored.servers[guildId].ticketCounter, 14);
  assert.equal(stored.servers[guildId].tickets.at(-1).ticketNumber, 14);

  const independentConfig = getConfig(independentGuildId);
  independentConfig.tickets = [
    { channelName: 'ticket-FirstLegacyUser' },
    { channelName: 'ticket-SecondLegacyUser' }
  ];
  saveConfig(independentConfig);
  assert.equal(reserveTicketNumber(independentGuildId), 3);
  assert.equal(independentConfig.ticketCounter, 3);
  assert.equal(getConfig(guildId).ticketCounter, 14);
});

test('persists different configurations under separate Discord server IDs', () => {
  const first = getConfig(manageableGuildId);
  first.panel.title = 'Installed server support';
  saveConfig(first);
  const second = getConfig(administratorGuildId);
  second.panel.title = 'Another server support';
  delete second.panel.buttons[0].allowedStaffRoleIds;
  second.panel.buttons.push({
    ...second.panel.buttons[0],
    id: 'specific',
    name: 'Specific category',
    allowedStaffRoleIds: [moderatorRoleId]
  });
  second.settings.staffRoleIds = [staffRoleId];
  second.tickets = [{
    buttonId: second.panel.buttons[0].id,
    channelId: generalTicketId
  }, {
    buttonId: 'specific',
    channelId: reportTicketId
  }];
  saveConfig(second);

  assert.equal(getConfig(manageableGuildId).panel.title, 'Installed server support');
  const migrated = getConfig(administratorGuildId);
  assert.equal(migrated.panel.title, 'Another server support');
  assert.deepEqual(migrated.panel.buttons[0].allowedStaffRoleIds, [staffRoleId]);
  assert.deepEqual(migrated.panel.buttons[1].allowedStaffRoleIds, [moderatorRoleId]);
  assert.deepEqual(migrated.tickets[0].allowedStaffRoleIds, [staffRoleId]);
  assert.deepEqual(migrated.tickets[1].allowedStaffRoleIds, [moderatorRoleId]);
  assert.equal(Object.hasOwn(migrated.settings, 'staffRoleIds'), false);
  const stored = JSON.parse(fs.readFileSync(path.join(testDataDirectory, 'servers.json'), 'utf8'));
  assert.equal(stored.version, 2);
  assert.deepEqual(Object.keys(stored.servers).sort(), [
    manageableGuildId,
    administratorGuildId,
    '1544534104152875033',
    '1544534104152875034',
    '1544534104152875060',
    '1544534104152875067',
    '1544534104152875075',
    '1544534104152875083',
    '1544534104152875090',
    '1544534104152875095'
  ].sort());
});

test('transcripts include form answers and persist privately after ticket deletion', () => {
  const message = {
    createdAt: new Date('2026-10-11T12:00:00Z'),
    author: { tag: 'Member#0001' },
    content: '',
    embeds: [{
      title: 'Report Admin — Ticket',
      description: 'Opened by a member',
      fields: [{ name: 'Explain your report', value: 'The submitted answer' }]
    }],
    attachments: new Map()
  };
  const transcript = formatTranscript(new Map([['1', message]]));
  assert.match(transcript, /Explain your report: The submitted answer/);

  const ticketId = `${Date.now()}1234`;
  const transcriptPath = path.join(testDataDirectory, 'transcripts', `${ticketId}.txt`);
  try {
    storeTranscript(ticketId, transcript);
    assert.equal(readTranscript(ticketId).toString('utf8'), transcript);
    assert.equal(fs.statSync(transcriptPath).mode & 0o777, 0o600);
  } finally {
    try { fs.unlinkSync(transcriptPath); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
});
