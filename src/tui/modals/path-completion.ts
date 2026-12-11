const home = () => Bun.env.HOME ?? "/tmp";

export function expandTilde(path: string): string {
  if (path === "~" || path.startsWith("~/")) return home() + path.slice(1);
  return path;
}

export function getParentAndPrefix(input: string): {
  parent: string;
  prefix: string;
} {
  if (!input || input === "/") return { parent: "/", prefix: "" };
  if (input.endsWith("/")) return { parent: input, prefix: "" };
  const lastSlash = input.lastIndexOf("/");
  if (lastSlash === -1) return { parent: "/", prefix: input };
  return {
    parent: input.slice(0, lastSlash + 1),
    prefix: input.slice(lastSlash + 1),
  };
}

/** Replaces the typed prefix with `directory/`, keeping a leading tilde. */
export function completePathValue(value: string, directory: string): string {
  const { parent } = getParentAndPrefix(expandTilde(value));
  const completed = `${parent + directory}/`;
  const homePath = home();
  return value.startsWith("~") &&
    (completed === homePath || completed.startsWith(`${homePath}/`))
    ? `~${completed.slice(homePath.length)}`
    : completed;
}

/** Directory names under the typed parent that start with the typed prefix. */
export function matchingDirectories(
  value: string,
  directories: readonly string[],
): readonly string[] {
  const { prefix } = getParentAndPrefix(expandTilde(value));
  if (!prefix) return directories;
  const lower = prefix.toLowerCase();
  return directories.filter((name) => name.toLowerCase().startsWith(lower));
}
