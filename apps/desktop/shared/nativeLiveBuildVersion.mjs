const APP_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

// Advisory metadata only, never a credential or a basis for authorization.
export function boundedNativeLiveBuildVersion(value) {
  return typeof value === "string" && value.length <= 64 && value === value.trim() && APP_VERSION.test(value)
    ? value : undefined;
}
