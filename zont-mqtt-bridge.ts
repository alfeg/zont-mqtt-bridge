#!/usr/bin/env node

/**
 * zont-mqtt-bridge.ts
 *
 * Bridges a ZONT LOCAL device (WebSocket) ↔ Mosquitto (MQTT) so that
 * Home Assistant can auto-discover entities via MQTT Discovery.
 *
 * Entities created automatically in HA:
 *   - climate.*   one per temp_circuit (current temp, setpoint, heating mode)
 *   - sensor.*    DHW / boiler temps from boiler_adapt
 *
 * Run:
 *   npx ts-node zont-mqtt-bridge.ts
 * or compile first:
 *   npx tsc zont-mqtt-bridge.ts --module commonjs --target es2020 --esModuleInterop
 *   node zont-mqtt-bridge.js
 *
 * Required packages:
 *   npm install mqtt
 *   (ZontClient.ts must be in the same folder)
 *
 * Environment variables (all optional):
 *   ZONT_HOST   — IP of the ZONT device          (default: 192.168.0.111)
 *   MQTT_HOST   — Mosquitto broker host           (default: localhost)
 *   MQTT_PORT   — Mosquitto broker port           (default: 1883)
 *   ZONT_USER   — ZONT login                      (optional)
 *   ZONT_PASS   — ZONT password                   (optional)
 */

import * as mqtt from "mqtt";
import { ZontClient, DeviceState, ServiceData, ServiceDataKey, DeviceTypeName } from "./ZontClient";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const ZONT_HOST = process.env.ZONT_HOST ?? "192.168.0.111";
const MQTT_HOST = process.env.MQTT_HOST ?? "localhost";
const MQTT_PORT = parseInt(process.env.MQTT_PORT ?? "1883");
const ZONT_USER = process.env.ZONT_USER ?? null;
const ZONT_PASS = process.env.ZONT_PASS ?? null;

const WS_URL = `ws://${ZONT_HOST}/ws`;
const DISCOVERY_PREFIX = "homeassistant";
const NODE_ID = "zont";

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "") || "sensor";
}

// ---------------------------------------------------------------------------
// MQTT client
// ---------------------------------------------------------------------------

const mqttClient = mqtt.connect(`mqtt://${MQTT_HOST}:${MQTT_PORT}`, {
  clientId: "zont-bridge",
  clean: true,
  reconnectPeriod: 5000,
});

mqttClient.on("connect", () => console.log(`MQTT: connected to ${MQTT_HOST}:${MQTT_PORT}`));
mqttClient.on("error", (e) => console.error("MQTT error:", e.message));

// ---------------------------------------------------------------------------
// Helper — publish retained JSON
// ---------------------------------------------------------------------------

function pub(topic: string, payload: object | string | number, retain = false): void {
  const str = typeof payload === "object" ? JSON.stringify(payload) : String(payload);
  mqttClient.publish(topic, str, { retain, qos: 0 });
}

// ---------------------------------------------------------------------------
// Climate entities (temp_circuit)
//
// HA MQTT climate docs:
//   https://www.home-assistant.io/integrations/climate.mqtt/
//
// State topic payloads:
//   zont/climate/<id>/state → { current_temperature, temperature, mode }
//
// Command topics (subscribed by this bridge, published by HA):
//   zont/climate/<id>/set_temp  → "22.5"
//   zont/climate/<id>/set_mode  → "heat" | "off"
// ---------------------------------------------------------------------------

const registeredCircuits = new Set<number>();

function registerClimate(id: number, name: string, tempStep: number): void {
  if (registeredCircuits.has(id)) return;
  registeredCircuits.add(id);

  const stateTopic  = `${NODE_ID}/climate/${id}/state`;
  const setTopic    = `${NODE_ID}/climate/${id}/set_temp`;
  const modeTopic   = `${NODE_ID}/climate/${id}/set_mode`;
  const availTopic  = `${NODE_ID}/climate/${id}/availability`;

  // Publish discovery config (retained so HA re-reads it after restart)
  pub(`${DISCOVERY_PREFIX}/climate/${NODE_ID}_${id}/config`, {
    name,
    unique_id: `${NODE_ID}_climate_${id}`,
    default_entity_id: `climate.zont_circuit_${id}`,

    current_temperature_topic: stateTopic,
    current_temperature_template: "{{ value_json.current_temperature }}",

    temperature_state_topic: stateTopic,
    temperature_state_template: "{{ value_json.temperature }}",
    temperature_command_topic: setTopic,

    mode_state_topic: stateTopic,
    mode_state_template: "{{ value_json.mode }}",
    mode_command_topic: modeTopic,

    modes: ["heat", "off"],
    min_temp: 5,
    max_temp: 35,
    temp_step: tempStep / 10,         // ZONT stores step as tenths of °C
    precision: 0.1,

    availability_topic: availTopic,
    payload_available: "online",
    payload_not_available: "offline",

    device: {
      identifiers: [`${NODE_ID}_device`],
      name: "ZONT LOCAL",
      manufacturer: "ZONT",
    },
  }, true);

  pub(availTopic, "online", true);

  // Subscribe to HA commands and forward to ZONT
  mqttClient.subscribe([setTopic, modeTopic]);

  mqttClient.on("message", (topic, message) => {
    const payload = message.toString();

    if (topic === setTopic) {
      const tempC = parseFloat(payload);
      if (isNaN(tempC)) return;
      // ZONT setpoint = temp_in_tenths + 2730 (Kelvin × 10)
      const cmd = Math.round(tempC * 10) + 2730;
      zontClient.sendCommand(id, cmd, 0);
      console.log(`→ ZONT set circuit ${id} temperature → ${tempC}°C (cmd=${cmd})`);
    }

    if (topic === modeTopic) {
      // cmd 1 = enable, cmd 0 = switch to standby/off
      zontClient.sendCommand(id, payload === "heat" ? 1 : 0, 0);
      console.log(`→ ZONT set circuit ${id} mode → ${payload}`);
    }
  });
}

function publishClimateState(id: number, state: DeviceState): void {
  const s = state as Record<string, unknown>;
  const currentTemp: number | null =
    s.f === 1 ? null :                           // fault
    (s.c as number) === -273 ? null :             // sensor missing
    (s.c as number);

  const setpoint: number | undefined =
    typeof s.s === "number" ? (s.s as number) : undefined;

  const mode = setpoint === undefined ? "off" : "heat";

  pub(`${NODE_ID}/climate/${id}/state`, {
    current_temperature: currentTemp,
    temperature: setpoint ?? null,
    mode,
  });
}

// ---------------------------------------------------------------------------
// Boiler / DHW sensors (boiler_adapt)
//
// HA MQTT sensor docs:
//   https://www.home-assistant.io/integrations/sensor.mqtt/
//
// Publishes one sensor for each relevant boiler reading.
// ---------------------------------------------------------------------------

const registeredBoilers = new Set<number>();
const registeredTempSensors = new Set<string>();

interface BoilerField {
  key: string;
  name: string;
  unit: string;
  deviceClass?: string;
}

const BOILER_FIELDS: BoilerField[] = [
  { key: "dhw",    name: "DHW Temperature",      unit: "°C", deviceClass: "temperature" },
  { key: "water",  name: "Heating Flow Temp",    unit: "°C", deviceClass: "temperature" },
  { key: "return", name: "Heating Return Temp",  unit: "°C", deviceClass: "temperature" },
  { key: "tout",   name: "Outside Temperature",  unit: "°C", deviceClass: "temperature" },
  { key: "modul",  name: "Modulation",           unit: "%",  deviceClass: "power_factor" },
  { key: "press",  name: "System Pressure",      unit: "bar", deviceClass: "pressure" },
];

function registerBoiler(id: number): void {
  if (registeredBoilers.has(id)) return;
  registeredBoilers.add(id);

  for (const field of BOILER_FIELDS) {
    const stateTopic = `${NODE_ID}/boiler/${id}/${field.key}`;
    const config: Record<string, unknown> = {
      name: field.name,
      unique_id: `${NODE_ID}_boiler_${id}_${field.key}`,
      default_entity_id: `sensor.zont_boiler_${id}_${field.key}`,
      state_topic: stateTopic,
      unit_of_measurement: field.unit,
      device: {
        identifiers: [`${NODE_ID}_device`],
        name: "ZONT LOCAL",
        manufacturer: "ZONT",
      },
    };
    if (field.deviceClass) config.device_class = field.deviceClass;
    pub(`${DISCOVERY_PREFIX}/sensor/${NODE_ID}_${id}_${field.key}/config`, config, true);
  }
}

function registerTemperatureSensor(typeName: DeviceTypeName, id: number, name: string): void {
  const uniqueKey = `${typeName}_${id}`;
  if (registeredTempSensors.has(uniqueKey)) return;
  registeredTempSensors.add(uniqueKey);

  const sensorSlug = slugify(`${typeName}_${name || id}`);
  const stateTopic = `${NODE_ID}/temperature/${typeName}/${id}/state`;

  pub(`${DISCOVERY_PREFIX}/sensor/${NODE_ID}_${typeName}_${id}/config`, {
    name,
    unique_id: `${NODE_ID}_${typeName}_${id}`,
    default_entity_id: `sensor.zont_${sensorSlug}`,
    state_topic: stateTopic,
    unit_of_measurement: "°C",
    device_class: "temperature",
    value_template: "{{ value_json.temperature }}",
    availability_topic: `${NODE_ID}/bridge/availability`,
    payload_available: "online",
    payload_not_available: "offline",
    device: {
      identifiers: [`${NODE_ID}_device`],
      name: "ZONT LOCAL",
      manufacturer: "ZONT",
    },
  }, true);
}

function publishTemperatureSensorState(typeName: DeviceTypeName, id: number, state: DeviceState): void {
  const s = state as Record<string, unknown>;
  if (typeof s.t !== "number") return;

  const name = typeof s.name === "string" && s.name.trim().length > 0
    ? s.name.trim()
    : `Temperature ${id}`;

  registerTemperatureSensor(typeName, id, name);
  pub(`${NODE_ID}/temperature/${typeName}/${id}/state`, {
    temperature: s.t,
    name,
  });
}

function publishBoilerState(id: number, state: DeviceState): void {
  const s = state as Record<string, unknown>;
  for (const field of BOILER_FIELDS) {
    const val = s[field.key];
    if (val !== undefined) {
      pub(`${NODE_ID}/boiler/${id}/${field.key}`, val as string | number);
    }
  }
}

// ---------------------------------------------------------------------------
// ZontClient wiring
// ---------------------------------------------------------------------------

const credentials = ZONT_USER ? { user: ZONT_USER, pass: ZONT_PASS ?? "" } : null;

const zontClient = new ZontClient(WS_URL, credentials, {
  onConnectionChange(connected) {
    console.log(`ZONT: ${connected ? "connected" : "disconnected"}`);
    pub(`${NODE_ID}/bridge/availability`, connected ? "online" : "offline", true);
    // Mark all registered climates offline when ZONT drops
    if (!connected) {
      for (const id of registeredCircuits) {
        pub(`${NODE_ID}/climate/${id}/availability`, "offline", true);
      }
    }
  },

  onStateUpdate(typeName: DeviceTypeName, id: number, state: DeviceState) {
    if (typeName === "temp_circuit") {
      const s = state as Record<string, unknown>;
      // Skip hidden circuits (stype=0)
      if (s.stype === 0) return;

      const name = (zontClient.state.heat_mode[id]?.name as string | undefined) ?? `Circuit ${id}`;
      const tempStep = (zontClient.serviceState.device as Record<string, unknown>)?.tempStep as number ?? 5;
      registerClimate(id, name, tempStep);
      publishClimateState(id, state);
    }

    if (typeName === "boiler_adapt") {
      registerBoiler(id);
      publishBoilerState(id, state);
    }

    if (typeName === "temp_sens_dig" || typeName === "temp_sens_an" || typeName === "radio_sens") {
      publishTemperatureSensorState(typeName, id, state);
    }
  },

  onReady() {
    console.log("ZONT: all data loaded — entities published to MQTT");
  },
});

zontClient.connect();

// Graceful shutdown
process.on("SIGINT", () => {
  console.log("\nShutting down...");
  zontClient.disconnect();
  mqttClient.end();
  process.exit(0);
});
