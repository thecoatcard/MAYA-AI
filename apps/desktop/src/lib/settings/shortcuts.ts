/** The keyboard shortcuts the Settings > Shortcuts section lists. Kept next to the code that handles them (useWorkbenchKeys, Composer, side bars). */
export interface Shortcut { keys: string; label: string }
export interface ShortcutGroup { title: string; items: Shortcut[] }
export const SHORTCUT_GROUPS: ShortcutGroup[] = [
  { title: "Message box", items: [
    { keys: "Enter", label: "Send the message" },
    { keys: "Shift+Enter", label: "New line" },
    { keys: "Shift+Tab", label: "Cycle the permission mode (Manual, Auto-edit, Plan)" },
    { keys: "Up / Down", label: "Recall an earlier message (in an empty box)" },
    { keys: "@", label: "Mention a file, folder, agent or MCP server" },
    { keys: "/", label: "Run a command" },
    { keys: "Ctrl+V", label: "Paste a picture from the clipboard" },
    { keys: "Esc", label: "Close a menu or dialog" },
  ] },
  { title: "Workbench", items: [
    { keys: "Ctrl+B", label: "Show or hide the side bar" },
    { keys: "Ctrl+J", label: "Show or hide the bottom panel" },
    { keys: "Ctrl+Alt+B", label: "Show or hide the right panel" },
    { keys: "Ctrl+,", label: "Open Settings" },
    { keys: "Ctrl+Alt+1 to 7", label: "Chat, Tasks, Artifacts, Memory, Extensions, Activity, Settings" },
    { keys: "F6 / Shift+F6", label: "Move focus to the next or previous area" },
  ] },
  { title: "Lists", items: [
    { keys: "Up / Down", label: "Move between rows" },
    { keys: "Enter", label: "Open the selected row" },
    { keys: "F2", label: "Rename the selected row" },
    { keys: "Delete", label: "Delete the selected row (asks first)" },
  ] },
];
