/** Compare editable form values without retaining or returning the changed data. */
export function hasUnsavedChanges<T extends Record<string, string>>(current: T, saved: T): boolean {
  return Object.keys(current).some((key) => current[key] !== saved[key]);
}
