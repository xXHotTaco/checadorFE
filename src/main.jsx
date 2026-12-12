import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.jsx";
import { Checar } from "./Checar.jsx";
import "./styles.css";

const route = window.location.pathname.replace(/\/+$/, "") || "/";

createRoot(document.getElementById("root")).render(
  <React.StrictMode>{route === "/checar" ? <Checar /> : <App />}</React.StrictMode>,
);
