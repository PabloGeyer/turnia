/**
 * Punto de entrada: `pnpm --filter @turnia/ai eval [--json ruta] [--caso id] [--bot | --asistente | --resumen]`.
 * Corre los evals del Asistente, los del Bot del negocio y los del Resumen semanal. Sin DEEPSEEK_API_KEY no corre nada y
 * sale con 0 diciéndolo: jamás informa una tasa que no midió (S6).
 */
import { CASOS_BOT } from "./bot/casos.js";
import { correrEvalsBot } from "./bot/runner.js";
import { CASOS } from "./casos.js";
import { CASOS_RESUMEN } from "./resumen/casos.js";
import { correrEvalsResumen } from "./resumen/runner.js";
import { correrEvals } from "./runner.js";

function valor(args: string[], nombre: string): string | undefined {
  const i = args.indexOf(nombre);
  if (i === -1) return undefined;
  const v = args[i + 1];
  if (v === undefined || v.startsWith("--")) throw new Error(`Falta el valor de ${nombre}`);
  return v;
}

/** `salida.json` → `salida.bot.json`, para no pisar el reporte del Asistente. */
function rutaBot(ruta: string): string {
  return ruta.endsWith(".json") ? `${ruta.slice(0, -5)}.bot.json` : `${ruta}.bot`;
}

/** `salida.json` → `salida.resumen.json`. */
function rutaResumen(ruta: string): string {
  return ruta.endsWith(".json") ? `${ruta.slice(0, -5)}.resumen.json` : `${ruta}.resumen`;
}

async function main(args: string[]): Promise<number> {
  const filtro = valor(args, "--caso");
  const json = valor(args, "--json");
  const soloBot = args.includes("--bot");
  const soloAsistente = args.includes("--asistente");
  const soloResumen = args.includes("--resumen");
  const soloUno = soloBot || soloAsistente || soloResumen;
  const coincide = (ids: readonly string[]) => !filtro || ids.some((id) => id.includes(filtro));
  const correrAsistente = (!soloUno || soloAsistente) && coincide(CASOS.map((c) => c.id));
  const correrBot = (!soloUno || soloBot) && coincide(CASOS_BOT.map((c) => c.id));
  const correrResumen = (!soloUno || soloResumen) && coincide(CASOS_RESUMEN.map((c) => c.id));

  if (!correrAsistente && !correrBot && !correrResumen) {
    console.error(`Ningún caso coincide con «${filtro}»`);
    return 1;
  }
  let codigo = 0;
  if (correrAsistente) {
    const resto = args.filter((a) => a !== "--asistente");
    codigo = Math.max(codigo, await correrEvals({ env: process.env, args: resto }));
  }
  if (correrBot) {
    if (correrAsistente) console.log("");
    codigo = Math.max(
      codigo,
      await correrEvalsBot({
        env: process.env,
        ...(filtro ? { caso: filtro } : {}),
        ...(json ? { json: correrAsistente ? rutaBot(json) : json } : {}),
      }),
    );
  }
  if (correrResumen) {
    if (correrAsistente || correrBot) console.log("");
    codigo = Math.max(
      codigo,
      await correrEvalsResumen({
        env: process.env,
        ...(filtro ? { caso: filtro } : {}),
        ...(json ? { json: correrAsistente || correrBot ? rutaResumen(json) : json } : {}),
      }),
    );
  }
  return codigo;
}

main(process.argv.slice(2)).then(
  (codigo) => {
    process.exitCode = codigo;
  },
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  },
);
