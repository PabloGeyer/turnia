import { crearRegistroUsados } from "./estado-oauth";

/** Un registro por proceso: los states consumidos no se pueden reutilizar mientras vivan. */
export const usadosDelProceso = crearRegistroUsados();
