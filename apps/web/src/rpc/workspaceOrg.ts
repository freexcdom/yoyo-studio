import {
  type EnvironmentAuthorizationError,
  WS_METHODS,
  type WorkspaceOrgChangeEvent,
  type WorkspaceOrgError,
  type WorkspaceOrgSubscribeInput,
} from "@t3tools/contracts";
import { EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import {
  type EnvironmentSubscriptionRpcTag,
  type RpcSession,
  subscribeDynamicWithSession,
} from "@t3tools/client-runtime/rpc";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { RpcClientError } from "effect/rpc";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { connectionAtomRuntime } from "../connection/runtime";

export interface WorkspaceOrgSubscriptionFrame {
  readonly session: RpcSession;
  readonly event: WorkspaceOrgChangeEvent;
}

export const workspaceOrgGet = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:workspace-org:get",
  tag: WS_METHODS.workspaceOrgGet,
  staleTimeMs: 0,
  idleTtlMs: 60_000,
});

export const workspaceOrgSession = createEnvironmentSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "environment-data:workspace-org:session",
  idleTtlMs: 0,
  subscribe: (_input: WorkspaceOrgSubscribeInput) =>
    Stream.unwrap(
      EnvironmentSupervisor.EnvironmentSupervisor.pipe(
        Effect.map((supervisor) =>
          SubscriptionRef.changes(supervisor.session).pipe(
            Stream.map((session) => Option.getOrNull(session)),
          ),
        ),
      ),
    ),
});

export const workspaceOrgSubscribe = createEnvironmentSubscriptionAtomFamily(
  connectionAtomRuntime,
  {
    label: "environment-data:workspace-org:subscribe",
    idleTtlMs: 0,
    subscribe: (_input: WorkspaceOrgSubscribeInput) =>
      Stream.unwrap(
        EnvironmentSupervisor.EnvironmentSupervisor.pipe(
          Effect.map((supervisor) => {
            // Reset the subscription atom value to null on every disconnect/reconnect so a cached
            // frame from a previous RpcSession is never replayed to subscribers across sessions.
            const sessionResets = SubscriptionRef.changes(supervisor.session).pipe(
              Stream.drop(1),
              Stream.map((): WorkspaceOrgSubscriptionFrame | null => null),
            );
            // `workspaceOrg.subscribe` emits lightweight `{ revision }` change notifications while
            // `EnvironmentSubscriptionRpcTag` in client-runtime is a static subset. Using the
            // shared `subscribeDynamicWithSession` helper preserves session tracking, retry
            // backoff, and auth handling inside the client-runtime boundary without raw `.client`.
            const frames = (
              subscribeDynamicWithSession(
                WS_METHODS.workspaceOrgSubscribe as unknown as EnvironmentSubscriptionRpcTag,
                () => Effect.succeed({} as never),
                {
                  retryExpectedFailureAfter: "2 seconds",
                  onExpectedFailure: (cause) =>
                    Effect.logWarning("Workspace organization subscription failed.", {
                      cause: Cause.pretty(cause),
                    }),
                  onDefect: (cause) =>
                    Effect.logWarning("Workspace organization subscription defect.", {
                      cause: Cause.pretty(cause),
                    }),
                },
              ) as unknown as Stream.Stream<
                readonly [session: RpcSession, event: WorkspaceOrgChangeEvent],
                WorkspaceOrgError | EnvironmentAuthorizationError | RpcClientError.RpcClientError,
                EnvironmentSupervisor.EnvironmentSupervisor
              >
            ).pipe(
              Stream.filterEffect(([session]) =>
                SubscriptionRef.get(supervisor.session).pipe(
                  Effect.map((current) => Option.isSome(current) && current.value === session),
                ),
              ),
              Stream.map(([session, event]): WorkspaceOrgSubscriptionFrame | null => ({
                session,
                event,
              })),
            );
            return Stream.merge(sessionResets, frames);
          }),
        ),
      ),
  },
);

export const workspaceOrgUpsertRoom = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:workspace-org:upsert-room",
  tag: WS_METHODS.workspaceOrgUpsertRoom,
});

export const workspaceOrgDeleteRoom = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:workspace-org:delete-room",
  tag: WS_METHODS.workspaceOrgDeleteRoom,
});

export const workspaceOrgUpdateRoomMeta = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:workspace-org:update-room-meta",
  tag: WS_METHODS.workspaceOrgUpdateRoomMeta,
});

export const workspaceOrgUpsertDepartment = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:workspace-org:upsert-department",
  tag: WS_METHODS.workspaceOrgUpsertDepartment,
});

export const workspaceOrgUpsertDepartments = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:workspace-org:upsert-departments",
  tag: WS_METHODS.workspaceOrgUpsertDepartments,
});

export const workspaceOrgDeleteDepartment = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:workspace-org:delete-department",
  tag: WS_METHODS.workspaceOrgDeleteDepartment,
});

export const workspaceOrgMergeImport = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:workspace-org:merge-import",
  tag: WS_METHODS.workspaceOrgMergeImport,
});
