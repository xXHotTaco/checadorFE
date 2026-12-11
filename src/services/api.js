const baseUrl = (import.meta.env.VITE_API_BASE_URL || "http://127.0.0.1:3000/api/v1").replace(/\/+$/, "");

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

async function apiRequest(path, options = {}) {
  const response = await fetch(baseUrl + path, {
    ...options,
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...options.headers,
    },
    credentials: "omit",
    cache: "no-store",
  });
  if (response.status === 204) return null;
  const payload = (response.headers.get("content-type") || "").includes("application/json")
    ? await response.json()
    : null;
  if (!response.ok) {
    throw new ApiError(
      response.status,
      payload?.code || "HTTP_ERROR",
      payload?.message || "El servidor no pudo completar la operación.",
    );
  }
  return payload;
}

export const employeeApi = {
  list: () => apiRequest("/employees"),
  create: (employee) => apiRequest("/employees", {
    method: "POST",
    body: JSON.stringify(employee),
  }),
  remove: (id) => apiRequest("/employees/" + encodeURIComponent(id), { method: "DELETE" }),
  registerFingerprint: (id, sample) => apiRequest("/employees/" + encodeURIComponent(id) + "/fingerprint", {
    method: "POST",
    body: JSON.stringify(sample),
  }),
  identify: (sample) => apiRequest("/employees/identify", {
    method: "POST",
    body: JSON.stringify(sample),
  }),
  identifyAndPunch: (sample) => apiRequest("/employees/identify/attendance", {
    method: "POST",
    body: JSON.stringify(sample),
  }),
  recentAttendance: () => apiRequest("/employees/attendance/recent"),
};

export async function apiHealth() {
  const response = await fetch(baseUrl.replace(/\/api\/v1$/, "") + "/health", {
    cache: "no-store",
  });
  const payload = await response.json();
  if (!response.ok && !payload?.components) throw new ApiError(response.status, "API_UNAVAILABLE", "La API no responde.");
  return payload;
}
