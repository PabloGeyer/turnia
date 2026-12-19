import { NEGOCIO_NOMBRE_MAX, NEGOCIO_RUBRO_MAX } from "@turnia/db";
import { crearNegocioAction } from "./actions";

const RUBROS_SUGERIDOS = ["Peluquería / barbería", "Estética", "Consultorio", "Spa", "Otro"];

export function NegocioForm({ volverA, boton }: { volverA: "panel" | "nuevo"; boton: string }) {
  return (
    <form action={crearNegocioAction}>
      <input type="hidden" name="volverA" value={volverA} />
      <label>
        Nombre del negocio
        <input type="text" name="nombre" maxLength={NEGOCIO_NOMBRE_MAX} required />
      </label>
      <label>
        Rubro
        <input
          type="text"
          name="rubro"
          list="rubros-sugeridos"
          maxLength={NEGOCIO_RUBRO_MAX}
          required
        />
      </label>
      <datalist id="rubros-sugeridos">
        {RUBROS_SUGERIDOS.map((rubro) => (
          <option key={rubro} value={rubro} />
        ))}
      </datalist>
      <button type="submit">{boton}</button>
    </form>
  );
}
