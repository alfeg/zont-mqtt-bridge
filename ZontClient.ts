/**
 * ZontClient — plain TypeScript WebSocket client for ZONT LOCAL devices
 * Extracted from local.html embedded script
 *
 * Protocol overview
 * -----------------
 * Outbound messages (sent to device):
 *   {"req_ids": <typeId>}                        — request device IDs for a type
 *   {"id": <id>, "req_state": 0}                 — request current state for a device
 *   {"id": <id>, "cmd": <cmd>}                   — send control command
 *   {"scmd": "#S<num>?"}                         — request a system setting
 *   {"scmd": "SDATE?"}                           — request device datetime
 *   {"scmd": "#S208='<ssid>','<pass>'"}          — set WiFi credentials
 *   {"scmd": "#S15=1"}                           — apply network settings
 *   {"user": "<user>", "pass": "<pass>"}         — authenticate
 *
 * Inbound messages (received from device):
 *   {"auth": 200}                                — authentication successful
 *   {"auth": 401}                                — authentication required / failed
 *   {"ids": number[]}                            — device IDs for requested type
 *   {"type": <typeId>, "id": <id>, ...fields}    — device state update
 *   {"scmdres": "<string>"}                      — system setting response
 *   {"cmdres": <code>}                           — command result (0 = success)
 *   {"failed": ...}                              — request failed
 *
 * Connection flow:
 *   1. Connect → send {"req_ids": 16} immediately
 *   2. Respond to {"auth": 401} by sending credentials
 *   3. After {"auth": 200} (or first {"ids"} if no auth), send req_ids for all remaining types
 *   4. After all type ID batches received, request all system settings + device states
 *   5. Repeat step 4 every 60 seconds
 *   6. On close, reset state and reconnect after 1 s
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Ordered list of device type IDs — the first one is requested on open */
const DEVICE_TYPE_IDS = [16, 20, 1, 27, 0, 8, 10, 6] as const;

/** Maps numeric type ID → human-readable category name */
const DEVICE_TYPE_NAME: Record<number, DeviceTypeName> = {
  0: "analog_inp",
  1: "temp_sens_dig",
  6: "boiler_adapt",
  8: "radio_sens",
  10: "web_elem",
  16: "temp_circuit",
  20: "heat_mode",
  27: "temp_sens_an",
};

/**
 * System command (scmd) IDs and the "SDATE?" keyword.
 * For numeric IDs the request is "#S<id>?"; for the string, it's sent as-is.
 */
const SCMD_IDS = [225, 7, 54, 213, 224, "SDATE?", 4, 208, 198, 205] as const;

/** Maps scmd ID → service data category */
const SCMD_CATEGORY: Record<string | number, ServiceDataKey> = {
  4: "gsm",
  7: "device",
  54: "device",
  198: "wifi",
  205: "lan",
  208: "wifi_cred",
  213: "device",
  224: "device",
  225: "device",
  "SDATE?": "device",
};

// ---------------------------------------------------------------------------
// Types — device state
// ---------------------------------------------------------------------------

export type DeviceTypeName =
  | "analog_inp"
  | "temp_sens_dig"
  | "boiler_adapt"
  | "radio_sens"
  | "web_elem"
  | "temp_circuit"
  | "heat_mode"
  | "temp_sens_an";

export type ServiceDataKey = "device" | "gsm" | "wifi" | "wifi_cred" | "lan";

/** Generic device state as returned in {"type":…} messages */
export type DeviceState = Record<string, unknown> & { id: number; type: number };

// ---------------------------------------------------------------------------
// Types — parsed service data (from scmdres)
// ---------------------------------------------------------------------------

export interface DeviceServiceData {
  name?: string;
  tempStep?: number;
  device_type?: string;
  hw_type?: number;
  fw_ver?: number;
  serial?: string;
  iccid?: number | string;
  datetime?: string;
  is_connected?: string;
  connected_via?: "Ethernet" | "Wi-Fi" | "GSM" | null;
}

export interface GsmServiceData {
  name: "GSM";
  gsm_lv: number;
  available: number;
  operator: string;
}

export interface WifiServiceData {
  name: "Wi-Fi";
  available: number;
  wifi_lv: string;
  mac: string;
  ip: string;
  mask: string;
  gate: string;
}

export interface WifiCredServiceData {
  name: string;
  wifi_ssid: string;
  wifi_pass: string;
}

export interface LanServiceData {
  name: "Ethernet";
  mac: string;
  ip: string;
  mask: string;
  gate: string;
  available: number;
}

export type ServiceData =
  | DeviceServiceData
  | GsmServiceData
  | WifiServiceData
  | WifiCredServiceData
  | LanServiceData;

// ---------------------------------------------------------------------------
// Types — client options
// ---------------------------------------------------------------------------

export interface ZontCredentials {
  user: string;
  pass: string;
}

export interface ZontClientOptions {
  /** Called when the server requests credentials. Return null to cancel. */
  onAuthRequired?: () => ZontCredentials | null;
  /** Called after initial full data load and after each 60 s refresh. */
  onReady?: () => void;
  /** Called whenever a device state message is received. */
  onStateUpdate?: (typeName: DeviceTypeName, id: number, state: DeviceState) => void;
  /** Called whenever a service data (scmdres) update is parsed. */
  onServiceDataUpdate?: (key: ServiceDataKey, data: ServiceData) => void;
  /** Called on connect / disconnect transitions. */
  onConnectionChange?: (connected: boolean) => void;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export class ZontClient {
  private ws: WebSocket | null = null;

  // Flags mirroring the original: L=authed, P=allIdsReceived, R=allDataReceived
  private authed = false;
  private allIdsReceived = false;
  private allDataReceived = false;

  private authSent = false;
  private credentials: ZontCredentials | null;

  // Counters
  private idsResponseCount = 0;
  private dataResponseCount = 0;

  /** All device IDs received across all req_ids responses */
  private deviceIds: number[] = [];

  /** Polling interval handle */
  private pollHandle: ReturnType<typeof setInterval> | null = null;
  /** Debounce timer for sendCommand() */
  private cmdDebounceHandle: ReturnType<typeof setTimeout> | null = null;

  // ---------------------------------------------------------------------------
  // Public state — keyed by DeviceTypeName → id → state
  // ---------------------------------------------------------------------------
  readonly state: Record<string, Record<number, DeviceState>> = {};

  // Service data keyed by ServiceDataKey
  readonly serviceState: Partial<Record<ServiceDataKey, ServiceData>> = {};

  constructor(
    private readonly url: string,
    credentials: ZontCredentials | null = null,
    private readonly options: ZontClientOptions = {},
  ) {
    this.credentials = credentials;
    for (const name of Object.values(DEVICE_TYPE_NAME)) {
      this.state[name] = {};
    }
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  connect(): void {
    console.log("ZontClient: connecting to", this.url);
    this.ws = new WebSocket(this.url);
    this.ws.onopen = () => this.handleOpen();
    this.ws.onerror = (e) => console.error("ZontClient: WebSocket error", e);
    this.ws.onclose = () => this.handleClose();
    this.ws.onmessage = (e) => this.handleMessage(e.data as string);
  }

  disconnect(): void {
    if (this.pollHandle) clearInterval(this.pollHandle);
    this.ws?.close();
    this.ws = null;
  }

  /**
   * Send a control command to a device, with optional debounce.
   * @param id      Device ID
   * @param cmd     Command value (number or quoted string, e.g. `"2,150"`)
   * @param delayMs Debounce delay in ms (0 = immediate)
   */
  sendCommand(id: number, cmd: number | string, delayMs = 0): void {
    if (this.cmdDebounceHandle) clearTimeout(this.cmdDebounceHandle);
    this.cmdDebounceHandle = setTimeout(() => this.send({ id, cmd }), delayMs);
  }

  /**
   * Update WiFi credentials and apply them.
   * Equivalent to the original O() function.
   */
  setWifiCredentials(ssid: string, pass: string): void {
    this.send({ scmd: `#S208='${ssid}','${pass}'` });
    this.send({ scmd: "#S15=1" });
    setTimeout(() => this.send({ scmd: "#S198?" }), 3000);
  }

  // ---------------------------------------------------------------------------
  // Internal — connection lifecycle
  // ---------------------------------------------------------------------------

  private handleOpen(): void {
    console.log("ZontClient: connected");
    this.options.onConnectionChange?.(true);

    // Step 1: request the first type immediately (triggers auth challenge if needed)
    this.requestInitialTypeIds();

    // Step 2: once authenticated, request remaining type IDs
    const waitAuth = setInterval(() => {
      if (this.authed) {
        clearInterval(waitAuth);
        DEVICE_TYPE_IDS.slice(1).forEach((id) => this.send({ req_ids: id }));
      }
    }, 50);

    // Step 3: once all IDs are in, fetch all data and start polling
    const waitIds = setInterval(() => {
      if (this.allIdsReceived) {
        clearInterval(waitIds);
        this.fetchAllData();
        this.pollHandle = setInterval(() => this.fetchAllData(), 60_000);
      }
    }, 50);
  }

  private handleClose(): void {
    console.log("ZontClient: disconnected");
    this.ws = null;
    this.deviceIds = [];
    this.idsResponseCount = 0;
    this.dataResponseCount = 0;
    this.authed = false;
    this.authSent = false;
    this.allIdsReceived = false;
    this.allDataReceived = false;
    if (this.pollHandle) { clearInterval(this.pollHandle); this.pollHandle = null; }
    this.options.onConnectionChange?.(false);
    setTimeout(() => this.connect(), 1000);
  }

  // ---------------------------------------------------------------------------
  // Internal — outbound helpers
  // ---------------------------------------------------------------------------

  private send(msg: object): void {
    this.ws?.send(JSON.stringify(msg));
  }

  private sendAuth(): void {
    if (!this.credentials) return;
    this.send({ user: this.credentials.user, pass: this.credentials.pass });
    this.authSent = true;
  }

  private requestInitialTypeIds(): void {
    this.send({ req_ids: DEVICE_TYPE_IDS[0] });
  }

  private fetchAllData(): void {
    // Fetch all system settings via scmd
    for (const id of SCMD_IDS) {
      this.send({ scmd: typeof id === "string" ? id : `#S${id}?` });
    }
    // Fetch state for every known device ID
    for (const id of this.deviceIds) {
      this.send({ id, req_state: 0 });
    }
  }

  // ---------------------------------------------------------------------------
  // Internal — inbound message handling
  // ---------------------------------------------------------------------------

  private handleMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw);
    } catch {
      console.error("ZontClient: failed to parse message:", raw);
      this.tickDataCounter();
      return;
    }

    if ("auth" in msg) {
      this.handleAuthMessage(msg.auth as number);
    } else if ("failed" in msg) {
      this.tickDataCounter();
    } else if ("cmdres" in msg) {
      if (msg.cmdres !== 0) console.error("ZontClient: command error:", msg);
    } else if ("ids" in msg) {
      this.handleIdsMessage(msg.ids as number[]);
    } else if ("type" in msg) {
      this.handleTypeMessage(msg as DeviceState);
    } else if ("scmdres" in msg) {
      this.handleScmdRes(msg.scmdres as string);
    } else {
      console.warn("ZontClient: unknown message:", raw);
    }
  }

  private handleAuthMessage(code: number): void {
    if (code === 200) {
      this.authed = true;
      this.requestInitialTypeIds();
    } else if (code === 401) {
      if (this.credentials && !this.authSent) {
        this.sendAuth();
      } else {
        const creds = this.options.onAuthRequired?.() ?? null;
        if (creds) {
          this.credentials = creds;
          this.authSent = false;
          this.sendAuth();
        }
      }
    }
  }

  private handleIdsMessage(ids: number[]): void {
    this.authed = true;
    this.deviceIds.push(...ids);
    this.idsResponseCount++;
    if (this.idsResponseCount === DEVICE_TYPE_IDS.length) {
      this.allIdsReceived = true;
      if (this.deviceIds.length === 0) this.allDataReceived = true;
    }
  }

  private handleTypeMessage(msg: DeviceState): void {
    const typeName = DEVICE_TYPE_NAME[msg.type];
    if (typeName) {
      this.state[typeName][msg.id] = msg;
      this.options.onStateUpdate?.(typeName, msg.id, msg);
    }
    this.tickDataCounter();
  }

  private handleScmdRes(response: string): void {
    const [key, data] = this.parseScmdRes(response);
    if (key && data) {
      this.serviceState[key] = { ...this.serviceState[key], ...data } as ServiceData;
      this.options.onServiceDataUpdate?.(key, this.serviceState[key]!);
    }
    this.tickDataCounter();
  }

  /** Tracks how many data responses we've got; fires onReady when all arrive */
  private tickDataCounter(): void {
    if (!this.allIdsReceived) return;
    this.dataResponseCount++;
    const expected = this.deviceIds.length + Object.keys(SCMD_CATEGORY).length;
    if (this.dataResponseCount >= expected) {
      this.dataResponseCount = 0;
      if (!this.allDataReceived) {
        this.allDataReceived = true;
      }
      this.options.onReady?.();
    }
  }

  // ---------------------------------------------------------------------------
  // Internal — scmdres parser (mirrors the original switch block)
  // ---------------------------------------------------------------------------

  private parseScmdRes(response: string): [ServiceDataKey | null, Partial<ServiceData> | null] {
    const pad = (n: number) => n.toString().padStart(2, "0");

    // SDATE=DD MM YY HH MM
    if (response.startsWith("SDATE=")) {
      const parts = response.replace("SDATE=", "").trim().split(" ").map(Number);
      const [d, mo, y, h, mi] = parts;
      const datetime = `${pad(d)}.${pad(mo)}.20${pad(y)} ${pad(h)}:${pad(mi)}`;
      return ["device", { datetime }];
    }

    const match = response.match(/#S(\d+):/);
    if (!match) return [null, null];
    const num = parseInt(match[1]);
    const afterColon = response.slice(response.indexOf(":") + 1);
    const parts = afterColon.split(" ");

    switch (num) {
      case 225:
        return ["device", { tempStep: parts[0] === "!" ? 5 : parseInt(parts[0]) }];

      case 7:
        return ["device", {
          name: "Устройство",
          device_type: parts[0].replace(/_/g, " "),
          hw_type: parseInt(parts[1]),
          fw_ver: parseInt(parts[2]),
        }];

      case 54:
        return ["device", { serial: parts[0] }];

      case 213:
        return ["device", { iccid: parts[0] === "NO,0" ? "Не обнаружен" : parseInt(parts[0]) }];

      case 224: {
        if (parts[0] === "1") {
          const connected_via =
            parts[3] === "1" ? "Ethernet" :
            parts[2] === "1" ? "Wi-Fi" :
            parts[1] === "1" ? "GSM" : null;
          return ["device", { is_connected: "🟢 Установлена", connected_via }];
        }
        return ["device", { is_connected: "🔴 Отсутствует" }];
      }

      case 4:
        return ["gsm", {
          name: "GSM",
          gsm_lv: Math.round(parseInt(parts[0]) / 31 * 100),
          available: parseInt(parts[1]),
          operator: `${parts[2]} ${parts[3] ?? ""}`.trim(),
        }];

      case 198: {
        const rssi = parseInt(parts[1]);
        const wifi_lv =
          rssi === 0 || isNaN(rssi) ? "Нет сигнала" :
          rssi > 90 ? "Слабый" :
          rssi > 70 ? "Удовлетворительный" :
          rssi > 52 ? "Хороший" : "Отличный";
        return ["wifi", {
          name: "Wi-Fi",
          available: parseInt(parts[0]),
          wifi_lv,
          mac: parts[2],
          ip: parts[3],
          mask: parts[4],
          gate: parts[5],
        }];
      }

      case 208: {
        const [wifi_ssid, wifi_pass] = afterColon.replace(/'/g, "").split(",");
        return ["wifi_cred", { name: "Параметры Wi-Fi", wifi_ssid, wifi_pass }];
      }

      case 205:
        return ["lan", {
          name: "Ethernet",
          mac: parts[0],
          ip: parts[1],
          mask: parts[2],
          gate: parts[3],
          available: parseInt(parts[4]),
        }];

      default:
        return [null, null];
    }
  }
}

// ---------------------------------------------------------------------------
// Factory — mirrors the browser-side initialization in local.html
// ---------------------------------------------------------------------------

/**
 * Creates a ZontClient configured for browser use.
 * Reads saved credentials from localStorage and prompts if auth is challenged.
 *
 * @param host  Override the target host (defaults to window.location.host or 192.168.0.111)
 */
export function createBrowserClient(
  host?: string,
  options: Omit<ZontClientOptions, "onAuthRequired"> & {
    onAuthRequired?: ZontClientOptions["onAuthRequired"];
  } = {},
): ZontClient {
  const resolvedHost = host ?? (location.host || "192.168.0.111");
  const protocol = location.protocol === "https:" ? "wss:/" : "ws:/";
  const url = `${protocol}/${resolvedHost}/ws`;

  const savedUser = localStorage.getItem("user");
  const savedPass = localStorage.getItem("pass");
  const credentials: ZontCredentials | null =
    savedUser ? { user: savedUser, pass: savedPass ?? "" } : null;

  return new ZontClient(url, credentials, {
    onAuthRequired() {
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const user = prompt("Введите логин:");
        if (!user) { alert("Логин обязателен для авторизации"); continue; }
        const pass = prompt("Введите пароль:") ?? "";
        localStorage.setItem("user", user);
        localStorage.setItem("pass", pass);
        return { user, pass };
      }
    },
    ...options,
  });
}
