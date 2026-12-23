import { randomUUID } from "node:crypto";
import type { BasePrueba } from "./base-datos";

/** Siembra de agenda (servicio, profesional, clientes, turnos) con SQL de administrador para los tests del panel. */
export interface AgendaPrueba {
  negocioId: string;
  servicioId: string;
  profesionalId: string;
}

export async function sembrarAgenda(base: BasePrueba, negocioId: string): Promise<AgendaPrueba> {
  const servicioId = randomUUID();
  const profesionalId = randomUUID();
  await base.admin.query(
    `insert into servicio (id, negocio_id, nombre, clave, duracion_min, precio, margen_min, sena_tipo)
     values ($1, $2, 'Corte', 'corte', 30, 7000, 0, 'heredar')`,
    [servicioId, negocioId],
  );
  await base.admin.query(
    "insert into profesional (id, negocio_id, nombre, clave) values ($1, $2, 'Ana', 'ana')",
    [profesionalId, negocioId],
  );
  await base.admin.query(
    "insert into profesional_servicio (negocio_id, profesional_id, servicio_id) values ($1, $2, $3)",
    [negocioId, profesionalId, servicioId],
  );
  return { negocioId, servicioId, profesionalId };
}

let contador = 0;
export async function sembrarCliente(
  base: BasePrueba,
  negocioId: string,
  nombre: string | null = "Cecilia",
): Promise<string> {
  const id = randomUUID();
  const telefono = `+54911${String(20_000_000 + contador++).padStart(8, "0")}`;
  await base.admin.query(
    "insert into cliente (id, negocio_id, telefono, nombre) values ($1, $2, $3, $4)",
    [id, negocioId, telefono, nombre],
  );
  return id;
}

export type EstadoTurno = "reservado" | "pendiente_sena" | "cancelado" | "completado" | "ausente";

export async function sembrarTurno(
  base: BasePrueba,
  agenda: AgendaPrueba,
  o: {
    inicio: Date;
    estado?: EstadoTurno;
    clienteId?: string | null;
    clienteNombre?: string;
    precio?: number;
    senaMonto?: number;
  },
): Promise<string> {
  const estado = o.estado ?? "reservado";
  const fin = new Date(o.inicio.getTime() + 30 * 60_000);
  const id = randomUUID();
  const sena = o.senaMonto ?? (estado === "pendiente_sena" ? 1000 : 0);
  await base.admin.query(
    `insert into turno (id, negocio_id, profesional_id, servicio_id, cliente_nombre, cliente_telefono, inicio, fin,
                        ocupado_hasta, precio, sena_monto, estado, vence_at, cancelado_at, cliente_id)
     values ($1, $2, $3, $4, $5, '+5491155550000', $6, $7, $7, $8, $9, $10::text::turno_estado,
             case when $10::text = 'pendiente_sena' then $6::timestamptz + interval '30 minutes' end,
             case when $10::text = 'cancelado' then $6::timestamptz end, $11)`,
    [
      id,
      agenda.negocioId,
      agenda.profesionalId,
      agenda.servicioId,
      o.clienteNombre ?? "Cecilia",
      o.inicio,
      fin,
      o.precio ?? 7000,
      sena,
      estado,
      o.clienteId ?? null,
    ],
  );
  return id;
}
