# Балансировка и защита от DoS: обоснование решений

## Графическая схема взаимодействия элементов приложения.

```mermaid
graph TD;
    Client1[Клиент 1] -->|HTTPS/WSS| Frontend;
    Client2[Клиент 2] -->|HTTPS/WSS| Frontend;
    
    Frontend["Frontend (Angie)
    ▸ Балансировка нагрузки
    ▸ SSL/TLS termination
    ▸ Rate limiting"];
    
    Frontend -->|WebSocket| Backend1;
    Frontend -->|WebSocket| Backend2;
    
    Backend1["Backend 1 (Node.js)
    ▸ JWT-аутентификация
    ▸ Логика чата"];
    
    Backend2["Backend 2 (Node.js)
    ▸ JWT-аутентификация
    ▸ Логика чата"];
    
    Backend1 -->|SELECT/INSERT| Database;
    Backend2 -->|SELECT/INSERT| Database;
    
    Database[("Database (PostgreSQL)
    ▸ Пользователи
    ▸ Сессии
    ▸ История сообщений
    _________________________
    + Redis для горизонтального масштабирования")];
    
    style Frontend fill:#4CAF50,color:white
    style Backend1 fill:#2196F3,color:white
    style Backend2 fill:#2196F3,color:white
    style Database fill:#FF9800,color:white
```

## Решение по балансировке нагрузки с указанием директив конфигурации
```nginx
upstream chat-upstream {
  server backend1:3000;
  server backend2:3000;
  zone chat-upstream 256k;
  least_conn;

  # Оптимизация подключений
  keepalive 32;
  keepalive_requests 100;
  keepalive_timeout 60s;
}
```

**Параметры:**
- `least_conn` - балансировка по наименьшему числу соединений
- `keepalive` - пул постоянных соединений к бэкендам
- `zone` - разделяемая память для статистики

## Элементы клиентской и серверной оптимизации с обоснованием и директивами конфигурации.

### Серверная
- Пулинг подключений к PostgreSQL и Redis
- JWT для быстрой аутентификации

### Клиентская
- Пакетная загрузка истории сообщений (лимит 50)
- Обновление access-токена перед переподключением WebSocket

## Защита от DoS-атак

### 1. Таймауты против Slowloris
```nginx
client_body_timeout 5s;
client_header_timeout 5s;
keepalive_timeout 10s;
send_timeout 5s;
```
# Таймауты NGINX и защита от Slowloris

| Таймаут               | Описание                                                                                         | Роль против Slowloris                                                                                          |
|-----------------------|-------------------------------------------------------------------------------------------------|---------------------------------------------------------------------------------------------------------------|
| **client_header_timeout 5s** | Ограничивает время ожидания полной отправки HTTP-заголовков клиентом, не более 5 секунд.         | Закрывает соединение, если заголовки идут слишком медленно, предотвращая зависание на этапе получения заголовков. |
| **client_body_timeout 5s**   | Максимальное время ожидания отправки тела запроса (POST и др.), также 5 секунд между пакетами.  | Прерывает соединение при слишком медленной отправке тела запроса, не давая удерживать соединение длительно.   |
| **send_timeout 5s**          | Максимальное время, в течение которого сервер пытается отправлять данные клиенту, ожидая подтверждения. | Закрывает соединение, если клиент долго не принимает данные, предотвращая зависание при медленном получателе. |
| **keepalive_timeout 10s**   | Время, в течение которого неактивное соединение остаётся открытым после завершения запроса.     | Ограничивает время «пустого» соединения, быстро освобождая ресурсы от неиспользуемых сессий.                   |

Эти настройки обеспечивают своевременное завершение подозрительно медленных HTTP-соединений, тем самым значительно снижая эффект атак Slowloris, которые базируются на удержании соединений открытыми с минимальной передачей данных.


### 2. Лимиты запросов
```nginx
limit_conn_zone $binary_remote_addr zone=conn_per_ip:10m;
limit_conn_zone $binary_remote_addr zone=ws_conn_per_ip:10m;
limit_req_zone $binary_remote_addr zone=req_per_ip:10m rate=10r/s;
limit_req_zone $binary_remote_addr zone=ws_req_ip:10m rate=30r/s;

# Для WebSocket
limit_req zone=ws_req_ip burst=40 nodelay;
limit_conn ws_conn_per_ip 10;
```


| Настройка                     | Тип трафика   | Лимит             | burst | Назначение                      |
|------------------------------|---------------|-------------------|-------|--------------------------------|
| limit_conn_zone + conn_per_ip | HTTP          | 5 (статика), 3 (API) соединений/IP | – | Защита от перегрузки соединений |
| limit_conn_zone + ws_conn_per_ip | WebSocket  | 10 соединений/IP  | –     | Отдельный лимит для WebSocket |
| limit_req_zone + req_per_ip   | HTTP          | 10 запросов/сек/IP| 20 (статика), 5 (API) | Защита статики и REST API |
| limit_req_zone + ws_req_ip    | WebSocket     | 30 подключений/сек/IP| 40    | Лимит на новые WebSocket-подключения (сообщения внутри соединения не считаются) |


### 3. Фильтрация угроз
```nginx
# Блокировка сканеров
if ($http_user_agent ~* (wget|curl|nikto|sqlmap|zgrab|nmap|python-requests)) {
    return 444;
}

# Защита служебных путей
location ~* ^/(\.git|\.env|backup) {
    deny all;
    return 403;
}
```

### 4. WebSocket защита
```nginx
limit_conn ws_conn_per_ip 10;
proxy_read_timeout 3600s;
```
```js
new WebSocket.Server({ server, maxPayload: 32 * 1024 })
```
| Настройка | Где | Значение | Описание |
|---|---|---|---|
| limit_conn ws_conn_per_ip | Angie | 10 | Одновременные WebSocket-соединения с одного IP. Зона отдельная, чтобы открытые чаты не занимали лимит API. |
| proxy_read_timeout | Angie | 3600s | Соединение закрывается, если бэкенд час ничего не присылал. |
| maxPayload | Node.js (ws) | 32 КБ | Сообщение большего размера закрывает соединение с кодом 1009. Angie размер WebSocket-сообщений не проверяет. |
