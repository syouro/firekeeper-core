export function validToolName(name: unknown): name is string {
  return typeof name === "string" && /^[a-zA-Z0-9_-]+$/.test(name);
}
