const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Merge `source` into `target` in place, recursing into nested objects. */
export function deepMerge(target, source) {
  for (const key of Object.keys(source)) {
    if (isPlainObject(source[key])) {
      if (!isPlainObject(target[key])) target[key] = {};
      deepMerge(target[key], source[key]);
    } else {
      target[key] = source[key];
    }
  }
  return target;
}
