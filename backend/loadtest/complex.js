import { check, sleep } from 'k6';
import http from 'k6/http';
import ws from 'k6/ws';
import { Trend, Rate, Counter } from 'k6/metrics';

// Конфигурация
const BASE_URL = __ENV.BASE_URL || 'http://localhost:8080';
const WS_URL = `${BASE_URL.replace(/^http/, 'ws')}/ws`;
const USERNAME = `user_${__VU}_${Date.now()}`;
const PASSWORD = 'test_password';

// Метрики
const loginTrend = new Trend('login_time');
const registerTrend = new Trend('register_time');
const wsConnectTrend = new Trend('ws_connect_time');
const messageTrend = new Trend('message_delivery_time');
const errorRate = new Rate('errors');
const successRate = new Rate('success');
const messagesSent = new Counter('messages_sent');

// Опции теста
export const options = {
  scenarios: {
    // Тестирование регистрации и логина
    auth_load: {
      executor: 'ramping-vus',
      startVUs: 1,
      stages: [
        { duration: '30s', target: 50 },  // Быстрое наращивание
        { duration: '1m', target: 50 },   // Стабильная нагрузка
        { duration: '30s', target: 0 },   // Снижение
      ],
      exec: 'authTest',
    },
    
    // Тестирование WebSocket соединений
    ws_connection: {
      executor: 'per-vu-iterations',
      vus: 100,
      iterations: 10,
      maxDuration: '5m',
      exec: 'wsConnectionTest',
      startTime: '30s', // Начинаем на плато теста авторизации
    },
    
    // Комплексная нагрузка (имитация реального использования)
    full_load: {
      executor: 'constant-vus',
      vus: 200,
      duration: '5m',
      exec: 'fullLoadTest',
      startTime: '2m', // Начинаем после теста авторизации
    },
    
    // Тест на предельную нагрузку
    stress_test: {
      executor: 'ramping-vus',
      startVUs: 1,
      stages: [
        { duration: '1m', target: 500 },  // Быстрое наращивание
        { duration: '2m', target: 1000 }, // Максимальная нагрузка
        { duration: '30s', target: 0 },    // Снижение
      ],
      exec: 'stressTest',
      startTime: '8m', // Начинаем после других тестов
    },
  },
  thresholds: {
    'errors': ['rate<0.01'], // Менее 1% ошибок
    'login_time': ['p(95)<500'], // 95% запросов на логин быстрее 500мс
    'ws_connect_time': ['p(95)<1000'], // 95% WS соединений быстрее 1с
    'message_delivery_time': ['p(95)<300'], // 95% сообщений доставляются быстрее 300мс
  },
};

// Вспомогательные функции

const JSON_HEADERS = { headers: { 'Content-Type': 'application/json' } };
let registered = false; // своё значение у каждого VU

// Rate считает долю, поэтому записываем и успехи, и ошибки
function record(ok) {
  errorRate.add(!ok);
  successRate.add(ok);
  return ok;
}

function register(username) {
  const res = http.post(`${BASE_URL}/api/register`, JSON.stringify({ username, password: PASSWORD }), JSON_HEADERS);
  const ok = record(check(res, { 'register success': (r) => r.status === 201 }));
  if (ok) registerTrend.add(res.timings.duration);
  return ok;
}

function login(username) {
  const res = http.post(`${BASE_URL}/api/login`, JSON.stringify({ username, password: PASSWORD }), JSON_HEADERS);
  const ok = record(check(res, {
    'login success': (r) => r.status === 200,
    'got cookies': (r) => Boolean(r.cookies.accessToken && r.cookies.refreshToken),
  }));
  if (!ok) return null;

  loginTrend.add(res.timings.duration);
  return `accessToken=${res.cookies.accessToken[0].value}; refreshToken=${res.cookies.refreshToken[0].value}`;
}

// Каждый VU один раз регистрирует своего пользователя, затем только входит
function ensureLogin() {
  if (!registered) registered = register(USERNAME);
  return registered ? login(USERNAME) : null;
}

// Открывает соединение и вызывает onOpen(socket, send)
function chatSession(cookie, onOpen) {
  const start = Date.now();
  const pending = {}; // текст сообщения -> время отправки
  let seq = 0;

  const response = ws.connect(WS_URL, { headers: { Cookie: cookie } }, (socket) => {
    const send = (text) => {
      const message = `${text} #${Date.now()}-${seq++} from ${USERNAME}`;
      pending[message] = Date.now();
      socket.send(JSON.stringify({ type: 'chat', message }));
      messagesSent.add(1);
    };

    socket.on('open', () => {
      wsConnectTrend.add(Date.now() - start);
      onOpen(socket, send);
    });

    // Сервер рассылает сообщение всем, включая отправителя
    socket.on('message', (data) => {
      const msg = JSON.parse(data);
      if (msg.type === 'chat' && pending[msg.message]) {
        messageTrend.add(Date.now() - pending[msg.message]);
        delete pending[msg.message];
      }
    });

    socket.on('error', (e) => {
      console.error('WebSocket error:', e.error());
      record(false);
    });
  });

  record(check(response, { 'ws connection established': (r) => r && r.status === 101 }));
}

// Функции для тестирования

// Тест регистрации и логина: на каждой итерации новый пользователь
export function authTest() {
  const username = `${USERNAME}_${__ITER}`;
  if (register(username)) login(username);
  sleep(1);
}

// Тест WebSocket соединений
export function wsConnectionTest() {
  const cookie = ensureLogin();
  if (!cookie) {
    sleep(1);
    return;
  }

  chatSession(cookie, (socket, send) => {
    send('Hello');
    // Держим соединение открытым 5-15 секунд
    socket.setTimeout(() => socket.close(), Math.random() * 10000 + 5000);
  });
}

// Комплексная нагрузка (имитация реального использования)
export function fullLoadTest() {
  const cookie = ensureLogin();
  if (!cookie) {
    sleep(1);
    return;
  }

  chatSession(cookie, (socket, send) => {
    // От 1 до 6 секунд между сообщениями
    socket.setInterval(() => send('Message'), Math.random() * 5000 + 1000);
    // Закрываем соединение через 30-150 секунд
    socket.setTimeout(() => socket.close(), Math.random() * 120000 + 30000);
  });

  sleep(Math.random() * 5 + 1);
}

// Тест на предельную нагрузку: 10 сообщений подряд с минимальной задержкой
export function stressTest() {
  const cookie = ensureLogin();
  if (!cookie) {
    sleep(1);
    return;
  }

  chatSession(cookie, (socket, send) => {
    let sent = 0;
    socket.setInterval(() => {
      if (sent < 10) {
        send('Stress message');
        sent++;
      }
    }, 100);
    // Секунда на отправку и ещё две на доставку
    socket.setTimeout(() => socket.close(), 3000);
  });

  sleep(Math.random() * 2 + 0.5);
}
