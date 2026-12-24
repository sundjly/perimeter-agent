export function parseConstraint(text: string): { rule: "only" | "never" | "no_deps"; paths: string[] } | undefined;
