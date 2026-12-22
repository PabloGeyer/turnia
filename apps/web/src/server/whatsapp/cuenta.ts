/**
 * Cuenta de WhatsApp del negocio: el repositorio vive en `@turnia/db` (`wa-cuenta.ts`, mismas RLS
 * y grants: solo owners leen/escriben; el staff ve `estadoConexionWa`). La web no usa `schema` ni
 * arma consultas; este archivo es el único punto por el que `apps/web` lo importa.
 */
export {
  conectarWaCuenta,
  desconectarWaCuenta,
  type EstadoConexionWa,
  estadoConexionWa,
  leerWaCuenta,
  WaCuentaError,
  type WaCuentaNueva,
  type WaCuentaVisible,
} from "@turnia/db";
