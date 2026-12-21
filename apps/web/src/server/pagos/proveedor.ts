import { crearProveedorPagosDesdeEnv, type ProveedorPagosConfigurado } from "@turnia/pagos";

let cacheado: ProveedorPagosConfigurado | undefined;

/** Proveedor del proceso (el falso guarda estado en memoria, así que es uno solo). */
export function proveedorPagos(): ProveedorPagosConfigurado {
  cacheado ??= crearProveedorPagosDesdeEnv(process.env);
  return cacheado;
}
