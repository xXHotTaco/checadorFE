import { useEffect, useRef, useState } from "react";
import { useFingerprintReader } from "./hooks/useFingerprintReader.js";
import { bytesToBase64 } from "./services/png.js";
import { apiHealth, employeeApi } from "./services/api.js";

function Status({ online, children }) {
  return <span className={"inline-flex items-center gap-2 rounded-full px-3 py-1 text-xs font-semibold " +
    (online ? "bg-emerald-100 text-emerald-800" : "bg-slate-100 text-slate-600")}>
    <span className={"h-2 w-2 rounded-full " + (online ? "bg-emerald-500" : "bg-slate-400")} />
    {children}
  </span>;
}

function formatPunchTime(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return new Intl.DateTimeFormat("es-MX", {
    dateStyle: "short", timeStyle: "medium",
  }).format(date);
}

function App() {
  const reader = useFingerprintReader();
  const [employees, setEmployees] = useState([]);
  const [attendance, setAttendance] = useState([]);
  const [employeeNumber, setEmployeeNumber] = useState("");
  const [employeeName, setEmployeeName] = useState("");
  const [selectedEmployeeId, setSelectedEmployeeId] = useState("");
  const [apiState, setApiState] = useState({ api: "checking", database: "checking", matcher: "checking" });
  const [notice, setNotice] = useState(null);
  const [identified, setIdentified] = useState(null);
  const [checkInTime, setCheckInTime] = useState(null);
  const [attendanceAction, setAttendanceAction] = useState(null);
  const [busy, setBusy] = useState(false);
  const [enrolling, setEnrolling] = useState(false);
  const [identifying, setIdentifying] = useState(false);
  const employeesRef = useRef([]);
  const autoIdentifyRef = useRef(false);
  const enrollmentRef = useRef(false);
  const captureStartingRef = useRef(false);
  const identifyTimerRef = useRef(null);

  async function refreshEmployees() {
    const result = await employeeApi.list();
    const currentEmployees = result.employees || [];
    employeesRef.current = currentEmployees;
    setEmployees(currentEmployees);
    setSelectedEmployeeId((current) => current || (result.employees?.[0] ? String(result.employees[0].id) : ""));
  }

  async function refreshAttendance() {
    const result = await employeeApi.recentAttendance();
    setAttendance(result.attendance || []);
  }

  async function refreshHealth() {
    try {
      const result = await apiHealth();
      setApiState(result.components || { api: "ok", database: "unavailable", matcher: "unavailable" });
    } catch {
      setApiState({ api: "unavailable", database: "unavailable", matcher: "unavailable" });
    }
  }

  useEffect(() => {
    void refreshEmployees().catch((error) => {
      setNotice({ tone: "error", text: error.message || "No se pudo cargar la lista de empleados." });
    });
    void refreshAttendance().catch(() => setAttendance([]));
    void refreshHealth();
    void reader.enumerate().then((devices) => {
      if (devices.length && reader.reader.getSnapshot().selectedUid) {
        autoIdentifyRef.current = true;
        scheduleAutomaticIdentification(300);
      }
    });
    const interval = window.setInterval(() => void refreshHealth(), 10000);
    return () => {
      window.clearInterval(interval);
      window.clearTimeout(identifyTimerRef.current);
      autoIdentifyRef.current = false;
      void reader.stop("demo-unmount");
    };
  }, []);

  function scheduleAutomaticIdentification(delay = 900) {
    window.clearTimeout(identifyTimerRef.current);
    identifyTimerRef.current = window.setTimeout(() => {
      void startAutomaticIdentification();
    }, delay);
  }

  async function startAutomaticIdentification() {
    const current = reader.reader.getSnapshot();
    if (!autoIdentifyRef.current || enrollmentRef.current || captureStartingRef.current ||
        !current.selectedUid || !reader.reader.canStart) return;

    captureStartingRef.current = true;
    const uid = current.selectedUid;
    const started = await reader.start(uid, async (capture) => {
      setBusy(true);
      setIdentifying(true);
      setNotice({ tone: "info", text: "Huella detectada. Verificando identidad…" });
      try {
        if (capture.error || !capture.bytes) {
          setNotice({ tone: "error", text: capture.error || "El lector no entregó una captura válida." });
          return;
        }
        const result = await employeeApi.identifyAndPunch({ sampleFormat: "PNG", sample: bytesToBase64(capture.bytes) });
        if (result.status === "IDENTIFIED") {
          if (result.punch?.status === "DUPLICATE_SCAN") {
            setNotice({ tone: "info", text: "Checada ya registrada. Retira el dedo para evitar repetirla." });
          } else {
            const actionTime = result.punch.action === "SALIDA"
              ? result.punch.attendance.salidaEn
              : result.punch.attendance.entradaEn;
            setIdentified(result.employee);
            setCheckInTime(new Date(actionTime));
            setAttendanceAction(result.punch.action);
            setNotice({
              tone: "success",
              text: (result.punch.action === "ENTRADA" ? "Entrada" : "Salida") + " registrada: " + result.employee.nombre + ".",
            });
            await refreshAttendance().catch(() => {});
          }
        } else if (result.status === "AMBIGUOUS_MATCH") {
          setNotice({ tone: "error", text: "La captura no identifica a una sola persona." });
        } else {
          const hasRegisteredFingerprints = employeesRef.current.some((employee) => employee.huellaId);
          setNotice({
            tone: "error",
            text: hasRegisteredFingerprints
              ? "Huella no reconocida. No se registró la entrada."
              : "Todavía no hay huellas registradas. Selecciona al empleado y pulsa Registrar huella primero.",
          });
        }
      } catch (error) {
        setNotice({ tone: "error", text: error.message || "No se pudo procesar la huella." });
      } finally {
        setBusy(false);
        setIdentifying(false);
        if (autoIdentifyRef.current && !enrollmentRef.current) scheduleAutomaticIdentification();
      }
    });
    captureStartingRef.current = false;

    if (!started && autoIdentifyRef.current && !enrollmentRef.current) {
      setNotice({ tone: "error", text: reader.reader.getSnapshot().message || "No se pudo iniciar la identificación." });
      scheduleAutomaticIdentification(1500);
    }
  }
  function finishEnrollment() {
    enrollmentRef.current = false;
    setEnrolling(false);
    setBusy(false);
    autoIdentifyRef.current = true;
    scheduleAutomaticIdentification(900);
  }

  async function registerFingerprint() {
    if (!selectedEmployeeId) {
      setNotice({ tone: "error", text: "Selecciona el empleado al que se registrarÃ¡ la huella." });
      return;
    }

    autoIdentifyRef.current = false;
    window.clearTimeout(identifyTimerRef.current);
    enrollmentRef.current = true;
    setEnrolling(true);
    setBusy(true);
    setNotice({ tone: "info", text: "Coloca el dedo para registrar la huella." });
    setIdentified(null);

    try {
      const stopped = await reader.stop("switch-to-registration");
      if (!stopped) throw new Error("El lector no confirmÃ³ la detenciÃ³n. Intenta detectar el lector de nuevo.");
      const uid = reader.reader.getSnapshot().selectedUid;
      const started = await reader.start(uid, async (capture) => {
        try {
          if (capture.error || !capture.bytes) {
            setNotice({ tone: "error", text: capture.error || "El lector no entregÃ³ una captura vÃ¡lida." });
            return;
          }
          setNotice({ tone: "info", text: "Huella detectada. Guardando la huella del empleado…" });
          const result = await employeeApi.registerFingerprint(selectedEmployeeId, {
            sampleFormat: "PNG", sample: bytesToBase64(capture.bytes),
          });
          await refreshEmployees();
          setNotice({ tone: "success", text: "Huella registrada. Id de huella: " + result.huellaId + "." });
        } catch (error) {
          setNotice({ tone: "error", text: error.message || "No se pudo registrar la huella." });
        } finally {
          finishEnrollment();
        }
      });
      if (!started) throw new Error(reader.reader.getSnapshot().message || "No se pudo iniciar el registro.");
    } catch (error) {
      setNotice({ tone: "error", text: error.message || "No se pudo iniciar el registro de la huella." });
      finishEnrollment();
    }
  }

  async function createEmployee(event) {
    event.preventDefault();
    setBusy(true);
    setNotice(null);
    try {
      const result = await employeeApi.create({ numero: employeeNumber.trim(), nombre: employeeName.trim() });
      await refreshEmployees();
      setSelectedEmployeeId(String(result.employee.id));
      setEmployeeNumber("");
      setEmployeeName("");
      setNotice({ tone: "success", text: "Empleado agregado." });
    } catch (error) {
      setNotice({ tone: "error", text: error.message || "No se pudo crear el empleado." });
    } finally {
      setBusy(false);
    }
  }

  async function deleteEmployee(employee) {
    if (!window.confirm("Â¿Eliminar a " + employee.nombre + " y su huella?")) return;
    setBusy(true);
    try {
      await employeeApi.remove(employee.id);
      await refreshEmployees();
      await refreshAttendance().catch(() => setAttendance([]));
      if (String(employee.id) === selectedEmployeeId) setSelectedEmployeeId("");
      setIdentified(null);
      setCheckInTime(null);
      setAttendanceAction(null);
      setNotice({ tone: "success", text: "Empleado eliminado." });
    } catch (error) {
      setNotice({ tone: "error", text: error.message || "No se pudo eliminar el empleado." });
    } finally {
      setBusy(false);
    }
  }

  async function detectReaders() {
    setNotice(null);
    const devices = await reader.enumerate();
    if (devices.length && reader.reader.getSnapshot().selectedUid) {
      autoIdentifyRef.current = true;
      scheduleAutomaticIdentification(300);
    }
  }

  function selectReader(uid) {
    if (reader.select(uid)) {
      autoIdentifyRef.current = true;
      scheduleAutomaticIdentification(300);
    }
  }
  const selectedEmployee = employees.find((employee) => String(employee.id) === selectedEmployeeId);
  const apiOnline = apiState.api === "ok";
  const dbOnline = apiState.database === "ok";
  const matcherOnline = apiState.matcher === "ok";
  const readerOnline = reader.serviceState === "accessible" && reader.devices.length > 0;

  return (
    <main className="min-h-screen bg-slate-50 px-4 py-8 text-slate-900 sm:px-6">
      <div className="mx-auto max-w-6xl">
        <header className="mb-8 flex flex-col gap-5 border-b border-slate-200 pb-6 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <p className="text-sm font-bold uppercase tracking-[0.18em] text-blue-700">Demo conceptual</p>
            <h1 className="mt-2 text-3xl font-bold tracking-tight sm:text-4xl">IdentificaciÃ³n por huella</h1>
            <p className="mt-2 max-w-2xl text-slate-600">Registra empleados, asocia una huella y comprueba si el lector reconoce una captura.</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Status online={apiOnline}>API {apiOnline ? "conectada" : "sin conexiÃ³n"}</Status>
            <Status online={dbOnline}>MySQL {dbOnline ? "conectado" : "sin conexiÃ³n"}</Status>
            <Status online={matcherOnline}>SourceAFIS {matcherOnline ? "activo" : "inactivo"}</Status>
          </div>
        </header>

        {notice && <div role="status" className={"mb-6 rounded-xl border px-4 py-3 text-sm " +
          (notice.tone === "error" ? "border-rose-200 bg-rose-50 text-rose-800" :
            notice.tone === "success" ? "border-emerald-200 bg-emerald-50 text-emerald-800" :
              "border-blue-200 bg-blue-50 text-blue-800")}>{notice.text}</div>}

        <div className="grid gap-6 lg:grid-cols-[1.1fr_.9fr]">
          <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
            <div className="mb-5">
              <p className="text-sm font-bold text-blue-700">01 Â· Empleados</p>
              <h2 className="mt-1 text-xl font-bold">Directorio de la demo</h2>
            </div>

            <form onSubmit={createEmployee} className="grid gap-3 sm:grid-cols-[1fr_1.4fr_auto] sm:items-end">
              <label className="grid gap-1.5 text-sm font-medium text-slate-700">
                NÃºmero
                <input required maxLength={40} value={employeeNumber} onChange={(event) => setEmployeeNumber(event.target.value)}
                  className="rounded-xl border border-slate-300 px-3 py-2.5" placeholder="001" />
              </label>
              <label className="grid gap-1.5 text-sm font-medium text-slate-700">
                Nombre
                <input required minLength={2} maxLength={160} value={employeeName} onChange={(event) => setEmployeeName(event.target.value)}
                  className="rounded-xl border border-slate-300 px-3 py-2.5" placeholder="Ana Demo" />
              </label>
              <button disabled={busy} className="rounded-xl bg-blue-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-50">
                Agregar
              </button>
            </form>

            <div className="mt-6 overflow-hidden rounded-xl border border-slate-200">
              <div className="grid grid-cols-[1fr_1.4fr_auto] gap-3 bg-slate-50 px-4 py-3 text-xs font-bold uppercase tracking-wide text-slate-500">
                <span>NÃºmero</span><span>Nombre</span><span>Huella</span>
              </div>
              {employees.length === 0
                ? <p className="px-4 py-8 text-center text-sm text-slate-500">AÃºn no hay empleados.</p>
                : <ul className="divide-y divide-slate-100">
                  {employees.map((employee) => (
                    <li key={employee.id} className={"grid grid-cols-[1fr_1.4fr_auto] items-center gap-3 px-4 py-3 text-sm " +
                      (String(employee.id) === selectedEmployeeId ? "bg-blue-50/70" : "bg-white")}>
                      <button className="text-left font-semibold text-slate-900 hover:text-blue-700" onClick={() => setSelectedEmployeeId(String(employee.id))}>
                        {employee.numero}
                      </button>
                      <button className="truncate text-left text-slate-700 hover:text-blue-700" onClick={() => setSelectedEmployeeId(String(employee.id))}>
                        {employee.nombre}
                      </button>
                      <div className="flex items-center gap-3">
                        <span className={"rounded-full px-2 py-1 text-xs font-semibold " +
                          (employee.huellaId ? "bg-emerald-100 text-emerald-800" : "bg-slate-100 text-slate-600")}>
                          {employee.huellaId ? "Registrada" : "Pendiente"}
                        </span>
                        <button aria-label={"Eliminar a " + employee.nombre} disabled={busy} onClick={() => void deleteEmployee(employee)}
                          className="text-xs font-semibold text-slate-400 hover:text-rose-700 disabled:opacity-40">Eliminar</button>
                      </div>
                    </li>
                  ))}
                </ul>}
            </div>
          </section>

          <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6">
            <div className="mb-5">
              <p className="text-sm font-bold text-blue-700">02 Â· Lector</p>
              <h2 className="mt-1 text-xl font-bold">Captura biomÃ©trica</h2>
              <p className="mt-1 text-sm text-slate-600">Al detectar el lector, la identificación queda lista automáticamente. El registro de huella se inicia manualmente.</p>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <Status online={readerOnline}>{readerOnline ? (enrolling ? "Registrando huella" : identifying ? "Procesando checada" : reader.capturing ? "Esperando huella" : "Identificación automática") : "Lector no disponible"}</Status>
              <button onClick={() => void detectReaders()} disabled={!reader.available || reader.capturing || reader.status === "enumerating"}
                className="rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50">
                Detectar lectores
              </button>
            </div>

            {reader.devices.length > 0 && <label className="mt-4 grid gap-1.5 text-sm font-medium text-slate-700">
              Lector seleccionado
              <select value={reader.selectedUid || ""} onChange={(event) => selectReader(event.target.value)}
                disabled={reader.capturing || reader.stopPending}
                className="rounded-xl border border-slate-300 bg-white px-3 py-2.5">
                <option value="" disabled>Selecciona un lector</option>
                {reader.devices.map((device) => <option key={device.uid} value={device.uid}>{device.label}</option>)}
              </select>
            </label>}

            <p className="mt-3 min-h-10 text-sm text-slate-500">{identifying ? "Huella detectada. Verificando identidad…" : reader.capturing && !enrolling ? "Lector listo. Coloca un dedo para checar entrada." : reader.message}</p>
            {reader.quality?.label && <p className="text-xs text-slate-500">Calidad: {reader.quality.label}</p>}

            <div className="mt-5 border-t border-slate-100 pt-5">
              <label className="grid gap-1.5 text-sm font-medium text-slate-700">
                Empleado para registrar huella
                <select value={selectedEmployeeId} onChange={(event) => setSelectedEmployeeId(event.target.value)}
                  className="rounded-xl border border-slate-300 bg-white px-3 py-2.5">
                  <option value="">Selecciona un empleado</option>
                  {employees.map((employee) => <option key={employee.id} value={employee.id}>{employee.numero} · {employee.nombre}</option>)}
                </select>
              </label>

              <div className="mt-4 grid gap-3">
                <button onClick={() => void registerFingerprint()}
                  disabled={busy || !reader.selectedUid || !selectedEmployeeId || !apiOnline || !matcherOnline}
                  className="rounded-xl bg-blue-700 px-4 py-3 text-sm font-semibold text-white hover:bg-blue-800 disabled:cursor-not-allowed disabled:bg-slate-300">
                  {enrolling ? "Coloca el dedo para registrar…" : "Registrar huella"}
                </button>
              </div>
            </div>
            {identified && <div className="mt-5 rounded-xl border border-emerald-200 bg-emerald-50 p-4">
              <p className="text-xs font-bold uppercase tracking-wide text-emerald-700">{attendanceAction === "SALIDA" ? "Salida registrada" : "Entrada registrada"}</p>
              <p className="mt-1 text-lg font-bold text-emerald-950">{identified.nombre}</p>
              <p className="text-sm text-emerald-800">NÃºmero {identified.numero} Â· ID {identified.id}</p>
              {checkInTime && <p className="mt-2 text-sm font-semibold text-emerald-800">Hora: {formatPunchTime(checkInTime)}</p>}
            </div>}
          </section>

          <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm sm:p-6 lg:col-span-2">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="text-sm font-bold text-blue-700">03 · Asistencia</p>
                <h2 className="mt-1 text-xl font-bold">Últimas entradas y salidas</h2>
              </div>
              <span className="text-xs text-slate-500">Guardadas en MySQL</span>
            </div>
            {attendance.length === 0
              ? <p className="rounded-xl bg-slate-50 px-4 py-8 text-center text-sm text-slate-500">Todavía no hay checadas registradas.</p>
              : <div className="overflow-x-auto rounded-xl border border-slate-200">
                <table className="w-full min-w-[600px] text-left text-sm">
                  <thead className="bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
                    <tr><th className="px-4 py-3">Empleado</th><th className="px-4 py-3">Entrada</th><th className="px-4 py-3">Salida</th></tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {attendance.map((item) => <tr key={item.id}>
                      <td className="px-4 py-3"><span className="font-semibold">{item.nombre}</span><span className="ml-2 text-slate-500">{item.numero}</span></td>
                      <td className="px-4 py-3">{formatPunchTime(item.entradaEn)}</td>
                      <td className="px-4 py-3">{item.salidaEn ? formatPunchTime(item.salidaEn) : <span className="font-semibold text-emerald-700">Jornada abierta</span>}</td>
                    </tr>)}
                  </tbody>
                </table>
              </div>}
          </section>
        </div>

        <footer className="mt-6 text-center text-xs text-slate-500">
          La asistencia y la plantilla biomÃ©trica cifrada se guardan en MySQL. La captura PNG se procesa y no se conserva.
          {selectedEmployee && <span className="ml-1">Empleado seleccionado: {selectedEmployee.nombre}.</span>}
        </footer>
      </div>
    </main>
  );
}

export { App };
