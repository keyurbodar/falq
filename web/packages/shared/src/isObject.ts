/** Whether `value` is an object other than an array. */
export const isObject = (value: unknown): value is { [key: PropertyKey]: unknown } =>
  typeof value === "object" && value !== null && !Array.isArray(value);
