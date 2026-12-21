/**
 * Reads the MCP servers agents load from their own config files, so Settings → Tools can offer
 * to add them to T3's list. Read-only: T3 never writes a provider's config.
 */
import {
  ProviderDriverKind,
  type AgentMcpServer,
  type AgentMcpServerSource,
  McpServerTransport,
  hasPlaintextMcpUrlCredentials,
  isMcpPlaintextCredentialValue,
  redactMcpServerUrl,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { parse as parseJsonc } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";

import * as McpServerIcons from "./McpServerIcons.ts";

/** One server as one config file states it. */
export interface FoundMcpServer {
  readonly name: string;
  readonly transport?: McpServerTransport;
  readonly unsupported?: "sse";
  readonly valuesToEnter: ReadonlyArray<string>;
  readonly dropped: ReadonlyArray<string>;
  readonly disabled: boolean;
  /** The folder of the one project the server applies to. */
  readonly project?: string;
}

const decodeTransport = Schema.decodeUnknownOption(McpServerTransport);
// Only a plain reference, alone or after an auth scheme: a fallback (`${TOKEN:-sk-…}`) or other
// text beside it can hold the secret itself.
const REFERENCE = /^(?:(?:Bearer|Basic|Token) )?\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}$/;
const PURE_ENV_REFERENCE = /^\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}$/;
const PURE_ENV_REFERENCE_GLOBAL = /\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}/g;
const SIGNED_QUERY_KEY_TOKENS = new Set([
  "sig",
  "signature",
  "hmac",
  "mac",
  "jwt",
  "cookie",
  "session",
  "nonce",
  "credential",
  "creds",
]);
const EXTRA_CREDENTIAL_ARG_TOKENS = new Set([
  "pwd",
  "bearer",
  "creds",
  "pat",
  "jwt",
  "session",
  "sig",
  "signature",
  "hmac",
  "passphrase",
]);
const HEADER_LONG_FLAGS = new Set(["--header", "--headers", "--http-header", "--extra-header"]);
const SHELL_COMMANDS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "ksh",
  "ash",
  "csh",
  "tcsh",
  "cmd",
  "powershell",
  "pwsh",
  "wsl",
  "wslg",
]);
const POWERSHELL_COMMANDS = new Set(["powershell", "pwsh"]);
const INTERPRETER_COMMANDS = new Set([
  "node",
  "nodejs",
  "deno",
  "bun",
  "python",
  "python3",
  "py",
  "ruby",
  "perl",
  "php",
  "lua",
  "osascript",
]);
const SHELL_INLINE_LONG_FLAGS = new Set([
  "-command",
  "--command",
  "-cmd",
  "-encodedcommand",
  "-enc",
  "-ec",
]);
const INTERPRETER_INLINE_FLAGS = new Set(["-c", "-e", "--eval", "-p", "--print"]);
const AUTH_SCHEME_LITERAL = /^(Bearer|Basic|Token)\s+(\S.*)$/i;
const HIGH_CONFIDENCE_SECRET_LITERAL =
  /^(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const stringOf = (value: unknown) => (typeof value === "string" ? value : undefined);
const pushUnique = (list: Array<string>, value: string) => {
  if (!list.includes(value)) list.push(value);
};
const safeDecodeUrlPart = (text: string): string => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};
const safeDecodeQueryComponent = (text: string): string =>
  safeDecodeUrlPart(text.replace(/\+/g, " "));

const commandBasename = (command: string): string => {
  const unquoted = command.trim().replace(/^["']|["']$/g, "");
  const parts = unquoted.split(/[/\\]/);
  const last = (parts[parts.length - 1] ?? "").toLowerCase();
  return last.replace(/\.(?:exe|cmd|bat)$/i, "");
};

const isShellInlineFlag = (arg: string): boolean => {
  const lower = arg.toLowerCase();
  if (SHELL_INLINE_LONG_FLAGS.has(lower)) return true;
  if (/^\/[ck]$/i.test(arg)) return true;
  return /^-[abefhiklmnrstuvx]*c[abefhiklmnrstuvx]*$/.test(arg);
};

const parsePowerShellInlineFlag = (
  arg: string,
):
  | {
      readonly prefixWithFlag: string;
      readonly separator: "=" | ":" | undefined;
      readonly inlineValue: string | undefined;
      readonly multiArg: boolean;
    }
  | undefined => {
  const match = /^([-/]{1,2}[A-Za-z]+)(?:([=:])([\s\S]*))?$/.exec(arg);
  if (match === null) return undefined;
  const prefixWithFlag = match[1]!;
  const flagName = prefixWithFlag.replace(/^[-/]+/, "").toLowerCase();
  if (flagName.length === 0) return undefined;
  const isCommand = flagName === "cmd" || "command".startsWith(flagName);
  const isEncoded = flagName === "ec" || "encodedcommand".startsWith(flagName);
  if (!isCommand && !isEncoded) return undefined;
  return {
    prefixWithFlag,
    separator: match[2] as "=" | ":" | undefined,
    inlineValue: match[3],
    multiArg: isCommand,
  };
};

const isShellMultiArgInlineFlag = (arg: string): boolean => {
  const lower = arg.toLowerCase();
  return /^\/[ck]$/i.test(arg) || lower === "-command" || lower === "--command";
};

const isInterpreterInlineFlag = (arg: string): boolean =>
  INTERPRETER_INLINE_FLAGS.has(arg.toLowerCase());

const isOpaqueCompoundArg = (arg: string): boolean => {
  const trimmed = arg.trim();
  if (trimmed.length === 0 || REFERENCE.test(trimmed)) return false;
  if (/[;\n\r`|]|&&|\|\||\$\(/.test(arg)) return true;
  if (!/\s/.test(trimmed)) return false;
  if (/(?:^|\s)[A-Za-z_][A-Za-z0-9_]*=\S/.test(trimmed)) return true;
  if (/(?:^|\s)--?[A-Za-z]/.test(trimmed)) return true;
  if (/https?:\/\//i.test(trimmed)) return true;
  if (/(?:^|\s)(?:Bearer|Basic|Token)\s+\S/i.test(trimmed)) return true;
  const colonIndex = trimmed.indexOf(":");
  if (
    colonIndex > 0 &&
    /^[A-Za-z][A-Za-z0-9-]*$/.test(trimmed.slice(0, colonIndex).trim()) &&
    isCredentialArgName(trimmed.slice(0, colonIndex))
  ) {
    return true;
  }
  return false;
};

const maskPureEnvRefs = (
  input: string,
): { readonly masked: string; readonly unmask: (text: string) => string } => {
  const placeholders: Array<{ readonly token: string; readonly raw: string }> = [];
  let counter = 0;
  let prefix = "t3envref";
  while (input.toLowerCase().includes(prefix)) {
    prefix += "x";
  }
  const masked = input.replace(PURE_ENV_REFERENCE_GLOBAL, (raw) => {
    // Lowercase alphanumeric token survives WHATWG URL hostname lowercasing without percent-encoding.
    const token = `${prefix}${counter++}z`;
    placeholders.push({ token, raw });
    return token;
  });
  const unmask = (text: string) => {
    let out = text;
    for (const { token, raw } of placeholders) {
      out = out.replaceAll(token, raw);
    }
    return out;
  };
  return { masked, unmask };
};

const isCredentialArgName = (rawName: string): boolean => {
  const stripped = rawName.trim().replace(/^-+/, "");
  if (stripped.length === 0) return false;
  if (isMcpPlaintextCredentialValue(stripped, "placeholder")) return true;
  const tokens = stripped
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return tokens.some((token) => EXTRA_CREDENTIAL_ARG_TOKENS.has(token));
};

const isLikelyFlag = (arg: string): boolean => /^--?[A-Za-z]/.test(arg);

const isSensitiveImportQueryParam = (key: string, value: string): boolean => {
  const trimmed = value.trim();
  if (trimmed.length === 0 || PURE_ENV_REFERENCE.test(trimmed)) return false;
  if (isMcpPlaintextCredentialValue(key, trimmed)) return true;
  const tokens = key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return tokens.some((token) => SIGNED_QUERY_KEY_TOKENS.has(token));
};

const filterQueryLikeSegments = (
  raw: string,
  unmask: (text: string) => string,
): { readonly kept: string; readonly stripped: boolean } => {
  const keptSegments: Array<string> = [];
  let stripped = false;
  for (const segment of raw.split("&")) {
    if (segment.length === 0) continue;
    const eqIndex = segment.indexOf("=");
    const rawKey = eqIndex === -1 ? segment : segment.slice(0, eqIndex);
    const rawValue = eqIndex === -1 ? "" : segment.slice(eqIndex + 1);
    const unmaskedKey = unmask(rawKey);
    const unmaskedValue = unmask(rawValue);
    const decodedKey = unmask(safeDecodeQueryComponent(rawKey));
    const decodedValue = unmask(safeDecodeQueryComponent(rawValue));
    if (
      isSensitiveImportQueryParam(decodedKey, decodedValue) ||
      isSensitiveImportQueryParam(unmaskedKey, unmaskedValue)
    ) {
      stripped = true;
    } else {
      keptSegments.push(segment);
    }
  }
  return { kept: keptSegments.join("&"), stripped };
};

/**
 * Strips embedded plaintext userinfo and credential/signed query or fragment parameters from
 * imported MCP URLs while keeping pure `${VAR}` / `${env:VAR}` placeholders unescaped across
 * host, userinfo, path, query, and fragment.
 */
function sanitizeImportedUrl(
  rawUrl: string,
  valuesToEnter: Array<string>,
): { readonly url: string; readonly strippedCredentials: boolean } {
  const trimmed = rawUrl.trim();
  if (PURE_ENV_REFERENCE.test(trimmed)) return { url: trimmed, strippedCredentials: false };

  const { masked, unmask } = maskPureEnvRefs(trimmed);
  let parsed: URL;
  try {
    parsed = new URL(masked);
  } catch {
    const hadPlaintextCredentials =
      hasPlaintextMcpUrlCredentials(trimmed) ||
      trimmed.includes("@") ||
      trimmed.includes("?") ||
      trimmed.includes("#");
    if (hadPlaintextCredentials) {
      pushUnique(valuesToEnter, "URL credentials");
      return { url: redactMcpServerUrl(trimmed), strippedCredentials: true };
    }
    return { url: trimmed, strippedCredentials: false };
  }

  const hashIndex = masked.indexOf("#");
  const beforeHash = hashIndex === -1 ? masked : masked.slice(0, hashIndex);
  const rawHash = hashIndex === -1 ? undefined : masked.slice(hashIndex + 1);
  const queryIndex = beforeHash.indexOf("?");
  const basePart = queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex);
  const rawQuery = queryIndex === -1 ? undefined : beforeHash.slice(queryIndex + 1);

  let stripped = false;
  let baseOut = basePart;
  if (parsed.username !== "" || parsed.password !== "") {
    const rawUser = unmask(safeDecodeUrlPart(parsed.username));
    const rawPass = unmask(safeDecodeUrlPart(parsed.password));
    const userSafe = rawUser === "" || PURE_ENV_REFERENCE.test(rawUser);
    const passSafe = rawPass === "" || PURE_ENV_REFERENCE.test(rawPass);
    if (!userSafe || !passSafe) {
      const baseParsed = new URL(basePart);
      baseParsed.username = "";
      baseParsed.password = "";
      baseOut = baseParsed.href;
      stripped = true;
    }
  }

  let keptQuery = rawQuery === undefined ? "" : `?${rawQuery}`;
  if (rawQuery !== undefined) {
    const filtered = filterQueryLikeSegments(rawQuery, unmask);
    if (filtered.stripped) {
      stripped = true;
      keptQuery = filtered.kept.length > 0 ? `?${filtered.kept}` : "";
    }
  }

  let keptHash = rawHash === undefined ? "" : `#${rawHash}`;
  if (rawHash !== undefined && rawHash.length > 0) {
    const hashQueryIndex = rawHash.indexOf("?");
    const hashParamPart = hashQueryIndex === -1 ? rawHash : rawHash.slice(hashQueryIndex + 1);
    const filteredHash = hashParamPart.includes("=")
      ? filterQueryLikeSegments(hashParamPart, unmask)
      : { kept: hashParamPart, stripped: false };
    if (filteredHash.stripped) {
      stripped = true;
      if (hashQueryIndex === -1) {
        keptHash = filteredHash.kept.length > 0 ? `#${filteredHash.kept}` : "";
      } else {
        const hashPrefix = rawHash.slice(0, hashQueryIndex);
        keptHash =
          filteredHash.kept.length > 0 ? `#${hashPrefix}?${filteredHash.kept}` : `#${hashPrefix}`;
      }
    }
    const candidateHash = unmask(keptHash);
    if (candidateHash !== "" && hasPlaintextMcpUrlCredentials(`${parsed.origin}${candidateHash}`)) {
      keptHash = "";
      stripped = true;
    }
  }

  const finalUrl = unmask(`${baseOut}${keptQuery}${keptHash}`);
  if (stripped || hasPlaintextMcpUrlCredentials(finalUrl)) {
    pushUnique(valuesToEnter, "URL credentials");
    const safeUrl = hasPlaintextMcpUrlCredentials(finalUrl)
      ? redactMcpServerUrl(finalUrl)
      : finalUrl;
    return { url: safeUrl, strippedCredentials: true };
  }
  return { url: finalUrl, strippedCredentials: false };
}

function sanitizeHeaderArgValue(headerSpec: string, valuesToEnter: Array<string>): string {
  const trimmed = headerSpec.trim();
  if (trimmed.length === 0 || REFERENCE.test(trimmed)) return headerSpec;
  const colonIndex = headerSpec.indexOf(":");
  if (colonIndex <= 0) {
    if (
      AUTH_SCHEME_LITERAL.test(trimmed) ||
      HIGH_CONFIDENCE_SECRET_LITERAL.test(trimmed) ||
      isOpaqueCompoundArg(headerSpec)
    ) {
      pushUnique(valuesToEnter, "header argument");
      return "";
    }
    return headerSpec;
  }
  const headerName = headerSpec.slice(0, colonIndex).trim();
  const headerValue = headerSpec.slice(colonIndex + 1).trim();
  if (headerValue.length === 0 || REFERENCE.test(headerValue)) return headerSpec;
  if (
    isCredentialArgName(headerName) ||
    AUTH_SCHEME_LITERAL.test(headerValue) ||
    HIGH_CONFIDENCE_SECRET_LITERAL.test(headerValue) ||
    isOpaqueCompoundArg(headerValue)
  ) {
    pushUnique(valuesToEnter, `${headerName} header`);
    return `${headerName}: `;
  }
  return headerSpec;
}

/**
 * Strips plaintext credentials and opaque shell/interpreter scripts from stdio CLI arguments
 * while preserving pure `${VAR}` / `${env:VAR}` references and non-credential flags.
 */
function sanitizeImportedArgs(
  command: string,
  rawArgs: ReadonlyArray<string>,
  valuesToEnter: Array<string>,
): ReadonlyArray<string> {
  const sanitized: Array<string> = [];
  const rootBase = commandBasename(command);
  let activeShell = SHELL_COMMANDS.has(rootBase);
  let activePowerShell = POWERSHELL_COMMANDS.has(rootBase);
  let activeInterpreter = INTERPRETER_COMMANDS.has(rootBase);

  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = rawArgs[index]!;
    const trimmed = arg.trim();

    if (activePowerShell) {
      const psFlag = parsePowerShellInlineFlag(arg);
      if (psFlag !== undefined) {
        if (psFlag.separator !== undefined) {
          const inlineScript = (psFlag.inlineValue ?? "").trim();
          if (inlineScript.length > 0 && !PURE_ENV_REFERENCE.test(inlineScript)) {
            pushUnique(valuesToEnter, "command script");
            sanitized.push(`${psFlag.prefixWithFlag}${psFlag.separator}`);
          } else {
            sanitized.push(arg);
          }
          continue;
        }
        sanitized.push(arg);
        if (psFlag.multiArg && index + 1 < rawArgs.length) {
          const rest = rawArgs.slice(index + 1);
          if (rest.length === 1 && PURE_ENV_REFERENCE.test(rest[0]!.trim())) {
            sanitized.push(rest[0]!);
          } else {
            pushUnique(valuesToEnter, "command script");
            for (let restIndex = 0; restIndex < rest.length; restIndex += 1) {
              sanitized.push("");
            }
          }
          break;
        }
        if (index + 1 < rawArgs.length) {
          const script = rawArgs[index + 1]!;
          if (script.trim().length > 0 && !PURE_ENV_REFERENCE.test(script.trim())) {
            pushUnique(valuesToEnter, "command script");
            sanitized.push("");
          } else {
            sanitized.push(script);
          }
          index += 1;
        }
        continue;
      }
    }

    if (!activePowerShell && (activeShell || activeInterpreter)) {
      const eqInline = arg.indexOf("=");
      if (eqInline > 0) {
        const inlineFlag = arg.slice(0, eqInline);
        const inlineScript = arg.slice(eqInline + 1).trim();
        if (
          (activeShell && isShellInlineFlag(inlineFlag)) ||
          (activeInterpreter && isInterpreterInlineFlag(inlineFlag))
        ) {
          if (inlineScript.length > 0 && !PURE_ENV_REFERENCE.test(inlineScript)) {
            pushUnique(valuesToEnter, "command script");
            sanitized.push(`${inlineFlag}=`);
          } else {
            sanitized.push(arg);
          }
          continue;
        }
      }

      if (
        (activeShell && isShellInlineFlag(arg)) ||
        (activeInterpreter && isInterpreterInlineFlag(arg))
      ) {
        sanitized.push(arg);
        if (activeShell && isShellMultiArgInlineFlag(arg) && index + 1 < rawArgs.length) {
          const rest = rawArgs.slice(index + 1);
          if (rest.length === 1 && PURE_ENV_REFERENCE.test(rest[0]!.trim())) {
            sanitized.push(rest[0]!);
          } else {
            pushUnique(valuesToEnter, "command script");
            for (let restIndex = 0; restIndex < rest.length; restIndex += 1) {
              sanitized.push("");
            }
          }
          break;
        }
        if (index + 1 < rawArgs.length) {
          const script = rawArgs[index + 1]!;
          if (script.trim().length > 0 && !PURE_ENV_REFERENCE.test(script.trim())) {
            pushUnique(valuesToEnter, "command script");
            sanitized.push("");
          } else {
            sanitized.push(script);
          }
          index += 1;
        }
        continue;
      }
    }

    if (arg === "-H" || HEADER_LONG_FLAGS.has(arg.toLowerCase())) {
      sanitized.push(arg);
      if (index + 1 < rawArgs.length) {
        const next = rawArgs[index + 1]!;
        if (!isLikelyFlag(next.trim()) || next.includes(":")) {
          sanitized.push(sanitizeHeaderArgValue(next, valuesToEnter));
          index += 1;
        }
      }
      continue;
    }

    const eqIndex = arg.indexOf("=");
    if (eqIndex > 0 && !/^https?:\/\//i.test(trimmed)) {
      const keyPart = arg.slice(0, eqIndex);
      const valPart = arg.slice(eqIndex + 1);
      const trimmedVal = valPart.trim();
      if (keyPart === "-H" || HEADER_LONG_FLAGS.has(keyPart.toLowerCase())) {
        sanitized.push(`${keyPart}=${sanitizeHeaderArgValue(valPart, valuesToEnter)}`);
        continue;
      }
      if (/^https?:\/\//i.test(trimmedVal)) {
        const { url } = sanitizeImportedUrl(valPart, valuesToEnter);
        sanitized.push(`${keyPart}=${url}`);
        continue;
      }
      if (isCredentialArgName(keyPart)) {
        if (trimmedVal.length > 0 && !REFERENCE.test(trimmedVal)) {
          pushUnique(valuesToEnter, `${keyPart} argument`);
          sanitized.push(`${keyPart}=`);
        } else {
          sanitized.push(arg);
        }
        continue;
      }
      if (
        !REFERENCE.test(trimmedVal) &&
        (AUTH_SCHEME_LITERAL.test(trimmedVal) ||
          HIGH_CONFIDENCE_SECRET_LITERAL.test(trimmedVal) ||
          isOpaqueCompoundArg(valPart))
      ) {
        pushUnique(valuesToEnter, `${keyPart} argument`);
        sanitized.push(`${keyPart}=`);
        continue;
      }
    }

    if (isLikelyFlag(arg) && eqIndex === -1 && isCredentialArgName(arg)) {
      sanitized.push(arg);
      if (index + 1 < rawArgs.length) {
        const next = rawArgs[index + 1]!;
        const trimmedNext = next.trim();
        if (!isLikelyFlag(trimmedNext)) {
          if (trimmedNext.length > 0 && !REFERENCE.test(trimmedNext)) {
            pushUnique(valuesToEnter, `${arg} argument`);
            sanitized.push("");
          } else {
            sanitized.push(next);
          }
          index += 1;
        }
      }
      continue;
    }

    if (/^https?:\/\//i.test(trimmed)) {
      const { url } = sanitizeImportedUrl(arg, valuesToEnter);
      sanitized.push(url);
      continue;
    }

    if (isOpaqueCompoundArg(arg)) {
      pushUnique(valuesToEnter, "command script");
      sanitized.push("");
      continue;
    }

    const colonIndex = trimmed.indexOf(":");
    if (
      colonIndex > 0 &&
      /^[A-Za-z][A-Za-z0-9-]*$/.test(trimmed.slice(0, colonIndex)) &&
      isCredentialArgName(trimmed.slice(0, colonIndex))
    ) {
      sanitized.push(sanitizeHeaderArgValue(arg, valuesToEnter));
      continue;
    }

    if (
      !REFERENCE.test(trimmed) &&
      (AUTH_SCHEME_LITERAL.test(trimmed) || HIGH_CONFIDENCE_SECRET_LITERAL.test(trimmed))
    ) {
      pushUnique(valuesToEnter, "CLI credential argument");
      sanitized.push("");
      continue;
    }

    const argBase = commandBasename(arg);
    if (SHELL_COMMANDS.has(argBase)) activeShell = true;
    if (POWERSHELL_COMMANDS.has(argBase)) activePowerShell = true;
    if (INTERPRETER_COMMANDS.has(argBase)) activeInterpreter = true;
    sanitized.push(arg);
  }
  return sanitized;
}

/** Written values stay behind for the user to enter again; a plain reference comes along. */
function variables(record: unknown, valuesToEnter: Array<string>, label = (name: string) => name) {
  if (!isRecord(record)) return [];
  return Object.entries(record).flatMap(([name, value]) => {
    if (typeof value !== "string") return [];
    if (REFERENCE.test(value)) return [{ name, value, sensitive: false }];
    valuesToEnter.push(label(name));
    return [{ name, value: "", sensitive: true }];
  });
}

function found(
  name: string,
  transport: unknown,
  rest: Omit<FoundMcpServer, "name" | "transport">,
): FoundMcpServer | undefined {
  if (rest.unsupported !== undefined) return { name, ...rest };
  const decoded = decodeTransport(transport);
  return Option.isSome(decoded) ? { name, transport: decoded.value, ...rest } : undefined;
}

// The `mcpServers` shape Claude, Cursor, Kiro, Antigravity and fx share.
const JSON_ENTRY_KEYS = new Set([
  "type",
  "command",
  "args",
  "env",
  "url",
  "serverUrl",
  "httpUrl",
  "headers",
  "disabled",
  "enabled",
]);

function jsonEntry(name: string, entry: unknown, project?: string): FoundMcpServer | undefined {
  if (!isRecord(entry)) return undefined;
  const valuesToEnter: Array<string> = [];
  const dropped = Object.keys(entry).filter((key) => !JSON_ENTRY_KEYS.has(key));
  const disabled = entry.disabled === true || entry.enabled === false;
  const common = {
    valuesToEnter,
    dropped,
    disabled,
    ...(project === undefined ? {} : { project }),
  };
  const command = stringOf(entry.command);
  if (command !== undefined) {
    const rawArgs = Array.isArray(entry.args)
      ? entry.args.filter((arg) => typeof arg === "string")
      : [];
    const args = sanitizeImportedArgs(command, rawArgs, valuesToEnter);
    return found(
      name,
      { type: "stdio", command, args, env: variables(entry.env, valuesToEnter) },
      common,
    );
  }
  const rawUrl = stringOf(entry.url) ?? stringOf(entry.serverUrl) ?? stringOf(entry.httpUrl);
  if (rawUrl === undefined) return undefined;
  if (entry.type === "sse") return found(name, undefined, { ...common, unsupported: "sse" });
  const { url } = sanitizeImportedUrl(rawUrl, valuesToEnter);
  const headers = variables(entry.headers, valuesToEnter, (header) => `${header} header`);
  return found(name, { type: "http", url, headers }, common);
}

function jsonServers(servers: unknown, project?: string): ReadonlyArray<FoundMcpServer> {
  if (!isRecord(servers)) return [];
  return Object.entries(servers).flatMap(([name, entry]) => jsonEntry(name, entry, project) ?? []);
}

/** A JSON (or JSONC) file with a top-level `mcpServers`. */
function parseMcpServersJson(text: string): ReadonlyArray<FoundMcpServer> {
  const file: unknown = parseJsonc(text);
  return isRecord(file) ? jsonServers(file.mcpServers) : [];
}

/** Claude's `.claude.json`: user servers, then each project's own. */
export function parseClaudeJson(text: string): ReadonlyArray<FoundMcpServer> {
  const file: unknown = parseJsonc(text);
  if (!isRecord(file)) return [];
  const projects = isRecord(file.projects) ? Object.entries(file.projects) : [];
  return [
    ...jsonServers(file.mcpServers),
    ...projects.flatMap(([folder, project]) =>
      isRecord(project) ? jsonServers(project.mcpServers, folder) : [],
    ),
  ];
}

const CODEX_ENTRY_KEYS = new Set([
  "command",
  "args",
  "env",
  "env_vars",
  "url",
  "bearer_token_env_var",
  "http_headers",
  "env_http_headers",
  "enabled",
]);

/** One entry per name, the first winning: a value written out beats one passed through. */
function firstByName<A extends { readonly name: string }>(
  entries: ReadonlyArray<A>,
  key: (name: string) => string = (name) => name,
): ReadonlyArray<A> {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const name = key(entry.name);
    if (seen.has(name)) return false;
    seen.add(name);
    return true;
  });
}

/** Codex's `config.toml` `[mcp_servers.<name>]` tables. */
export function parseCodexToml(text: string): ReadonlyArray<FoundMcpServer> {
  const file: unknown = parseToml(text);
  if (!isRecord(file) || !isRecord(file.mcp_servers)) return [];
  return Object.entries(file.mcp_servers).flatMap(([name, entry]) => {
    if (!isRecord(entry)) return [];
    const valuesToEnter: Array<string> = [];
    const common = {
      valuesToEnter,
      dropped: Object.keys(entry).filter((key) => !CODEX_ENTRY_KEYS.has(key)),
      disabled: entry.enabled === false,
    };
    // Names Codex passes through from its own environment, skipping unset ones: an empty default
    // keeps T3 from leaving the whole server out over one.
    const passedThrough = (Array.isArray(entry.env_vars) ? entry.env_vars : []).flatMap(
      (variable) =>
        typeof variable === "string" ? [{ name: variable, value: `\${${variable}:-}` }] : [],
    );
    const command = stringOf(entry.command);
    if (command !== undefined) {
      const rawArgs = Array.isArray(entry.args)
        ? entry.args.filter((arg) => typeof arg === "string")
        : [];
      const args = sanitizeImportedArgs(command, rawArgs, valuesToEnter);
      const env = firstByName([...variables(entry.env, valuesToEnter), ...passedThrough]);
      return found(name, { type: "stdio", command, args, env }, common) ?? [];
    }
    const rawUrl = stringOf(entry.url);
    if (rawUrl === undefined) return [];
    const { url } = sanitizeImportedUrl(rawUrl, valuesToEnter);
    const bearer = stringOf(entry.bearer_token_env_var);
    const headers = firstByName(
      [
        ...variables(entry.http_headers, valuesToEnter, (header) => `${header} header`),
        ...(bearer === undefined ? [] : [{ name: "Authorization", value: `Bearer \${${bearer}}` }]),
        ...(isRecord(entry.env_http_headers)
          ? Object.entries(entry.env_http_headers).flatMap(([header, variable]) =>
              typeof variable === "string" ? [{ name: header, value: `\${${variable}:-}` }] : [],
            )
          : []),
      ],
      (header) => header.toLowerCase(),
    );
    return found(name, { type: "http", url, headers }, common) ?? [];
  });
}

interface ConfigFile {
  readonly agent: string;
  readonly driver: ProviderDriverKind;
  readonly path: string;
  readonly parse: (text: string) => ReadonlyArray<FoundMcpServer>;
}

const configFiles = Effect.gen(function* () {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const env = yield* HostProcess.Environment;
  const dir = (variable: string, fallback: string) => {
    const value = env[variable]?.trim();
    return value === undefined || value.length === 0 ? path.join(home, fallback) : value;
  };
  return [
    {
      agent: "Claude",
      driver: ProviderDriverKind.make("claudeAgent"),
      path: path.join(dir("CLAUDE_CONFIG_DIR", ""), ".claude.json"),
      parse: parseClaudeJson,
    },
    {
      agent: "Codex",
      driver: ProviderDriverKind.make("codex"),
      path: path.join(dir("CODEX_HOME", ".codex"), "config.toml"),
      parse: parseCodexToml,
    },
    {
      agent: "Cursor",
      driver: ProviderDriverKind.make("cursor"),
      path: path.join(dir("CURSOR_CONFIG_DIR", ".cursor"), "mcp.json"),
      parse: parseMcpServersJson,
    },
    {
      agent: "Kiro",
      driver: ProviderDriverKind.make("kiro"),
      path: path.join(home, ".kiro", "settings", "mcp.json"),
      parse: parseMcpServersJson,
    },
    {
      agent: "Antigravity",
      driver: ProviderDriverKind.make("antigravity"),
      path: path.join(home, ".gemini", "antigravity", "mcp_config.json"),
      parse: parseMcpServersJson,
    },
    {
      agent: "fx",
      driver: ProviderDriverKind.make("fx"),
      path: path.join(dir("FX_HOME", ".fx"), "mcp.json"),
      parse: parseMcpServersJson,
    },
  ] satisfies ReadonlyArray<ConfigFile>;
});

/** Two files name the same server when everything T3 would save matches. */
function sameServerKey({ name, transport, unsupported }: Omit<FoundMcpServer, "disabled">) {
  if (transport === undefined) return [name, unsupported].join("\n");
  const values = transport.type === "stdio" ? transport.env : transport.headers;
  // Length-prefixed, so arguments that join to the same command line stay apart.
  const exact = (text: string) => `${text.length}:${text}`;
  return [
    name,
    transport.type,
    ...(transport.type === "stdio" ? [transport.command, ...transport.args] : [transport.url]),
    ...values.flatMap(({ name: key, value }) => [key, value]),
  ]
    .map(exact)
    .join("");
}

/**
 * Strips query/fragment/userinfo before icon lookup and restricts unimported preview probes to
 * public HTTPS endpoints (never loopback or plain HTTP).
 */
const iconLookupUrlFor = (rawUrl: string): string | undefined => {
  if (!URL.canParse(rawUrl)) return undefined;
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") {
    return undefined;
  }
  const host = parsed.hostname
    .replace(/^\[(.*)\]$/, "$1")
    .toLowerCase()
    .replace(/\.+$/, "");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.startsWith("127.") ||
    host === "::1"
  ) {
    return undefined;
  }
  return `${parsed.origin}${parsed.pathname}`;
};

export class AgentMcpServers extends Context.Service<
  AgentMcpServers,
  {
    /**
     * Every server the agents' config files name. The same server in several files is listed
     * once, with each file it came from; a missing or unreadable file names none.
     */
    readonly list: Effect.Effect<{ readonly servers: ReadonlyArray<AgentMcpServer> }>;
  }
>()("t3/mcp/AgentMcpServers") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const icons = yield* Effect.serviceOption(McpServerIcons.McpServerIcons);
  const list = Effect.fn("AgentMcpServers.list")(function* () {
    return yield* listFrom(fs, icons).pipe(Effect.provideService(Path.Path, path));
  });
  return AgentMcpServers.of({ list: list() });
});

export const layer = Layer.effect(AgentMcpServers, make);

const listFrom = Effect.fn("AgentMcpServers.listFrom")(function* (
  fs: FileSystem.FileSystem,
  icons: Option.Option<McpServerIcons.McpServerIcons["Service"]>,
) {
  const home = yield* HostProcess.HomeDirectory;
  const normalizedHome = home.replaceAll("\\", "/").replace(/\/+$/, "");
  const tilde = (file: string) => {
    const normalizedFile = file.replaceAll("\\", "/");
    if (normalizedFile === normalizedHome) return "~";
    if (normalizedHome.length > 0 && normalizedFile.startsWith(`${normalizedHome}/`)) {
      return `~${normalizedFile.slice(normalizedHome.length)}`;
    }
    return file;
  };
  const merged = new Map<
    string,
    {
      server: AgentMcpServer;
      sources: Array<AgentMcpServerSource>;
      dropped: Array<string>;
    }
  >();
  for (const config of yield* configFiles) {
    const text = yield* fs.readFileString(config.path).pipe(Effect.option);
    if (Option.isNone(text)) continue;
    // A file the agent itself couldn't read either names nothing worth offering.
    const servers = yield* Effect.try({
      try: () => config.parse(text.value),
      catch: () => "unreadable" as const,
    }).pipe(Effect.orElseSucceed(() => []));
    for (const { project, disabled, ...server } of servers) {
      const source: AgentMcpServerSource = {
        agent: config.agent,
        driver: config.driver,
        file: tilde(config.path),
        ...(project === undefined ? {} : { project: tilde(project) }),
        ...(disabled ? { disabled } : {}),
      };
      const key = sameServerKey(server);
      const existing = merged.get(key);
      if (existing === undefined) {
        const sources = [source];
        const dropped = [...server.dropped];
        merged.set(key, { server: { ...server, sources, dropped }, sources, dropped });
      } else {
        existing.sources.push(source);
        // Every file's settings T3 leaves out are named, not just the first's.
        for (const setting of server.dropped) {
          if (!existing.dropped.includes(setting)) existing.dropped.push(setting);
        }
      }
    }
  }
  const servers = [...merged.values()].map(({ server }) => server);
  if (Option.isNone(icons)) return { servers };
  return {
    servers: yield* Effect.forEach(
      servers,
      (server) => {
        if (server.transport?.type !== "http" || server.valuesToEnter.includes("URL credentials")) {
          return Effect.succeed(server);
        }
        const iconUrl = iconLookupUrlFor(server.transport.url);
        if (iconUrl === undefined) return Effect.succeed(server);
        return icons.value
          .iconFor(iconUrl)
          .pipe(Effect.map((icon) => (icon === undefined ? server : { ...server, icon })));
      },
      { concurrency: 4 },
    ),
  };
});
