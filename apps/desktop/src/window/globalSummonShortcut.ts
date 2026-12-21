import type { DesktopGlobalSummonShortcutState } from "@t3tools/contracts";

const MODIFIER_ALIASES: Readonly<Record<string, string>> = {
  alt: "Alt",
  option: "Alt",
  ctrl: "Control",
  control: "Control",
  cmd: "CommandOrControl",
  command: "CommandOrControl",
  meta: "CommandOrControl",
  mod: "CommandOrControl",
  commandorcontrol: "CommandOrControl",
  cmdorctrl: "CommandOrControl",
  super: "Super",
  shift: "Shift",
};

const MODIFIER_ORDER = ["CommandOrControl", "Control", "Alt", "Shift", "Super"] as const;

const KEY_ALIASES: Readonly<Record<string, string>> = {
  space: "Space",
  " ": "Space",
  spacebar: "Space",
  enter: "Return",
  return: "Return",
  tab: "Tab",
  esc: "Escape",
  escape: "Escape",
  backspace: "Backspace",
  delete: "Delete",
  del: "Delete",
  insert: "Insert",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
  up: "Up",
  arrowup: "Up",
  down: "Down",
  arrowdown: "Down",
  left: "Left",
  arrowleft: "Left",
  right: "Right",
  arrowright: "Right",
  plus: "Plus",
  minus: "-",
  backquote: "`",
};

const ALLOWED_SINGLE_KEY = /^[A-Z0-9`\-=[\]\\;',./]$/;
const ALLOWED_FUNCTION_KEY = /^F(?:[1-9]|1[0-9]|2[0-4])$/;

/**
 * Normalizes a user-configured global shortcut string (e.g. `"Alt+Z"`, `"Ctrl+Alt+Space"`) into a
 * valid Electron Accelerator string, or `null` when empty or invalid (missing a modifier or key).
 */
export function normalizeGlobalSummonAccelerator(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  const rawParts = trimmed
    .split("+")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (rawParts.length < 2) return null;

  const modifiers = new Set<string>();
  let mainKey: string | null = null;

  for (const part of rawParts) {
    const lower = part.toLowerCase();
    const mappedModifier = MODIFIER_ALIASES[lower];
    if (mappedModifier !== undefined) {
      modifiers.add(mappedModifier);
      continue;
    }
    if (mainKey !== null) return null;
    const mappedKey = KEY_ALIASES[lower];
    if (mappedKey !== undefined) {
      mainKey = mappedKey;
      continue;
    }
    const upper = part.toUpperCase();
    if (ALLOWED_SINGLE_KEY.test(upper) || ALLOWED_FUNCTION_KEY.test(upper)) {
      mainKey = upper;
      continue;
    }
    return null;
  }

  if (modifiers.size === 0 || mainKey === null) return null;

  const orderedModifiers = MODIFIER_ORDER.filter((modifier) => modifiers.has(modifier));
  return [...orderedModifiers, mainKey].join("+");
}

/**
 * Evaluates a user-configured global summon shortcut against an OS registration callback,
 * producing an explicit, serializable status (`disabled`, `invalid`, `registered`, or `conflict`).
 */
export function evaluateGlobalSummonRegistration(
  raw: string,
  registerAccelerator: (accelerator: string) => boolean,
): DesktopGlobalSummonShortcutState {
  const configuredShortcut = raw.trim();
  if (configuredShortcut.length === 0) {
    return {
      status: "disabled",
      configuredShortcut: "",
      accelerator: null,
      reason: null,
    };
  }

  const accelerator = normalizeGlobalSummonAccelerator(configuredShortcut);
  if (accelerator === null) {
    return {
      status: "invalid",
      configuredShortcut,
      accelerator: null,
      reason: "Invalid shortcut format. Include a modifier key and a main key.",
    };
  }

  let registered = false;
  try {
    registered = registerAccelerator(accelerator);
  } catch {
    registered = false;
  }

  if (registered) {
    return {
      status: "registered",
      configuredShortcut,
      accelerator,
      reason: null,
    };
  }

  return {
    status: "conflict",
    configuredShortcut,
    accelerator,
    reason: "Shortcut is already in use by another app or system overlay.",
  };
}
