/** The folded M stays legible at toolbar, speaker and empty-state sizes. */
export function MayaMark({ size = 20 }: { size?: number }) {
  return (
    <svg className="maya-mark" width={size} height={size} viewBox="0 0 32 32" fill="currentColor" aria-hidden="true">
      <path d="M1 26 7 7a3 3 0 0 1 5.6-.4L16 15l-3.5 8.4L9.9 17 7 26z" />
      <path d="m12.5 23.4 7-16.8a3 3 0 0 1 5.6.4L31 26h-6l-3-9-3.7 8.3a3.1 3.1 0 0 1-5.8-1.9Z" />
    </svg>
  );
}
