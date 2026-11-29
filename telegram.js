const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');

let loginClient = null;
let activeClient = null;
let pendingPhone = null;
let pendingCodeHash = null;
let needsPassword = false;

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY,
  {
    auth: {
      persistSession: false,
      autoRefreshToken: false
    }
  }
);

function getCredentials() {
  const apiId = Number(process.env.TELEGRAM_API_ID);
  const apiHash = process.env.TELEGRAM_API_HASH;

  if (!Number.isSafeInteger(apiId) || !apiId || !apiHash) {
    throw new Error('Faltan las credenciales de Telegram.');
  }

  return { apiId, apiHash };
}

function getEncryptionKey() {
  const key = process.env.TELEGRAM_SESSION_ENCRYPTION_KEY;

  if (!key || !/^[a-f0-9]{64}$/i.test(key)) {
    throw new Error('La clave de cifrado no es válida.');
  }

  return Buffer.from(key, 'hex');
}

function encryptSession(session) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(
    'aes-256-gcm',
    getEncryptionKey(),
    iv
  );

  const encrypted = Buffer.concat([
    cipher.update(session, 'utf8'),
    cipher.final()
  ]);

  return {
    encrypted_session: encrypted.toString('base64'),
    iv: iv.toString('base64'),
    auth_tag: cipher.getAuthTag().toString('base64')
  };
}

function decryptSession(data) {
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    getEncryptionKey(),
    Buffer.from(data.iv, 'base64')
  );

  decipher.setAuthTag(Buffer.from(data.auth_tag, 'base64'));

  return Buffer.concat([
    decipher.update(Buffer.from(data.encrypted_session, 'base64')),
    decipher.final()
  ]).toString('utf8');
}

async function saveSession(session) {
  const encrypted = encryptSession(session);

  const { error } = await supabase
    .from('telegram_sessions')
    .upsert({
      id: 'main',
      ...encrypted,
      updated_at: new Date().toISOString()
    });

  if (error) {
    throw new Error('No se pudo guardar la sesión de Telegram.');
  }
}

async function loadSession() {
  const { data, error } = await supabase
    .from('telegram_sessions')
    .select('encrypted_session, iv, auth_tag')
    .eq('id', 'main')
    .maybeSingle();

  if (error) {
    throw new Error('No se pudo consultar la sesión guardada.');
  }

  if (!data) return null;

  return decryptSession(data);
}

async function getClient() {
  if (activeClient) return activeClient;

  const session = await loadSession();

  if (!session) {
    throw new Error('Telegram todavía no está conectado.');
  }

  const { apiId, apiHash } = getCredentials();

  const client = new TelegramClient(
    new StringSession(session),
    apiId,
    apiHash,
    { connectionRetries: 5 }
  );

  await client.connect();

  if (!(await client.checkAuthorization())) {
    await client.disconnect();
    throw new Error('La sesión de Telegram necesita renovarse.');
  }

  activeClient = client;
  return activeClient;
}

async function requestCode(phone) {
  const { apiId, apiHash } = getCredentials();

  if (!/^\+[1-9]\d{6,14}$/.test(phone || '')) {
    throw new Error('Introduce el teléfono con prefijo internacional.');
  }

  if (loginClient) {
    await loginClient.disconnect();
  }

  loginClient = new TelegramClient(
    new StringSession(''),
    apiId,
    apiHash,
    { connectionRetries: 5 }
  );

  await loginClient.connect();

  const result = await loginClient.sendCode(
    { apiId, apiHash },
    phone
  );

  pendingPhone = phone;
  pendingCodeHash = result.phoneCodeHash;
  needsPassword = false;

  return {
    enviado: true,
    viaApp: result.isCodeViaApp
  };
}

async function verifyCode(code, password) {
  if (!loginClient || !pendingPhone) {
    throw new Error('Primero solicita un código.');
  }

  const { apiId, apiHash } = getCredentials();

  if (needsPassword) {
    if (!password) return { necesitaPassword: true };

    await loginClient.signInWithPassword(
      { apiId, apiHash },
      { password: async () => password }
    );
  } else {
    if (!code || !pendingCodeHash) {
      throw new Error('Introduce el código recibido.');
    }

    try {
      await loginClient.invoke(
        new Api.auth.SignIn({
          phoneNumber: pendingPhone,
          phoneCodeHash: pendingCodeHash,
          phoneCode: code
        })
      );
    } catch (error) {
      if (
        error.errorMessage !== 'SESSION_PASSWORD_NEEDED' &&
        error.message !== 'SESSION_PASSWORD_NEEDED'
      ) {
        throw error;
      }

      needsPassword = true;

      if (!password) return { necesitaPassword: true };

      await loginClient.signInWithPassword(
        { apiId, apiHash },
        { password: async () => password }
      );
    }
  }

  const session = loginClient.session.save();

  await saveSession(session);

  activeClient = loginClient;
  loginClient = null;
  pendingPhone = null;
  pendingCodeHash = null;
  needsPassword = false;

  return { conectado: true };
}

async function getStatus() {
  const { data, error } = await supabase
    .from('telegram_sessions')
    .select('id')
    .eq('id', 'main')
    .maybeSingle();

  if (error) {
    throw new Error('No se pudo consultar el estado de Telegram.');
  }

  return {
    configurado: true,
    sesionGuardada: !!data,
    conectado: !!activeClient
  };
}


async function searchPlaylists(query) {
  const q = String(query || '').trim();
  if (!q || q.length > 100) {
    throw new Error('Escribe una búsqueda válida.');
  }

  const client = await getClient();
  const results = [];
  const seen = new Set();
  let dialogsChecked = 0;

  for await (const dialog of client.iterDialogs({ limit: 50 })) {
    const entity = dialog.entity;
    if (!entity || (!dialog.isGroup && !dialog.isChannel)) continue;

    dialogsChecked++;
    try {
      for await (const message of client.iterMessages(entity, { limit: 100 })) {
        const text = String(message.message || '');
        let filename = '';
        const document = message.media && message.media.document;

        if (document && Array.isArray(document.attributes)) {
          for (const attribute of document.attributes) {
            if (attribute.fileName) filename = attribute.fileName;
          }
        }

        const combined = (text + ' ' + filename).toLowerCase();
        const isPlaylist = /\.(m3u8?)(?:[?#\s]|$)/i.test(combined);
        if (!isPlaylist || !combined.includes(q.toLowerCase())) continue;

        const links = text.match(/https?:\/\/[^\s<>"']+/gi) || [];
        const playlistUrl = links
          .map(link => link.replace(/[),.;]+$/, ''))
          .find(link => /\.(m3u8?)(?:[?#]|$)/i.test(link));

        const username = entity.username;
        let messageUrl = '';
        if (username) {
          messageUrl = `https://t.me/${username}/${message.id}`;
        } else if (entity.id && (dialog.isChannel || dialog.isGroup)) {
          const peerId = String(entity.id).replace(/^-100/, '');
          messageUrl = `https://t.me/c/${peerId}/${message.id}`;
        }

        const key = `${entity.id}:${message.id}`;
        if (seen.has(key)) continue;
        seen.add(key);

        results.push({
          title: filename || (text.split('\n')[0].slice(0, 100)) || 'Lista M3U/M3U8',
          description: text.slice(0, 500) || 'Archivo de lista compartido en Telegram.',
          repository: dialog.title || 'Grupo o canal de Telegram',
          stars: 0,
          size: document && document.size ? Number(document.size) : 0,
          url: playlistUrl || messageUrl,
          repo_url: messageUrl,
          source: 'Telegram',
          message_url: messageUrl,
          direct: !!playlistUrl
        });

        if (results.length >= 50) break;
      }
    } catch (error) {
      console.error('Error buscando en un chat de Telegram:', error.message);
    }

    if (results.length >= 50) break;
  }

  return { query: q, total: results.length, dialogsChecked, results };
}

module.exports = {
  requestCode,
  verifyCode,
  getClient,
  getStatus,
  searchPlaylists
};