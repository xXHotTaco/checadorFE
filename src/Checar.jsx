import { useEffect, useRef, useState } from "react";
import { useFingerprintReader } from "./hooks/useFingerprintReader.js";
import { bytesToBase64 } from "./services/png.js";
import { apiHealth, employeeApi } from "./services/api.js";

function formatPunchTime(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("es-MX", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

function ServicePill({ online, children }) {
  return <span className={`inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-xs font-semibold ${
    online ? "bg-emerald-100 text-emerald-800" : "bg-slate-100 text-slate-600"
  }`}>
    <span className={`h-2 w-2 rounded-full ${online ? "bg-emerald-500" : "bg-slate-400"}`} />
    {children}
  </span>;
}

export function Checar() {
  const reader = useFingerprintReader();
  const [services, setServices] = useState({ api: "checking", database: "checking", matcher: "checking" });
  const [feedback, setFeedback] = useState({
    tone: "info",
    title: "Conectando el checador…",
    detail: "Buscando el lector y los servicios de asistencia.",
  });
  const [captureUrl, setCaptureUrl] = useState(null);
  const [person, setPerson] = useState(null);
  const [punch, setPunch] = useState(null);
  const [processing, setProcessing] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [restartingQueue, setRestartingQueue] = useState(false);
  const restartingQueueRef = useRef(false);
  const autoRef = useRef(false);
  const startPendingRef = useRef(false);
  const requestPendingRef = useRef(false);
  const restartTimerRef = useRef(null);
  const captureUrlRef = useRef(null);
  const servicesReadyRef = useRef(false);

  function scheduleCapture(delay = 900) {
    window.clearTimeout(restartTimerRef.current);
    restartTimerRef.current = window.setTimeout(() => {
      restartTimerRef.current = null;
      void startCapture();
    }, delay);
  }

  async function startCapture() {
    const current = reader.reader.getSnapshot();
    if (!autoRef.current || !servicesReadyRef.current || requestPendingRef.current ||
        startPendingRef.current || !current.selectedUid || !reader.reader.canStart) return;

    startPendingRef.current = true;
    const started = await reader.start(current.selectedUid, handleCapture);
    startPendingRef.current = false;

    if (!started && autoRef.current) {
      autoRef.current = false;
      setFeedback({
        tone: "error",
        title: "No se pudo iniciar la lectura",
        detail: reader.reader.getSnapshot().message || "Revisa el lector y vuelve a detectarlo.",
      });
    }
  }

  async function handleCapture(capture) {
    if (capture.bytes) {
      const nextUrl = URL.createObjectURL(new Blob([capture.bytes], { type: "image/png" }));
      if (captureUrlRef.current) URL.revokeObjectURL(captureUrlRef.current);
      captureUrlRef.current = nextUrl;
      setCaptureUrl(nextUrl);
      setPerson(null);
      setPunch(null);
    }

    if (capture.error || !capture.bytes) {
      if (capture.readerStopped) autoRef.current = false;
      setFeedback({
        tone: "error",
        title: capture.readerStopped ? "La lectura se detuvo" : "No se obtuvo una captura válida",
        detail: capture.error || "Retira el dedo y vuelve a colocarlo en el lector.",
      });
      if (autoRef.current) scheduleCapture(1600);
      return;
    }

    requestPendingRef.current = true;
    setProcessing(true);
    setFeedback({ tone: "info", title: "Huella capturada", detail: "Identificando y registrando la checada…" });

    try {
      const result = await employeeApi.identifyAndPunch({
        sampleFormat: "PNG",
        sample: bytesToBase64(capture.bytes),
      });

      if (result.status !== "IDENTIFIED") {
        setPerson(null);
        setPunch(null);
        if (result.status === "AMBIGUOUS_MATCH") {
          setFeedback({
            tone: "error",
            title: "No se pudo confirmar una identidad",
            detail: "Vuelve a colocar el dedo. Si continúa, pide apoyo al administrador.",
          });
        } else {
          setFeedback({
            tone: "error",
            title: "No te reconocí",
            detail: "Esta captura no coincidió lo suficiente con las huellas guardadas. Usa el mismo dedo que se registró; si continúa, vuelve a registrar tu huella desde Administración.",
          });
        }
        return;
      }

      setPerson(result.employee);
      setPunch(result.punch);
      if (result.punch?.status === "DUPLICATE_SCAN") {
        setFeedback({
          tone: "warning",
          title: "Checada reciente",
          detail: "Esta lectura no cambió tu asistencia. Retira el dedo y espera unos segundos antes de volver a checar.",
        });
        return;
      }

      const action = result.punch?.action;
      const actionTime = action === "SALIDA"
        ? result.punch?.attendance?.salidaEn
        : result.punch?.attendance?.entradaEn;
      setFeedback({
        tone: "success",
        title: action === "SALIDA" ? "Salida registrada" : "Entrada registrada",
        detail: actionTime
          ? `${formatPunchTime(actionTime)}. Retira el dedo; vuelve a colocarlo para la siguiente checada.`
          : "Checada guardada. Retira el dedo; vuelve a colocarlo para la siguiente checada.",
      });
    } catch (error) {
      setPerson(null);
      setPunch(null);
      setFeedback({
        tone: "error",
        title: "No se pudo registrar la checada",
        detail: error.message || "Revisa la conexión con el checador e intenta de nuevo.",
      });
    } finally {
      requestPendingRef.current = false;
      setProcessing(false);
      if (autoRef.current) scheduleCapture(5600);
    }
  }

  async function refreshServices() {
    try {
      const result = await apiHealth();
      const next = result.components || { api: "unavailable", database: "unavailable", matcher: "unavailable" };
      const ready = next.api === "ok" && next.database === "ok" && next.matcher === "ok";
      const becameReady = ready && !servicesReadyRef.current;
      servicesReadyRef.current = ready;
      setServices(next);
      if (becameReady && restartTimerRef.current === null && reader.reader.getSnapshot().selectedUid) scheduleCapture(250);
    } catch {
      servicesReadyRef.current = false;
      setServices({ api: "unavailable", database: "unavailable", matcher: "unavailable" });
    }
  }

  async function detectReader() {
    setDetecting(true);
    try {
      const devices = await reader.enumerate({ reconnect: true });
      if (devices.length && reader.reader.getSnapshot().stopPending && !(await reader.retryStop())) {
        setFeedback({ tone: "error", title: "El lector no quedó listo", detail: reader.reader.getSnapshot().message });
        return;
      }
      const current = reader.reader.getSnapshot();
      if (devices.length && current.selectedUid) {
        autoRef.current = true;
        setFeedback({ tone: "info", title: "Lector detectado", detail: "Esperando que HID inicie la captura." });
        if (servicesReadyRef.current) scheduleCapture(250);
      } else if (!devices.length) {
        setFeedback({ tone: "error", title: "No se detectó el lector", detail: current.message });
      }
    } finally {
      setDetecting(false);
    }
  }

  function restartReaderQueue() {
    if (restartingQueueRef.current || detecting || processing ||
        startPendingRef.current || requestPendingRef.current) return;
    restartingQueueRef.current = true;
    autoRef.current = false;
    window.clearTimeout(restartTimerRef.current);
    restartTimerRef.current = null;
    setRestartingQueue(true);
    void reader.reader.restartQueue().catch(() => {
      restartingQueueRef.current = false;
      setRestartingQueue(false);
      setFeedback({ tone: "error", title: "No se pudo reiniciar la cola", detail: "Recarga esta pestaña para abrir una sesión nueva con el lector." });
    });
  }

  useEffect(() => {
    autoRef.current = true;
    void refreshServices();
    const healthInterval = window.setInterval(() => void refreshServices(), 10000);
    void reader.enumerate().then((devices) => {
      const current = reader.reader.getSnapshot();
      if (devices.length && current.selectedUid) {
        setFeedback({ tone: "info", title: "Lector detectado", detail: "Esperando que HID inicie la captura." });
        if (servicesReadyRef.current) scheduleCapture(250);
      } else if (!devices.length) {
        setFeedback({ tone: "error", title: "No se detectó el lector", detail: current.message });
      }
    });

    return () => {
      autoRef.current = false;
      window.clearInterval(healthInterval);
      window.clearTimeout(restartTimerRef.current);
      restartTimerRef.current = null;
      void reader.stop("checar-unmount");
      if (captureUrlRef.current) URL.revokeObjectURL(captureUrlRef.current);
    };
  }, []);

  const readerOnline = reader.serviceState === "accessible" && reader.devices.length > 0 && Boolean(reader.selectedUid);
  const readerNeedsRecovery = reader.status === "error" || feedback.title === "No se pudo iniciar la lectura";
  const servicesReady = services.api === "ok" && services.database === "ok" && services.matcher === "ok";
  const waitingForFinger = reader.capturing && reader.serviceState === "accessible";
  const visibleFeedback = waitingForFinger && feedback.tone === "info" && !processing
    ? { title: "Esperando huella", detail: "Coloca tu dedo en el sensor para checarte." }
    : feedback;

  useEffect(() => {
    if (!readerOnline) return;
    setFeedback((current) => current.title === "No se detectó el lector"
      ? { tone: "info", title: "Lector detectado", detail: "Esperando que HID inicie la captura." }
      : current);
    if (servicesReadyRef.current) scheduleCapture(250);
  }, [readerOnline]);

  return (
    <main className="min-h-screen bg-slate-950 px-4 py-6 text-white sm:px-8 sm:py-10">
      <div className="mx-auto flex min-h-[calc(100vh-3rem)] max-w-5xl flex-col justify-center">
        <header className="mb-8 flex flex-wrap items-center justify-between gap-4">
          <div>
            <p className="text-sm font-bold uppercase tracking-[0.2em] text-cyan-300">Checador biométrico</p>
            <h1 className="mt-2 text-3xl font-bold sm:text-4xl">Checar asistencia</h1>
            <p className="mt-2 max-w-2xl text-slate-300">Coloca tu dedo. Te identificamos y registramos entrada o salida automáticamente.</p>
          </div>
          <a href="/" className="rounded-xl border border-slate-600 px-4 py-2 text-sm font-semibold text-slate-200 hover:bg-slate-800">
            Administración
          </a>
        </header>

        <section className="grid overflow-hidden rounded-3xl border border-slate-700 bg-white text-slate-900 shadow-2xl md:grid-cols-[1fr_0.9fr]">
          <div className="flex flex-col justify-center p-6 sm:p-9">
            <div className="mb-6 flex flex-wrap gap-2">
              <ServicePill online={readerOnline}>{waitingForFinger ? "Captura activa" : readerOnline ? "Lector conectado" : "Buscando lector"}</ServicePill>
              <ServicePill online={servicesReady}>{servicesReady ? "Sistema listo" : "Conectando servicios"}</ServicePill>
            </div>

            <div className="mb-6 flex items-center gap-5">
              <div className={`fingerprint-pulse grid h-20 w-20 shrink-0 place-items-center rounded-2xl ${
                readerOnline ? "bg-cyan-100 text-cyan-800" : "bg-slate-100 text-slate-400"
              }`} aria-hidden="true">
                <svg viewBox="0 0 64 64" className="h-12 w-12" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round">
                  <path d="M32 8c-13 0-23 10-23 23M32 16c-9 0-16 7-16 16 0 8-2 14-5 19M32 24c-5 0-9 4-9 9 0 8-1 14-4 20M32 32c0 13-1 19-3 24M40 34c0 10-1 16-3 22M48 31c0 8-1 15-3 21M40 17c7 3 12 10 12 18" />
                </svg>
              </div>
              <div>
                <h2 className="text-xl font-bold" aria-live="polite">{visibleFeedback.title}</h2>
                <p className="mt-1 text-sm leading-6 text-slate-600">{visibleFeedback.detail}</p>
              </div>
            </div>

            {person && <div className={`mb-6 rounded-2xl border p-5 ${
              punch?.action === "SALIDA" ? "border-blue-200 bg-blue-50" : "border-emerald-200 bg-emerald-50"
            }`} aria-live="polite">
              <p className={`text-xs font-bold uppercase tracking-[0.16em] ${
                punch?.action === "SALIDA" ? "text-blue-700" : "text-emerald-700"
              }`}>{punch?.action || "IDENTIDAD CONFIRMADA"}</p>
              <p className="mt-2 text-2xl font-bold text-slate-950">{person.nombre}</p>
              <p className="mt-1 text-sm text-slate-600">Número {person.numero}</p>
              {punch?.action && feedback.tone === "success" && <p className="mt-3 text-sm font-semibold text-slate-700">{feedback.detail}</p>}
            </div>}

            {processing && <div className="mb-6 h-2 overflow-hidden rounded-full bg-slate-100">
              <div className="h-full w-1/2 animate-pulse rounded-full bg-cyan-600" />
            </div>}

            {(!readerOnline || readerNeedsRecovery) && <button onClick={() => void detectReader()} disabled={detecting || restartingQueue}
              className="w-full rounded-xl bg-slate-900 px-5 py-3 font-semibold text-white hover:bg-slate-700 disabled:opacity-50">
              {detecting ? "Buscando lector…" : "Detectar lector"}
            </button>}

            <button type="button" onClick={restartReaderQueue}
              disabled={restartingQueue || detecting || processing || reader.status === "enumerating" ||
                reader.status === "starting" || reader.status === "stopping" ||
                (reader.stopPending && reader.status !== "error")}
              className="mt-3 w-full rounded-xl border border-slate-300 px-5 py-3 font-semibold text-slate-700 hover:bg-slate-100 disabled:opacity-50">
              {restartingQueue ? "Reiniciando cola…" : "Reiniciar cola del lector"}
            </button>

            {reader.devices.length > 1 && <label className="mt-4 grid gap-2 text-sm font-semibold text-slate-700">
              Selecciona el lector
              <select value={reader.selectedUid || ""} onChange={(event) => {
                if (reader.select(event.target.value)) {
                  autoRef.current = true;
                  if (servicesReadyRef.current) scheduleCapture(250);
                }
              }} className="rounded-xl border border-slate-300 bg-white px-3 py-2.5">
                <option value="" disabled>Elige un lector</option>
                {reader.devices.map((device) => <option key={device.uid} value={device.uid}>{device.label}</option>)}
              </select>
            </label>}

            <p className="mt-6 text-xs leading-5 text-slate-500">La imagen de la huella solo se muestra durante esta sesión. La asistencia se guarda al identificarte.</p>
          </div>

          <div className="flex min-h-[320px] flex-col border-t border-slate-200 bg-slate-50 p-6 sm:p-8 md:border-l md:border-t-0">
            <div className="mb-3 flex items-center justify-between gap-3">
              <h2 className="font-bold text-slate-800">Captura de huella</h2>
              {captureUrl && <span className="text-xs font-medium text-slate-500">Vista temporal</span>}
            </div>
            <div className="grid flex-1 place-items-center overflow-hidden rounded-2xl border border-slate-200 bg-white p-4">
              {captureUrl
                ? <img src={captureUrl} alt="Imagen temporal de la huella capturada" className="max-h-[360px] w-full object-contain" />
                : <div className="max-w-xs text-center text-sm text-slate-400">
                  <div className="mx-auto mb-4 grid h-16 w-16 place-items-center rounded-2xl bg-slate-100 text-2xl" aria-hidden="true">◎</div>
                  La imagen aparecerá aquí después de colocar el dedo.
                </div>}
            </div>
            {feedback.tone === "error" && <p className="mt-3 text-sm font-medium text-rose-700" role="status">{feedback.detail}</p>}
            {feedback.tone === "warning" && <p className="mt-3 text-sm font-medium text-amber-700" role="status">{feedback.detail}</p>}
          </div>
        </section>

        <footer className="mt-5 text-center text-xs text-slate-400">
          La entrada se registra si no hay jornada abierta; la siguiente checada válida registra la salida.
        </footer>
      </div>
    </main>
  );
}
