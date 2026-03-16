# zont-mqtt-bridge

## Русский

Bridge для публикации данных устройства ZONT в MQTT с автообнаружением Home Assistant.

Важно:

- пакет предназначен только для ZONT Connect+
- работа с другими устройствами ZONT не тестировалась
- совместимость с другими моделями не гарантируется

Bridge делает две вещи:

- подключается к WebSocket API устройства ZONT
- публикует MQTT discovery и текущие состояния климатических и сенсорных сущностей

### Что публикуется

- `climate` сущности для `temp_circuit`
- сенсоры котла для `boiler_adapt`
- отдельные температурные сенсоры, например `Погода из интернета`

### Переменные окружения

Вся настройка выполняется через переменные окружения.

- `ZONT_HOST`: IP-адрес или hostname устройства ZONT. По умолчанию `192.168.0.111`
- `ZONT_USER`: имя пользователя ZONT. Необязательно
- `ZONT_PASS`: пароль ZONT. Необязательно
- `MQTT_HOST`: хост MQTT broker. По умолчанию `localhost`
- `MQTT_PORT`: порт MQTT broker. По умолчанию `1883`

### Docker Compose

Пример сервиса:

```yaml
services:
  mosquitto:
    image: eclipse-mosquitto:2.0
    ports:
      - "1883:1883"

  zont-bridge:
    image: zont-mqtt-bridge:latest
    restart: unless-stopped
    depends_on:
      - mosquitto
    environment:
      ZONT_HOST: "192.168.68.105"
      ZONT_USER: "Пользователь"
      ZONT_PASS: ""
      MQTT_HOST: "mosquitto"
      MQTT_PORT: "1883"
```

Если нужно собирать из исходников, а не использовать готовый образ:

```yaml
services:
  zont-bridge:
    build:
      context: .
    restart: unless-stopped
    environment:
      ZONT_HOST: "192.168.68.105"
      ZONT_USER: "Пользователь"
      ZONT_PASS: ""
      MQTT_HOST: "mosquitto"
      MQTT_PORT: "1883"
```

### Запуск вне Docker Compose

Глобальная установка из npm:

```bash
npm install -g zont-mqtt-bridge
ZONT_HOST=192.168.68.105 MQTT_HOST=192.168.68.106 zont-mqtt-bridge
```

Запуск через `npx` без глобальной установки:

```bash
ZONT_HOST=192.168.68.105 MQTT_HOST=192.168.68.106 npx zont-mqtt-bridge
```

Запуск из исходников:

```bash
npm install
npm run build
ZONT_HOST=192.168.68.105 MQTT_HOST=192.168.68.106 npm start
```

Для PowerShell:

```powershell
$env:ZONT_HOST = "192.168.68.105"
$env:MQTT_HOST = "192.168.68.106"
$env:MQTT_PORT = "1883"
zont-mqtt-bridge
```

### Home Assistant

Подключите Home Assistant к тому же MQTT broker и включите MQTT discovery. Bridge публикует retained discovery topics в `homeassistant/` и рабочие данные в `zont/`.

### Публикация в npm

Из каталога пакета:

```bash
npm login
npm publish
```

Перед публикацией можно проверить содержимое пакета локально:

```bash
npm pack
```

## English

Bridge for publishing ZONT device data to MQTT with Home Assistant auto-discovery.

Important:

- this package is intended only for ZONT Connect+
- it has not been tested with any other ZONT device
- compatibility with other models is not guaranteed

The bridge does two things:

- connects to the ZONT WebSocket API
- publishes MQTT discovery and live state for climate and sensor entities

### What it publishes

- `climate` entities for `temp_circuit`
- boiler sensors for `boiler_adapt`
- standalone temperature sensors such as `Погода из интернета`

### Environment variables

All configuration is done through environment variables.

- `ZONT_HOST`: IP address or hostname of the ZONT device. Default: `192.168.0.111`
- `ZONT_USER`: ZONT username. Optional
- `ZONT_PASS`: ZONT password. Optional
- `MQTT_HOST`: MQTT broker host. Default: `localhost`
- `MQTT_PORT`: MQTT broker port. Default: `1883`

### Docker Compose

Example service definition:

```yaml
services:
  mosquitto:
    image: eclipse-mosquitto:2.0
    ports:
      - "1883:1883"

  zont-bridge:
    image: zont-mqtt-bridge:latest
    restart: unless-stopped
    depends_on:
      - mosquitto
    environment:
      ZONT_HOST: "192.168.68.105"
      ZONT_USER: "Пользователь"
      ZONT_PASS: ""
      MQTT_HOST: "mosquitto"
      MQTT_PORT: "1883"
```

If you want to build from source instead of using a prebuilt image:

```yaml
services:
  zont-bridge:
    build:
      context: .
    restart: unless-stopped
    environment:
      ZONT_HOST: "192.168.68.105"
      ZONT_USER: "Пользователь"
      ZONT_PASS: ""
      MQTT_HOST: "mosquitto"
      MQTT_PORT: "1883"
```

### Run outside Docker Compose

Install globally from npm:

```bash
npm install -g zont-mqtt-bridge
ZONT_HOST=192.168.68.105 MQTT_HOST=192.168.68.106 zont-mqtt-bridge
```

Run with `npx` without a global install:

```bash
ZONT_HOST=192.168.68.105 MQTT_HOST=192.168.68.106 npx zont-mqtt-bridge
```

Run from source:

```bash
npm install
npm run build
ZONT_HOST=192.168.68.105 MQTT_HOST=192.168.68.106 npm start
```

For PowerShell:

```powershell
$env:ZONT_HOST = "192.168.68.105"
$env:MQTT_HOST = "192.168.68.106"
$env:MQTT_PORT = "1883"
zont-mqtt-bridge
```

### Home Assistant

Point Home Assistant at the same MQTT broker and enable MQTT discovery. The bridge publishes retained discovery topics under `homeassistant/` and runtime data under `zont/`.

### Publish to npm

From the package folder:

```bash
npm login
npm publish
```

Before publishing, you can verify package contents locally:

```bash
npm pack
```