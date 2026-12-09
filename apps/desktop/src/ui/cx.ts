export type ClassValue = string | false | null | undefined;
/** Join class names, skipping falsy values. */
export const cx = (...v: ClassValue[]): string => v.filter(Boolean).join(" ");

/** Combine several refs (callback or object) into one callback ref. */
export function mergeRefs<T>(...refs: Array<React.Ref<T> | undefined>): React.RefCallback<T> {
  return (node) => {
    for (const r of refs) {
      if (typeof r === "function") r(node);
      else if (r) (r as React.MutableRefObject<T | null>).current = node;
    }
  };
}
