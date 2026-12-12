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

## Modo de checador

Abre http://127.0.0.1:5173/checar para usar la pantalla de asistencia. Al detectar el lector, coloca el dedo para mostrar la captura, identificar a la persona y registrar entrada o salida. Las capturas se muestran temporalmente en el navegador y no se guardan como PNG. Las lecturas repetidas en menos de cinco segundos no cambian la asistencia.

## Requisitos del lector

Se necesita Windows, Chrome, el SDK HID de DigitalPersona, HID Authentication Device Client o Workstation, y el servicio local de DigitalPersona en ejecución. Registra una huella por empleado desde la pantalla principal; las lecturas siguientes alternan entrada y salida y se reflejan en el historial de asistencia.

El backend y el matcher deben apuntar a la base checador_biometrico_dev ya preparada. El front no guarda muestras biométricas localmente.
