import { ROLES, type RoleMap } from "./roles.ts";

/** /switch argument suggestions: assigned roles, only after "@" is typed. */
export function switchCompletions(prefix: string, assigned: RoleMap): { value: string; label: string }[] | null {
  if (!prefix.startsWith("@")) return null;
  const hits = ROLES.filter((r) => assigned[r.id] && `@${r.id}`.startsWith(prefix)).map((r) => ({ value: `@${r.id}`, label: `@${r.id}  ${assigned[r.id]}` }));
  return hits.length > 0 ? hits : null;
}
