import { firstPngFromEvent } from "./png.js";

const EVENT_NAMES = [
  "SamplesAcquired", "QualityReported", "DeviceConnected", "DeviceDisconnected",
  "AcquisitionStarted", "AcquisitionStopped", "ErrorOccurred", "CommunicationFailed",
];
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const withTimeout = (promise, milliseconds) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error("TIMEOUT")), milliseconds)),
]);

class HidFingerprintReader {
  constructor() {
    this.listeners = new Set();
    this.handlers = new Map();
    this.devices = [];
    this.active = null;
    this.lastUid = null;
    this.generation = 0;
    this.recoveryAttempts = 0;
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
    if (this.api) {
      for (const [name, handler] of this.handlers) this.api.off(name, handler);
      try { this.api.webChannel?.disconnect(); } catch { /* The SDK may still be connecting. */ }
    }
    this.handlers.clear();
    this.api = this.createApi();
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
    const value = this.getSnapshot();
    for (const listener of this.listeners) listener(value);
  }

  get canStart() {
    return Boolean(this.api && this.snapshot.selectedUid && !this.active &&
      !this.snapshot.capturing && !this.snapshot.stopPending);
  }

  async enumerateDevices() {
    if (!this.api) {
      this.publish({ status: "error", serviceState: "unavailable", message: "SDK HID no disponible." });
      return [];
    }
    this.publish({ status: "enumerating", message: "Buscando lectores conectados." });
    try {
      const ids = await withTimeout(this.api.enumerateDevices(), 8000);
      const list = Array.isArray(ids) ? ids.filter((value) => typeof value === "string" && value.length < 256) : [];
      const oldUid = this.snapshot.selectedUid;
      const devices = await Promise.all(list.map(async (uid, index) => {
        let description = null;
        try { description = await withTimeout(this.api.getDeviceInfo(uid), 5000); } catch { /* Info is optional. */ }
        return { uid, label: "Lector USB " + (index + 1), connected: true, description };
      }));
      const selectedUid = devices.some((device) => device.uid === oldUid) ? oldUid :
        (devices.length === 1 ? devices[0].uid : null);
      this.devices = devices;
      this.recoveryAttempts = 0;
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
      this.publish({
        devices: [], selectedUid: null, serviceState: "error", status: "error",
        message: reason + ". Reinicié el cliente HID; pulsa Detectar lectores para reintentar.",
      });
      return [];
    }
  }

  select(uid) {
    if (this.active || this.snapshot.stopPending || !this.devices.some((device) => device.uid === uid)) return false;
    this.publish({ selectedUid: uid, message: "Lector seleccionado. La próxima lectura requiere una acción explícita." });
    return true;
  }

  async startAcquisition(uid, onCapture) {
    if (!this.api || this.active || this.snapshot.stopPending || !uid ||
        !this.devices.some((device) => device.uid === uid)) return false;
    const format = window.Fingerprint?.SampleFormat?.PngImage;
    if (typeof format !== "number") {
      this.publish({ status: "error", message: "El SDK HID no expone el formato PNG requerido." });
      return false;
    }
    const active = {
      uid,
      generation: ++this.generation,
      accepted: false,
      onCapture: typeof onCapture === "function" ? onCapture : () => {},
      startedAt: performance.now(),
    };
    this.lastUid = uid;
    this.active = active;
    this.publish({
      status: "starting", capturing: false, captureStartedAt: new Date().toISOString(),
      captureLatencyMs: null, message: "Iniciando la lectura biométrica.",
    });
    try {
      await withTimeout(this.api.startAcquisition(format, uid), 10000);
      if (this.active === active && active.generation === this.generation) {
        this.publish({ status: "capturing", capturing: true, serviceState: "accessible", message: "Coloca un dedo en el lector." });
      }
      return true;
    } catch {
      if (this.active === active) this.active = null;
      this.publish({
        status: "error", capturing: false, stopPending: true,
        message: "No se confirmó el inicio de la captura. Espera a que el lector responda antes de reintentar.",
      });
      try {
        await withTimeout(this.api.stopAcquisition(uid), 8000);
        this.publish({ stopPending: false });
      } catch { /* The kiosk remains blocked until reconnect and retry. */ }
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
      await withTimeout(this.api.stopAcquisition(active.uid), 8000);
      this.publish({ stopPending: false, status: "ready", message: "Lectura detenida. Espera antes de volver a escanear." });
      return true;
    } catch {
      this.publish({ stopPending: true, status: "error", message: "No se confirmó la detención del lector. No inicies otra lectura todavía." });
      return false;
    }
  }

  async retryStop() {
    const uid = this.snapshot.selectedUid || this.lastUid;
    if (!this.api || !uid) return false;
    this.publish({ stopPending: true, status: "stopping", message: "Reintentando detener el lector." });
    try {
      await withTimeout(this.api.stopAcquisition(uid), 8000);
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
      this.publish({ capturing: false, lastEvent: { name, time: new Date().toISOString() } });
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
      await withTimeout(this.api.stopAcquisition(active.uid), 8000);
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
    void withTimeout(this.api.stopAcquisition(active.uid), 8000)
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
    if (this.recoveryAttempts >= 3) return;
    const attempt = this.recoveryAttempts++;
    const delay = [400, 1000, 2000][attempt];
    setTimeout(() => { void this.enumerateDevices(); }, delay);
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
  const sdkError = /^(EnumerateDevices|GetDeviceInfo): ([0-9a-f]{8})$/i.exec(message);
  if (sdkError) return "El SDK HID respondió con el código " + sdkError[2].toUpperCase();
  return "No se pudo comunicar con HID. Revisa DpHost y el cliente HID Authentication Device Client";
}

export const fingerprintReader = new HidFingerprintReader();
