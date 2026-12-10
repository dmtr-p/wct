/** Caches the last result, recomputing only when an argument changes identity. */
export function memo<A extends readonly unknown[], R>(f: (...args: A) => R) {
  let last: { args: A; result: R } | undefined;
  return (...args: A): R => {
    if (
      last &&
      last.args.length === args.length &&
      last.args.every((value, index) => Object.is(value, args[index]))
    )
      return last.result;
    const result = f(...args);
    last = { args, result };
    return result;
  };
}
