/**
 * Fehlerantwort einer Edge Function erkennen. Expo ersetzt `fetch` durch eine
 * eigene Implementierung (`expo/fetch`), deren Antworten keine Instanz der
 * globalen `Response` sind – `instanceof Response` schlägt dann fehl und jede
 * Fehlermeldung des Servers ginge verloren. Deshalb wird nach Form geprüft.
 */
export function isHttpResponse(value: unknown): value is Response {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<
    Record<"status" | "clone" | "json", unknown>
  >;
  return (
    typeof candidate.status === "number" &&
    typeof candidate.clone === "function" &&
    typeof candidate.json === "function"
  );
}
