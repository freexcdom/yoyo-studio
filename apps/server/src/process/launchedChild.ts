// @effect-diagnostics nodeBuiltinImport:off -- the Claude SDK's spawn hook takes a ChildProcess-shaped object.
import * as NodeChildProcess from "node:child_process";

export interface LaunchOptions {
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly detached?: boolean | undefined;
  /** One entry per fd; piped fds past 2 are written by the caller. */
  readonly stdio: ReadonlyArray<"pipe" | "ignore">;
}

export type Spawn = (
  command: string,
  args: ReadonlyArray<string>,
  options: LaunchOptions,
) => NodeChildProcess.ChildProcess;

export const spawnNative: Spawn = (command, args, options) =>
  NodeChildProcess.spawn(command, args, { ...options, stdio: [...options.stdio] });
