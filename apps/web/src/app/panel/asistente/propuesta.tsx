import type { Cambio } from "@turnia/core";
import { agruparCambios, formatearValor } from "../../../lib/asistente/agrupar";

const TITULOS = {
  agregados: "Se agrega",
  modificados: "Se modifica",
  eliminados: "Se elimina",
} as const;

function Entrada({ cambio }: { cambio: Cambio }) {
  const hayValores = cambio.antes !== undefined || cambio.despues !== undefined;
  return (
    <li>
      {cambio.texto}
      {cambio.tipo === "modificado" && hayValores ? (
        <>
          {" "}
          <small>
            ({formatearValor(cambio.antes)} → {formatearValor(cambio.despues)})
          </small>
        </>
      ) : null}
    </li>
  );
}

/** Lista de cambios agrupada (agregados / modificados / eliminados). Todo es texto plano. */
export function ListaCambios({ cambios }: { cambios: readonly Cambio[] }) {
  const grupos = agruparCambios(cambios);
  return (
    <>
      {(Object.keys(TITULOS) as (keyof typeof TITULOS)[]).map((clave) =>
        grupos[clave].length > 0 ? (
          <section key={clave}>
            <h3>
              {TITULOS[clave]} ({grupos[clave].length})
            </h3>
            <ul>
              {grupos[clave].map((c, i) => (
                <Entrada key={`${c.entidad}-${c.clave}-${c.campo ?? ""}-${i}`} cambio={c} />
              ))}
            </ul>
          </section>
        ) : null,
      )}
    </>
  );
}
