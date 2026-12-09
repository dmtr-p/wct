/**
 * OpenTUI chooses its native library with runtime platform checks. A
 * compiled binary runs on one target, so fixing the platform lets the
 * bundler drop the other targets' imports and embed only this target's
 * library. Release targets are glibc builds.
 */
export function compileTargetArgs(target: string): string[] {
  const [, platform, arch] = target.split("-");
  if (!platform || !arch) throw new Error(`Unsupported target: ${target}`);
  return [
    "--define",
    `process.platform="${platform}"`,
    "--define",
    `process.arch="${arch}"`,
    "--define",
    'process.env.OPENTUI_LIBC="glibc"',
  ];
}

export const hostTarget = `bun-${process.platform}-${process.arch}`;
