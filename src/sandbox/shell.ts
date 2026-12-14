// The one shell quoting helper. It is a leaf module: agents and the sandbox adapter import it, so it imports nothing of theirs.

export const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
