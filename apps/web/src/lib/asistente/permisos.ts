/** Solo el dueño (`owner`) del negocio activo puede aplicar cambios; el staff solo mira. */
export function puedeAplicar(rol: string | undefined): boolean {
  return rol === "owner";
}
