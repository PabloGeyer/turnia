-- Argentine national holidays (S9). Source: decrees as transcribed by
-- https://api.argentinadatos.com/v1/feriados/{2026,2027}, fetched 2026-12-19.
-- "inamovible" and "trasladable" map to 'nacional' (trasladables stored on their
-- effective date); "puente" (día no laborable con fines turísticos) maps to 'puente'.
-- 2027 is PROVISIONAL: bridge days and moves of trasladables had not been
-- decreed yet. Update with a new migration when the decree is published.
-- Re-runnable: ON CONFLICT updates name and type.

INSERT INTO feriado (fecha, nombre, tipo) VALUES
  ('2026-01-01', 'Año nuevo', 'nacional'),
  ('2026-02-16', 'Carnaval', 'nacional'),
  ('2026-02-17', 'Carnaval', 'nacional'),
  ('2026-03-23', 'Puente turístico no laborable', 'puente'),
  ('2026-03-24', 'Día Nacional de la Memoria por la Verdad y la Justicia', 'nacional'),
  ('2026-04-02', 'Día del Veterano y de los Caídos en la Guerra de Malvinas', 'nacional'),
  ('2026-04-03', 'Viernes Santo', 'nacional'),
  ('2026-05-01', 'Día del Trabajador', 'nacional'),
  ('2026-05-25', 'Día de la Revolución de Mayo', 'nacional'),
  ('2026-06-15', 'Paso a la Inmortalidad del General Martín Güemes (17/6)', 'nacional'),
  ('2026-06-20', 'Paso a la Inmortalidad del General Manuel Belgrano', 'nacional'),
  ('2026-07-09', 'Día de la Independencia', 'nacional'),
  ('2026-07-10', 'Puente turístico no laborable', 'puente'),
  ('2026-08-17', 'Paso a la Inmortalidad del Gral. José de San Martín', 'nacional'),
  ('2026-10-12', 'Día del Respeto a la Diversidad Cultural', 'nacional'),
  ('2026-11-09', 'Visita del papa León XIV', 'nacional'),
  ('2026-11-23', 'Día de la Soberanía Nacional (20/11)', 'nacional'),
  ('2026-12-07', 'Puente turístico no laborable', 'puente'),
  ('2026-12-08', 'Día de la Inmaculada Concepción de María', 'nacional'),
  ('2026-12-25', 'Navidad', 'nacional'),
  ('2027-01-01', 'Año nuevo', 'nacional'),
  ('2027-02-08', 'Carnaval', 'nacional'),
  ('2027-02-09', 'Carnaval', 'nacional'),
  ('2027-03-24', 'Día Nacional de la Memoria por la Verdad y la Justicia', 'nacional'),
  ('2027-03-26', 'Viernes Santo', 'nacional'),
  ('2027-04-02', 'Día del Veterano y de los Caídos en la Guerra de Malvinas', 'nacional'),
  ('2027-05-01', 'Día del Trabajador', 'nacional'),
  ('2027-05-25', 'Día de la Revolución de Mayo', 'nacional'),
  ('2027-06-17', 'Paso a la Inmortalidad del General Martín Güemes', 'nacional'),
  ('2027-06-20', 'Paso a la Inmortalidad del General Manuel Belgrano', 'nacional'),
  ('2027-07-09', 'Día de la Independencia', 'nacional'),
  ('2027-08-17', 'Paso a la Inmortalidad del Gral. José de San Martín', 'nacional'),
  ('2027-10-12', 'Día del Respeto a la Diversidad Cultural', 'nacional'),
  ('2027-11-20', 'Día de la Soberanía Nacional', 'nacional'),
  ('2027-12-08', 'Día de la Inmaculada Concepción de María', 'nacional'),
  ('2027-12-25', 'Navidad', 'nacional')
ON CONFLICT (fecha) DO UPDATE SET nombre = EXCLUDED.nombre, tipo = EXCLUDED.tipo;
