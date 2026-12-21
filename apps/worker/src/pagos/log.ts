import type { LogPagos } from "./webhook.js";

/** One JSON line per event. Callers only pass ids and short codes: never tokens or client data. */
export const logPagos: LogPagos = (evento, datos = {}) => {
  console.log(JSON.stringify({ evento, ...datos }));
};
