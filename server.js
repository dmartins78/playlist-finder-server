const express = require('express');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const telegram = require('./telegram');

const app = express();
const PORT = process.env.PORT || 3000;
const APP_PASSWORD = process.env.APP_PASSWORD;

// PROTECCIÓN CON CONTRASEÑA
app.use((req, res, next) => {
  if (!APP_PASSWORD) {
    return res.status(503).send('Falta configurar APP_PASSWORD');
  }

  const auth = req.headers.authorization;

  if (!auth || !auth.startsWith('Basic ')) {
    res.setHeader('WWW-Authenticate', 'Basic realm="Playlist Finder"');
    return res.status(401).send('Introduce tu contraseña');
  }

  const decoded = Buffer.from(auth.slice(6), 'base64').toString();
  const password = decoded.substring(decoded.indexOf(':') + 1);

  const a = Buffer.from(password);
  const b = Buffer.from(APP_PASSWORD);

  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    res.setHeader('WWW-Authenticate', 'Basic realm="Playlist Finder"');
    return res.status(401).send('Contraseña incorrecta');
  }

  next();
});

app.use(express.json());
app.use(express.static(__dirname));

// ESTADO DEL SERVIDOR
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    nombre: 'Playlist Finder',
    estado: 'Funcionando',
    version: '1.5.0'
  });
});

// BUSCADOR M3U Y M3U8
app.get('/api/search', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();

    if (!q || q.length > 100) {
      return res.status(400).json({
        error: 'Escribe una búsqueda válida.'
      });
    }

    const searchUrl =
      'https://api.github.com/search/repositories?q=' +
      encodeURIComponent('m3u ' + q) +
      '&sort=updated&per_page=10';

    const headers = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Playlist-Finder'
    };

    const response = await fetch(searchUrl, {
      headers,
      signal: AbortSignal.timeout(15000)
    });

    if (!response.ok) {
      throw new Error('GitHub: ' + response.status);
    }

    const data = await response.json();
    const results = [];

    for (const repo of (data.items || []).slice(0, 10)) {
      if (results.length >= 30) break;

      const branch = repo.default_branch;
      if (!branch) continue;

      try {
        const treeUrl =
          'https://api.github.com/repos/' +
          repo.full_name +
          '/git/trees/' +
          encodeURIComponent(branch) +
          '?recursive=1';

        const treeResponse = await fetch(treeUrl, {
          headers,
          signal: AbortSignal.timeout(12000)
        });

        if (!treeResponse.ok) continue;

        const treeData = await treeResponse.json();

        for (const file of (treeData.tree || [])) {
          if (results.length >= 30) break;
          if (file.type !== 'blob') continue;
          if (!/\.(m3u|m3u8)$/i.test(file.path)) continue;

          if (/invalid|demo|sample|test|nosignal/i.test(file.path)) {
            continue;
          }

          if (!file.size || file.size < 100) continue;

          const filePath = file.path
            .split('/')
            .map(encodeURIComponent)
            .join('/');

          const rawUrl =
            'https://raw.githubusercontent.com/' +
            repo.full_name + '/' +
            encodeURIComponent(branch) + '/' +
            filePath;

          results.push({
            title: file.path,
            repository: repo.full_name,
            description: repo.description || 'Lista M3U/M3U8',
            url: rawUrl,
            repo_url: repo.html_url,
            stars: repo.stargazers_count,
            size: file.size
          });
        }
      } catch (error) {
        console.log('No se pudo consultar:', repo.full_name);
      }
    }

    res.json({
      query: q,
      total: results.length,
      results
    });

  } catch (error) {
    console.error('Error:', error.message);

    res.status(502).json({
      error: 'No se pudo completar la búsqueda. Inténtalo más tarde.'
    });
  }
});

// COMPROBAR DISPONIBILIDAD DE UNA LISTA
app.post('/api/check', async (req, res) => {
  try {
    const url = String(req.body.url || '');
    const parsed = new URL(url);

    if (
      parsed.protocol !== 'https:' ||
      parsed.hostname !== 'raw.githubusercontent.com' ||
      !/^\/[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+\/[^?#]+\.(m3u|m3u8)$/i.test(parsed.pathname)
    ) {
      return res.status(400).json({
        status: 'error',
        message: 'Dirección no permitida'
      });
    }

    const response = await fetch(parsed.href, {
      headers: {
        'User-Agent': 'Playlist-Finder',
        Range: 'bytes=0-1023'
      },
      redirect: 'error',
      signal: AbortSignal.timeout(10000)
    });

    const active = response.ok;

    if (response.body) {
      await response.body.cancel();
    }

    res.json({
      status: active ? 'active' : 'unavailable',
      message: active ? 'Lista disponible' : 'Lista no disponible'
    });

  } catch (error) {
    res.json({
      status: 'unavailable',
      message: 'No se pudo comprobar la lista'
    });
  }
});


// BUSCAR LISTAS EN TELEGRAM
app.get("/api/telegram/search", async (req, res) => {
  try {
    const q = String(req.query.q || "").trim();
    if (!q || q.length > 100) {
      return res.status(400).json({error:"Escribe una búsqueda válida."});
    }
    const result = await telegram.searchPlaylists(q);
    res.json(result);
  } catch (error) {
    console.error("Error buscando en Telegram:", error.message);
    res.status(500).json({error:"No se pudo buscar en Telegram."});
  }
});

// ESTADO DE TELEGRAM
app.get('/api/telegram/status', async (req, res) => {
  try {
    const status = await telegram.getStatus();
    res.json(status);
  } catch (error) {
    console.error('Error Telegram:', error.message);
    res.status(500).json({
      error: 'No se pudo consultar Telegram.'
    });
  }
});

// SOLICITAR CÓDIGO DE TELEGRAM
app.post('/api/telegram/code', async (req, res) => {
  try {
    const result = await telegram.requestCode(
      String(req.body.phone || '')
    );

    res.json(result);

  } catch (error) {
    console.error('Error Telegram:', error.message);
    res.status(400).json({
      error: 'No se pudo solicitar el código.'
    });
  }
});

// VERIFICAR CÓDIGO DE TELEGRAM
app.post('/api/telegram/verify', async (req, res) => {
  try {
    const result = await telegram.verifyCode(
      String(req.body.code || ''),
      String(req.body.password || '')
    );

    res.json(result);

  } catch (error) {
    console.error('Error Telegram:', error.message);
    res.status(400).json({
      error: 'No se pudo verificar el acceso.'
    });
  }
});

// PÁGINA PRINCIPAL
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// INICIAR SERVIDOR
app.listen(PORT, '0.0.0.0', () => {
  console.log('Playlist Finder iniciado en puerto ' + PORT);
});
