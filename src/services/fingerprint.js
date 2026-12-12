import { firstPngFromEvent } from "./png.js";

const EVENT_NAMES = [
  "SamplesAcquired", "QualityReported", "DeviceConnected", "DeviceDisconnected",
  "AcquisitionStarted", "AcquisitionStopped", "ErrorOccurred", "CommunicationFailed",
];
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
function withTimeout(promise, milliseconds) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("TIMEOUT")), milliseconds); }),
  ]).finally(() => clearTimeout(timer));
}
const HID_CONFIG_KEY = "websdk";
const HID_SESSION_ID_KEY = "websdk.sessionId";
const HID_REFRESHED_PORT_KEY = "checador.hid.refreshedPort";
const HID_CAPTURE_LOCK = "checador.hid.capture";

async function reloadForStaleHidEndpoint() {
  if (typeof window === "undefined") return false;

  let cached;
  try { cached = JSON.parse(window.sessionStorage.getItem(HID_CONFIG_KEY) || "null"); } catch { return false; }
  const cachedPort = Number(cached?.port);
  if (!Number.isInteger(cachedPort) || cachedPort <= 0) return false;

  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 2500);
  try {
    const response = await window.fetch("https://127.0.0.1:52181/get_connection", {
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) return false;

    const configuration = await response.json();
    const endpoint = new URL(configuration.endpoint);
    const currentPort = Number(endpoint.searchParams.get("web_sdk_port"));
    if (!Number.isInteger(currentPort) || currentPort <= 0 || currentPort === cachedPort) return false;

    const portKey = String(currentPort);
    if (window.sessionStorage.getItem(HID_REFRESHED_PORT_KEY) === portKey) return false;
    window.sessionStorage.setItem(HID_REFRESHED_PORT_KEY, portKey);
    window.sessionStorage.removeItem(HID_CONFIG_KEY);
    window.sessionStorage.removeItem(HID_SESSION_ID_KEY);
    window.location.reload();
    return true;
  } catch {
    return false;
  } finally {
    window.clearTimeout(timer);
  }
}

class HidFingerprintReader {
  constructor() {
    this.listeners = new Set();
    this.handlers = new Map();
    this.devices = [];
    this.active = null;
    this.lastUid = null;
    this.lastCaptureUid = null;
    this.releaseCaptureLock = null;
    this.generation = 0;
    this.recoveryAttempts = 0;
    this.enumeration = null;
    this.recoveryTimer = null;
    this.restartingQueue = false;
    this.snapshot = {
      available: false, serviceState: "unknown", status: "idle",
      message: "Inicializando el lector.", devices: [], selectedUid: null,
      capturing: false, stopPending: false, quality: null, lastEvent: null,
      captureStartedAt: null, captureLatencyMs: null,
    };
    this.api = this.createApi();
  }

  createApi() {
    if (typeof window === "undefined" || !window.Fingerprint?.WebApi) {
      this.snapshot.available = false;
      this.snapshot.serviceState = "unavailable";
      this.snapshot.message = "No se encontró el SDK HID. Comprueba que los scripts locales se cargaron en orden.";
      return null;
    }
    try {
      const api = new window.Fingerprint.WebApi();
      for (const name of EVENT_NAMES) {
        const handler = (event) => this.handleEvent(name, event);
        this.handlers.set(name, handler);
        api.on(name, handler);
      }
      this.snapshot.available = true;
      this.snapshot.serviceState = "unknown";
      this.snapshot.message = "SDK HID listo. Detecta los lectores conectados.";
      return api;
    } catch {
      this.snapshot.available = false;
      this.snapshot.serviceState = "unavailable";
      this.snapshot.message = "No se pudo inicializar el SDK HID en este navegador.";
      return null;
    }
  }

  resetApi() {
    this.disconnectApi();
    this.api = this.createApi();
  }

  disconnectApi() {
    if (this.api) {
      for (const [name, handler] of this.handlers) this.api.off(name, handler);
      try { this.api.webChannel?.disconnect(); } catch { /* The SDK may still be connecting. */ }
    }
    this.handlers.clear();
    this.api = null;
  }

  async restartQueue() {
    if (this.restartingQueue) return;
    this.restartingQueue = true;
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = null;
    try {
      await this.stopAcquisition("queue-reset");
    } finally {
      this.disconnectApi();
      try {
        window.sessionStorage.removeItem(HID_CONFIG_KEY);
        window.sessionStorage.removeItem(HID_SESSION_ID_KEY);
        window.sessionStorage.removeItem(HID_REFRESHED_PORT_KEY);
      } catch { /* Reload still discards the SDK instance if storage is unavailable. */ }
      try {
        // Reload to discard the SDK's in-memory request queue and configuration.
        window.location.reload();
      } catch (error) {
        this.restartingQueue = false;
        throw error;
      }
    }
  }

  subscribe(listener) {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    return () => this.listeners.delete(listener);
  }

  getSnapshot() {
    return { ...this.snapshot, devices: this.devices.map((device) => ({ ...device })) };
  }

  publish(update = {}) {
    this.snapshot = { ...this.snapshot, ...update };
    this.releaseCaptureLockIfIdle();
    const value = this.getSnapshot();
    for (const listener of this.listeners) listener(value);
  }

  get canStart() {
    return Boolean(this.api && this.snapshot.selectedUid && !this.active &&
      !this.enumeration && this.snapshot.serviceState === "accessible" &&
      !this.snapshot.capturing && !this.snapshot.stopPending);
  }

  enumerateDevices({ reconnect = false } = {}) {
    if (this.enumeration) return this.enumeration;
    clearTimeout(this.recoveryTimer);
    this.recoveryTimer = null;
    this.enumeration = Promise.resolve().then(() => {
      if (reconnect && !this.active) this.resetApi();
      return this.readDevices();
    }).finally(() => {
      this.enumeration = null;
      this.publish();
      if (this.snapshot.serviceState === "error") this.scheduleRecovery();
    });
    return this.enumeration;
  }

  async readDevices() {
    if (!this.api) {
      this.publish({ status: "error", serviceState: "unavailable", message: "SDK HID no disponible." });
      return [];
    }
    this.publish({ status: "enumerating", message: "Buscando lectores conectados." });
    try {
      const ids = await withTimeout(this.api.enumerateDevices(), 8000);
      const list = Array.isArray(ids) ? ids.filter((value) => typeof value === "string" && value.length < 256) : [];
      const oldUid = this.snapshot.selectedUid;
      const devices = list.map((uid, index) => ({
        uid, label: "Lector USB " + (index + 1), connected: true,
      }));
      const selectedUid = devices.some((device) => device.uid === oldUid) ? oldUid :
        (devices.length === 1 ? devices[0].uid : null);
      this.devices = devices;
      this.recoveryAttempts = 0;
      try { window.sessionStorage.removeItem(HID_REFRESHED_PORT_KEY); } catch { /* Storage may be unavailable. */ }
      this.publish({
        devices, selectedUid, serviceState: "accessible", status: devices.length ? "ready" : "no-reader",
        message: devices.length
          ? devices.length + (devices.length === 1 ? " lector detectado." : " lectores detectados. Elige uno.")
          : "Servicio HID accesible, pero no se encontraron lectores. Conecta un lector y detecta de nuevo.",
      });
      return devices;
    } catch (error) {
      const reason = safeHidError(error);
      this.resetApi();
      if (await reloadForStaleHidEndpoint()) return [];
      this.devices = [];
      this.publish({
        devices: [], selectedUid: null, serviceState: "error", status: "error",
        message: reason + ". Pulsa Detectar lector para volver a intentar la conexión.",
      });
      return [];
    }
  }

  select(uid) {
    if (this.active || this.snapshot.stopPending || !this.devices.some((device) => device.uid === uid)) return false;
    this.publish({ selectedUid: uid, message: "Lector seleccionado. La próxima lectura requiere una acción explícita." });
    return true;
  }

  releaseCaptureLockIfIdle() {
    if (this.active || this.snapshot.stopPending || !this.releaseCaptureLock) return;
    this.releaseCaptureLock();
    this.releaseCaptureLock = null;
  }

  startAcquisition(uid, onCapture) {
    const locks = globalThis.navigator?.locks;
    if (!locks) return this.startWithReader(uid, onCapture);
    if (!this.canStart) return Promise.resolve(false);

    return new Promise((resolve) => {
      void locks.request(HID_CAPTURE_LOCK, { ifAvailable: true }, async (lock) => {
        if (!lock) {
          if (this.canStart) {
            this.publish({ status: "error", message: "Otra pestaña del checador está usando el lector." });
          }
          resolve(false);
          return;
        }

        const untilIdle = new Promise((release) => { this.releaseCaptureLock = release; });
        try {
          resolve(await this.startWithReader(uid, onCapture));
        } finally {
          this.releaseCaptureLockIfIdle();
          await untilIdle;
        }
      }).catch(() => {
        this.publish({ status: "error", message: "No se pudo reservar el lector para esta pestaña." });
        resolve(false);
      });
    });
  }

  async startWithReader(uid, onCapture) {
    if (!this.canStart || !uid ||
        !this.devices.some((device) => device.uid === uid)) return false;
    const format = window.Fingerprint?.SampleFormat?.PngImage;
    if (typeof format !== "number") {
      this.publish({ status: "error", message: "El SDK HID no expone el formato PNG requerido." });
      return false;
    }
    const active = {
      uid,
      captureUid: uid,
      generation: ++this.generation,
      accepted: false,
      onCapture: typeof onCapture === "function" ? onCapture : () => {},
      startedAt: performance.now(),
    };
    this.lastUid = uid;
    this.lastCaptureUid = uid;
    this.active = active;
    this.publish({
      status: "starting", capturing: false, captureStartedAt: new Date().toISOString(),
      captureLatencyMs: null, message: "Iniciando la lectura biométrica.",
    });
    try {
      try {
        await withTimeout(this.api.startAcquisition(format, active.captureUid), 10000);
      } catch (error) {
        const canUseDefaultReader = this.active === active && !this.snapshot.capturing &&
          this.devices.length === 1 && /^StartAcquisition: 80070057$/i.test(error?.message);
        if (!canUseDefaultReader) throw error;
        // HID accepts an omitted device ID. Only use it when there is one reader.
        active.captureUid = undefined;
        this.lastCaptureUid = undefined;
        await withTimeout(this.api.startAcquisition(format), 10000);
      }
      if (this.active === active && active.generation === this.generation) {
        this.publish({ status: "capturing", capturing: true, serviceState: "accessible", message: "Coloca un dedo en el lector." });
      }
      return true;
    } catch (error) {
      if (this.active !== active) return false;
      this.active = null;
      const reason = safeHidError(error);
      this.publish({
        status: "stopping", capturing: false, stopPending: true,
        message: "No se confirmó el inicio. Deteniendo la captura.",
      });
      try {
        await withTimeout(this.api.stopAcquisition(active.captureUid), 8000);
        this.publish({ stopPending: false });
      } catch { /* The kiosk remains blocked until reconnect and retry. */ }
      this.publish({ status: "error", message: reason + ". Pulsa Detectar lector para reconectar." });
      return false;
    }
  }

  async stopAcquisition(reason = "cancelled") {
    const active = this.active;
    if (!active) return this.snapshot.stopPending ? this.retryStop() : true;
    active.accepted = true;
    this.active = null;
    this.generation += 1;
    this.publish({ capturing: false, stopPending: true, status: "stopping", message: "Deteniendo el lector." });
    try {
      await withTimeout(this.api.stopAcquisition(active.captureUid), 8000);
      this.publish({ stopPending: false, status: "ready", message: "Lectura detenida. Espera antes de volver a escanear." });
      return true;
    } catch {
      this.publish({ stopPending: true, status: "error", message: "No se confirmó la detención del lector. No inicies otra lectura todavía." });
      return false;
    }
  }

  async retryStop() {
    if (!this.api || !this.lastUid) return false;
    this.publish({ stopPending: true, status: "stopping", message: "Reintentando detener el lector." });
    try {
      await withTimeout(this.api.stopAcquisition(this.lastCaptureUid), 8000);
      this.publish({ stopPending: false, status: "ready", serviceState: "accessible", message: "La adquisición está detenida." });
      return true;
    } catch {
      this.publish({ stopPending: true, status: "error", message: "El lector todavía no confirma la detención." });
      return false;
    }
  }

  handleEvent(name, event) {
    if (name === "CommunicationFailed") {
      this.failActive("Se perdió la comunicación con HID. Revisa DpHost y el cliente HID.");
      this.publish({ serviceState: "error", status: "error", lastEvent: { name, time: new Date().toISOString() } });
      this.scheduleRecovery();
      return;
    }
    const uid = event?.deviceUid;
    if (name === "DeviceConnected") {
      this.publish({ lastEvent: { name, time: new Date().toISOString() }, message: "Lector conectado. Actualizando detección." });
      void this.enumerateDevices();
      return;
    }
    if (name === "DeviceDisconnected") {
      if (uid && uid === this.active?.uid) this.failActive("Lector desconectado. No se confirmó la lectura.");
      if (uid === this.snapshot.selectedUid) this.publish({ selectedUid: null, status: "disconnected", message: "Lector desconectado. Reconecta y detecta de nuevo." });
      this.publish({ lastEvent: { name, time: new Date().toISOString() } });
      this.scheduleRecovery();
      return;
    }
    if (name === "QualityReported") {
      if (!uid || !this.devices.some((device) => device.uid === uid)) return;
      const quality = this.qualityInfo(event?.quality);
      this.publish({ quality, lastEvent: { name, time: new Date().toISOString() } });
      return;
    }
    if (name === "ErrorOccurred") {
      if (!uid || !this.devices.some((device) => device.uid === uid)) return;
      this.publish({
        status: "error", message: "El SDK reportó un error del lector. Retira el dedo y vuelve a intentar.",
        lastEvent: { name, numericCode: Number.isInteger(event?.error) ? event.error : null, time: new Date().toISOString() },
      });
      if (uid === this.active?.uid) this.failActive("El lector reportó un error. No se confirmó la captura.");
      return;
    }
    const active = this.active;
    if (!active || !uid || uid !== active.uid || active.generation !== this.generation) return;
    if (name === "AcquisitionStarted") {
      this.publish({ capturing: true, status: "capturing", message: "Coloca un dedo en el lector." });
      return;
    }
    if (name === "AcquisitionStopped") {
      active.accepted = true;
      this.active = null;
      this.generation += 1;
      const message = "HID detuvo la captura antes de recibir una huella.";
      this.publish({
        capturing: false, stopPending: false, status: "error", message,
        lastEvent: { name, time: new Date().toISOString() },
      });
      try {
        active.onCapture({ error: message, readerStopped: true, generation: active.generation });
      } catch { /* Keep callback errors out of the SDK event dispatcher. */ }
      return;
    }
    if (name === "SamplesAcquired") this.acceptSampleEvent(active, event);
  }

  acceptSampleEvent(active, event) {
    if (this.active !== active || active.accepted || active.generation !== this.generation) return;
    if (event.sampleFormat !== window.Fingerprint?.SampleFormat?.PngImage) {
      this.finishCapture(active, { error: "El lector devolvió un formato distinto de PNG." });
      return;
    }
    const parsed = firstPngFromEvent(event.samples);
    if (!parsed.bytes) {
      this.finishCapture(active, { error: parsed.error || "La captura no es un PNG válido." });
      return;
    }
    const elapsedMs = Math.max(0, Math.round(performance.now() - active.startedAt));
    this.finishCapture(active, {
      bytes: parsed.bytes,
      width: parsed.info.width,
      height: parsed.info.height,
      byteLength: parsed.info.byteLength,
      receivedSamples: parsed.receivedSamples,
      deviceUid: uidFor(event, active.uid),
      generation: active.generation,
      captureLatencyMs: elapsedMs,
    });
  }

  async finishCapture(active, capture) {
    if (this.active !== active || active.accepted) return;
    active.accepted = true;
    this.active = null;
    this.generation += 1;
    this.publish({
      capturing: false, stopPending: true, status: "captured",
      captureLatencyMs: capture.captureLatencyMs || null,
      lastEvent: { name: "SamplesAcquired", time: new Date().toISOString() },
      message: capture.error || "Captura recibida. Retira el dedo y espera para volver a leer.",
    });
    let stopped = false;
    try {
      await withTimeout(this.api.stopAcquisition(active.captureUid), 8000);
      stopped = true;
    } catch { /* Preserve the accepted event but prevent a second acquisition. */ }
    this.publish({
      stopPending: !stopped,
      status: stopped ? "captured" : "error",
      message: stopped ? (capture.error || "Captura recibida. Retira el dedo y espera para volver a leer.")
        : "Captura recibida, pero no se confirmó la detención. No inicies otra lectura.",
    });
    try { active.onCapture(capture); } catch { /* UI callbacks must not escape into the SDK event dispatcher. */ }
  }

  failActive(message) {
    const active = this.active;
    if (!active) return;
    active.accepted = true;
    this.active = null;
    this.generation += 1;
    this.publish({ capturing: false, stopPending: true, status: "error", message });
    void withTimeout(this.api.stopAcquisition(active.captureUid), 8000)
      .then(() => this.publish({ stopPending: false }))
      .catch(() => {});
    try { active.onCapture({ error: message, generation: active.generation }); } catch { /* Ignore UI callback errors. */ }
  }

  qualityInfo(code) {
    const qualityCodes = window.Fingerprint?.QualityCode || {};
    const label = typeof code === "number"
      ? Object.keys(qualityCodes).find((key) => qualityCodes[key] === code && Number.isNaN(Number(key))) || "Código " + code
      : "Calidad no disponible";
    const retryCodes = new Set(["NoImage", "TooLight", "TooDark", "TooNoisy", "LowContrast", "NotEnoughFeatures", "NotAFinger"]);
    return { code: typeof code === "number" ? code : null, label, insufficient: retryCodes.has(label) };
  }

  scheduleRecovery() {
    if (this.restartingQueue || this.enumeration || this.recoveryTimer !== null || this.recoveryAttempts >= 3) return;
    const attempt = this.recoveryAttempts++;
    const delay = [400, 1000, 2000][attempt];
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null;
      void this.enumerateDevices();
    }, delay);
  }

  cleanup() {
    void this.stopAcquisition("cleanup");
    if (this.api) {
      for (const [name, handler] of this.handlers) this.api.off(name, handler);
    }
    this.listeners.clear();
  }
}

function uidFor(event, selectedUid) {
  return typeof event.deviceUid === "string" ? event.deviceUid : selectedUid;
}

function safeHidError(error) {
  const message = typeof error?.message === "string" ? error.message : "";
  if (message === "TIMEOUT") return "La solicitud al lector agotó el tiempo de espera";
  if (message === "Communication failure.") return "Falló la comunicación con el cliente HID";
  const sdkError = /^(EnumerateDevices|GetDeviceInfo|StartAcquisition|StopAcquisition): ([0-9a-f]{8})$/i.exec(message);
  if (sdkError) {
    const operation = {
      enumeratedevices: "detectar el lector",
      getdeviceinfo: "consultar el lector",
      startacquisition: "iniciar la captura",
      stopacquisition: "detener la captura",
    }[sdkError[1].toLowerCase()];
    return "HID devolvió " + sdkError[2].toUpperCase() + " al " + operation;
  }
  return "No se pudo comunicar con HID. Revisa DpHost y el cliente HID Authentication Device Client";
}

export const fingerprintReader = new HidFingerprintReader();
