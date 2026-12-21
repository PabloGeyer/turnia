/** Estados de pago de Turnia (mapeados desde los `status` de Mercado Pago). */
export type EstadoPago =
  | "pendiente"
  | "aprobado"
  | "rechazado"
  | "cancelado"
  | "reembolsado"
  | "contracargo";

export type CodigoErrorPagos =
  | "token_invalido"
  | "no_encontrado"
  | "rechazado"
  | "red"
  | "respuesta_invalida"
  | "rate_limit";

/**
 * Error tipado del proveedor de pagos. El mensaje es siempre texto fijo en español:
 * nunca incluye tokens, el client secret ni cuerpos de respuesta.
 */
export class ErrorPagos extends Error {
  override readonly name = "ErrorPagos";
  constructor(
    readonly codigo: CodigoErrorPagos,
    mensaje: string,
    readonly status?: number,
  ) {
    super(mensaje);
  }
}

export interface TokensMp {
  accessToken: string;
  refreshToken: string;
  /** Segundos hasta que vence el access token. */
  expiraEn: number;
  mpUserId: string;
  scope: string;
}

export interface UrlAutorizacionInput {
  clientId: string;
  redirectUri: string;
  /** Anti-CSRF: valor aleatorio ligado a la sesión del comerciante. */
  state: string;
  /** PKCE (S256), opcional: `generarPkce().codeChallenge`. */
  codeChallenge?: string;
}

export interface IntercambiarCodigoInput {
  code: string;
  redirectUri: string;
  /** PKCE: el verifier cuyo challenge se mandó en la URL de autorización. */
  codeVerifier?: string;
}

export interface CrearLinkInput {
  /** Access token del comerciante (cobra directo en su cuenta). */
  accessToken: string;
  turnoId: string;
  negocioNombre: string;
  servicio: string;
  /** Monto de la seña en pesos (ARS). */
  monto: number;
  venceAt: Date;
  notificationUrl: string;
  externalReference: string;
  idempotencyKey: string;
}

export interface LinkDePago {
  preferenciaId: string;
  url: string;
}

export interface Pago {
  id: string;
  estado: EstadoPago;
  monto: number;
  externalReference: string | null;
  fechaAprobacion: Date | null;
}

export interface Reembolso {
  reembolsoId: string;
  estado: "aprobado" | "pendiente" | "rechazado";
}

export interface ProveedorPagos {
  nombre: string;
  /** "falso" nunca se disfraza de real. */
  modo: "real" | "falso";
  urlAutorizacion(input: UrlAutorizacionInput): string;
  intercambiarCodigo(input: IntercambiarCodigoInput): Promise<TokensMp>;
  refrescarToken(input: { refreshToken: string }): Promise<TokensMp>;
  crearLinkDePago(input: CrearLinkInput): Promise<LinkDePago>;
  consultarPago(input: { accessToken: string; paymentId: string }): Promise<Pago>;
  reembolsar(input: {
    accessToken: string;
    paymentId: string;
    idempotencyKey: string;
  }): Promise<Reembolso>;
}
