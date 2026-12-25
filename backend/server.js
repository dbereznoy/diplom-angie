require('dotenv').config();
const http = require('http');
const WebSocket = require('ws');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const url = require('url');
const cookie = require('cookie');
// В cookie 2.x функция parse переименована в parseCookie
const parseCookie = cookie.parseCookie || cookie.parse;
const { createClient } = require('redis');

// Конфигурация
const PORT = process.env.PORT || 3000;
const { JWT_ACCESS_SECRET, JWT_REFRESH_SECRET } = process.env;
if (!JWT_ACCESS_SECRET || !JWT_REFRESH_SECRET) {
  console.error('JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be set');
  process.exit(1);
}
const ACCESS_TOKEN_EXPIRES_IN = '15m';
const REFRESH_TOKEN_EXPIRES_IN = '7d';

// Подключение к БД PostgreSQL
const pool = new Pool({
  user: process.env.DB_USER || 'chat_admin',
  host: process.env.DB_HOST || '10.129.0.23',
  database: process.env.DB_NAME || 'chat_app',
  password: process.env.DB_PASSWORD || 'your_strong_password',
  port: process.env.DB_PORT || 5432,
});

// Без обработчика обрыв простаивающего соединения с БД завершает процесс
pool.on('error', (err) => console.error('PostgreSQL pool error:', err));

// Подключение к Redis
const redisOptions = {
  socket: {
    host: process.env.REDIS_HOST || 'db',
    port: parseInt(process.env.REDIS_PORT) || 6379,
    reconnectStrategy: (retries) => {
      const delay = Math.min(retries * 100, 5000);
      console.log(`Retrying Redis connection in ${delay}ms...`);
      return delay;
    },
    connectTimeout: 10000
  },
  password: process.env.REDIS_PASSWORD || 'your_strong_password'
};

// Создаем Redis клиенты
const redisClient = createClient(redisOptions);
const redisPublisher = createClient(redisOptions);
const redisSubscriber = createClient(redisOptions);

// Настройка обработчиков событий Redis
function setupRedisHandlers(client, name) {
  client.on('error', (err) => {
    console.error(`Redis ${name} error:`, err);
  });

  client.on('connect', () => {
    console.log(`Redis ${name} connected`);
  });

  client.on('reconnecting', () => {
    console.log(`Redis ${name} reconnecting`);
  });

  client.on('ready', () => {
    console.log(`Redis ${name} ready`);
  });
}

setupRedisHandlers(redisClient, 'Client');
setupRedisHandlers(redisPublisher, 'Publisher');
setupRedisHandlers(redisSubscriber, 'Subscriber');

// HTTP сервер
const server = http.createServer(async (req, res) => {
  const parsedUrl = url.parse(req.url, true);
  const pathname = parsedUrl.pathname;

  // CORS headers
  res.setHeader('Access-Control-Allow-Origin', 'https://chat.zeleziaka.ru');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Credentials', 'true');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  try {
    if (pathname === '/api/login' && req.method === 'POST') {
      await handleLogin(req, res);
    } else if (pathname === '/api/register' && req.method === 'POST') {
      await handleRegister(req, res);
    } else if (pathname === '/api/refresh' && req.method === 'POST') {
      await handleRefreshToken(req, res);
    } else if (pathname === '/api/logout' && req.method === 'POST') {
      handleLogout(req, res);
    } else if (pathname === '/api/messages' && req.method === 'GET') {
      await handleGetMessages(req, res);
    } else if (pathname === '/api/health' && req.method === 'GET') {
      await handleHealthCheck(req, res);
    } else {
      sendResponse(res, 404, { error: 'Not Found' });
    }
  } catch (error) {
    console.error('Server error:', error);
    sendResponse(res, 500, { error: 'Internal Server Error' });
  }
});

// WebSocket сервер
const wss = new WebSocket.Server({ server, maxPayload: 32 * 1024 });
const clients = new Map();

// Инициализация Redis
async function initializeRedis() {
  try {
    console.log('Connecting to Redis...');

    await Promise.all([
      redisClient.connect(),
      redisPublisher.connect(),
      redisSubscriber.connect()
    ]);

    console.log('All Redis connections established');

    // Подписка на канал
    await redisSubscriber.subscribe('chat_messages', (message, channel) => {
      console.log(`Received message from channel ${channel}`);
      try {
        const parsedMessage = JSON.parse(message);
        broadcastLocally(parsedMessage);
      } catch (err) {
        console.error('Error parsing Redis message:', err);
      }
    });

    console.log('Successfully subscribed to chat_messages channel');

    return true;
  } catch (err) {
    console.error('Redis initialization failed:', err);
    return false;
  }
}

function getUserFromRequest(req) {
  const { accessToken } = parseCookie(req.headers.cookie || '');
  return accessToken ? jwt.verify(accessToken, JWT_ACCESS_SECRET) : null;
}

async function publish(data) {
  try {
    await redisPublisher.publish('chat_messages', JSON.stringify(data));
  } catch (err) {
    console.error('Redis publish error:', err);
  }
}

function publishSystem(message) {
  return publish({
    type: 'system',
    message,
    timestamp: new Date().toISOString(),
    serverId: process.pid
  });
}

async function handleChatMessage(user, data) {
  try {
    const msg = JSON.parse(data);
    if (msg.type !== 'chat' || typeof msg.message !== 'string') return;

    const text = msg.message.trim();
    if (!text) return;

    // Сохраняем сообщение в БД
    const { rows } = await pool.query(
      'INSERT INTO messages (user_id, text) VALUES ($1, $2) RETURNING id, created_at',
      [user.id, text]
    );

    // Отправляем сообщение всем бэкендам через Redis
    await publish({
      type: 'chat',
      id: rows[0].id,
      from: user.username,
      message: text,
      timestamp: rows[0].created_at.toISOString(),
      serverId: process.pid
    });
  } catch (e) {
    console.error('Message error:', e);
  }
}

wss.on('connection', async (ws, req) => {
  // Обработчики ставим до первого await: иначе теряются сообщения и событие close,
  // пришедшие во время запросов к БД, а ошибка сокета без обработчика роняет процесс
  let resolveUser;
  const userReady = new Promise(resolve => { resolveUser = resolve; });

  ws.on('error', (err) => console.error('WS client error:', err.message));

  ws.on('message', async (data) => {
    const user = await userReady;
    if (user) await handleChatMessage(user, data);
  });

  ws.on('close', async () => {
    const client = clients.get(ws);
    if (!client) return;
    clients.delete(ws);
    if (client.joined) await publishSystem(`${client.username} left the chat`);
  });

  let decoded = null;
  try {
    decoded = getUserFromRequest(req);
  } catch (err) {
    // Токен просрочен или подделан
  }
  if (!decoded) {
    resolveUser(null);
    ws.close(4001, 'Invalid token');
    return;
  }

  try {
    const { rows } = await pool.query('SELECT id, username FROM users WHERE id = $1', [decoded.userId]);

    if (rows.length === 0) {
      resolveUser(null);
      ws.close(4001, 'User not found');
      return;
    }
    if (ws.readyState !== WebSocket.OPEN) {
      resolveUser(null);
      return;
    }

    const user = rows[0];
    // Пока история не отправлена, новые сообщения копятся в queue
    const client = { userId: user.id, username: user.username, queue: [], joined: false };
    clients.set(ws, client);

    // Отправляем историю сообщений
    const messages = await getRecentMessages();
    if (ws.readyState !== WebSocket.OPEN) {
      resolveUser(null);
      return;
    }
    ws.send(JSON.stringify({ type: 'history', messages }));

    const sentIds = new Set(messages.map(m => m.id));
    client.queue
      .filter(m => m.type !== 'chat' || !sentIds.has(m.id))
      .forEach(m => ws.send(JSON.stringify(m)));
    client.queue = null;
    client.joined = true;

    console.log(`User connected: ${user.username}`);

    // Оповещаем других пользователей о новом подключении через Redis
    await publishSystem(`${user.username} joined the chat`);
    resolveUser(user);
  } catch (err) {
    console.error('WS connection error:', err);
    resolveUser(null);
    ws.close(1011, 'Internal error');
  }
});

// Обработчики эндпоинтов
async function handleLogin(req, res) {
  let body = '';
  req.on('data', chunk => body += chunk.toString());
  req.on('end', async () => {
    try {
      const { username, password } = JSON.parse(body);

      if (!username || !password) {
        return sendResponse(res, 400, { error: 'Username and password are required' });
      }

      const { rows } = await pool.query('SELECT * FROM users WHERE username = $1', [username]);

      if (rows.length === 0 || !(await bcrypt.compare(password, rows[0].password_hash))) {
        return sendResponse(res, 401, { error: 'Invalid credentials' });
      }

      const user = rows[0];
      const tokens = generateTokens(user);

      setAuthCookies(res, tokens);
      sendResponse(res, 200, {
        userId: user.id,
        username: user.username
      });

    } catch (e) {
      sendResponse(res, 400, { error: 'Bad request' });
    }
  });
}

async function handleRegister(req, res) {
  let body = '';
  req.on('data', chunk => body += chunk.toString());
  req.on('end', async () => {
    try {
      const { username, password } = JSON.parse(body);

      if (!username || !password) {
        return sendResponse(res, 400, { error: 'Username and password required' });
      }
      if (username.length > 50) {
        return sendResponse(res, 400, { error: 'Username is too long (max 50)' });
      }

      const hashedPassword = await bcrypt.hash(password, 10);
      const { rows } = await pool.query(
        'INSERT INTO users (username, password_hash) VALUES ($1, $2) RETURNING id, username',
        [username, hashedPassword]
      );

      const user = rows[0];
      const tokens = generateTokens(user);

      setAuthCookies(res, tokens);
      sendResponse(res, 201, {
        userId: user.id,
        username: user.username
      });

    } catch (e) {
      if (e.code === '23505') {
        sendResponse(res, 409, { error: 'Username already exists' });
      } else {
        console.error('Registration error:', e);
        sendResponse(res, 500, { error: 'Internal server error' });
      }
    }
  });
}

async function handleRefreshToken(req, res) {
  const cookies = parseCookie(req.headers.cookie || '');
  const refreshToken = cookies.refreshToken;

  if (!refreshToken) {
    return sendResponse(res, 401, { error: 'Refresh token required' });
  }

  try {
    const decoded = jwt.verify(refreshToken, JWT_REFRESH_SECRET);
    const { rows } = await pool.query('SELECT id, username FROM users WHERE id = $1', [decoded.userId]);

    if (rows.length === 0) {
      return sendResponse(res, 401, { error: 'User not found' });
    }

    const user = rows[0];
    const newAccessToken = jwt.sign(
      { userId: user.id, username: user.username },
      JWT_ACCESS_SECRET,
      { expiresIn: ACCESS_TOKEN_EXPIRES_IN }
    );

    res.setHeader('Set-Cookie',
      `accessToken=${newAccessToken}; HttpOnly; Path=/; Max-Age=900; SameSite=Lax; Secure`
    );

    sendResponse(res, 200, { userId: user.id, username: user.username });

  } catch (err) {
    sendResponse(res, 401, { error: 'Invalid refresh token' });
  }
}

// Cookie с токенами HttpOnly, поэтому удалить их может только сервер
function handleLogout(req, res) {
  res.setHeader('Set-Cookie', [
    'accessToken=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax; Secure',
    'refreshToken=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax; Secure'
  ]);
  sendResponse(res, 200, { ok: true });
}

async function getRecentMessages() {
  const { rows } = await pool.query(
    `SELECT m.id, m.text, m.created_at, u.username
     FROM messages m JOIN users u ON m.user_id = u.id
     ORDER BY m.created_at DESC LIMIT 50`
  );
  return rows.reverse();
}

async function handleGetMessages(req, res) {
  let user = null;
  try {
    user = getUserFromRequest(req);
  } catch (err) {
    // Токен просрочен или подделан
  }
  if (!user) {
    return sendResponse(res, 401, { error: 'Unauthorized' });
  }

  try {
    sendResponse(res, 200, { messages: await getRecentMessages() });
  } catch (error) {
    console.error('Get messages error:', error);
    sendResponse(res, 500, { error: 'Failed to get messages' });
  }
}

// Новый обработчик health check
async function handleHealthCheck(req, res) {
  const healthCheck = {
    status: 'ok',
    timestamp: new Date().toISOString(),
    services: {
      database: 'unknown',
      redis: 'unknown',
      websocket: 'unknown'
    }
  };

  try {
    // Проверка PostgreSQL
    await pool.query('SELECT 1');
    healthCheck.services.database = 'ok';
  } catch (err) {
    healthCheck.services.database = 'error';
    healthCheck.status = 'degraded';
    console.error('Database health check failed:', err);
  }

  try {
    // Проверка Redis
    await Promise.all([
      redisClient.ping(),
      redisPublisher.ping(),
      redisSubscriber.ping()
    ]);
    healthCheck.services.redis = 'ok';
  } catch (err) {
    healthCheck.services.redis = 'error';
    healthCheck.status = 'degraded';
    console.error('Redis health check failed:', err);
  }

  // Проверка WebSocket
  healthCheck.services.websocket = wss.clients.size >= 0 ? 'ok' : 'error';

  // Если хотя бы одна служба не работает, меняем общий статус
  if (Object.values(healthCheck.services).some(s => s === 'error')) {
    healthCheck.status = 'unhealthy';
  }

  sendResponse(res, healthCheck.status === 'ok' ? 200 : 503, healthCheck);
}
// Вспомогательные функции
function generateTokens(user) {
  return {
    accessToken: jwt.sign(
      { userId: user.id, username: user.username },
      JWT_ACCESS_SECRET,
      { expiresIn: ACCESS_TOKEN_EXPIRES_IN }
    ),
    refreshToken: jwt.sign(
      { userId: user.id },
      JWT_REFRESH_SECRET,
      { expiresIn: REFRESH_TOKEN_EXPIRES_IN }
    )
  };
}

function setAuthCookies(res, tokens) {
  res.setHeader('Set-Cookie', [
    `accessToken=${tokens.accessToken}; HttpOnly; Path=/; Max-Age=900; SameSite=Lax; Secure`,
    `refreshToken=${tokens.refreshToken}; HttpOnly; Path=/; Max-Age=604800; SameSite=Lax; Secure`
  ]);
}

function sendResponse(res, statusCode, data) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Credentials': 'true'
  });
  res.end(JSON.stringify(data));
}

function broadcastLocally(data) {
  const message = JSON.stringify(data);
  clients.forEach((client, ws) => {
    if (client.queue) {
      client.queue.push(data);
    } else if (ws.readyState === WebSocket.OPEN) {
      ws.send(message);
    }
  });
}


// Запуск сервера
async function startServer() {
  try {
    const redisInitialized = await initializeRedis();
    if (!redisInitialized) {
      throw new Error('Failed to initialize Redis');
    }

    server.listen(PORT, () => {
      console.log(`Server (PID ${process.pid}) running on port ${PORT}`);
      console.log(`WebSocket available at ws://localhost:${PORT}`);
    });
  } catch (err) {
    console.error('Server startup failed:', err);
    process.exit(1);
  }
}

startServer();

// Обработка завершения работы
let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('Shutting down gracefully...');

  try {
    // Сначала закрываем клиентов, иначе server.close() не завершится
    const closed = new Promise(resolve => server.close(resolve));
    clients.clear();
    wss.clients.forEach(ws => ws.terminate());
    server.closeIdleConnections();
    await closed;

    await Promise.all([
      redisClient.quit(),
      redisPublisher.quit(),
      redisSubscriber.quit(),
      pool.end()
    ]);

    console.log('Server closed');
    process.exit(0);
  } catch (err) {
    console.error('Error during shutdown:', err);
    process.exit(1);
  }
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
