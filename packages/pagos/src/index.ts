/** Payment provider abstraction: Mercado Pago (real, via fetch) and an in-memory fake. */
export const PAGOS_PACKAGE = "@turnia/pagos";

export * from "./falso.js";
export * from "./mercadopago.js";
export * from "./pkce.js";
export * from "./proveedores.js";
export * from "./tipos.js";
