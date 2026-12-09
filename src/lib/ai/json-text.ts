/** Pull a JSON object out of a model reply that may wrap it in fences or prose. */
export function stripJsonFences(raw: string): string {
  const trimmed = String(raw ?? "").trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const body = (fenced ? fenced[1] : trimmed.replace(/```json|```/gi, "")).trim();
  const object = body.match(/\{[\s\S]*\}/);
  return object ? object[0] : body;
}
