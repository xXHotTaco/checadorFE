# checadorFE

Interfaz React para la demo de checador biométrico. Permite crear empleados, registrar una huella con el lector HID, marcar entrada/salida automáticamente y consultar las últimas jornadas guardadas en MySQL.

## Arranque

Desde PowerShell, inicia los tres procesos en terminales separadas:

En el backend, desde ../checadorBE:

~~~powershell
npm run dev
~~~

Para el lector biométrico, también desde ../checadorBE:

~~~powershell
npm run matcher:dev
~~~

En este proyecto:

~~~powershell
npm ci
npm run dev
~~~

Abre http://127.0.0.1:5173. La API local por defecto es http://127.0.0.1:3000/api/v1; puedes cambiarla en .env.local con VITE_API_BASE_URL.

## Requisitos del lector

Se necesita Windows, Chrome, el SDK HID de DigitalPersona y DpHost en ejecución. Conecta el lector y usa Detectar lectores. Registra una huella por empleado; las lecturas siguientes alternan entrada y salida y se reflejan en el historial de asistencia.

El backend y el matcher deben apuntar a la base checador_biometrico_dev ya preparada. El front no guarda muestras biométricas localmente.
