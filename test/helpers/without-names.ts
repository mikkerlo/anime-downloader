// The replies captured from 6.x have no `names` (#859), which every payload
// with a title carries since. Everything else in them must stay as captured.

/** `value` without the title names #859 added, at any depth. */
export function withoutNames<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value, (key, v) => (key === 'names' ? undefined : (v as unknown)))
  ) as T
}
