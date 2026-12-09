import type { ReactNode, SVGProps } from "react";

type P = SVGProps<SVGSVGElement> & { size?: number };
const mk = (children: ReactNode) => function Icon({ size = 18, ...rest }: P) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false" {...rest}>{children}</svg>
  );
};

export const ChatIcon = mk(<path d="M4 5h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1h-8l-5 4v-4H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z" />);
export const PanelBottomIcon = mk(<><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M3 14h18" /></>);
export const PanelRightIcon = mk(<><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M15 4v16" /></>);
export const SidebarIcon = mk(<><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" /></>);
export const ChevronRightIcon = mk(<path d="m9 6 6 6-6 6" />);
export const CollapseAllIcon = mk(<><path d="m7 15 5-5 5 5" /><path d="m7 20 5-5 5 5" opacity=".5" /><path d="M5 5h14" /></>);
export const ExpandAllIcon = mk(<><path d="m7 9 5 5 5-5" /><path d="m7 4 5 5 5-5" opacity=".5" /><path d="M5 20h14" /></>);
export const FolderOpenIcon = mk(<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a1 1 0 0 1 1 1v1H7l-3 9V7zM7 10h14l-3 8H4z" />);
export const ClearIcon = mk(<><circle cx="12" cy="12" r="9" /><path d="m9 9 6 6M15 9l-6 6" /></>);
