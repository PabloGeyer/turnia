/**
 * Cuenta de Mercado Pago y pagos del panel: el repositorio vive en `@turnia/db` (`mp-cuenta.ts`,
 * mismas RLS y grants); la web solo lo llama, sin tocar tablas ni `schema`. Este archivo es el único
 * punto por el que `apps/web` lo importa.
 */
export {
  type CuentaNueva,
  type CuentaVisible,
  conectarCuenta,
  desconectarCuenta,
  type EstadoConexionMp,
  estadoConexionMp,
  leerCuenta,
  listarUltimosPagos as listarPagos,
  type PagoDelPanel,
} from "@turnia/db";
