const fs = require('node:fs');
const path = require('node:path');
const { Client, GatewayIntentBits, Partials, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ActivityType, Events } = require('discord.js');
const { Shoukaku, Connectors } = require('shoukaku');

const CONFIG_FILE = path.join(__dirname, '..', 'config.json');
let config = {};
try { config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); }
catch { console.error('Missing or invalid config.json. Edit the provided config.json first.'); process.exit(1); }
const TOKEN = config.discord_token;
const LAVALINK_URI = config.lavalink_uri || 'https://lavalink.cloudewave.in:443';
const LAVALINK_PASSWORD = config.lavalink_password || 'cloudewave.in';
const DEFAULT_VOLUME = Math.max(0, Math.min(100, Number(config.default_volume ?? 80)));
const IMAGE_CHANGER_ID = config.image_changer_id || '';
const AUTO_VOICE_CHANNEL_IDS = Array.isArray(config.auto_voice_channel_ids) ? config.auto_voice_channel_ids.map(String) : [];
const DATA = path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA, { recursive: true });
const HOME_FILE = path.join(DATA, 'home_channels.json');
const STATS_FILE = path.join(DATA, 'play_stats.json');
const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2));
const homeChannels = readJson(HOME_FILE, {});
const stats = readJson(STATS_FILE, {});
const queues = new Map();
const histories = new Map();
const panels = new Map();
const players = new Map();
const VOLUME_STEP = 10;

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.DirectMessages], partials: [Partials.Channel] });
const nodes = [{ name: 'cloudewave', url: LAVALINK_URI.replace(/^https?:\/\//, ''), auth: LAVALINK_PASSWORD, secure: /^https:/i.test(LAVALINK_URI) }];
const shoukaku = new Shoukaku(new Connectors.DiscordJS(client), nodes, { reconnectTries: -1, reconnectInterval: 5, resume: true, resumeTimeout: 60 });

function guildQueue(id) { if (!queues.has(id)) queues.set(id, []); return queues.get(id); }
function guildHistory(id) { if (!histories.has(id)) histories.set(id, []); return histories.get(id); }
function duration(ms) { if (!ms) return 'مباشر'; const s = Math.floor(ms / 1000); const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const sec = s % 60; return h ? `${h}:${String(m).padStart(2,'0')}:${String(sec).padStart(2,'0')}` : `${m}:${String(sec).padStart(2,'0')}`; }
function clean(s) { return String(s || '').replace(/([_*`~|])/g, '\\$1'); }
function trackTitle(t) { return t?.info?.title || 'Unknown track'; }
function getPlayer(guildId) { return players.get(guildId) || shoukaku.players.get(guildId); }
function getCurrent(guildId) { return getPlayer(guildId)?.__current || null; }
async function connect(channel) {
  let player = getPlayer(channel.guild.id);
  if (player && player.connection && player.connection.channelId !== channel.id) await player.setVoiceChannel(channel.id);
  if (!player) player = await shoukaku.joinVoiceChannel({ guildId: channel.guild.id, channelId: channel.id, shardId: channel.guild.shardId, deaf: true });
  players.set(channel.guild.id, player);
  if (!player.__queueBound) {
    player.__queueBound = true;
    player.on('start', async () => {
      const current = player.__current;
      if (current) { const key = current.info.identifier || current.info.uri || current.info.title; stats[key] = { title: current.info.title, plays: (stats[key]?.plays || 0) + 1 }; writeJson(STATS_FILE, stats); await refreshPanel(channel.guild.id, true); }
    });
    player.on('end', async () => { player.__current = null; await startNext(channel.guild.id); });
    player.on('closed', () => { players.delete(channel.guild.id); });
    player.on('exception', e => console.error('Lavalink track exception:', e));
  }
  return player;
}
async function resolveTracks(query) {
  const node = shoukaku.getNode();
  if (!node) throw new Error('Lavalink node is not connected');
  const identifier = /^https?:\/\//i.test(query) ? query : `ytsearch:${query}`;
  const result = await node.rest.resolve(identifier);
  if (!result || !result.data) return [];
  if (result.loadType === 'playlist' || result.data.info?.name) return (result.data.tracks || []).slice(0, 50);
  if (Array.isArray(result.data)) return result.data.slice(0, 1);
  return [result.data].filter(x => x.encoded);
}
async function playEncoded(guildId, track) {
  const player = getPlayer(guildId); if (!player) return;
  player.__current = track;
  await player.playTrack({ track: { encoded: track.encoded } });
  await player.setGlobalVolume(DEFAULT_VOLUME);
}
async function startNext(guildId) {
  const player = getPlayer(guildId); if (!player || player.__current) return;
  const next = guildQueue(guildId).shift();
  if (!next) { await refreshPanel(guildId); return; }
  try { await playEncoded(guildId, next); } catch (e) { console.error('Could not play track:', e); player.__current = null; setTimeout(() => startNext(guildId), 300); }
}
function panelRows(guildId) {
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('music:previous').setLabel('السابق').setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId('music:pause').setLabel('إيقاف مؤقت / استئناف').setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId('music:skip').setLabel('تخطي').setStyle(ButtonStyle.Danger)),
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('music:vol_down').setLabel('صوت −').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('music:favorite').setLabel('مفضلة').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('music:vol_up').setLabel('صوت +').setStyle(ButtonStyle.Secondary)),
    new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('music:queue').setLabel(`عرض الطابور · ${guildQueue(guildId).length} أغنية`).setStyle(ButtonStyle.Danger))
  ];
}
function panelEmbed(guildId) {
  const t = getCurrent(guildId); const q = guildQueue(guildId); const top = Object.values(stats).sort((a,b) => b.plays-a.plays)[0];
  const desc = t ? `### [${clean(trackTitle(t))}](${t.info.uri || ''})\n**${clean(t.info.author || '')}**\nDuration: ${duration(t.info.length)} • vol: ${DEFAULT_VOLUME}%` : 'بانتظار الأغنية التالية';
  return new EmbedBuilder().setColor(0x8b0000).setTitle('Now Playing ♪').setDescription(desc).addFields(
    { name: 'التالي', value: q[0] ? clean(trackTitle(q[0])) : 'لا توجد أغنية بالطابور', inline: true },
    { name: 'في الطابور', value: String(q.length), inline: true },
    { name: 'الأكثر تشغيلًا', value: top ? `${clean(top.title)} · ${top.plays} مرة` : 'ستظهر الإحصائيات بعد تشغيل الأغاني' }
  ).setTimestamp();
}
async function refreshPanel(guildId, newMessage = false) {
  const target = panels.get(guildId); if (!target) return;
  try {
    const channel = await client.channels.fetch(target.channelId);
    if (!newMessage && target.messageId) { try { const old = await channel.messages.fetch(target.messageId); await old.edit({ embeds: [panelEmbed(guildId)], components: panelRows(guildId) }); return; } catch {} }
    const msg = await channel.send({ embeds: [panelEmbed(guildId)], components: panelRows(guildId) }); panels.set(guildId, { channelId: target.channelId, messageId: msg.id });
  } catch (e) { console.error('Panel update failed:', e.message); }
}
async function ensureVoiceMessage(message) {
  const memberChannel = message.member?.voice?.channel;
  if (!memberChannel) { await message.reply('ادخل الغرفة الصوتية أولاً.'); return null; }
  if (memberChannel.id !== message.channel.id) { await message.reply('ادخل نفس الغرفة الصوتية اللي فيها هذا الشات.'); return null; }
  try { const player = await connect(memberChannel); panels.set(message.guild.id, { channelId: message.channel.id, messageId: panels.get(message.guild.id)?.messageId }); return player; }
  catch (e) { console.error(e); await message.reply('ما قدرت أدخل الغرفة. تأكد من صلاحيات الاتصال والتحدث.'); return null; }
}
async function summon(message) {
  const channel = message.member?.voice?.channel;
  if (!channel) return message.reply('ادخل الغرفة الصوتية أولاً.');
  if (channel.id !== message.channel.id) return message.reply('ادخل نفس الغرفة الصوتية اللي فيها هذا الشات.');
  try { await connect(channel); homeChannels[message.guild.id] = channel.id; writeJson(HOME_FILE, homeChannels); await message.reply('جيت للغرفة، وبضل فيها حتى لو طلعت أو أعدت التشغيل.'); }
  catch { await message.reply('ما قدرت أدخل الغرفة. تأكد من صلاحيات الاتصال والتحدث.'); }
}
client.on(Events.MessageCreate, async message => {
  if (!message.guild || message.author.bot || !message.channel.isVoiceBased?.() || message.channel.type !== 2) return;
  const content = message.content.trim();
  if (content === '$c' || (client.user && new RegExp(`^<@!?${client.user.id}>\\s*c$`, 'i').test(content))) return summon(message);
  const player = getPlayer(message.guild.id);
  if (content === 'ش' || content.startsWith('ش ')) {
    const query = content.slice(1).trim(); if (!query) return message.reply('اكتب `ش` وبعدها اسم الأغنية أو رابط YouTube.');
    const p = await ensureVoiceMessage(message); if (!p) return;
    try { const tracks = await resolveTracks(query); if (!tracks.length) return message.reply('ما لقيت نتيجة. جرّب اسم أو رابط ثاني.');
      tracks.forEach(t => { t.requesterId = message.author.id; guildQueue(message.guild.id).push(t); });
      if (!getCurrent(message.guild.id)) await startNext(message.guild.id); else await refreshPanel(message.guild.id);
    } catch (e) { console.error(e); await message.reply('ما قدرت أجيب الأغنية من خادم الصوت. جرّب رابط YouTube أو اسم ثاني.'); }
    return;
  }
  if (content === 'س') {
    if (!player || !getCurrent(message.guild.id)) return message.reply('ما في أغنية شغالة حالياً.');
    await player.stopTrack(); return message.reply({ embeds: [new EmbedBuilder().setColor(0x8b0000).setTitle('⏹️ تم الإيقاف').setDescription(clean(trackTitle(getCurrent(message.guild.id))))] });
  }
  if ((content === '@p' || content.startsWith('@p ')) || (content === '@v' || content.startsWith('@v '))) {
    if (message.author.id !== IMAGE_CHANGER_ID) return message.reply('ما عندك صلاحية تغيير صورة البوت.');
    const file = message.attachments.first(); if (!file || !file.contentType?.startsWith('image/')) return message.reply('أرفق صورة مع الأمر.');
    try { const res = await fetch(file.url); const buf = Buffer.from(await res.arrayBuffer()); if (content.startsWith('@p')) await client.user.setAvatar(buf); else await client.user.setBanner(buf); await message.reply(`تم تغيير ${content.startsWith('@p') ? 'الصورة' : 'البنر'} للبوت.`); }
    catch (e) { await message.reply(`ما قدرت أغيّر الصورة: ${e.message}`); }
  }
});

client.on(Events.InteractionCreate, async interaction => {
  if (!interaction.isButton() || !interaction.customId.startsWith('music:')) return;
  const guildId = interaction.guildId; const player = getPlayer(guildId); const current = getCurrent(guildId);
  const voice = interaction.member?.voice?.channel;
  if (!player || !voice || player.connection?.channelId !== voice.id) return interaction.reply({ content: 'ادخل نفس الغرفة الصوتية أولاً.', ephemeral: true });
  const id = interaction.customId;
  try {
    if (id === 'music:queue') { const q = guildQueue(guildId); return interaction.reply({ content: q.length ? '📜 **الأغاني في الطابور:**\n' + q.slice(0,15).map((t,i) => `**${i+1}.** ${clean(trackTitle(t))}`).join('\n') + (q.length > 15 ? `\n… وباقي ${q.length-15} أغنية` : '') : 'الطابور فاضي حالياً.', ephemeral: true }); }
    if (id === 'music:favorite') { if (!current) return interaction.reply({ content: 'ما في أغنية شغالة حالياً.', ephemeral: true }); await interaction.user.send(`❤️ الأغنية المفضلة: **${trackTitle(current)}**\n${current.info.uri || ''}`); return interaction.reply({ content: 'انحفظت في الخاص.', ephemeral: true }); }
    if (id === 'music:previous') { const h = guildHistory(guildId); if (!h.length) return interaction.reply({ content: 'ما في أغنية سابقة.', ephemeral: true }); const prev = h.pop(); if (current) guildQueue(guildId).unshift(current); player.__current = null; await player.stopTrack(); await playEncoded(guildId, prev); return interaction.reply({ content: 'رجعت للأغنية السابقة.', ephemeral: true }); }
    if (id === 'music:pause') { if (!current) return interaction.reply({ content: 'ما في أغنية شغالة حالياً.', ephemeral: true }); player.__paused = !player.__paused; await player.setPaused(player.__paused); await refreshPanel(guildId); return interaction.reply({ content: player.__paused ? 'متوقف مؤقتاً.' : 'تم الاستئناف.', ephemeral: true }); }
    if (id === 'music:skip') { if (!current) return interaction.reply({ content: 'ما في أغنية شغالة حالياً.', ephemeral: true }); await interaction.reply({ content: 'تم تخطي الأغنية.', ephemeral: true }); await player.stopTrack(); return; }
    if (id === 'music:vol_down' || id === 'music:vol_up') { player.__volume = Math.max(0, Math.min(100, (player.__volume ?? DEFAULT_VOLUME) + (id.endsWith('up') ? VOLUME_STEP : -VOLUME_STEP))); await player.setGlobalVolume(player.__volume); await refreshPanel(guildId); return interaction.reply({ content: `الصوت: ${player.__volume}%`, ephemeral: true }); }
  } catch (e) { console.error(e); if (!interaction.replied) await interaction.reply({ content: 'صار خطأ أثناء تنفيذ الأمر.', ephemeral: true }); }
});

client.on(Events.VoiceStateUpdate, async (oldState, newState) => {
  if (!client.user || oldState.id !== client.user.id || newState.channelId) return;
  const channelId = homeChannels[oldState.guild.id]; if (!channelId) return;
  setTimeout(async () => { try { const ch = await client.channels.fetch(channelId); if (ch?.isVoiceBased()) await connect(ch); } catch (e) { console.error('Could not rejoin home channel:', e.message); } }, 3000);
});
client.once(Events.ClientReady, async c => {
  console.log(`Logged in as ${c.user.tag}`);
  c.user.setActivity('Music Live', { type: ActivityType.Streaming, url: 'https://www.twitch.tv/discord' });
  for (const id of [...AUTO_VOICE_CHANNEL_IDS, ...Object.values(homeChannels)]) { try { const ch = await c.channels.fetch(id); if (ch?.isVoiceBased()) await connect(ch); } catch (e) { console.error(`Auto join failed for ${id}:`, e.message); } }
});
shoukaku.on('ready', name => console.log(`Lavalink node ready: ${name}`));
shoukaku.on('error', (name, error) => console.error(`Lavalink ${name}:`, error));
if (!TOKEN || TOKEN === 'PUT_YOUR_BOT_TOKEN_HERE') { console.error('Set discord_token in config.json'); process.exit(1); }
client.login(TOKEN);
