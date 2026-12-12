/** Caches the last result, recomputing only when an argument changes identity. */
export function memo<A extends readonly unknown[], R>(
  f: (...args: A) => R,
  equivalent?: (previous: R, next: R) => boolean,
) {
  let last: { args: A; result: R } | undefined;
  return (...args: A): R => {
    if (
      last &&
      last.args.length === args.length &&
      last.args.every((value, index) => Object.is(value, args[index]))
    )
      return last.result;
    const next = f(...args);
    const result = last && equivalent?.(last.result, next) ? last.result : next;
    last = { args, result };
    return result;
  };
}
